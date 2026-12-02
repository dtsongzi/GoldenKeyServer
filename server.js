import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import pool, { ensureScheduleIndexes, ensureSchemaColumns } from './db.js';
import { mountLessons, setLessonStudents } from './lessons.js';
import { mountAdminTeachers } from './admin-teachers.js';
import { mountCheckins } from './checkins.js';
import { mountSemesters, ensureCourseHours, rollbackLessonHoursBatch } from './semesters.js';
import { ensureErrorLogsTable, recordError, mountErrorLogs } from './error-logs.js';
import { hashPassword, verifyPassword, upgradePassword } from './auth.js';

// 学员初始密码：管理员重置学员密码时统一设为此值，并在学员列表展示、标记是否仍为初始密码
const INITIAL_PASSWORD = '123456';

const app = express();
app.use(cors());
// 教师头像/照片以 base64 上传，单张压缩后仍可能 >100kb，需放宽 body-parser 默认 100kb 限制（否则 413）。
// 服务端每个字段 slice 到 4MB，多字段叠加留足余量设 8mb；nginx 层需同步放开 client_max_body_size。
app.use(express.json({ limit: '8mb' }));

// 所有接口统一挂在 /goldenkey 前缀下（/goldenkey/api/*）：
// 同一台服务器/同一个域名上还跑着别的应用（如 ReviewMaster），加前缀避免路径互相覆盖。
const API_PREFIX = '/goldenkey';
// 业务路由统一注册在这个 router 上，最后整体挂到 API_PREFIX
const api = express.Router();

// Express 4 不会捕获 async 路由里 rejected promise：一旦 SQL 报错，请求会一直挂着直到客户端超时
// （小程序表现为「接口超时」且服务端日志没有 5xx）。统一包装路由处理器，把异常交给错误中间件。
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  const register = api[method].bind(api);
  api[method] = (path, ...handlers) => register(path, ...handlers.map((handler) => (req, res, next) => {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.then === 'function') result.catch(next);
      return result;
    } catch (err) {
      return next(err);
    }
  }));
}

/** 去掉 /goldenkey 前缀后的业务路径（/api/...），日志按它判断 */
const barePath = (p) =>
  p === API_PREFIX ? '/' : p.startsWith(API_PREFIX + '/') ? p.slice(API_PREFIX.length) : p;

// 接口访问日志（终端/服务器日志可见）：排查「小程序 404 / 401」这类问题全靠它
app.use((req, res, next) => {
  if (!barePath(req.path).startsWith('/api')) return next();
  const t0 = Date.now();
  // 捕获响应体里的 error 文案：4xx 是业务校验失败（如课表日期超出范围），
  // 管理员在后台必须能看到具体原因，否则只有一句「HTTP 400」无从排查。
  const origJson = res.json.bind(res);
  res.json = (body) => {
    try { req._respBody = body; } catch { /* 忽略 */ }
    return origJson(body);
  };
  res.on('finish', () => {
    const status = res.statusCode;
    console.log(`[api] ${req.method} ${req.originalUrl} → ${status} ${Date.now() - t0}ms`);
    // 4xx/5xx 都进日志表（401 登录态过期太频繁，不记）：handler 直接 res.status(4xx/5xx)
    // 而没抛异常时也能被采集；5xx 用 error 级，4xx 用 warn 级。
    if (status >= 400 && status !== 401 && !req._errorLogged) {
      const body = req._respBody || {};
      const errText = String(body.error || body.message || '');
      recordError({
        source: 'server', level: status >= 500 ? 'error' : 'warn',
        message: `HTTP ${status} ${req.method} ${barePath(req.originalUrl || req.path)}${errText ? '：' + errText : ''}`,
        url: req.originalUrl, role: req.user?.role, userId: req.user?.uid || req.user?.username,
        ip: req.ip,
        details: { method: req.method, status, durationMs: Date.now() - t0, response: body },
      });
    }
  });
  next();
});

const q = async (sql, params = []) => {
  const [rows] = await pool.query(sql, params);
  return rows;
};

// ---------------- 轻量 JWT 风格 token（HMAC 签名，无需第三方依赖） ----------------
// token 签名密钥：AUTH_SECRET（标准名，与部署脚本/CI 一致）优先，兼容旧的 JWT_SECRET；
// 两者都没有时用开发默认值（默认值保留以兼容既有 token）
const SECRET = process.env.AUTH_SECRET || process.env.JWT_SECRET || 'goldenkey-dev-secret';
// 登录态有效期 30 天；之前 token 永不过期，改密/停用后旧 token 仍可长期使用。
const TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;
// 密码指纹：scrypt 哈希的盐+摘要前缀，改密必然变化，用于让改密前的旧 token 立即失效。
function passwordFingerprint(stored) {
  return String(stored || '').slice(0, 48);
}
function signToken(payload) {
  const body = { ...payload };
  // 已带 exp 的短期票据（微信绑定 10 分钟）保持原值；普通登录态统一 30 天
  if (body.exp == null) body.exp = Date.now() + TOKEN_TTL;
  const data = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  return data + '.' + sig;
}
function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString());
    // 旧 token 没有 exp，视为已失效（需重新登录）；新签发的才有 exp 和密码指纹。
    if (p.exp == null || Date.now() > Number(p.exp)) return null;
    return p;
  } catch { return null; }
}

// ---------------- 鉴权中间件 ----------------
async function authenticate(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ error: '未登录或登录已失效' });
  // 所有角色都按账号当前状态实时校验：封禁/删除/停用后旧 token 立即失效。
  // 之前只校验了学员，教师/管理员被停用后旧 token 仍可全量写入。
  try {
    if (user.role === 'student' && user.memberId) {
      const [m] = await q('SELECT status FROM members WHERE id=?', [user.memberId]);
      if (!m || Number(m.status) !== 1) {
        return res.status(403).json({ error: '账号已被封禁或删除，请联系管理员' });
      }
    } else if (user.role === 'teacher' && user.teacherId) {
      const [t] = await q('SELECT status FROM teachers WHERE id=?', [user.teacherId]);
      if (!t || Number(t.status) !== 1) {
        return res.status(403).json({ error: '教师账号已停用，请联系管理员' });
      }
    } else if (user.role === 'admin' && user.uid) {
      const [a] = await q('SELECT status FROM admin_users WHERE id=?', [user.uid]);
      // status 字段缺失或为 0 都视为停用（新库默认 1；旧库经 ensureSchemaColumns 补齐）
      if (!a || Number(a.status) === 0) {
        return res.status(403).json({ error: '管理员账号已停用，请联系管理员' });
      }
    }
    // 改密 / 重置密码后旧 token 立即失效：签发时带密码指纹，与库中当前哈希比对。
    // 微信免注册登录（uid=0）不经 admin_users，无指纹则跳过。
    if (user.uid && user.pwdFp) {
      const [acc] = await q('SELECT password FROM admin_users WHERE id=?', [user.uid]);
      if (!acc || passwordFingerprint(acc.password) !== user.pwdFp) {
        return res.status(403).json({ error: '密码已变更，请重新登录' });
      }
    }
  } catch (e) {
    return res.status(500).json({ error: '账号状态校验失败' });
  }
  req.user = user;
  next();
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role))
      return res.status(403).json({ error: '无权限执行该操作' });
    next();
  };
}
// 管理员只读课表：收敛所有排课写接口，管理员只能查看教师课表，不能代教师排课/重置/指定学员。
// 同时必须校验调用者确为教师本人（此前只挡 admin，student 或无角色 token 可绕过进入教师写接口）。
function teacherWriteOnly(req, res, next) {
  if (req.user && req.user.role === 'admin') {
    return res.status(403).json({ error: '管理员只能查看教师课表，不能代教师排课' });
  }
  if (!req.user || req.user.role !== 'teacher' || !req.user.teacherId) {
    return res.status(403).json({ error: '仅教师本人可执行排课操作' });
  }
  next();
}

// 教师侧接口的「作用教师」：教师账号强制本人；管理员可通过 teacherId 指定（小程序代排课）
async function teacherScope(req, rawId) {
  if (req.user && req.user.role === 'admin') {
    const id = Number(rawId);
    if (id) return id;
    const [t] = await q('SELECT id FROM teachers WHERE status=1 ORDER BY id LIMIT 1');
    return t ? t.id : null;
  }
  return req.user ? req.user.teacherId : null;
}

// 最近 N 天日期数组
function lastNDates(n) {
  const out = [];
  const t = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(t);
    d.setDate(t.getDate() - i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

// ================= 公开接口（会员端 / 工作室） =================
api.get('/api/health', (req, res) => res.json({ ok: true, time: new Date() }));

api.get('/api/studio', async (req, res) => {
  const [studio] = await q('SELECT * FROM studio_profile WHERE id=1');
  const teachers = await q('SELECT id,name,gender,title,bio,avatar,sort FROM teachers WHERE status=1 ORDER BY sort');
  res.json({ ...studio, teachers });
});

api.get('/api/teachers', async (req, res) => {
  const rows = await q('SELECT id,name,gender,title,bio,avatar,phone FROM teachers WHERE status=1 ORDER BY sort');
  res.json(rows);
});

// 教师介绍页（学员端）：教师资料（照片 base64 / 个人履历）+ 名下已上架课程
// 公开可读；照片字段体积大，故只在详情接口返回，列表接口保持轻量。
// 兼容 photos 列为 JSON 数组字符串、历史单张 data URL 两种写法。
function parseTeacherPhotos(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => !!x) : [raw];
  } catch {
    return [raw];
  }
}
api.get('/api/teachers/:id/profile', async (req, res) => {
  const [t] = await q(
    `SELECT id,name,gender,title,bio,resume,avatar,photos,joined_at
       FROM teachers WHERE id=? AND status=1`,
    [req.params.id]
  );
  if (!t) return res.status(404).json({ error: '教师不存在或已停用' });
  const courses = await q(
    `SELECT id,title,category,description,cover_image,price,duration_min,sort
       FROM courses WHERE teacher_id=? AND status=1 ORDER BY sort,id`,
    [req.params.id]
  );
  res.json({
    id: t.id,
    name: t.name,
    gender: t.gender,
    title: t.title,
    bio: t.bio,
    resume: t.resume,
    avatar: t.avatar,
    joined_at: t.joined_at,
    photos: parseTeacherPhotos(t.photos),
    courses,
  });
});

api.get('/api/courses', async (req, res) => {
  const rows = await q(
    `SELECT c.*, t.name AS teacher_name
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id
     WHERE c.status=1 ORDER BY c.sort`
  );
  res.json(rows);
});
api.get('/api/courses/:id', async (req, res) => {
  const [row] = await q(
    `SELECT c.*, t.name AS teacher_name, t.bio AS teacher_bio
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id WHERE c.id=?`,
    [req.params.id]
  );
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json({ ...row, photos: parseCoursePhotos(row.photos) });
});

api.get('/api/availability', async (req, res) => {
  const { from, to, teacherId } = req.query;
  let sql = 'SELECT id,teacher_id,slot_date,start_time,end_time,status FROM availability WHERE status=1';
  const p = [];
  if (from) { sql += ' AND slot_date >= ?'; p.push(from); }
  if (to) { sql += ' AND slot_date <= ?'; p.push(to); }
  if (teacherId) { sql += ' AND teacher_id = ?'; p.push(teacherId); }
  sql += ' ORDER BY slot_date, start_time';
  const rows = await q(sql, p);
  const byDate = {};
  for (const r of rows) {
    const d = r.slot_date;
    if (!byDate[d]) byDate[d] = [];
    byDate[d].push({ id: r.id, start: r.start_time, end: r.end_time, teacherId: r.teacher_id });
  }
  res.json(byDate);
});

// 会员档案 / 记录 / 消息（去掉 balance 不外泄）
// P0 修复：这些遗留接口此前完全无鉴权，可按任意 memberId 读写他人隐私数据。
// 统一规则：登录用户只能访问自己的数据；管理员可代查；教师仅可访问名下课程相关学员（此处不开放）。
function canAccessMember(req, id) {
  if (!req.user) return false;
  if (req.user.role === 'admin') return true;
  return req.user.role === 'student' && String(req.user.memberId) === String(id);
}
function denyMember(res) {
  return res.status(403).json({ error: '无权访问其他学员的数据' });
}
api.get('/api/members/:id/profile', authenticate, async (req, res) => {
  if (!canAccessMember(req, req.params.id)) return denyMember(res);
  const [m] = await q('SELECT id,name,phone,avatar FROM members WHERE id=?', [req.params.id]);
  if (!m) return res.status(404).json({ error: 'not found' });
  const [courseCount] = await q('SELECT COUNT(*) c FROM lesson_students WHERE member_id=? AND status IN (1,2)', [req.params.id]);
  const [recordCount] = await q(
    `SELECT COUNT(DISTINCT ck.lesson_id) c FROM lesson_checkins ck
     JOIN lesson_students ls ON ls.lesson_id=ck.lesson_id
     WHERE ls.member_id=? AND ck.type IN ('normal','makeup')`, [req.params.id]
  );
  res.json({ ...m, courseCount: courseCount.c, recordCount: recordCount.c });
});
api.get('/api/members/:id/bookings', authenticate, async (req, res) => {
  if (!canAccessMember(req, req.params.id)) return denyMember(res);
  const rows = await q(
    `SELECT l.id AS lesson_id, l.slot_date, l.start_time, l.end_time,
            COALESCE(l.title, c.title) AS course_title, t.name AS teacher_name, ls.status
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     WHERE ls.member_id=? ORDER BY l.slot_date DESC, l.start_time DESC`,
    [req.params.id]
  );
  res.json(rows);
});
api.get('/api/members/:id/records', authenticate, async (req, res) => {
  if (!canAccessMember(req, req.params.id)) return denyMember(res);
  const rows = await q(
    `SELECT ck.id, ck.lesson_id, ck.slot_date, ck.type, ck.note, ck.checked_at,
            l.start_time, l.end_time, COALESCE(l.title, c.title) AS course_title, t.name AS teacher_name
     FROM lesson_students ls
     JOIN lesson_checkins ck ON ck.lesson_id=ls.lesson_id AND ck.type IN ('normal','makeup')
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     WHERE ls.member_id=? ORDER BY ck.slot_date DESC`,
    [req.params.id]
  );
  res.json(rows);
});
api.get('/api/members/:id/messages', authenticate, async (req, res) => {
  if (!canAccessMember(req, req.params.id)) return denyMember(res);
  const rows = await q('SELECT * FROM messages WHERE member_id=? ORDER BY created_at DESC', [req.params.id]);
  res.json(rows);
});
api.post('/api/messages/:id/read', authenticate, async (req, res) => {
  const [msg] = await q('SELECT member_id FROM messages WHERE id=?', [req.params.id]);
  if (!msg) return res.status(404).json({ error: 'not found' });
  if (!canAccessMember(req, msg.member_id)) return denyMember(res);
  await q('UPDATE messages SET is_read=1 WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// 遗留预约接口（availability / bookings）：两端已改用 /api/app/bookings（写 lesson_students）。
// P0 修复：必须登录，且只能以本人身份下单/取消（管理员可代操作），杜绝任意身份读写。
api.post('/api/bookings', authenticate, async (req, res) => {
  const { courseId, teacherId, slotDate, startTime, endTime } = req.body;
  const memberId = req.user.role === 'admin' ? Number(req.body.memberId) : req.user.memberId;
  if (!memberId || !slotDate || !startTime) return res.status(400).json({ error: '缺少必要参数' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [slot] = await conn.query(
      'SELECT id,status FROM availability WHERE teacher_id<=>(?) AND slot_date=? AND start_time=? FOR UPDATE',
      [teacherId || null, slotDate, startTime]
    );
    if (!slot.length || slot[0].status !== 1)
      return res.status(409).json({ error: '该时段不可预约或已被占用' });
    await conn.query('UPDATE availability SET status=0 WHERE id=?', [slot[0].id]);
    const [r] = await conn.query(
      `INSERT INTO bookings (member_id, course_id, teacher_id, slot_date, start_time, end_time, status, remark)
       VALUES (?,?,?,?,?,?,2,?)`,
      [memberId, courseId || null, teacherId || null, slotDate, startTime, endTime || null, req.body.remark || null]
    );
    await conn.query(
      `INSERT INTO messages (member_id, type, title, content, related_id) VALUES (?, 'booking_success', '预约成功', ?, ?)`,
      [memberId, `您预约的课程已确认（${slotDate} ${startTime}），请准时到课。`, r.insertId]
    );
    await conn.commit();
    res.json({ ok: true, bookingId: r.insertId });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});
api.post('/api/bookings/:id/cancel', authenticate, async (req, res) => {
  const id = req.params.id;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [b] = await conn.query('SELECT * FROM bookings WHERE id=? FOR UPDATE', [id]);
    if (!b.length) { await conn.rollback(); return res.status(404).json({ error: 'not found' }); }
    if (!canAccessMember(req, b[0].member_id)) {
      await conn.rollback();
      return denyMember(res);
    }
    await conn.query('UPDATE bookings SET status=3 WHERE id=?', [id]);
    await conn.query(
      'UPDATE availability SET status=1 WHERE teacher_id<=>(?) AND slot_date=? AND start_time=?',
      [b[0].teacher_id, b[0].slot_date, b[0].start_time]
    );
    await conn.query(
      `INSERT INTO messages (member_id, type, title, content, related_id) VALUES (?, 'booking_cancel', '预约已取消', ?, ?)`,
      [b[0].member_id, `您 ${b[0].slot_date} ${b[0].start_time} 的预约已取消。`, id]
    );
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// ================= 鉴权 =================
api.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body || {};
  const [u] = await q('SELECT id,username,role,teacher_id,password,status FROM admin_users WHERE username=?', [username || '']);
  if (!u || !verifyPassword(password, u.password)) return res.status(401).json({ error: '用户名或密码错误' });
  if (Number(u.status) === 0) return res.status(403).json({ error: '账号已停用，请联系管理员' });
  // 学生账号属于小程序端，不允许登录商家管理后台
  if (u.role === 'student') return res.status(403).json({ error: '该账号为学员账号，请在小程序端登录' });
  // 旧明文密码在首次成功登录后自动升级为哈希，全程无需数据迁移
  const upgraded = upgradePassword(password, u.password);
  if (upgraded) await q('UPDATE admin_users SET password=? WHERE id=?', [upgraded, u.id]);
  const token = signToken({
    uid: u.id, username: u.username, role: u.role, teacherId: u.teacher_id || null,
    pwdFp: passwordFingerprint(upgraded || u.password),
  });
  res.json({ ok: true, token, role: u.role, username: u.username, teacherId: u.teacher_id || null });
});

api.get('/api/me', authenticate, (req, res) => res.json(req.user));

// ================= 课程 =================
// 管理员：全部课程
api.get('/api/admin/courses', authenticate, requireRole('admin'), async (req, res) => {
  const rows = await q(
    `SELECT c.*, t.name AS teacher_name
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id
     ORDER BY c.sort`
  );
  res.json(rows);
});
// 课程照片：base64 data URL 的 JSON 数组，不限制张数（体积总量仍受请求体 8mb 上限约束）。
// 与教师照片同口径：只接受 data:image/ 开头的字符串，单张截断 4MB 防止异常数据塞爆库。
function coursePhotosOf(v) {
  if (v === undefined || v === null || v === '') return '[]';
  let arr = v;
  if (typeof v === 'string') {
    try { arr = JSON.parse(v); } catch { return null; }
  }
  if (!Array.isArray(arr)) return null;
  const clean = arr
    .filter((x) => typeof x === 'string' && x)
    .map((x) => String(x).slice(0, 4 * 1024 * 1024));
  if (clean.some((x) => x.indexOf('data:image/') !== 0)) return null;
  return JSON.stringify(clean);
}
// 读出时把库里的 JSON 数组字符串统一转成数组，兼容历史单张 data URL。
function parseCoursePhotos(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => !!x) : [raw];
  } catch { return [raw]; }
}

// 边界校验：总课次数必须是非负整数，防止负数污染课次台账
function validLessonCount(v, label = '总课次数') {
  const n = Number(v);
  if (v === '' || v == null) return { ok: true, value: 0 };
  if (!Number.isInteger(n) || n < 0) return { ok: false, error: `${label}必须为非负整数` };
  return { ok: true, value: n };
}
// 课程总时长由「单次时长 × 默认总课次数」自动算出，不接受前端手填
function courseHoursOf(durationMin, lessons) {
  const mins = Number(durationMin) > 0 ? Number(durationMin) : 60;
  return Math.round(mins * (Number(lessons) || 0) / 60 * 100) / 100;
}
function courseDurationOf(v) {
  return Number(v) > 0 ? Number(v) : 60;
}

// 管理员：新建
api.post('/api/admin/courses', authenticate, requireRole('admin'), async (req, res) => {
  const { title, category, description, cover_image, photos, price, duration_min, total_lessons, teacher_id, status, sort } = req.body;
  const lc = validLessonCount(total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const photoJson = coursePhotosOf(photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  const duration = courseDurationOf(duration_min);
  const r = await q(
    `INSERT INTO courses (title,category,description,cover_image,photos,price,duration_min,total_lessons,hours,teacher_id,status,sort)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [title, category, description, cover_image, photoJson, price || 0, duration,
     lc.value, courseHoursOf(duration, lc.value), teacher_id || null, status ?? 1, sort || 0]
  );
  res.json({ ok: true, id: r.insertId });
});
// 管理员：更新
api.put('/api/admin/courses/:id', authenticate, requireRole('admin'), async (req, res) => {
  const b = req.body;
  const lc = validLessonCount(b.total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const duration = courseDurationOf(b.duration_min);
  const photoJson = coursePhotosOf(b.photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  await q(
    `UPDATE courses SET title=?,category=?,description=?,cover_image=?,photos=?,price=?,duration_min=?,total_lessons=?,hours=?,teacher_id=?,status=?,sort=? WHERE id=?`,
    [b.title, b.category, b.description, b.cover_image, photoJson, b.price, duration,
     lc.value, courseHoursOf(duration, lc.value), b.teacher_id, b.status, b.sort, req.params.id]
  );
  res.json({ ok: true });
});
// 管理员：删除
api.delete('/api/admin/courses/:id', authenticate, requireRole('admin'), async (req, res) => {
  await q('DELETE FROM courses WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});
// 管理员：审核待审课程（教师提交的申请）
api.put('/api/admin/courses/:id/review', authenticate, requireRole('admin'), async (req, res) => {
  const { action } = req.body || {}; // 'approve' | 'reject'
  // 边界修复：非法 action 不得被当成 reject
  if (action !== 'approve' && action !== 'reject')
    return res.status(400).json({ error: '无效的审核操作' });
  const status = action === 'approve' ? 1 : 0;
  await q('UPDATE courses SET status=? WHERE id=?', [status, req.params.id]);
  res.json({ ok: true });
});

// 教师：仅看自己的课程
api.get('/api/teacher/courses', authenticate, requireRole('teacher'), async (req, res) => {
  const rows = await q('SELECT * FROM courses WHERE teacher_id=? ORDER BY sort', [req.user.teacherId]);
  res.json(rows);
});
// 教师：提交新课申请（status=2 待审核）
api.post('/api/teacher/courses', authenticate, requireRole('teacher'), async (req, res) => {
  const { title, category, description, cover_image, photos, price, duration_min, total_lessons, sort } = req.body;
  const lc = validLessonCount(total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const photoJson = coursePhotosOf(photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  const duration = courseDurationOf(duration_min);
  const r = await q(
    `INSERT INTO courses (title,category,description,cover_image,photos,price,duration_min,total_lessons,hours,teacher_id,status,sort)
     VALUES (?,?,?,?,?,?,?,?,?,?,2,?)`,
    [title, category, description, cover_image, photoJson, price || 0, duration,
     lc.value, courseHoursOf(duration, lc.value), req.user.teacherId, sort || 0]
  );
  res.json({ ok: true, id: r.insertId });
});
// 教师：修改本人课程的全部基本信息；status / sort / teacher_id / price 属管理字段，不在此接口写入。
// 网站与小程序共用此接口；课程归属按 token 身份强校验，教师不能删除课程（无对应删除路由）。
api.put('/api/teacher/courses/:id', authenticate, requireRole('teacher'), async (req, res) => {
  const [course] = await q('SELECT teacher_id FROM courses WHERE id=?', [req.params.id]);
  if (!course) return res.status(404).json({ error: '课程不存在' });
  if (Number(course.teacher_id) !== Number(req.user.teacherId))
    return res.status(403).json({ error: '只能修改本人名下课程' });
  const b = req.body || {};
  const title = String(b.title ?? '').trim();
  if (!title) return res.status(400).json({ error: '课程名称不能为空' });
  const lc = validLessonCount(b.total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const duration = courseDurationOf(b.duration_min);
  const photoJson = coursePhotosOf(b.photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  // 缺省值显式转空串，避免字段未提交时被写成 NULL（两端表单都会全量提交）
  await q(
    `UPDATE courses SET title=?,category=?,description=?,cover_image=?,photos=?,duration_min=?,total_lessons=?,hours=? WHERE id=?`,
    [title, String(b.category ?? ''), String(b.description ?? ''), String(b.cover_image ?? ''), photoJson, duration,
     lc.value, courseHoursOf(duration, lc.value), req.params.id]
  );
  res.json({ ok: true });
});

// 课程明细：在读学员 + 已上课次（管理员 & 本人教师可看）；课次分布统一在上课记录页
async function courseDetail(courseId, user) {
  const [course] = await q(
    `SELECT c.*, t.name AS teacher_name FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id WHERE c.id=?`,
    [courseId]
  );
  if (!course) return null;
  if (user.role === 'teacher' && course.teacher_id !== user.teacherId) return { forbidden: true };
  // 在读学员以「报名通过」为准，对外口径统一为课次数；hours 仅保留给教师总体时长统计。
  const students = await q(
    `SELECT m.id, m.name, m.phone, e.id AS enrollment_id,
            COALESCE(sh.total_lessons, c.total_lessons, 0) AS total_lessons,
            COALESCE(sh.used_lessons, 0) AS used_lessons,
            GREATEST(COALESCE(sh.total_lessons, c.total_lessons, 0)-COALESCE(sh.used_lessons, 0), 0) AS remaining_lessons,
            COALESCE(sh.total_hours, c.hours, 0) AS total_hours,
            COALESCE(sh.used_hours, 0) AS used_hours,
            (SELECT COUNT(*) FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
             WHERE ls.member_id=m.id AND l.course_id=e.course_id) AS bookings
     FROM enrollments e
     JOIN members m ON m.id=e.member_id
     JOIN courses c ON c.id=e.course_id
     LEFT JOIN student_course_hours sh ON sh.member_id=m.id AND sh.course_id=e.course_id
     WHERE e.course_id=? AND e.status=1
     ORDER BY m.name, m.phone`,
    [courseId]
  );
  // 课次分布已统一到「上课记录」页：由 records 接口按同一筛选条件生成
  return { course, students };
}
api.get('/api/admin/courses/:id/detail', authenticate, requireRole('admin'), async (req, res) => {
  const d = await courseDetail(req.params.id, req.user);
  if (!d) return res.status(404).json({ error: 'not found' });
  if (d.forbidden) return res.status(403).json({ error: '无权限' });
  res.json(d);
});
api.get('/api/teacher/courses/:id/detail', authenticate, requireRole('teacher'), async (req, res) => {
  const d = await courseDetail(req.params.id, req.user);
  if (!d) return res.status(404).json({ error: 'not found' });
  if (d.forbidden) return res.status(403).json({ error: '无权限' });
  res.json(d);
});

// ================= 学生（会员） =================
// 对外口径统一为课次数；小时仅用于教师总体时长统计。
const MEMBER_LESSON_COUNTS = `
  (SELECT COUNT(*) FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id WHERE ls.member_id=m.id AND ls.status IN (1,2)) AS booking_count,
  (SELECT COUNT(*) FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
   JOIN lesson_checkins ck ON ck.lesson_id=l.id
   WHERE ls.member_id=m.id AND ck.type IN ('normal','makeup')) AS record_count,
  COALESCE((SELECT SUM(used_lessons) FROM student_course_hours h WHERE h.member_id=m.id),0) AS done_lessons,
  COALESCE((SELECT SUM(GREATEST(total_lessons-used_lessons,0)) FROM student_course_hours h WHERE h.member_id=m.id),0) AS upcoming_lessons,
  COALESCE((SELECT SUM(total_lessons) FROM student_course_hours h WHERE h.member_id=m.id),0) AS total_lessons,
  COALESCE((SELECT SUM(used_hours) FROM student_course_hours h WHERE h.member_id=m.id),0) AS done_hours,
  COALESCE((SELECT SUM(GREATEST(total_hours-used_hours,0)) FROM student_course_hours h WHERE h.member_id=m.id),0) AS upcoming_hours,
  COALESCE((SELECT SUM(total_hours) FROM student_course_hours h WHERE h.member_id=m.id),0) AS hours_total`;

// 管理员：全部学生（不含 balance）
api.get('/api/admin/members', authenticate, requireRole('admin'), async (req, res) => {
  const rows = await q(
    `SELECT m.id, m.name, m.gender, m.age, m.phone, m.avatar, m.remark, m.source, m.status, m.created_at,
            (SELECT au.username FROM admin_users au WHERE au.member_id=m.id AND au.role='student' LIMIT 1) AS username,
            (SELECT au.is_initial FROM admin_users au WHERE au.member_id=m.id AND au.role='student' LIMIT 1) AS is_initial,
            (SELECT au.initial_password FROM admin_users au WHERE au.member_id=m.id AND au.role='student' LIMIT 1) AS initial_password,
            ${MEMBER_LESSON_COUNTS}
     FROM members m ORDER BY m.created_at DESC`
  );
  res.json(rows);
});

// 教师：报名通过（本教师课程）或已进入课次名单的学员都要可见。
// 修复：此前仅查 lesson_students，导致「学生报名后从未排课/预约」时教师看不到该学生。
api.get('/api/teacher/students', authenticate, requireRole('teacher'), async (req, res) => {
  const rows = await q(
    `SELECT m.id, m.name, m.phone, m.avatar, m.remark, m.source, m.status, m.created_at
     FROM members m
     WHERE m.status=1 AND (
       EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
               WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
       OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
               WHERE ls.member_id=m.id AND l.teacher_id=?)
     )
     ORDER BY m.created_at DESC`,
    [req.user.teacherId, req.user.teacherId]
  );
  const ids = rows.map((m) => m.id);
  let lessonMap = new Map(), hourMap = new Map();
  if (ids.length) {
    const [lessonRows, hourRows] = await Promise.all([
      q(
        `SELECT ls.member_id,
                COUNT(*) AS booking_count,
                SUM(CASE WHEN ck.id IS NOT NULL AND ck.type IN ('normal','makeup') THEN 1 ELSE 0 END) AS record_count
         FROM lesson_students ls
         JOIN lessons l ON l.id=ls.lesson_id
         LEFT JOIN lesson_checkins ck ON ck.lesson_id=l.id
         WHERE ls.member_id IN (?) AND l.teacher_id=? GROUP BY ls.member_id`,
        [ids, req.user.teacherId]
      ),
      q(
        `SELECT h.member_id,
                COALESCE(SUM(h.used_lessons),0) used_lessons, COALESCE(SUM(h.total_lessons),0) total_lessons,
                COALESCE(SUM(h.used_hours),0) used_hours, COALESCE(SUM(h.total_hours),0) total_hours
         FROM student_course_hours h JOIN courses c ON c.id=h.course_id
         WHERE h.member_id IN (?) AND c.teacher_id=? GROUP BY h.member_id`,
        [ids, req.user.teacherId]
      ),
    ]);
    lessonMap = new Map(lessonRows.map((b) => [Number(b.member_id), b]));
    hourMap = new Map(hourRows.map((h) => [Number(h.member_id), h]));
  }
  for (const m of rows) {
    const lr = lessonMap.get(Number(m.id));
    const hr = hourMap.get(Number(m.id));
    m.booking_count = Number(lr ? lr.booking_count : 0);
    m.record_count = Number(lr ? lr.record_count : 0);
    m.done_lessons = Number(hr ? hr.used_lessons : 0);
    m.total_lessons = Number(hr ? hr.total_lessons : 0);
    m.upcoming_lessons = Math.max(m.total_lessons - m.done_lessons, 0);
    m.done_hours = Number(hr ? hr.used_hours : 0);
    m.hours_total = Number(hr ? hr.total_hours : 0);
    m.upcoming_hours = Math.max(m.hours_total - m.done_hours, 0);
  }
  res.json(rows);
});

// 学生明细：课程列表 + 排课次数 + 上课/缺勤统计 + 按日分布
// 统一数据源：lessons + lesson_students + lesson_checkins（与打卡、上课记录、课时台账一致）。
async function studentDetail(memberId, user) {
  let scopeSql = '', scopeP = [];
  if (user.role === 'teacher') {
    scopeSql = 'AND l.teacher_id=?';
    scopeP = [user.teacherId];
  }
  const attended = `ck.id IS NOT NULL AND ck.type IN ('normal','makeup')`;
  const courses = await q(
    `SELECT c.id, c.title, c.category,
            COUNT(DISTINCT l.id) AS bookings,
            COUNT(DISTINCT CASE WHEN ${attended} THEN l.id END) AS completed,
            COALESCE(SUM(CASE WHEN ${attended}
              THEN TIME_TO_SEC(TIMEDIFF(l.end_time,l.start_time))/3600 ELSE 0 END),0) AS completed_hours
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     JOIN courses c ON c.id=l.course_id
     LEFT JOIN lesson_checkins ck ON ck.lesson_id=l.id
     WHERE ls.member_id=? ${scopeSql}
     GROUP BY c.id, c.title, c.category
     ORDER BY completed DESC, bookings DESC`,
    [memberId, ...scopeP]
  );
  const [agg] = await q(
    `SELECT COUNT(DISTINCT l.id) AS booking_count,
            COUNT(DISTINCT CASE WHEN ${attended} THEN l.id END) AS record_count,
            COALESCE(SUM(CASE WHEN ${attended}
              THEN TIME_TO_SEC(TIMEDIFF(l.end_time,l.start_time))/3600 ELSE 0 END),0) AS completed_hours,
            COUNT(DISTINCT CASE WHEN ck.id IS NULL AND l.slot_date < CURDATE()
              AND l.lesson_status='normal' THEN l.id END) AS absent
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN lesson_checkins ck ON ck.lesson_id=l.id
     WHERE ls.member_id=? ${scopeSql}`,
    [memberId, ...scopeP]
  );
  // 课次分布已统一到「上课记录」页：由 records 接口按同一筛选条件生成
  return { courses, agg: agg || {} };
}
api.get('/api/admin/members/:id/detail', authenticate, requireRole('admin'), async (req, res) => {
  res.json(await studentDetail(req.params.id, req.user));
});
api.get('/api/teacher/students/:id/detail', authenticate, requireRole('teacher'), async (req, res) => {
  // 校验该学生确属该教师
  const [chk] = await q(
    `SELECT 1 FROM members m WHERE m.id=? AND (
       EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
               WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
       OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
               WHERE ls.member_id=m.id AND l.teacher_id=?)
     ) LIMIT 1`,
    [req.params.id, req.user.teacherId, req.user.teacherId]
  );
  if (!chk) return res.status(403).json({ error: '无权限' });
  res.json(await studentDetail(req.params.id, req.user));
});

// ---- 管理员：学员账号管理（封禁 / 删除 / 重置密码 / 开通账号） ----
api.put('/api/admin/members/:id/status', authenticate, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const status = Number(req.body?.status);
  if (![0, 1].includes(status)) return res.status(400).json({ error: '状态只能为 1正常 或 0封禁' });
  const [m] = await q('SELECT id FROM members WHERE id=? AND status<>2', [id]);
  if (!m) return res.status(404).json({ error: '学员不存在或已删除' });
  await q('UPDATE members SET status=? WHERE id=?', [status, id]);
  res.json({ ok: true, status });
});

api.put('/api/admin/members/:id/password', authenticate, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const [m] = await q('SELECT id,name,phone FROM members WHERE id=? AND status<>2', [id]);
  if (!m) return res.status(404).json({ error: '学员不存在或已删除' });
  const password = INITIAL_PASSWORD;
  const passwordHash = hashPassword(password);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [acc] = await conn.query(
      "SELECT id, username FROM admin_users WHERE member_id=? AND role='student' LIMIT 1", [id]
    );
    if (acc.length) {
      await conn.query(
        'UPDATE admin_users SET password=?, is_initial=1, initial_password=? WHERE id=?',
        [passwordHash, password, acc[0].id]
      );
    } else {
      // 没有账号则按手机号生成账号并开通，管理员可直接在页面看到初始密码
      const username = String(m.phone || `stu${id}`).trim();
      const [dup] = await conn.query('SELECT id FROM admin_users WHERE username=?', [username]);
      if (dup.length) { await conn.rollback(); return res.status(409).json({ error: '账号名已存在，请先修改学员手机号' }); }
      await conn.query(
        "INSERT INTO admin_users (username,password,role,member_id,is_initial,initial_password) VALUES (?,?,'student',?,1,?)",
        [username, passwordHash, id, password]
      );
    }
    await conn.commit();
    res.json({ ok: true, username: acc.length ? acc[0].username : String(m.phone || `stu${id}`), initialPassword: password });
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
});

// 删除学员：软删除（保留历史课次/打卡关系），同时停用登录账号
api.delete('/api/admin/members/:id', authenticate, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const [m] = await q('SELECT id FROM members WHERE id=? AND status<>2', [id]);
  if (!m) return res.status(404).json({ error: '学员不存在或已删除' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('UPDATE members SET status=2, openid=NULL WHERE id=?', [id]);
    await conn.query("UPDATE admin_users SET password=CONCAT('!',password) WHERE member_id=? AND role='student'", [id]);
    // 删除后不再占用未来课次
    await conn.query(
      `DELETE ls FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE ls.member_id=? AND l.slot_date>=CURDATE()`, [id]
    );
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
});

// ================= 上课记录 =================
// 统一数据源：打卡成功即「已上课」。一节课可能有多个学员，按学员拆成多条记录。
function recordsQuery(user, filters = {}) {
  let sql = `SELECT CONCAT(ck.id, '-', ls.member_id) AS record_key,
     ck.id AS checkin_id, l.slot_date AS class_date, l.start_time, l.end_time,
     ls.member_id, m.name AS member_name, l.course_id, c.title AS course_title,
     l.teacher_id, t.name AS teacher_name, 1 AS status,
     CASE WHEN ck.type IN ('student_cancel','teacher_cancel') THEN ck.type
          WHEN DATE(ck.checked_at) <> l.slot_date THEN 'makeup' ELSE 'normal' END AS checkin_type,
     ck.checked_at, ck.note, l.semester_id, l.lesson_status
     FROM lesson_checkins ck
     JOIN lessons l ON l.id=ck.lesson_id
     JOIN lesson_students ls ON ls.lesson_id=l.id
     LEFT JOIN members m ON m.id=ls.member_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     WHERE 1=1`;
  const p = [];
  if (user.role === 'teacher') { sql += ' AND l.teacher_id=?'; p.push(user.teacherId); }
  if (filters.courseId) { sql += ' AND l.course_id=?'; p.push(filters.courseId); }
  if (filters.memberId) { sql += ' AND ls.member_id=?'; p.push(filters.memberId); }
  if (filters.teacherId && user.role === 'admin') { sql += ' AND l.teacher_id=?'; p.push(filters.teacherId); }
  sql += ' ORDER BY l.slot_date DESC, l.start_time DESC, ck.id DESC';
  return { sql, p };
}
api.get('/api/admin/records', authenticate, requireRole('admin'), async (req, res) => {
  const { sql, p } = recordsQuery(req.user, req.query);
  res.json(await q(sql, p));
});
api.get('/api/teacher/records', authenticate, requireRole('teacher'), async (req, res) => {
  const { sql, p } = recordsQuery(req.user, req.query);
  res.json(await q(sql, p));
});

// ================= 排课 =================
// 网格数据：availability（可编辑块）+ bookings（已排课块）
api.get('/api/admin/schedule', authenticate, async (req, res) => {
  const { from, to, teacherId } = req.query;
  // 注意：JOIN 了 courses 之后 teacher_id / slot_date 在多张表里都有，WHERE 必须带表别名
  let cond = '1=1', p = [];
  if (from) { cond += ' AND a.slot_date >= ?'; p.push(from); }
  if (to) { cond += ' AND a.slot_date <= ?'; p.push(to); }
  if (req.user.role === 'teacher') { cond += ' AND a.teacher_id=?'; p.push(req.user.teacherId); }
  else if (teacherId) { cond += ' AND a.teacher_id=?'; p.push(teacherId); }

  const avail = await q(
    `SELECT 'avail' AS kind, a.id, a.slot_date, a.start_time, a.end_time, a.teacher_id,
            t.name AS teacher_name, c.title AS course_title, NULL AS member_name, a.status,
            a.classroom_id, cr.name AS classroom_name, a.course_id
     FROM availability a LEFT JOIN teachers t ON a.teacher_id=t.id
     LEFT JOIN classrooms cr ON a.classroom_id=cr.id
     LEFT JOIN courses c ON a.course_id=c.id
     WHERE ${cond}`,
    p
  );
  const book = await q(
    `SELECT 'book' AS kind, b.id, b.slot_date, b.start_time, b.end_time, b.teacher_id,
            t.name AS teacher_name, c.title AS course_title, m.name AS member_name, b.status,
            b.classroom_id, cr.name AS classroom_name, b.course_id
     FROM bookings b LEFT JOIN teachers t ON b.teacher_id=t.id
     LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN members m ON b.member_id=m.id
     LEFT JOIN classrooms cr ON b.classroom_id=cr.id
     WHERE b.status!=3 AND ${cond.replace(/a\./g, 'b.')}`,
    p
  );
  res.json([...avail, ...book]);
});

// 教师只能操作属于自己的 availability 块；管理员不受限
async function canModifySlot(req, id) {
  if (req.user.role === 'admin') return true;
  const rows = await q('SELECT teacher_id FROM availability WHERE id=?', [id]);
  return rows.length > 0 && rows[0].teacher_id != null
    && String(rows[0].teacher_id) === String(req.user.teacherId);
}

// 覆盖处理：拖动/新建后的时段若与已有块重叠，保存时把被覆盖的块删掉（视为需要重排）
// 规则：同一教师，或同一教室（填了教室时）算冲突；已被学员预约的块跳过不删，返回 skipped
async function removeOverlappedSlots({ excludeId = 0, teacherId, classroomId, date, start, end, isAdmin, actorTeacherId }) {
  if (!date || !start || !end) return { deleted: 0, skipped: 0 };
  const params = [date, excludeId, end, start, teacherId ?? null];
  let sql = `SELECT a.id,
                    EXISTS(SELECT 1 FROM bookings b
                           WHERE b.teacher_id=a.teacher_id AND b.slot_date=a.slot_date
                             AND b.start_time=a.start_time AND b.status IN (1,2)) AS booked
             FROM availability a
             WHERE a.slot_date=? AND a.id<>? AND a.start_time<? AND a.end_time>?
               AND (a.teacher_id <=> ?`;
  if (classroomId) { sql += ' OR a.classroom_id = ?'; params.push(classroomId); }
  sql += ')';
  // 教师只能覆盖自己名下的块，管理员可覆盖全部
  if (!isAdmin) { sql += ' AND a.teacher_id = ?'; params.push(actorTeacherId); }
  const rows = await q(sql, params);
  const delIds = rows.filter((r) => !Number(r.booked)).map((r) => r.id);
  const skipped = rows.length - delIds.length;
  if (delIds.length) await q('DELETE FROM availability WHERE id IN (?)', [delIds]);
  return { deleted: delIds.length, skipped };
}

// ============ 遗留：旧网格排课接口（availability / bookings）============
// 网页端课表页与小程序端课表均已改用统一数据源 lessons + lesson_students，
// 以下 /api/admin/schedule 系列仅为兼容历史调用保留，两端业务不再写入这两张表。
// 新增单个可约时段（教师强制排给自己）
api.post('/api/admin/schedule', authenticate, teacherWriteOnly, async (req, res) => {
  const { slot_date, start_time, end_time, classroom_id, course_id, overwrite } = req.body;
  const tid = req.user.role === 'admin' ? (req.body.teacher_id || null) : req.user.teacherId;
  if (!slot_date || !start_time || !end_time || !tid) return res.status(400).json({ error: '缺少日期/时间/教师' });
  if (String(start_time) >= String(end_time)) return res.status(400).json({ error: '结束时间需晚于开始时间' });

  let ov = { deleted: 0, skipped: 0 };
  if (overwrite) {
    ov = await removeOverlappedSlots({
      excludeId: 0, teacherId: tid, classroomId: classroom_id || null,
      date: slot_date, start: start_time, end: end_time,
      isAdmin: req.user.role === 'admin', actorTeacherId: req.user.teacherId,
    });
  }

  await q(
    `INSERT INTO availability (teacher_id, slot_date, start_time, end_time, status, classroom_id, course_id)
     VALUES (?,?,?,?,1,?,?)
     ON DUPLICATE KEY UPDATE status=1, end_time=VALUES(end_time),
       classroom_id=VALUES(classroom_id), course_id=VALUES(course_id)`,
    [tid, slot_date, start_time, end_time, classroom_id || null, course_id || null]
  );
  const [row] = await q('SELECT id FROM availability WHERE teacher_id=? AND slot_date=? AND start_time=?', [tid, slot_date, start_time]);
  res.json({ ok: true, id: row ? row.id : null, ...ov });
});

// 更新 availability 块（管理员可改教师；教师仅可改自己的时间，不能改归属）
api.put('/api/admin/schedule/:id', authenticate, teacherWriteOnly, async (req, res) => {
  if (!(await canModifySlot(req, req.params.id))) return res.status(403).json({ error: '只能修改自己的排课' });
  const { start_time, end_time, teacher_id, classroom_id, course_id, overwrite } = req.body;
  const sets = [];
  const p = [];
  if (start_time) { sets.push('start_time=?'); p.push(start_time); }
  if (end_time) { sets.push('end_time=?'); p.push(end_time); }
  if (classroom_id !== undefined) { sets.push('classroom_id=?'); p.push(classroom_id || null); }
  if (course_id !== undefined) { sets.push('course_id=?'); p.push(course_id || null); }
  if (teacher_id !== undefined && req.user.role === 'admin') { sets.push('teacher_id=?'); p.push(teacher_id); }
  if (!sets.length) return res.json({ ok: true });

  const [cur] = await q('SELECT teacher_id, slot_date, start_time, end_time, classroom_id FROM availability WHERE id=?', [req.params.id]);
  if (!cur) return res.status(404).json({ error: '时段不存在' });
  const nextTeacher = (teacher_id !== undefined && req.user.role === 'admin') ? teacher_id : cur.teacher_id;
  const nextClassroom = classroom_id !== undefined ? (classroom_id || null) : cur.classroom_id;

  // 覆盖：先删掉被这次调整盖住的其他块，避免唯一键冲突，也符合「被覆盖即视为需重排」
  let ov = { deleted: 0, skipped: 0 };
  if (overwrite) {
    ov = await removeOverlappedSlots({
      excludeId: Number(req.params.id), teacherId: nextTeacher, classroomId: nextClassroom,
      date: cur.slot_date, start: start_time || cur.start_time, end: end_time || cur.end_time,
      isAdmin: req.user.role === 'admin', actorTeacherId: req.user.teacherId,
    });
  }

  p.push(req.params.id);
  await q(`UPDATE availability SET ${sets.join(',')} WHERE id=?`, p);
  res.json({ ok: true, ...ov });
});

// 删除排课块（availability 直接删除；booking 仅管理员可取消）
api.delete('/api/admin/schedule/:id', authenticate, teacherWriteOnly, async (req, res) => {
  const { id } = req.params;
  const { kind } = req.query;
  if (kind === 'book') {
    if (req.user.role !== 'admin') return res.status(403).json({ error: '无权取消预约' });
    await q('UPDATE bookings SET status=3 WHERE id=?', [id]);
    return res.json({ ok: true });
  }
  if (!(await canModifySlot(req, id))) return res.status(403).json({ error: '只能删除自己的排课' });
  await q('DELETE FROM availability WHERE id=?', [id]);
  res.json({ ok: true });
});

// ================= 教室 / 琴房 =================
api.get('/api/admin/classrooms', authenticate, async (req, res) => {
  res.json(await q('SELECT id,name,capacity,status,sort FROM classrooms ORDER BY sort,id'));
});
api.post('/api/admin/classrooms', authenticate, requireRole('admin'), async (req, res) => {
  const { name, capacity = 1, status = 1, sort = 0 } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: '教室名称不能为空' });
  try {
    const r = await q('INSERT INTO classrooms (name,capacity,status,sort) VALUES (?,?,?,?)',
      [String(name).trim(), Number(capacity) || 1, Number(status) ? 1 : 0, Number(sort) || 0]);
    res.json({ ok: true, id: r.insertId });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: '教室名称已存在' });
    throw e;
  }
});
api.put('/api/admin/classrooms/:id', authenticate, requireRole('admin'), async (req, res) => {
  const { name, capacity, status, sort } = req.body || {};
  const sets = [], p = [];
  if (name !== undefined) { sets.push('name=?'); p.push(String(name).trim()); }
  if (capacity !== undefined) { sets.push('capacity=?'); p.push(Number(capacity) || 1); }
  if (status !== undefined) { sets.push('status=?'); p.push(Number(status) ? 1 : 0); }
  if (sort !== undefined) { sets.push('sort=?'); p.push(Number(sort) || 0); }
  if (!sets.length) return res.json({ ok: true });
  p.push(req.params.id);
  try {
    await q(`UPDATE classrooms SET ${sets.join(',')} WHERE id=?`, p);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: '教室名称已存在' });
    throw e;
  }
});
// 删除教室：先解除排课引用，避免历史课表丢失教室信息时报外键错
api.delete('/api/admin/classrooms/:id', authenticate, requireRole('admin'), async (req, res) => {
  await q('UPDATE availability SET classroom_id=NULL WHERE classroom_id=?', [req.params.id]);
  await q('UPDATE bookings SET classroom_id=NULL WHERE classroom_id=?', [req.params.id]);
  await q('DELETE FROM classrooms WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// 快捷排课（管理员任意教师；教师强制排给自己）
api.post('/api/admin/quick-schedule', authenticate, teacherWriteOnly, async (req, res) => {
  const { startDate, endDate, startHour = 10, endHour = 21, weekdaysOnly = false } = req.body;
  const teacherId = req.user.role === 'admin' ? req.body.teacherId : req.user.teacherId;
  if (!teacherId || !startDate || !endDate) return res.status(400).json({ error: '缺少 teacherId/startDate/endDate' });
  const slots = [];
  const fmtLocal = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  let d = new Date(startDate + 'T00:00:00');
  const end = new Date(endDate + 'T00:00:00');
  while (d <= end) {
    const dow = d.getDay();
    if (!(weekdaysOnly && (dow === 0 || dow === 6))) {
      for (let h = startHour; h < endHour; h++) {
        // 用本地日期，避免 toISOString() 在 GMT+8 下把日期减一天
        slots.push([teacherId, fmtLocal(d), `${String(h).padStart(2,'0')}:00:00`, `${String(h+1).padStart(2,'0')}:00:00`, 1]);
      }
    }
    d.setDate(d.getDate() + 1);
  }
  if (slots.length) {
    await q(
      `INSERT INTO availability (teacher_id, slot_date, start_time, end_time, status) VALUES ?
       ON DUPLICATE KEY UPDATE status=VALUES(status)`,
      [slots]
    );
  }
  res.json({ ok: true, generated: slots.length });
});

// 课表导出 CSV（教师只能导出自己）
api.get('/api/admin/schedule/export', authenticate, async (req, res) => {
  const { from, to } = req.query;
  let teacherId = req.query.teacherId;
  if (req.user.role === 'teacher') teacherId = req.user.teacherId; // 强制自身
  let sql = `SELECT a.slot_date, a.start_time, a.end_time, t.name AS teacher_name,
                    b.member_id, m.name AS member_name, c.title AS course_title, a.status
             FROM availability a
             LEFT JOIN teachers t ON a.teacher_id=t.id
             LEFT JOIN bookings b ON b.slot_date=a.slot_date AND b.start_time=a.start_time AND b.teacher_id=a.teacher_id AND b.status!=3
             LEFT JOIN members m ON b.member_id=m.id
             LEFT JOIN courses c ON b.course_id=c.id
             WHERE 1=1`;
  const p = [];
  if (from) { sql += ' AND a.slot_date >= ?'; p.push(from); }
  if (to) { sql += ' AND a.slot_date <= ?'; p.push(to); }
  if (teacherId) { sql += ' AND a.teacher_id = ?'; p.push(teacherId); }
  sql += ' ORDER BY a.slot_date, a.start_time';
  const rows = await q(sql, p);
  const header = ['日期', '开始', '结束', '教师', '学员', '课程', '状态'];
  const statusMap = { 1: '可约', 0: '已约' };
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([
      r.slot_date, r.start_time, r.end_time, r.teacher_name || '',
      r.member_name || '', r.course_title || '', statusMap[r.status] || r.status
    ].join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="schedule.csv"');
  res.send('﻿' + lines.join('\n'));
});

// ================= 概览统计 + 图表聚合 =================
// 统一走 lessons + lesson_students + lesson_checkins（遗留 availability/bookings/class_records 已不再写入）
api.get('/api/admin/stats', authenticate, requireRole('admin'), async (req, res) => {
  const [members] = await q('SELECT COUNT(*) c FROM members WHERE status<>2');
  const [courses] = await q('SELECT COUNT(*) c FROM courses WHERE status=1');
  const [bookings] = await q('SELECT COUNT(*) c FROM lesson_students WHERE status IN (1,2)');
  const [pending] = await q('SELECT COUNT(*) c FROM lesson_students WHERE status=1');
  const [records] = await q(`SELECT COUNT(DISTINCT lesson_id) c FROM lesson_checkins WHERE type IN ('normal','makeup')`);
  const [slots] = await q(`SELECT COUNT(*) c FROM lessons WHERE lesson_status='normal' AND slot_date>=CURDATE()`);
  res.json({
    members: members.c, courses: courses.c, bookings: bookings.c,
    pendingBookings: pending.c, records: records.c, availableSlots: slots.c
  });
});

api.get('/api/admin/charts', authenticate, requireRole('admin'), async (req, res) => {
  const dates = lastNDates(14);
  // 预约趋势：lesson_students 关联 lessons 取课次日期
  const bkRows = await q(
    `SELECT l.slot_date, COUNT(*) c FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     WHERE l.slot_date >= ? GROUP BY l.slot_date`,
    [dates[0]]
  );
  // 打卡趋势：lesson_checkins.slot_date
  const rcRows = await q(
    `SELECT slot_date, COUNT(*) c FROM lesson_checkins
     WHERE slot_date >= ? AND type IN ('normal','makeup') GROUP BY slot_date`,
    [dates[0]]
  );
  const bkMap = Object.fromEntries(bkRows.map(r => [r.slot_date, r.c]));
  const rcMap = Object.fromEntries(rcRows.map(r => [r.slot_date, r.c]));
  const bookingTrend = dates.map(d => ({ date: d, count: bkMap[d] || 0 }));
  const recordTrend = dates.map(d => ({ date: d, count: rcMap[d] || 0 }));

  const courseDist = await q(
    `SELECT c.title AS name, COUNT(ls.member_id) AS value
     FROM courses c LEFT JOIN lessons l ON l.course_id=c.id
     LEFT JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
     GROUP BY c.id, c.title HAVING value>0 ORDER BY value DESC LIMIT 8`
  );
  const teacherWorkload = await q(
    `SELECT t.name AS name, COUNT(ck.id) AS value
     FROM teachers t LEFT JOIN lesson_checkins ck ON ck.teacher_id=t.id AND ck.type IN ('normal','makeup')
     GROUP BY t.id, t.name ORDER BY value DESC`
  );
  const [bs] = await q(
    `SELECT
       SUM(status=1) AS pending, SUM(status=2) AS confirmed, SUM(status=3) AS cancelled, 0 AS completed
     FROM lesson_students`
  );
  const statusBreakdown = [
    { name: '待审核', value: bs.pending || 0 },
    { name: '已确认', value: bs.confirmed || 0 },
    { name: '未通过/已取消', value: bs.cancelled || 0 },
  ];
  res.json({ bookingTrend, recordTrend, courseDist, teacherWorkload, statusBreakdown });
});

// 教师维度概览：网页端与小程序端共用同一套口径，全部按当前教师隔离。
async function teacherOverviewStats(tid) {
  const empty = {
    members: 0, courses: 0, bookings: 0, pendingBookings: 0, records: 0,
    availableSlots: 0, today: 0, pendingEnroll: 0, upcoming: 0,
  };
  if (!tid) return empty;
  const [m, c, b, p, r, s, t, e, u] = await Promise.all([
    q(
      `SELECT COUNT(DISTINCT m.id) c FROM members m
       WHERE m.status=1 AND (
         EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
                 WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
         OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
                    WHERE ls.member_id=m.id AND l.teacher_id=?)
       )`, [tid, tid]
    ),
    q('SELECT COUNT(*) c FROM courses WHERE teacher_id=? AND status=1', [tid]),
    q(`SELECT COUNT(*) c FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.teacher_id=? AND l.lesson_status='normal' AND ls.status IN (1,2)`, [tid]),
    q(`SELECT COUNT(*) c FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.teacher_id=? AND l.lesson_status='normal' AND ls.status=1`, [tid]),
    q(`SELECT COUNT(DISTINCT ck.lesson_id) c FROM lesson_checkins ck
       JOIN lessons l ON l.id=ck.lesson_id
       WHERE l.teacher_id=? AND ck.type IN ('normal','makeup')`, [tid]),
    q(`SELECT COUNT(*) c FROM lessons
       WHERE teacher_id=? AND lesson_status='normal' AND slot_date>=CURDATE()`, [tid]),
    q(`SELECT COUNT(*) c FROM lessons
       WHERE teacher_id=? AND lesson_status='normal' AND slot_date=CURDATE()`, [tid]),
    q(`SELECT COUNT(*) c FROM enrollments e JOIN courses c ON c.id=e.course_id
       WHERE c.teacher_id=? AND e.status=0`, [tid]),
    q(`SELECT COUNT(*) c FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.teacher_id=? AND l.slot_date>=CURDATE() AND ls.status IN (1,2)`, [tid]),
  ]);
  return {
    members: Number(m[0].c || 0), courses: Number(c[0].c || 0),
    bookings: Number(b[0].c || 0), pendingBookings: Number(p[0].c || 0),
    records: Number(r[0].c || 0), availableSlots: Number(s[0].c || 0),
    today: Number(t[0].c || 0), pendingEnroll: Number(e[0].c || 0),
    upcoming: Number(u[0].c || 0),
  };
}

// 教师专属图表：趋势与分布都只统计该教师名下 lessons。
async function teacherChartData(tid) {
  const dates = lastNDates(14);
  const emptyTrend = dates.map((d) => ({ date: d, count: 0 }));
  if (!tid) {
    return {
      bookingTrend: emptyTrend, recordTrend: emptyTrend.map((d) => ({ ...d })),
      courseDist: [], studentDist: [], statusBreakdown: [], checkinBreakdown: [],
    };
  }
  const [bkRows, rcRows, courseRows, studentRows, statusRows, checkinRows] = await Promise.all([
    q(
      `SELECT l.slot_date, COUNT(*) c FROM lesson_students ls
       JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.teacher_id=? AND ls.status IN (1,2) AND l.slot_date>=?
       GROUP BY l.slot_date`, [tid, dates[0]]
    ),
    q(
      `SELECT ck.slot_date, COUNT(*) c FROM lesson_checkins ck
       JOIN lessons l ON l.id=ck.lesson_id
       WHERE l.teacher_id=? AND ck.type IN ('normal','makeup') AND ck.slot_date>=?
       GROUP BY ck.slot_date`, [tid, dates[0]]
    ),
    q(
      `SELECT COALESCE(c.title, l.title) AS name, COUNT(ls.member_id) AS value
       FROM lessons l
       LEFT JOIN courses c ON c.id=l.course_id
       LEFT JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
       WHERE l.teacher_id=?
       GROUP BY COALESCE(c.title, l.title)
       HAVING value>0 ORDER BY value DESC LIMIT 8`, [tid]
    ),
    q(
      `SELECT m.name AS name, COUNT(*) AS value
       FROM lesson_students ls
       JOIN lessons l ON l.id=ls.lesson_id
       JOIN members m ON m.id=ls.member_id
       WHERE l.teacher_id=? AND ls.status IN (1,2)
       GROUP BY m.id, m.name ORDER BY value DESC LIMIT 8`, [tid]
    ),
    q(
      `SELECT SUM(ls.status=1) pending, SUM(ls.status=2) confirmed, SUM(ls.status=3) cancelled
       FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.teacher_id=?`, [tid]
    ),
    q(
      `SELECT ck.type AS type, COUNT(*) AS value
       FROM lesson_checkins ck JOIN lessons l ON l.id=ck.lesson_id
       WHERE l.teacher_id=? GROUP BY ck.type`, [tid]
    ),
  ]);
  const bkMap = Object.fromEntries(bkRows.map((r) => [r.slot_date, Number(r.c)]));
  const rcMap = Object.fromEntries(rcRows.map((r) => [r.slot_date, Number(r.c)]));
  const bs = statusRows[0] || {};
  const typeNames = {
    normal: '正常打卡', makeup: '补打卡',
    student_cancel: '学员取消', teacher_cancel: '教师取消',
  };
  const checkinMap = Object.fromEntries(checkinRows.map((r) => [r.type, Number(r.value)]));
  return {
    bookingTrend: dates.map((d) => ({ date: d, count: bkMap[d] || 0 })),
    recordTrend: dates.map((d) => ({ date: d, count: rcMap[d] || 0 })),
    courseDist: courseRows.map((r) => ({ name: r.name || '未命名课程', value: Number(r.value) })),
    studentDist: studentRows.map((r) => ({ name: r.name || `学员${r.id || ''}`, value: Number(r.value) })),
    statusBreakdown: [
      { name: '待审核', value: Number(bs.pending || 0) },
      { name: '已确认', value: Number(bs.confirmed || 0) },
      { name: '未通过/已取消', value: Number(bs.cancelled || 0) },
    ],
    checkinBreakdown: Object.entries(typeNames)
      .map(([type, name]) => ({ name, value: checkinMap[type] || 0 }))
      .filter((d) => d.value > 0),
  };
}

api.get('/api/teacher/stats', authenticate, requireRole('teacher'), async (req, res) => {
  res.json(await teacherOverviewStats(req.user.teacherId));
});
api.get('/api/teacher/charts', authenticate, requireRole('teacher'), async (req, res) => {
  res.json(await teacherChartData(req.user.teacherId));
});

// ==================================================================
// 小程序端：教师 / 学生 双角色（无管理员）
// 教师：只能调整自己名下「已上架」课程的可约时段
// 学生：只能按教师已开放的可约时段预约
// ==================================================================
const BOOKING_STATUS = { 1: '待确认', 2: '已确认', 3: '已取消', 4: '已完成' };

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function minOf(t) {
  const [h, m] = String(t || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function hhmmss(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
}
function hhmm(t) { return String(t || '').slice(0, 5); }
function overlaps(aS, aE, bS, bE) { return aS < bE && bS < aE; }

// 课次时长下限：课程时长由 courses.duration_min 自定义（网页端允许 15~240 分钟），
// 服务端不再强制 30 分钟下限，只要求结束晚于开始即可，避免 20 分钟等自定义课次被误判为非法。
const MIN_LESSON_LEN = 1;

// ============ 统一课表数据源：lessons + lesson_students（网页端 / 小程序端共用）============
// 2026-12 起两端课表统一以 lessons 为唯一数据源，学生名单存 lesson_students。
// 旧 availability / bookings 表保留 DDL 兼容其它报表，但课表与预约读写不再使用。
const LESSON_SELECT = `
  SELECT l.id, l.series_id, l.source, l.semester_id, l.course_id,
         COALESCE(l.title, c.title) AS title,
         l.teacher_id, t.name AS teacher_name,
         l.classroom_id, cr.name AS classroom_name,
         l.slot_date, l.start_time, l.end_time, l.remark, l.lesson_status
  FROM lessons l
  LEFT JOIN courses c ON c.id=l.course_id
  LEFT JOIN teachers t ON t.id=l.teacher_id
  LEFT JOIN classrooms cr ON cr.id=l.classroom_id`;

const normLessonTime = (t) => {
  const s = String(t || '').trim();
  return s.length === 5 ? `${s}:00` : s.slice(0, 8);
};

async function lessonStudentsMap(ids) {
  const map = {};
  const uniq = [...new Set(ids.map(Number).filter(Boolean))];
  if (!uniq.length) return map;
  const rows = await q(
    `SELECT ls.lesson_id, ls.member_id, ls.status
     FROM lesson_students ls WHERE ls.lesson_id IN (?) ORDER BY ls.member_id`, [uniq]
  );
  for (const r of rows) {
    (map[r.lesson_id] ||= []).push({
      id: Number(r.member_id), name: `学员${r.member_id}`, status: Number(r.status),
    });
  }
  return map;
}

// 统一对外 lesson 结构：两端快照与接口都使用这一份字段
function shapeLesson(l, students = []) {
  return {
    id: Number(l.id),
    series_id: l.series_id || null,
    source: l.source || 'single',
    semester_id: l.semester_id ?? null,
    course_id: l.course_id ?? null,
    title: l.title || '',
    teacher_id: l.teacher_id ?? null,
    teacher_name: l.teacher_name || '',
    classroom_id: l.classroom_id ?? null,
    classroom_name: l.classroom_name || '',
    slot_date: l.slot_date,
    start_time: normLessonTime(l.start_time),
    end_time: normLessonTime(l.end_time),
    remark: l.remark || '',
    lesson_status: l.lesson_status || 'normal',
    students: students.map((s) => ({ id: Number(s.id), name: s.name })),
    studentIds: students.map((s) => Number(s.id)),
  };
}

// setLessonStudents 统一由 lessons.js 导出（见顶部 import），避免两处实现漂移。

// 某教师在日期区间内、已被学生占用的时间区间（按日期分组）
async function occupiedRanges(teacherId, from, to) {
  const rows = await q(
    `SELECT l.slot_date, l.start_time, l.end_time FROM lessons l
     JOIN lesson_students ls ON ls.lesson_id=l.id
     WHERE l.teacher_id=? AND l.lesson_status='normal' AND l.slot_date BETWEEN ? AND ?`,
    [teacherId, from, to]
  );
  const map = {};
  for (const r of rows) {
    (map[r.slot_date] ||= []).push([minOf(r.start_time), minOf(r.end_time)]);
  }
  return map;
}

// ---------- 登录 / 身份 ----------
api.post('/api/app/login', async (req, res) => {
  const { role, username, password } = req.body || {};
  if (!['teacher', 'student', 'admin'].includes(role)) return res.status(400).json({ error: '请选择登录身份' });
  const rows = await q(
    'SELECT id,username,role,teacher_id,member_id,password,status FROM admin_users WHERE username=?',
    [username || '']
  );
  const u = rows[0];
  if (!u || u.role !== role || !verifyPassword(password, u.password))
    return res.status(401).json({ error: '账号或密码错误，或身份选择不正确' });
  if (Number(u.status) === 0) return res.status(403).json({ error: '账号已停用，请联系管理员' });
  const upgraded = upgradePassword(password, u.password);
  if (upgraded) await q('UPDATE admin_users SET password=? WHERE id=?', [upgraded, u.id]);

  // 管理员：小程序里可代任意教师排课（教师侧页面顶部可切换教师）
  if (role === 'admin') {
    const token = signToken({
      uid: u.id, username: u.username, role: 'admin', teacherId: null, memberId: null,
      pwdFp: passwordFingerprint(upgraded || u.password),
    });
    return res.json({ ok: true, token, role, username: u.username, name: '管理员' });
  }

  let profile;
  if (role === 'teacher') {
    const [t] = await q('SELECT id,name,gender,title,bio,avatar,status FROM teachers WHERE id=?', [u.teacher_id]);
    if (!t || t.status !== 1) return res.status(403).json({ error: '教师账号不可用' });
    profile = { teacherId: t.id, name: t.name, gender: t.gender, title: t.title, bio: t.bio, avatar: t.avatar };
  } else {
    const [m] = await q('SELECT id,name,phone,avatar,gender,age,openid,status FROM members WHERE id=?', [u.member_id]);
    if (!m) return res.status(403).json({ error: '学员账号不可用' });
    if (Number(m.status) !== 1) return res.status(403).json({ error: '账号已被封禁或删除，请联系管理员' });
    profile = {
      memberId: m.id, name: m.name, phone: m.phone, avatar: m.avatar,
      gender: m.gender || null, age: m.age || null, hasWx: Boolean(m.openid),
    };
  }
  const token = signToken({
    uid: u.id, username: u.username, role,
    teacherId: role === 'teacher' ? u.teacher_id : null,
    memberId: role === 'student' ? u.member_id : null,
    pwdFp: passwordFingerprint(upgraded || u.password),
  });
  res.json({ ok: true, token, role, username: u.username, ...profile });
});

// ---------------- 学员自助注册 / 微信快捷登录 ----------------
// 教师账号只能由管理员在后台创建，这里只处理学员。
// 微信登录需要的服务端配置（云托管环境变量/部署 secrets）：
//   WX_APPID  小程序 AppID
//   WX_SECRET 小程序 AppSecret
const WX_APPID = process.env.WX_APPID || '';
const WX_SECRET = process.env.WX_SECRET || '';
const wxReady = () => Boolean(WX_APPID && WX_SECRET);

// 微信登录只证明「这个微信是谁」，真正建档还要填姓名/年龄，所以先发一张 10 分钟有效的票据，
// 注册时再带着票据绑定 openid，避免把 openid 直接暴露给客户端。
function signBindTicket(openid) {
  return signToken({ kind: 'wx_bind', openid, exp: Date.now() + 10 * 60 * 1000 });
}
function verifyBindTicket(ticket) {
  const p = verifyToken(ticket);
  if (!p || p.kind !== 'wx_bind' || !p.openid) return null;
  if (p.exp && Date.now() > p.exp) return null;
  return p;
}

async function studentSession(member, username) {
  const token = signToken({
    uid: 0,
    username: username || '',
    role: 'student',
    teacherId: null,
    memberId: member.id,
  });
  return {
    ok: true,
    token,
    role: 'student',
    username: username || '微信用户',
    memberId: member.id,
    name: member.name,
    gender: member.gender || null,
    age: member.age || null,
    phone: member.phone || null,
    avatar: member.avatar || null,
    hasWx: Boolean(member.openid),
  };
}

// 微信一键登录：已绑定 openid 直接登录，没绑定返回 needRegister + ticket
api.post('/api/app/wx-login', async (req, res) => {
  const code = String((req.body || {}).code || '').trim();
  if (!code) return res.status(400).json({ error: '缺少微信登录 code' });
  if (!wxReady()) {
    return res.status(503).json({ error: '服务端未配置微信登录（WX_APPID / WX_SECRET）' });
  }

  let data;
  try {
    const url =
      'https://api.weixin.qq.com/sns/jscode2session?appid=' + encodeURIComponent(WX_APPID) +
      '&secret=' + encodeURIComponent(WX_SECRET) +
      '&js_code=' + encodeURIComponent(code) + '&grant_type=authorization_code';
    const r = await fetch(url);
    data = await r.json();
  } catch (e) {
    return res.status(502).json({ error: '微信服务暂不可用，请稍后重试' });
  }
  if (!data || !data.openid) {
    return res.status(400).json({ error: '微信登录失败：' + ((data && data.errmsg) || '未取到 openid') });
  }

  const [m] = await q(
    'SELECT id,name,gender,age,phone,avatar,status FROM members WHERE openid=? LIMIT 1',
    [data.openid]
  );
  if (m && Number(m.status) !== 1) return res.status(403).json({ error: '账号已被封禁或删除，请联系管理员' });
  if (!m) {
    // 新微信：先给票据，让用户补姓名/年龄/账号后再建档
    return res.json({ ok: true, needRegister: true, ticket: signBindTicket(data.openid) });
  }
  const [acc] = await q(
    "SELECT username FROM admin_users WHERE member_id=? AND role='student' LIMIT 1",
    [m.id]
  );
  res.json(await studentSession(m, acc ? acc.username : ''));
});

// 学员注册（账号密码方式，或带微信票据的一次性绑定）
api.post('/api/app/register', async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 50);
  const ageRaw = b.age;
  const age = ageRaw === '' || ageRaw == null ? null : Number(ageRaw);
  const gender = ['男', '女', '保密'].includes(b.gender) ? b.gender : null;
  const phone = String(b.phone || '').trim().slice(0, 32) || null;
  const username = String(b.username || '').trim();
  const password = String(b.password || '');

  if (!name) return res.status(400).json({ error: '请填写姓名' });
  if (!age || Number.isNaN(age) || age < 3 || age > 100) return res.status(400).json({ error: '请填写正确的年龄（3-100）' });
  if (phone && !/^[0-9+\-\s]{6,20}$/.test(phone)) return res.status(400).json({ error: '手机号格式不正确' });

  // 微信注册：openid 就是身份凭证，账号密码是可选项（换了手机想用账号登录时才需要）
  let openid = null;
  if (b.ticket) {
    const t = verifyBindTicket(b.ticket);
    if (!t) return res.status(400).json({ error: '微信授权已过期，请重新点击微信登录' });
    openid = t.openid;
    const [bound] = await q('SELECT id FROM members WHERE openid=? LIMIT 1', [openid]);
    if (bound) return res.status(409).json({ error: '该微信已注册过，请直接用微信登录' });
  }

  // 账号密码：微信注册时可留空；不带微信票据（纯账号注册）时必填
  const wantsAccount = Boolean(username || password);
  if (!openid && !wantsAccount) {
    return res.status(400).json({ error: '请设置登录账号和密码' });
  }
  if (wantsAccount) {
    if (!/^[A-Za-z0-9_.@-]{3,50}$/.test(username)) {
      return res.status(400).json({ error: '账号只能包含字母、数字、_ . @ -，长度 3-50' });
    }
    if (password.length < 6) return res.status(400).json({ error: '密码至少 6 位' });
    const [dup] = await q('SELECT id FROM admin_users WHERE username=?', [username]);
    if (dup) return res.status(409).json({ error: '该账号已被占用，换一个试试' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [mr] = await conn.query(
      'INSERT INTO members (name, gender, age, phone, openid, source) VALUES (?,?,?,?,?,?)',
      [name, gender, age, phone, openid, 'self']
    );
    const memberId = mr.insertId;
    if (wantsAccount) {
      await conn.query(
        "INSERT INTO admin_users (username, password, role, member_id) VALUES (?,?, 'student', ?)",
        [username, hashPassword(password), memberId]
      );
    }
    await conn.commit();
    res.json(await studentSession({ id: memberId, name, gender, age, phone, avatar: null, openid }, wantsAccount ? username : ''));
  } catch (e) {
    await conn.rollback();
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '账号或微信已被占用' });
    throw e;
  } finally {
    conn.release();
  }
});

// 学员补设 / 修改登录账号密码（微信注册的学员想换手机登录时用）
api.post('/api/app/set-account', authenticate, requireRole('student'), async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!/^[A-Za-z0-9_.@-]{3,50}$/.test(username)) {
    return res.status(400).json({ error: '账号只能包含字母、数字、_ . @ -，长度 3-50' });
  }
  if (password.length < 6) return res.status(400).json({ error: '密码至少 6 位' });

  const memberId = req.user.memberId;
  const [ex] = await q("SELECT id,username FROM admin_users WHERE member_id=? AND role='student' LIMIT 1", [memberId]);
  // q() 返回行数组，这里要判断「有没有别人占用这个名字」
  const dupRows = await q('SELECT id FROM admin_users WHERE username=?', [username]);
  const dup = dupRows[0] || null;
  if (dup && (!ex || dup.id !== ex.id)) {
    return res.status(409).json({ error: '该账号已被占用，换一个试试' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (ex) {
      await conn.query('UPDATE admin_users SET username=?, password=?, is_initial=0 WHERE id=?', [username, hashPassword(password), ex.id]);
    } else {
      await conn.query(
        "INSERT INTO admin_users (username, password, role, member_id, is_initial) VALUES (?,?, 'student', ?,0)",
        [username, hashPassword(password), memberId]
      );
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '该账号已被占用，换一个试试' });
    throw e;
  } finally {
    conn.release();
  }

  // 账号刚建好/改完，重新签发一次 token，保证 uid/username 是最新的
  const [m] = await q('SELECT id,name,gender,age,phone,avatar,openid FROM members WHERE id=?', [memberId]);
  res.json(await studentSession(m || { id: memberId, name: '' }, username));
});

// 学员登录后绑定微信（账号密码注册的学员，补绑后就能微信一键登录）
api.post('/api/app/bind-wx', authenticate, requireRole('student'), async (req, res) => {
  const code = String((req.body || {}).code || '').trim();
  if (!code) return res.status(400).json({ error: '缺少微信登录 code' });
  if (!wxReady()) return res.status(503).json({ error: '服务端未配置微信登录（WX_APPID / WX_SECRET）' });

  let data;
  try {
    const url =
      'https://api.weixin.qq.com/sns/jscode2session?appid=' + encodeURIComponent(WX_APPID) +
      '&secret=' + encodeURIComponent(WX_SECRET) +
      '&js_code=' + encodeURIComponent(code) + '&grant_type=authorization_code';
    const r = await fetch(url);
    data = await r.json();
  } catch (e) {
    return res.status(502).json({ error: '微信服务暂不可用，请稍后重试' });
  }
  if (!data || !data.openid) {
    return res.status(400).json({ error: '微信绑定失败：' + ((data && data.errmsg) || '未取到 openid') });
  }

  const memberId = req.user.memberId;
  const [mine] = await q('SELECT id,openid FROM members WHERE id=?', [memberId]);
  if (!mine) return res.status(404).json({ error: '学员档案不存在' });
  if (mine.openid === data.openid) return res.json({ ok: true, hasWx: true, already: true });

  const [other] = await q('SELECT id,name FROM members WHERE openid=? AND id<>? LIMIT 1', [data.openid, memberId]);
  if (other) {
    return res.status(409).json({ error: `该微信已绑定其他学员账号（${other.name}），请用那个账号或换个微信` });
  }

  await q('UPDATE members SET openid=? WHERE id=?', [data.openid, memberId]);
  res.json({ ok: true, hasWx: true });
});

api.get('/api/app/me', authenticate, async (req, res) => {
  const u = req.user;
  if (u.role === 'admin') return res.json({ ...u, name: '管理员' });
  if (!['teacher', 'student'].includes(u.role)) return res.status(403).json({ error: '非小程序账号' });
  if (u.role === 'teacher') {
    const [t] = await q('SELECT id,name,gender,title,bio,resume,avatar,photos,phone FROM teachers WHERE id=?', [u.teacherId]);
    return res.json({
      ...u, name: t?.name, gender: t?.gender, title: t?.title, bio: t?.bio, resume: t?.resume,
      avatar: t?.avatar, photos: t?.photos, phone: t?.phone,
    });
  }
  const [m] = await q('SELECT id,name,phone,avatar,gender,age,openid FROM members WHERE id=?', [u.memberId]);
  const [acc] = await q("SELECT username FROM admin_users WHERE member_id=? AND role='student' LIMIT 1", [u.memberId]);
  res.json({
    ...u,
    username: acc ? acc.username : '',
    hasAccount: Boolean(acc),
    name: m?.name,
    phone: m?.phone,
    avatar: m?.avatar,
    gender: m?.gender || null,
    age: m?.age || null,
    hasWx: Boolean(m && m.openid),
  });
});

// 教师本人：更新头像 / 照片（base64 data URL，小程序点头像上传用）
// 管理员可指定 teacherId 代改；教师固定本人。体积上限与后台一致（单张约 4MB）。
api.put('/api/app/teacher/pictures', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const b = req.body || {};
  const tidRows = await q('SELECT id FROM teachers WHERE id=?', [
    req.user.role === 'admin' && b.teacherId ? Number(b.teacherId) : req.user.teacherId,
  ]);
  if (!tidRows.length) return res.status(404).json({ error: '教师不存在' });
  const tid = tidRows[0].id;

  if (b.avatar !== undefined) {
    const avatar = String(b.avatar || '').slice(0, 4 * 1024 * 1024);
    if (avatar && !/^data:image\//.test(avatar)) return res.status(400).json({ error: '头像不是有效的图片数据' });
    await q('UPDATE teachers SET avatar=? WHERE id=?', [avatar || null, tid]);
  }
  if (b.photos !== undefined) {
    const photos = String(b.photos || '').slice(0, 4 * 1024 * 1024);
    if (photos) {
      let arr;
      try { arr = JSON.parse(photos); } catch { return res.status(400).json({ error: '照片数据格式错误' }); }
      if (!Array.isArray(arr) || arr.some((s) => typeof s !== 'string' || s.indexOf('data:image/') !== 0)) {
        return res.status(400).json({ error: '照片数据格式错误' });
      }
    }
    await q('UPDATE teachers SET photos=? WHERE id=?', [photos || null, tid]);
  }
  res.json({ ok: true });
});

// ---------- 学生：概览 / 可约时段 / 预约 / 记录 ----------
api.get('/api/app/student/overview', authenticate, requireRole('student'), async (req, res) => {
  const t = todayStr();
  const [p] = await q('SELECT id,name,phone,avatar FROM members WHERE id=?', [req.user.memberId]);
  const [b] = await q(
    `SELECT COUNT(*) c FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
     WHERE ls.member_id=? AND ls.status IN (1,2) AND l.slot_date>=?`,
    [req.user.memberId, t]
  );
  const [r] = await q(
    `SELECT COUNT(DISTINCT ck.lesson_id) c FROM lesson_checkins ck
     JOIN lesson_students ls ON ls.lesson_id=ck.lesson_id
     WHERE ls.member_id=? AND ck.type IN ('normal','makeup')`, [req.user.memberId]
  );
  const [e] = await q(
    `SELECT COALESCE(SUM(status=1),0) approved, COALESCE(SUM(status=0),0) pending
     FROM enrollments WHERE member_id=?`, [req.user.memberId]
  );
  const [h] = await q(
    `SELECT COALESCE(SUM(used_lessons),0) used, COALESCE(SUM(total_lessons),0) total,
            COALESCE(SUM(used_hours),0) used_hours, COALESCE(SUM(total_hours),0) total_hours
     FROM student_course_hours WHERE member_id=?`, [req.user.memberId]
  );
  res.json({
    ...(p || {}), upcoming: b.c, records: r.c,
    enrolled: Number(e.approved || 0), pendingEnroll: Number(e.pending || 0),
    // 对外统一课次数；小时字段保留仅供教师总体时长统计
    lessonsDone: Number(h.used || 0),
    lessonsUpcoming: Math.max(Number(h.total || 0) - Number(h.used || 0), 0),
    lessonsTotal: Number(h.total || 0),
    hoursDone: Number(h.used_hours || 0),
    hoursUpcoming: Math.max(Number(h.total_hours || 0) - Number(h.used_hours || 0), 0),
    hoursTotal: Number(h.total_hours || 0),
  });
});

// 可约时段：只返回 status=1、属于该教师、且未被任何有效预约时间重叠占用的时段
api.get('/api/app/slots', authenticate, requireRole('student'), async (req, res) => {
  const { teacherId, courseId, from, to } = req.query;
  if (!teacherId || !from || !to) return res.status(400).json({ error: '缺少 teacherId/from/to' });
  const [t] = await q('SELECT id,status FROM teachers WHERE id=?', [teacherId]);
  if (!t || t.status !== 1) return res.status(400).json({ error: '教师不可用' });

  // 把「可约 + 已被约」的时段一起返回：已被约的也要展示出来（标明是我约的还是别人约的），
  // 但前端不允许再选。注意 a.status IN (0,1)：0 = 已被占用，1 = 可约。
  // 只返回**指定了课程**的时段：教师课表上没填课程名的时段不进入学生预约列表（避免学生约到无名课）。
  const rows = await q(
    `${LESSON_SELECT}
     WHERE l.teacher_id=? AND l.slot_date BETWEEN ? AND ?
       AND l.course_id IS NOT NULL AND l.lesson_status='normal'
       AND COALESCE(l.title,'') <> ''
       AND (? IS NULL OR l.course_id=?)
     ORDER BY l.slot_date,l.start_time,l.id`,
    [teacherId, from, to, courseId || null, courseId || null]
  );
  const sm = await lessonStudentsMap(rows.map((r) => r.id));
  const me = req.user.memberId;
  const byDate = {};
  for (const r of rows) {
    const students = sm[r.id] || [];
    const mine = students.some((s) => Number(s.id) === Number(me) && Number(s.status) === 2);
    const minePending = students.some((s) => Number(s.id) === Number(me) && Number(s.status) === 1);
    // 学生视角：已被任何人占用（含待审核）即 booked；mine/minePending 单独标记自己那节
    const booked = students.length > 0;
    (byDate[r.slot_date] ||= []).push({
      id: r.id, start: hhmm(r.start_time), end: hhmm(r.end_time), courseId: r.course_id,
      courseTitle: r.title || '',
      classroomId: r.classroom_id, classroomName: r.classroom_name,
      booked, mine, minePending,
    });
  }
  res.json(byDate);
});

// 学生提交预约申请：支持一次选择同一课程的多个课次；提交后为「预约中(status=1)」，教师审核通过才生效。
api.post('/api/app/bookings', authenticate, requireRole('student'), async (req, res) => {
  const b = req.body || {};
  const { courseId, teacherId, remark } = b;
  // lessonIds 优先；兼容旧版单节参数 slotDate/startTime
  const lessonIds = Array.isArray(b.lessonIds) && b.lessonIds.length
    ? [...new Set(b.lessonIds.map(Number).filter(Boolean))]
    : [];
  if (!teacherId) return res.status(400).json({ error: '缺少必要参数' });
  if (!lessonIds.length && (!b.slotDate || !b.startTime)) return res.status(400).json({ error: '请先选择至少一个课次' });
  const [course] = await q('SELECT id,title,duration_min,teacher_id,status FROM courses WHERE id=?', [courseId]);
  if (!course || course.status !== 1) return res.status(400).json({ error: '课程未上架或不存在' });
  const [teacher] = await q('SELECT id,status FROM teachers WHERE id=?', [teacherId]);
  if (!teacher || teacher.status !== 1) return res.status(400).json({ error: '教师不可用' });
  const [enroll] = await q(
    'SELECT status FROM enrollments WHERE member_id=? AND course_id=?',
    [req.user.memberId, courseId]
  );
  if (!enroll || enroll.status !== 1) {
    return res.status(403).json({ error: '请先报名该课程并等待审核通过，再预约时间' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const targets = [];
    if (lessonIds.length) {
      const [rows] = await conn.query(
        `SELECT id, slot_date, start_time, course_id, lesson_status FROM lessons
         WHERE id IN (?) AND teacher_id=? FOR UPDATE`, [lessonIds, teacherId]
      );
      if (rows.length !== lessonIds.length) {
        await conn.rollback();
        return res.status(409).json({ error: '部分课次不存在或不属于该教师' });
      }
      for (const l of rows) {
        if (l.lesson_status !== 'normal' || !l.course_id || String(l.course_id) !== String(courseId)) {
          await conn.rollback();
          return res.status(409).json({ error: '所选课次不属于该课程或暂不可预约' });
        }
        if (l.slot_date < todayStr()) {
          await conn.rollback();
          return res.status(409).json({ error: '不能预约已过去的课次' });
        }
        targets.push(l);
      }
    } else {
      const stHms = hhmmss(minOf(b.startTime));
      const [rows] = await conn.query(
        `SELECT id, slot_date, start_time, course_id, lesson_status FROM lessons
         WHERE teacher_id=? AND slot_date=? AND start_time=? FOR UPDATE`,
        [teacherId, b.slotDate, stHms]
      );
      if (!rows.length) { await conn.rollback(); return res.status(409).json({ error: '该时段不可预约' }); }
      targets.push(rows[0]);
    }
    const created = [];
    for (const l of targets) {
      const [existing] = await conn.query(
        'SELECT status FROM lesson_students WHERE lesson_id=? AND member_id=?', [l.id, req.user.memberId]
      );
      if (existing.length) {
        const oldStatus = Number(existing[0].status);
        // status=3（被拒/已取消）不占用名额，允许该学员重新提交预约：先清掉旧行再插新申请。
        if (oldStatus === 3) {
          await conn.query('DELETE FROM lesson_students WHERE lesson_id=? AND member_id=?', [l.id, req.user.memberId]);
        } else {
          created.push({ lessonId: l.id, already: true, status: oldStatus });
          continue;
        }
      }
      // 只有 status IN (1,2) 才占用名额；status=3 已释放，不妨碍他人预约
      const [taken] = await conn.query(
        'SELECT 1 FROM lesson_students WHERE lesson_id=? AND status IN (1,2) LIMIT 1', [l.id]
      );
      if (taken.length) {
        await conn.rollback();
        return res.status(409).json({ error: `${l.slot_date} ${hhmm(l.start_time)} 的课次已被占用` });
      }
      await conn.query(
        'INSERT INTO lesson_students (lesson_id, member_id, status) VALUES (?,?,1)', [l.id, req.user.memberId]
      );
      created.push({ lessonId: l.id, already: false, status: 1 });
    }
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,'booking_pending','预约申请已提交',?,?)`,
      [req.user.memberId, `您提交的「${course.title}」${created.length} 个课次预约申请已提交，等待教师审核。`, targets[0].id]
    );
    await conn.commit();
    res.json({ ok: true, pending: true, bookings: created, bookingId: targets[0].id });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// 我的预约：只展示审核通过（status=2）的课次
api.get('/api/app/bookings', authenticate, requireRole('student'), async (req, res) => {
  const rows = await q(
    `${LESSON_SELECT}
     JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.member_id=? AND ls.status=2
     ORDER BY l.slot_date DESC,l.start_time DESC`,
    [req.user.memberId]
  );
  const today = todayStr();
  res.json(rows.map((r) => ({
    id: r.id, slot_date: r.slot_date, start_time: normLessonTime(r.start_time), end_time: normLessonTime(r.end_time),
    course_title: r.title, course_id: r.course_id, duration_min: null, cover_image: null,
    teacher_name: r.teacher_name, teacher_avatar: null, classroom_name: r.classroom_name,
    status: 2, startText: hhmm(r.start_time), endText: hhmm(r.end_time),
    statusText: '预约成功', canCancel: r.slot_date >= today,
  })));
});

// 我的预约申请：预约中(1) / 未通过(3) 都返回，且如实回传 status 与文案，避免把「已拒绝」误标为「预约中」。
// status=3 已释放名额，学员可重新预约（见 POST /api/app/bookings 的重约逻辑）。
api.get('/api/app/bookings/requests', authenticate, requireRole('student'), async (req, res) => {
  const rows = await q(
    `SELECT l.id, l.slot_date, l.start_time, l.end_time, l.course_id,
            COALESCE(l.title, c.title) AS title, t.name AS teacher_name, cr.name AS classroom_name,
            ls.status AS booking_status
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     WHERE ls.member_id=? AND ls.status IN (1,3)
     ORDER BY l.slot_date DESC,l.start_time DESC`,
    [req.user.memberId]
  );
  const statusText = { 1: '预约中', 3: '未通过，可重新预约' };
  res.json(rows.map((r) => {
    const status = Number(r.booking_status);
    return {
      id: r.id, slot_date: r.slot_date, start_time: normLessonTime(r.start_time), end_time: normLessonTime(r.end_time),
      course_title: r.title, course_id: r.course_id, teacher_name: r.teacher_name,
      classroom_name: r.classroom_name, status, statusText: statusText[status] || '预约中',
    };
  }));
});

api.post('/api/app/bookings/:id/cancel', authenticate, requireRole('student'), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      `${LESSON_SELECT} WHERE l.id=? FOR UPDATE`, [req.params.id]
    );
    if (!rows.length) { await conn.rollback(); return res.status(404).json({ error: '预约不存在' }); }
    const l = rows[0];
    const [mine] = await conn.query(
      'SELECT 1 FROM lesson_students WHERE lesson_id=? AND member_id=?',
      [l.id, req.user.memberId]
    );
    if (!mine.length) { await conn.rollback(); return res.status(403).json({ error: '只能取消自己的预约' }); }
    await conn.query('DELETE FROM lesson_students WHERE lesson_id=? AND member_id=?', [l.id, req.user.memberId]);
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,'booking_cancel','预约已取消',?,?)`,
      [req.user.memberId, `您 ${l.slot_date} ${hhmm(l.start_time)} 的预约已取消。`, l.id]
    );
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

api.get('/api/app/records', authenticate, requireRole('student'), async (req, res) => {
  const rows = await q(
    `SELECT ck.id, ck.lesson_id, ck.slot_date AS class_date, ck.type, ck.note, ck.checked_at,
            l.start_time, l.end_time, COALESCE(l.title, c.title) AS course_title, t.name AS teacher_name
     FROM lesson_students ls
     JOIN lesson_checkins ck ON ck.lesson_id=ls.lesson_id AND ck.type IN ('normal','makeup')
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     WHERE ls.member_id=? ORDER BY ck.slot_date DESC`,
    [req.user.memberId]
  );
  res.json(rows.map((r) => ({ ...r, startText: hhmm(r.start_time), endText: hhmm(r.end_time) })));
});

// ---------- 教师：概览 / 已上架课程 / 可约时段 / 学生预约 ----------
// 与网页端教师概览共用 teacherOverviewStats，避免两端数字口径不一致。
api.get('/api/app/teacher/overview', authenticate, requireRole('teacher'), async (req, res) => {
  const s = await teacherOverviewStats(req.user.teacherId);
  res.json({
    ...s,
    // 兼容小程序旧字段名
    openSlots: s.availableSlots,
  });
});

// 教师只能看到自己名下、且已经上架的课程；管理员可指定 teacherId 代看
api.get('/api/app/teacher/courses', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const tid = await teacherScope(req, req.query.teacherId);
  if (!tid) return res.json([]);
  const rows = await q(
    `SELECT c.id,c.title,c.category,c.description,c.cover_image,c.duration_min,c.total_lessons,c.hours,c.status,c.teacher_id,
            t.name AS teacher_name,
            (SELECT COUNT(*) FROM lessons l WHERE l.course_id=c.id AND l.lesson_status='normal' AND l.slot_date>=CURDATE()) AS open_slots,
            (SELECT COUNT(*) FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.course_id=c.id AND l.slot_date>=CURDATE()) AS upcoming
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id
     WHERE c.status=1 AND c.teacher_id=? ORDER BY c.sort,c.id`,
    [tid]
  );
  res.json(rows);
});

api.get('/api/app/teacher/slots', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const { from, to, courseId } = req.query;
  const tid = await teacherScope(req, req.query.teacherId);
  if (!tid) return res.json([]);
  const f = from || todayStr(), tt = to || f;
  const rows = await q(
    `${LESSON_SELECT}
     WHERE l.teacher_id=? AND l.slot_date BETWEEN ? AND ?
       AND (? IS NULL OR l.course_id=? OR l.course_id IS NULL)
     ORDER BY l.slot_date,l.start_time,l.id`,
    [tid, f, tt, courseId || null, courseId || null]
  );
  const sm = await lessonStudentsMap(rows.map((r) => r.id));
  res.json(rows.map((r) => {
    const l = shapeLesson(r, sm[r.id] || []);
    return {
      ...l,
      // 兼容小程序课表视图的字段（统一 Lesson 结构后逐步以 snake_case 为准）
      course_title: l.title, classroom_name: l.classroom_name,
      startText: hhmm(l.start_time), endText: hhmm(l.end_time),
      booked: l.students.length > 0, generic: l.course_id == null,
      classroomName: l.classroom_name || '',
      studentId: l.students[0] ? l.students[0].id : 0,
    };
  }));
});

// 删除一批 availability 时，同步取消其上的有效预约并通知学员。
// 覆盖已预约时段与手动删除走同一规则：先取消预约、再删时段，学员会收到调整通知。
async function cancelBookingsForSlots(conn, tid, ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const [rows] = await conn.query(
    `SELECT b.id, b.member_id, b.slot_date, b.start_time
     FROM bookings b
     JOIN availability a ON a.teacher_id=b.teacher_id AND a.slot_date=b.slot_date AND a.start_time=b.start_time
     WHERE a.id IN (?) AND a.teacher_id=? AND b.status IN (1,2)`,
    [ids, tid]
  );
  for (const b of rows) {
    await conn.query('UPDATE bookings SET status=3 WHERE id=?', [b.id]);
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id)
       VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
      [b.member_id, `教师调整了 ${b.slot_date} ${hhmm(b.start_time)} 的课程安排，原预约已取消，请重新选择时间。`, b.id]
    );
  }
  return rows.length;
}

// 批量开放可约时段：课程必须在自己（或管理员指定教师）名下且已上架。
// 支持两种入参：
//   slots: [{ start:'14:00', end:'17:00' }]  —— 显式起止（小程序拖拽框选，时段 = 所选区间本身）
//   starts: ['14:00', ...]                    —— 兼容旧调用，结束时间按课程时长推导
// 重叠处理与网页端一致：与「本人已有时段」重叠时直接替换（删旧插新），
// 已预约时段也一样可被覆盖：保存时取消原预约并通知学员。
api.post('/api/app/teacher/slots', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const { courseId, date, starts, classroomId } = req.body || {};
  const rawSlots = req.body && req.body.slots;
  const hasRanges = Array.isArray(rawSlots) && rawSlots.length;
  const hasStarts = Array.isArray(starts) && starts.length;
  if (!courseId || !date || (!hasRanges && !hasStarts))
    return res.status(400).json({ error: '缺少 courseId/date 与 slots 或 starts' });

  const tid = await teacherScope(req, req.body.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  const [course] = await q('SELECT id,duration_min,teacher_id,status FROM courses WHERE id=?', [courseId]);
  if (!course || course.status !== 1 || String(course.teacher_id) !== String(tid))
    return res.status(403).json({ error: '只能调整该教师名下已上架课程的课表' });

  const duration = Number(course.duration_min || 60);
  const wanted = [];
  if (hasRanges) {
    rawSlots.forEach((r) => {
      if (!r) return;
      const st = minOf(r.start), en = minOf(r.end);
      if (Number.isFinite(st) && Number.isFinite(en)) wanted.push([st, en]);
    });
  } else {
    starts.forEach((s) => {
      const st = minOf(s);
      if (Number.isFinite(st)) wanted.push([st, st + duration]);
    });
  }

  const existing = await q(
    'SELECT id,start_time,end_time FROM lessons WHERE teacher_id=? AND slot_date=?',
    [tid, date]
  );
  let semesterId = Number(req.body.semesterId) || 0;
  if (!semesterId) {
    const [sem] = await q('SELECT id FROM semesters WHERE status=1 AND start_date<=? AND end_date>=? ORDER BY is_current DESC LIMIT 1', [date, date]);
    semesterId = sem ? sem.id : 0;
  }
  const title = req.body.title || course.title;

  let created = 0, skipped = 0, replaced = 0;
  const fresh = [];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const [st, en] of wanted) {
      if (en <= st || en - st < MIN_LESSON_LEN || st < 6 * 60 || en > 24 * 60) { skipped++; continue; }
      if (fresh.some(([bs, be]) => overlaps(st, en, bs, be))) { skipped++; continue; }

      // 与新区间重叠的旧课程（含已有学生）→ 替换并通知
      const del = existing.filter((a) =>
        overlaps(st, en, minOf(a.start_time), minOf(a.end_time))
      ).map((a) => a.id);
      if (del.length) {
        const [affected] = await conn.query(
          `SELECT ls.member_id, l.id, l.slot_date, l.start_time
           FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id WHERE l.id IN (?)`, [del]
        );
        await rollbackLessonHoursBatch(del, conn);
        await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [del]);
        await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [del]);
        await conn.query('DELETE FROM lessons WHERE id IN (?)', [del]);
        for (const a of affected) {
          await conn.query(
            `INSERT INTO messages (member_id,type,title,content,related_id)
             VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
            [a.member_id, `教师调整了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.id]
          );
        }
        for (let i = existing.length - 1; i >= 0; i--) {
          if (del.indexOf(existing[i].id) >= 0) existing.splice(i, 1);
        }
        replaced += del.length;
      }

      await conn.query(
        `INSERT INTO lessons (source,semester_id,course_id,title,teacher_id,classroom_id,slot_date,start_time,end_time,lesson_status)
         VALUES ('single',?,?,?,?,?,?,?,?,'normal')`,
        [semesterId || null, courseId, title, tid, classroomId || null, date, hhmmss(st), hhmmss(en)]
      );
      fresh.push([st, en]);
      created++;
    }
    await conn.commit();
    res.json({ ok: true, created, skipped, replaced });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// 批量关闭时段：教师本人可关闭自己的时段（含已预约的：会先取消该预约并通知学员）
// （同时提供 POST 路由，避免部分小程序基础库不发送 DELETE body）
async function deleteTeacherSlots(req, res) {
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: '缺少 ids' });
  const tid = await teacherScope(req, req.body.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  // 取出有效预约、删除时段、取消预约并通知必须原子完成：
  // 否则中途失败会留下「时段已删但预约仍有效」的悬挂数据。统一放进单事务。
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // 先过滤出本人课次：只有 DELETE lessons 带了 teacher_id，级联的名单/打卡/课时回滚若用原始 ids，
    // 传入他人课次 id 时会出现「课没删掉但名单/打卡/课时被清空」的越权破坏。
    const [own] = await conn.query('SELECT id FROM lessons WHERE id IN (?) AND teacher_id=?', [ids, tid]);
    const ownIds = own.map((x) => x.id);
    if (!ownIds.length) {
      await conn.commit();
      return res.json({ ok: true, deleted: 0, canceled: 0 });
    }
    const [booked] = await conn.query(
      `SELECT ls.member_id, l.id AS lesson_id, l.slot_date, l.start_time
       FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.id IN (?)`,
      [ownIds]
    );
    await rollbackLessonHoursBatch(ownIds, conn);
    await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [ownIds]);
    await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [ownIds]);
    const [r] = await conn.query('DELETE FROM lessons WHERE id IN (?)', [ownIds]);
    if (booked.length) {
      const msgRows = booked.map((b) => [
        b.member_id, 'booking_cancel', '课程安排已调整',
        `教师调整了 ${b.slot_date} ${hhmm(b.start_time)} 的课程安排，原课程已取消，请选择其它时间。`, b.lesson_id,
      ]);
      await conn.query(`INSERT INTO messages (member_id,type,title,content,related_id) VALUES ?`, [msgRows]);
    }
    await conn.commit();
    res.json({ ok: true, deleted: r.affectedRows || 0, canceled: booked.length });
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
api.delete('/api/app/teacher/slots', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, deleteTeacherSlots);
api.post('/api/app/teacher/slots/delete', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, deleteTeacherSlots);

// 一键重置：删除该教师某一学期（或任意日期范围）内的全部可约时段，
// 已预约时段同样删除并取消预约、通知学员。重置本身即已保存，客户端会清空本地改动。
api.post('/api/app/teacher/slots/reset', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const b = req.body || {};
  const tid = req.user.teacherId; // 管理员已被 teacherWriteOnly 拦截，教师强制本人，避免重置错对象导致残留
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  let from = b.from, to = b.to;
  if (b.semesterId) {
    const [sem] = await q('SELECT start_date,end_date FROM semesters WHERE id=?', [b.semesterId]);
    if (!sem) return res.status(404).json({ error: '学期不存在' });
    from = sem.start_date; to = sem.end_date;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || ''))) {
    return res.status(400).json({ error: '请选择重置范围或学期' });
  }
  if (String(from) > String(to)) return res.status(400).json({ error: '开始日期不能晚于结束日期' });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const lp = [tid, from, to];
    let lsql = 'SELECT id FROM lessons WHERE teacher_id=? AND slot_date BETWEEN ? AND ?';
    if (b.semesterId) { lsql += ' AND semester_id=?'; lp.push(Number(b.semesterId)); }
    const [lessons] = await conn.query(lsql, lp);
    const ids = lessons.map((r) => r.id);
    let canceled = 0;
    if (ids.length) {
      const [affected] = await conn.query(
        `SELECT ls.member_id, l.id, l.slot_date, l.start_time
         FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id WHERE l.id IN (?)`, [ids]
      );
      // 回滚已计入的课次台账，避免重置后课次残留
      const [counted] = await conn.query(
        `SELECT l.id AS lesson_id, l.course_id, ls.member_id,
                ROUND(TIME_TO_SEC(TIMEDIFF(l.end_time,l.start_time))/3600,2) AS hrs
         FROM lessons l
         JOIN lesson_checkins ck ON ck.lesson_id=l.id AND ck.type IN ('normal','makeup')
         JOIN lesson_students ls ON ls.lesson_id=l.id
         WHERE l.id IN (?)`, [ids]
      );
      for (const r of counted) {
        await conn.query(
          `UPDATE student_course_hours SET used_lessons=GREATEST(used_lessons-1,0),
           used_hours=GREATEST(ROUND(used_hours-?,2),0) WHERE member_id=? AND course_id=?`,
          [Number(r.hrs) || 0, r.member_id, r.course_id]
        );
      }
      await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [ids]);
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [ids]);
      for (const a of affected) {
        await conn.query(
          `INSERT INTO messages (member_id,type,title,content,related_id)
           VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
          [a.member_id, `教师重置了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.id]
        );
        canceled++;
      }
      await conn.query('DELETE FROM lessons WHERE id IN (?) AND teacher_id=?', [ids, tid]);
    }
    // 清理遗留可约时段，避免旧视图仍显示被重置的课表块
    await conn.query('DELETE FROM availability WHERE teacher_id=? AND slot_date BETWEEN ? AND ?', [tid, from, to]);
    await conn.commit();
    res.json({ ok: true, deleted: ids.length, canceled, from, to });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// 小程序课表「保存课表」批量入口：删除旧时段 + 新增草稿（含每天重复）+ 指定学生，全部在一个事务里。
// 此前客户端逐条请求，重复 30 天就是 60+ 次往返；这里一次请求完成，速度提升明显。
api.post('/api/app/teacher/slots/batch-save', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  const removes = Array.isArray(b.removes) ? b.removes.map(Number).filter(Boolean) : [];
  // 空数组也正常返回成功：保存课表与存快照一样随时可点，不做「有无改动」前置判定
  const tid = await teacherScope(req, b.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });

  // 课程归属/日期先校验，避免事务中途失败
  const courseIds = [...new Set(items.map((i) => Number(i.courseId)).filter(Boolean))];
  const courses = courseIds.length
    ? await q('SELECT id,duration_min,teacher_id,status FROM courses WHERE id IN (?)', [courseIds])
    : [];
  const courseMap = new Map(courses.map((c) => [String(c.id), c]));
  for (const it of items) {
    const c = courseMap.get(String(it.courseId));
    if (!c || c.status !== 1 || String(c.teacher_id) !== String(tid))
      return res.status(403).json({ error: '只能调整该教师名下已上架课程的课表' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(it.date || '')))
      return res.status(400).json({ error: '课表日期格式错误' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let deleted = 0, canceled = 0, created = 0, skipped = 0, replaced = 0, assignFail = 0;

    // 公共：删除一批课程并通知被取消的学生
    async function removeLessons(lessonIds) {
      if (!lessonIds.length) return;
      const [affected] = await conn.query(
        `SELECT ls.member_id, l.id, l.slot_date, l.start_time
         FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id WHERE l.id IN (?)`, [lessonIds]
      );
      await rollbackLessonHoursBatch(lessonIds, conn);
      await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [lessonIds]);
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [lessonIds]);
      await conn.query('DELETE FROM lessons WHERE id IN (?)', [lessonIds]);
      for (const a of affected) {
        await conn.query(
          `INSERT INTO messages (member_id,type,title,content,related_id)
           VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
          [a.member_id, `教师调整了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.id]
        );
        canceled++;
      }
    }

    // 1) 删除标记：客户端传来的 id 必须先按 teacher_id 过滤，否则可越权清空他人课次的名单/打卡/课时。
    if (removes.length) {
      const [ownRemoves] = await conn.query(
        'SELECT id FROM lessons WHERE id IN (?) AND teacher_id=?', [removes, tid]
      );
      const owned = ownRemoves.map((x) => x.id);
      if (owned.length) {
        await removeLessons(owned);
        deleted = owned.length;
      }
    }

    // 2) 一次取出涉及日期的已有课程
    const dates = [...new Set(items.map((i) => String(i.date)))];
    const existingMap = {};
    if (dates.length) {
      const [ex] = await conn.query(
        'SELECT id,slot_date,start_time,end_time FROM lessons WHERE teacher_id=? AND slot_date IN (?)',
        [tid, dates]
      );
      for (const r of ex) (existingMap[r.slot_date] ||= []).push(r);
    }

    // 3) 新增课程 + 指定学生
    for (const it of items) {
      const date = String(it.date);
      const existing = existingMap[date] || [];
      const courseId = Number(it.courseId);
      let semesterId = Number(it.semesterId) || 0;
      if (!semesterId) {
        const [sem] = await conn.query('SELECT id FROM semesters WHERE status=1 AND start_date<=? AND end_date>=? ORDER BY is_current DESC LIMIT 1', [date, date]);
        semesterId = sem.length ? sem[0].id : 0;
      }
      const fresh = [];
      const rawSlots = Array.isArray(it.slots) ? it.slots : [];
      for (const r of rawSlots) {
        const st = minOf(r && r.start), en = minOf(r && r.end);
        if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || en - st < MIN_LESSON_LEN || st < 6 * 60 || en > 24 * 60) {
          skipped++; continue;
        }
        if (fresh.some(([bs, be]) => overlaps(st, en, bs, be))) { skipped++; continue; }
        const del = existing.filter((a) =>
          overlaps(st, en, minOf(a.start_time), minOf(a.end_time))
        ).map((a) => a.id);
        if (del.length) {
          await removeLessons(del);
          for (let i = existing.length - 1; i >= 0; i--) if (del.indexOf(existing[i].id) >= 0) existing.splice(i, 1);
          replaced += del.length;
        }
        const [ins] = await conn.query(
          `INSERT INTO lessons (source,semester_id,course_id,title,teacher_id,classroom_id,slot_date,start_time,end_time,lesson_status)
           VALUES ('single',?,?,?,?,?,?,?,?,'normal')`,
          [semesterId || null, courseId || null, it.title || null, tid, it.classroomId || null, date, hhmmss(st), hhmmss(en)]
        );
        fresh.push([st, en]);
        created++;
        if (it.studentId) {
          try { await setLessonStudents(conn, ins.insertId, [Number(it.studentId)]); }
          catch { assignFail++; }
        }
      }
    }
    await conn.commit();
    res.json({ ok: true, created, skipped, replaced, deleted, canceled, assignFail });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// 整张课表替换：客户端提交学期内「最终的完整课表」，服务端自行 diff 对齐，客户端不再传 removes/items。
// 这样快照与保存的数据结构完全一致（都是整张课表），且不再依赖客户端传来的旧 slot id（快照跨保存后 id 会失效）。
// 对齐规则（按 date + start_time 为身份）：
//   - 提交里有、库里也有 → 复用原行（保住预约/status），仅更新 end/course/classroom
//   - 提交里有、库里没有 → 新增
//   - 库里有、提交里没有 → 删除并取消预约、通知学员（等价于用户删掉了该时段）
api.post('/api/app/teacher/slots/replace', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const b = req.body || {};
  const tid = await teacherScope(req, b.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  const { from, to } = b;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || '')))
    return res.status(400).json({ error: `课表日期范围错误（from=${from || '空'}, to=${to || '空'}）` });
  if (String(from) > String(to)) return res.status(400).json({ error: `开始日期不能晚于结束日期（${from} > ${to}）` });
  // 统一 Lesson 结构（lessons，snake_case）为主，兼容旧版 slots（camelCase）。
  // 两端数据模式一致：快照与保存都提交同一份 lessons 数组。
  const raw = Array.isArray(b.lessons) ? b.lessons : (Array.isArray(b.slots) ? b.slots : []);
  const val = (s, snake, camel) => s[snake] ?? s[camel];

  // 课程归属与时段合法性先校验，避免事务中途失败
  const courseIds = [...new Set(raw.map((s) => Number(val(s, 'course_id', 'courseId'))).filter(Boolean))];
  const courses = courseIds.length
    ? await q('SELECT id,teacher_id,status FROM courses WHERE id IN (?)', [courseIds])
    : [];
  const courseMap = new Map(courses.map((c) => [String(c.id), c]));
  const normalized = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    const date = String(val(s, 'slot_date', 'date') || '');
    // 带上第几条与具体日期/范围，管理员日志里能直接定位是哪节课越界
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > to)
      return res.status(400).json({ error: `课表日期超出范围（第${i + 1}条 ${date || '空'}，允许 ${from}~${to}）` });
    const cid = Number(val(s, 'course_id', 'courseId')) || 0;
    if (cid) {
      const c = courseMap.get(String(cid));
      if (!c || c.status !== 1 || String(c.teacher_id) !== String(tid))
        return res.status(403).json({ error: `只能安排该教师名下已上架课程（第${i + 1}条 课程${cid}）` });
    }
    const startV = val(s, 'start_time', 'start'), endV = val(s, 'end_time', 'end');
    const st = minOf(startV);
    let en = minOf(endV);
    // 历史课次 end_time 可能为 NULL（shapeLesson 补成空串，小程序基线 composeSchedule 直接透传），
    // 空串会被 minOf 解析成 0 从而 en<=st 报 400。仅当 end 确实为空时按 1 小时补出结束时间，
    // 避免整学期保存被一条老数据卡死；非空的非法值（如 00:00）仍然如实报错，不掩盖脏数据。
    if (!String(endV == null ? '' : endV).trim() && Number.isFinite(st)) en = st + 60;
    if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || en - st < MIN_LESSON_LEN || st < 6 * 60 || en > 24 * 60)
      return res.status(400).json({ error: `课表时段不合法（第${i + 1}条 ${date} ${startV || ''}-${endV == null || endV === '' ? '空' : endV}）` });
    // 名单取值优先级：专用 id 字段 > 展示对象数组 > 单人。
    // shapeLesson 返回的 students 是 [{id,name}] 对象数组、studentIds 是数字数组；
    // 若某端原样回传而没带 student_ids，直接从 students 取会得到 NaN → 名单被静默清空，故在此统一规整成 id。
    const studentsRaw = s.student_ids ?? s.studentIds ?? s.students;
    const students = Array.isArray(studentsRaw)
      ? studentsRaw.map((x) => (x && typeof x === 'object' ? (x.id ?? x.member_id) : x)).filter((x) => x != null)
      : (s.studentId ? [s.studentId] : null);
    normalized.push({
      id: Number(s.id) || 0,   // 已创建课次带原 id：改时间时据此原地更新，而不是删旧建新
      date, st, en, cid, roomId: Number(val(s, 'classroom_id', 'classroomId')) || 0,
      studentId: Number(s.studentId) || 0,
      students, title: s.title || null, remark: s.remark || null,
      status: s.lesson_status || s.status || 'normal',
    });
  }

  // 学期归属：优先用提交的 semesterId，否则按日期范围查覆盖的启用学期
  let semesterId = Number(b.semesterId) || 0;
  if (!semesterId) {
    const [sem] = await q('SELECT id FROM semesters WHERE status=1 AND start_date<=? AND end_date>=? ORDER BY is_current DESC LIMIT 1', [from, from]);
    semesterId = sem ? sem.id : 0;
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // 1) 库内现有课程按 date|start 建索引，提交命中即复用 id（保住 lesson_checkins / lesson_students）
    const [existing] = await conn.query(
      'SELECT id,slot_date,start_time,course_id,title,remark,lesson_status FROM lessons WHERE teacher_id=? AND slot_date BETWEEN ? AND ?',
      [tid, from, to]
    );
    const byKey = new Map(existing.map((r) => [`${r.slot_date}|${hhmm(r.start_time)}`, r]));
    const byId = new Map(existing.map((r) => [String(r.id), r]));
    const kept = new Set();
    let skipped = 0;

    // 2) 同一批里重复的 date|start 只保留第一条
    const seen = new Set();
    const deduped = [];
    for (const s of normalized) {
      const key = `${s.date}|${hhmmss(s.st).slice(0, 5)}`;
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key);
      deduped.push(s);
    }

    // 3) 一条多行 UPSERT 写 lessons；无唯一键，故逐条按 byKey 决定 INSERT / UPDATE，
    //    但学生名单批量覆盖，避免整学期几百次往返。每条必带 teacher_id 归属校验。
    let created = 0, updated = 0, assignFail = 0;
    for (const s of deduped) {
      const key = `${s.date}|${hhmmss(s.st).slice(0, 5)}`;
      // 已创建课次（带本教师的有效 id）优先按 id 复用：改时间/移动后 date|start 变了，
      // 若仍按 key 匹配会被当成"删旧建新"，丢掉原课次的打卡记录与学生名单（网页端是原地 updateLesson）。
      const byIdHit = s.id && !kept.has(s.id) ? byId.get(String(s.id)) : null;
      const old = byIdHit || byKey.get(key);
      const st = hhmmss(s.st), en = hhmmss(s.en);
      let lessonId;
      if (old) {
        lessonId = old.id; kept.add(old.id); updated++;
        await conn.query(
          `UPDATE lessons SET slot_date=?, course_id=?, title=?, classroom_id=?, start_time=?, end_time=?, semester_id=?, lesson_status=?
           WHERE id=?`,
          [s.date, s.cid || null, s.title || null, s.roomId || null, st, en, semesterId || null, s.status || 'normal', old.id]
        );
      } else {
        const [r] = await conn.query(
          `INSERT INTO lessons (source,semester_id,course_id,title,teacher_id,classroom_id,slot_date,start_time,end_time,remark,lesson_status)
           VALUES ('single',?,?,?,?,?,?,?,?,?,?)`,
          [semesterId || null, s.cid || null, s.title || null, tid, s.roomId || null, s.date, st, en, s.remark || null, s.status || 'normal']
        );
        lessonId = r.insertId; created++;
      }
      // 学生名单：显式带 studentIds/studentId 才覆盖；基线不带则保留库中已有名单
      if (s.students !== undefined) {
        try { await setLessonStudents(conn, lessonId, s.students); }
        catch { assignFail++; }
      } else if (s.studentId) {
        try { await setLessonStudents(conn, lessonId, [s.studentId]); }
        catch { assignFail++; }
      }
    }

    // 4) 库里有、最终课表里没有的时段：删除课程及其学生/打卡关联，并通知被取消的学生
    const delIds = existing.map((r) => r.id).filter((id) => !kept.has(id));
    let canceled = 0;
    if (delIds.length) {
      const [affected] = await conn.query(
        `SELECT ls.member_id, ls.lesson_id, l.slot_date, l.start_time
         FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
         WHERE ls.lesson_id IN (?)`, [delIds]
      );
      await rollbackLessonHoursBatch(delIds, conn);
      await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [delIds]);
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [delIds]);
      await conn.query('DELETE FROM lessons WHERE id IN (?) AND teacher_id=?', [delIds, tid]);
      for (const a of affected) {
        await conn.query(
          `INSERT INTO messages (member_id,type,title,content,related_id)
           VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
          [a.member_id, `教师调整了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.lesson_id]
        );
        canceled++;
      }
    }

    await conn.commit();
    res.json({ ok: true, created, updated, deleted: delIds.length, canceled, skipped, assignFail, total: normalized.length });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// 排课/打卡「切换学员」精简列表：管理员可读全部学员；教师仅限本人学员
// （报名通过本人课程，或已进入本人课次名单），与 /api/teacher/students 口径一致。
api.get('/api/app/teacher/members', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  if (req.user.role === 'admin') {
    return res.json(await q('SELECT id,name,phone FROM members ORDER BY created_at DESC'));
  }
  const tid = req.user.teacherId;
  res.json(await q(
    `SELECT m.id, m.name, m.phone FROM members m
     WHERE m.status=1 AND (
       EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
               WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
       OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
               WHERE ls.member_id=m.id AND l.teacher_id=?)
     )
     ORDER BY m.created_at DESC`,
    [tid, tid]
  ));
});

// 指定 / 更换学生：时段空闲则下单，已有预约则直接把该预约换成新学员（教师侧可随时改）
api.post('/api/app/teacher/assign', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const { memberId, courseId, slotDate, startTime, endTime } = req.body || {};
  if (!memberId || !slotDate || !startTime) return res.status(400).json({ error: '缺少必要参数' });
  const tid = await teacherScope(req, req.body.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  // 注意：hhmmss() 收的是「分钟数」，这里传进来的是 'HH:mm' 字符串，必须先转分钟
  const stHms = hhmmss(minOf(startTime));
  const enHms = endTime ? hhmmss(minOf(endTime)) : null;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // 教师只能切换到本人学员（报名通过本人课程，或已进入本人课次名单）；管理员不限。
    if (req.user.role === 'teacher') {
      const [own] = await conn.query(
        `SELECT 1 FROM members m WHERE m.id=? AND m.status=1 AND (
           EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
                   WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
           OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
                   WHERE ls.member_id=m.id AND l.teacher_id=?)
         ) LIMIT 1`,
        [memberId, tid, tid]
      );
      if (!own.length) {
        await conn.rollback();
        return res.status(403).json({ error: '只能指定本人的学员' });
      }
    }
    const [lessons] = await conn.query(
      'SELECT id FROM lessons WHERE teacher_id=? AND slot_date=? AND start_time=? FOR UPDATE',
      [tid, slotDate, stHms]
    );
    if (!lessons.length) { await conn.rollback(); return res.status(404).json({ error: '该时段不存在，请先保存课表' }); }
    const lessonId = lessons[0].id;
    const [exist] = await conn.query(
      'SELECT member_id FROM lesson_students WHERE lesson_id=?', [lessonId]
    );
    const reassigned = exist.length > 0;
    await setLessonStudents(conn, lessonId, [memberId]);
    if (enHms) await conn.query('UPDATE lessons SET end_time=? WHERE id=?', [enHms, lessonId]);
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?, 'booking_success', '预约成功', ?, ?)`,
      [memberId, `您预约的课程已确认（${slotDate} ${hhmm(stHms)}），请准时到课。`, lessonId]
    );
    await conn.commit();
    res.json({ ok: true, bookingId: lessonId, reassigned });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

api.get('/api/app/teacher/bookings', authenticate, requireRole('teacher'), async (req, res) => {
  const rows = await q(
    `SELECT l.id,l.slot_date,l.start_time,l.end_time,l.classroom_id,
            COALESCE(l.title,c.title) AS course_title, cr.name AS classroom_name,
            ls.member_id, ls.status AS booking_status, m.name AS member_name, m.phone AS member_phone
     FROM lessons l
     JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     LEFT JOIN members m ON m.id=ls.member_id
     WHERE l.teacher_id=? AND l.lesson_status='normal'
     ORDER BY l.slot_date,l.start_time`,
    [req.user.teacherId]
  );
  res.json(rows.map((r) => ({
    id: r.id, slot_date: r.slot_date, start_time: normLessonTime(r.start_time), end_time: normLessonTime(r.end_time),
    course_title: r.course_title, classroom_name: r.classroom_name,
    startText: hhmm(r.start_time), endText: hhmm(r.end_time),
    status: Number(r.booking_status), statusText: Number(r.booking_status) === 1 ? '预约中' : '已确认',
    member_id: r.member_id, member_name: r.member_name || '', member_phone: r.member_phone || '',
  })));
});

// 教师审核预约申请：通过(status=2)或拒绝(status=3)，仅本人课次
api.post('/api/app/teacher/bookings/:lessonId/review', authenticate, requireRole('teacher'), async (req, res) => {
  const lessonId = Number(req.params.lessonId);
  const memberId = Number(req.body?.memberId);
  const action = String(req.body?.action || '');
  if (!lessonId || !memberId || !['approve', 'reject'].includes(action)) {
    return res.status(400).json({ error: '缺少必要参数' });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT id FROM lessons WHERE id=? AND teacher_id=? FOR UPDATE', [lessonId, req.user.teacherId]
    );
    if (!rows.length) { await conn.rollback(); return res.status(403).json({ error: '只能审核本人课次的预约' }); }
    const [mine] = await conn.query(
      'SELECT status FROM lesson_students WHERE lesson_id=? AND member_id=? FOR UPDATE', [lessonId, memberId]
    );
    if (!mine.length || Number(mine[0].status) !== 1) {
      await conn.rollback();
      return res.status(400).json({ error: '预约申请不存在或已处理' });
    }
    const status = action === 'approve' ? 2 : 3;
    if (status === 2) {
      const [taken] = await conn.query(
        'SELECT 1 FROM lesson_students WHERE lesson_id=? AND member_id<>? AND status=2 LIMIT 1', [lessonId, memberId]
      );
      if (taken.length) { await conn.rollback(); return res.status(409).json({ error: '该课次已有确认的预约' }); }
    }
    await conn.query(
      'UPDATE lesson_students SET status=?, approved_at=? WHERE lesson_id=? AND member_id=?',
      [status, status === 2 ? new Date() : null, lessonId, memberId]
    );
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,?,?,?,?)`,
      [memberId, status === 2 ? 'booking_success' : 'booking_cancel',
       status === 2 ? '预约已通过' : '预约未通过',
       status === 2 ? '您的预约申请已通过教师审核，请准时到课。' : '您的预约申请未通过教师审核。', lessonId]
    );
    await conn.commit();
    res.json({ ok: true, status });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally {
    conn.release();
  }
});

// ==================================================================
// 课程报名 / 审核（小程序学员 + 小程序教师 + 网页端管理员 / 教师）
// ==================================================================
const ENROLL_STATUS = { 0: '待审核', 1: '已通过', 2: '已拒绝', 3: '已撤销' };
const ENROLL_PENDING = 0, ENROLL_APPROVED = 1, ENROLL_REJECTED = 2, ENROLL_CANCELED = 3;

// 通用审核：教师只能审核自己名下课程的报名；管理员可审核全部
async function reviewEnrollment(id, user, action, note) {
  const [row] = await q(
    `SELECT e.*, c.title AS course_title, c.teacher_id AS course_teacher_id
     FROM enrollments e JOIN courses c ON c.id=e.course_id WHERE e.id=?`,
    [id]
  );
  if (!row) return { error: '报名记录不存在', code: 404 };
  if (user.role === 'teacher' && String(row.course_teacher_id) !== String(user.teacherId)) {
    return { error: '只能审核自己名下课程的报名', code: 403 };
  }
  if (row.status === ENROLL_CANCELED) return { error: '该报名已由学员撤销', code: 400 };
  const status = action === 'approve' ? ENROLL_APPROVED : ENROLL_REJECTED;
  await q(
    `UPDATE enrollments SET status=?, review_note=?, reviewed_by=?, reviewed_by_role=?, reviewed_at=NOW() WHERE id=?`,
    [status, note || null, user.uid || null, user.role || 'teacher', id]
  );
  const pass = status === ENROLL_APPROVED;
  // 报名通过：初始化该学员这门课的课时台账（总课时取课程默认，与学期无关）
  if (pass) await ensureCourseHours(row.member_id, row.course_id);
  await q(
    `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,?,?,?,?)`,
    [
      row.member_id,
      pass ? 'enroll_approved' : 'enroll_rejected',
      pass ? '报名已通过' : '报名未通过',
      pass
        ? `你报名的「${row.course_title}」已通过审核，现在可以预约上课时间啦。`
        : `你报名的「${row.course_title}」未通过审核${note ? '：' + note : ''}，可调整后重新提交。`,
      id,
    ]
  );
  return { ok: true, status, statusText: ENROLL_STATUS[status] };
}

// 报名列表公共查询（网页端 & 小程序教师端复用）
async function listEnrollments({ status, teacherId, memberId }) {
  const where = ['1=1'];
  const p = [];
  if (status !== undefined && status !== null && status !== '') {
    where.push('e.status=?'); p.push(status);
  }
  if (teacherId) { where.push('c.teacher_id=?'); p.push(teacherId); }
  if (memberId) { where.push('e.member_id=?'); p.push(memberId); }
  const rows = await q(
    `SELECT e.id,e.member_id,e.course_id,e.teacher_id,e.status,e.remark,e.review_note,
            e.reviewed_by_role,e.reviewed_at,e.created_at,e.updated_at,
            DATE_FORMAT(e.created_at,'%Y-%m-%d %H:%i') AS created_text,
            DATE_FORMAT(e.reviewed_at,'%Y-%m-%d %H:%i') AS reviewed_text,
            c.title AS course_title, c.category, c.duration_min, c.cover_image,
            c.teacher_id AS course_teacher_id,
            t.name AS teacher_name,
            m.name AS member_name, m.phone AS member_phone, m.avatar AS member_avatar
     FROM enrollments e
     JOIN courses c ON c.id=e.course_id
     LEFT JOIN teachers t ON t.id=c.teacher_id
     LEFT JOIN members m ON m.id=e.member_id
     WHERE ${where.join(' AND ')}
     ORDER BY FIELD(e.status,0,1,2,3), e.created_at DESC, e.id DESC`,
    p
  );
  return rows.map((r) => ({ ...r, statusText: ENROLL_STATUS[r.status] || '未知' }));
}

// ---------- 网页端：管理员 / 教师审核 ----------
api.get('/api/admin/enrollments', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const teacherId = req.user.role === 'teacher' ? req.user.teacherId : null;
  res.json(await listEnrollments({ status: req.query.status, teacherId }));
});

api.get('/api/admin/enrollments/stats', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const teacherId = req.user.role === 'teacher' ? req.user.teacherId : null;
  const rows = await q(
    `SELECT e.status, COUNT(*) c FROM enrollments e JOIN courses c ON c.id=e.course_id
     WHERE ${teacherId ? 'c.teacher_id=?' : '1=1'} GROUP BY e.status`,
    teacherId ? [teacherId] : []
  );
  const out = { total: 0, pending: 0, approved: 0, rejected: 0, canceled: 0 };
  const key = { 0: 'pending', 1: 'approved', 2: 'rejected', 3: 'canceled' };
  rows.forEach((r) => { out[key[r.status]] = r.c; out.total += r.c; });
  res.json(out);
});

api.put('/api/admin/enrollments/:id/review', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const { action, note } = req.body || {};
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: '无效的审核操作' });
  const r = await reviewEnrollment(req.params.id, req.user, action, note);
  if (r.error) return res.status(r.code).json({ error: r.error });
  res.json(r);
});

// ---------- 小程序学员：课程列表（带我的报名状态） ----------
api.get('/api/app/courses', authenticate, requireRole('student'), async (req, res) => {
  // 可约时段改成一次性预聚合再 LEFT JOIN：原相关子查询会对每门课扫一遍 availability，
  // 课程/时段变多后单条 SQL 耗时陡增，叠加小程序 8s 超时就表现为「接口超时」。
  const rows = await q(
    `SELECT c.*, t.name AS teacher_name,
            COALESCE(os.open_slots,0) AS open_slots,
            e.status AS enroll_status, e.id AS enrollment_id, e.review_note,
            sh.total_lessons, sh.used_lessons,
            GREATEST(COALESCE(sh.total_lessons,0)-COALESCE(sh.used_lessons,0),0) AS remaining_lessons,
            sh.total_hours, sh.used_hours,
            ROUND(GREATEST(COALESCE(sh.total_hours,0)-COALESCE(sh.used_hours,0),0),2) AS remaining_hours
     FROM courses c LEFT JOIN teachers t ON t.id=c.teacher_id
     LEFT JOIN (
       SELECT course_id, COUNT(*) AS open_slots
       FROM availability
       WHERE status=1 AND slot_date>=CURDATE() AND course_id IS NOT NULL
       GROUP BY course_id
     ) os ON os.course_id=c.id
     LEFT JOIN enrollments e ON e.course_id=c.id AND e.member_id=?
     LEFT JOIN student_course_hours sh ON sh.course_id=c.id AND sh.member_id=?
     WHERE c.status=1 ORDER BY c.sort,c.id`,
    [req.user.memberId, req.user.memberId]
  );
  res.json(rows.map((r) => {
    const s = r.enroll_status == null ? -1 : r.enroll_status;
    return {
      ...r,
      enrollStatus: s,
      enrolled: s === ENROLL_APPROVED,
      enrollText: s === -1 ? '未报名' : (ENROLL_STATUS[s] || '未知'),
      canEnroll: s === -1 || s === ENROLL_REJECTED || s === ENROLL_CANCELED,
    };
  }));
});

// ---------- 小程序学员：我的报名 ----------
api.get('/api/app/my/enrollments', authenticate, requireRole('student'), async (req, res) => {
  res.json(await listEnrollments({ memberId: req.user.memberId }));
});

// ---------- 小程序学员：提交报名 ----------
api.post('/api/app/enrollments', authenticate, requireRole('student'), async (req, res) => {
  const { courseId, remark } = req.body || {};
  if (!courseId) return res.status(400).json({ error: '缺少课程参数' });
  const [course] = await q('SELECT id,title,teacher_id,status FROM courses WHERE id=?', [courseId]);
  if (!course || course.status !== 1) return res.status(400).json({ error: '课程未上架或不存在' });
  const [old] = await q(
    'SELECT id,status FROM enrollments WHERE member_id=? AND course_id=?',
    [req.user.memberId, courseId]
  );
  if (old && old.status === ENROLL_APPROVED) return res.status(400).json({ error: '你已报名该课程，无需重复提交' });
  if (old && old.status === ENROLL_PENDING) return res.status(400).json({ error: '报名正在审核中，请耐心等待' });

  let id;
  if (old) {
    // 被拒绝 / 已撤销 → 重新提交，清空上一次审核结果
    await q(
      `UPDATE enrollments SET status=0, remark=?, review_note=NULL, reviewed_by=NULL,
       reviewed_by_role=NULL, reviewed_at=NULL, teacher_id=?, created_at=NOW() WHERE id=?`,
      [remark || null, course.teacher_id || null, old.id]
    );
    id = old.id;
  } else {
    const r = await q(
      `INSERT INTO enrollments (member_id,course_id,teacher_id,status,remark) VALUES (?,?,?,0,?)`,
      [req.user.memberId, courseId, course.teacher_id || null, remark || null]
    );
    id = r.insertId;
  }
  await q(
    `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,'enroll_submit','报名已提交',?,?)`,
    [req.user.memberId, `你已提交「${course.title}」的报名，老师或管理员审核通过后即可预约时间。`, id]
  );
  res.json({ ok: true, id, status: ENROLL_PENDING, statusText: ENROLL_STATUS[0] });
});

// ---------- 小程序学员：撤销待审核的报名 ----------
api.post('/api/app/enrollments/:id/cancel', authenticate, requireRole('student'), async (req, res) => {
  const r = await q(
    'UPDATE enrollments SET status=3 WHERE id=? AND member_id=? AND status=0',
    [req.params.id, req.user.memberId]
  );
  if (!r.affectedRows) return res.status(400).json({ error: '只能撤销待审核的报名' });
  res.json({ ok: true, status: ENROLL_CANCELED, statusText: ENROLL_STATUS[3] });
});

// ---------- 小程序教师：报名审核 ----------
api.get('/api/app/teacher/enrollments', authenticate, requireRole('teacher'), async (req, res) => {
  res.json(await listEnrollments({ status: req.query.status, teacherId: req.user.teacherId }));
});

api.post('/api/app/teacher/enrollments/:id/review', authenticate, requireRole('teacher'), async (req, res) => {
  const { action, note } = req.body || {};
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: '无效的审核操作' });
  const r = await reviewEnrollment(req.params.id, req.user, action, note);
  if (r.error) return res.status(r.code).json({ error: r.error });
  res.json(r);
});

// 排课管理页的「课程实例」接口（独立于 availability / 小程序可约时段）
mountLessons(api, { q, authenticate });

// 教师管理（管理员）：档案 + 登录账号
mountAdminTeachers(api, { q, authenticate, requireRole });

// 教师课程打卡：打卡 + 打卡统计
mountCheckins(api, { authenticate, requireRole });

// 学期管理 + 学生课程课时台账
mountSemesters(api, { authenticate, requireRole });

// 错误日志：前端上报 + 管理员查询
mountErrorLogs(api, { authenticate, requireRole });

// 兜底：挂在 router 末尾，未匹配到任何路由时打日志（否则只有一行无信息的 404，很难查）
api.use((req, res) => {
  console.log(`[api 404] ${req.method} ${req.originalUrl}`);
  res.status(404).json({ error: `接口不存在：${req.method} ${req.path}` });
});

// 路由异常统一收口：SQL/逻辑错误立刻返回 500，不再让请求无声挂起
api.use((err, req, res, next) => {
  console.error(`[api error] ${req.method} ${req.originalUrl}`, err);
  req._errorLogged = true;
  recordError({
    source: 'server',
    level: 'error',
    message: `${err && err.message ? err.message : '服务器内部错误'} (${req.method} ${barePath(req.originalUrl || req.path)})`,
    stack: err && err.stack,
    url: req.originalUrl,
    role: req.user?.role,
    userId: req.user?.uid || req.user?.username,
    ip: req.ip,
    details: { method: req.method, path: req.path, query: req.query },
  });
  if (res.headersSent) return next(err);
  // 把内部错误摘要一并返回，前端上报日志的 details 里即可看到真实原因（如 Unknown column ...），
  // 不再只有「服务器内部错误」这种无法排障的通用文案。完整 stack 仍只落服务端日志表。
  // 只回 err.message（截断），不回 stack/SQL 全文，避免泄露过多内部细节。
  const detail = err && err.message ? String(err.message).slice(0, 500) : '';
  res.status(500).json({ error: '服务器内部错误', detail });
});

// 只有一个前缀：/goldenkey/api/*（网页端、小程序都走这里，不再保留 /api 别名）
app.use(API_PREFIX, api);

// 旧路径 /api/* 给一条明确的 404 提示，避免老客户端只拿到无信息的 HTML 404
app.use('/api', (req, res) => {
  console.log(`[api 404] 旧前缀 ${req.method} ${req.originalUrl}`);
  res.status(404).json({ error: `接口前缀已改为 ${API_PREFIX}/api`, path: req.originalUrl });
});

// 进程级异常：pm2 会负责拉起进程，这里先把原因落库，便于事后在后台「错误日志」里定位
process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[unhandledRejection]', err);
  recordError({ source: 'server', level: 'error', message: `未处理的 Promise 异常：${err.message}`, stack: err.stack, url: 'process.unhandledRejection', dedupe: false });
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  recordError({ source: 'server', level: 'error', message: `未捕获异常：${err.message}`, stack: err.stack, url: 'process.uncaughtException', dedupe: false });
  // 与 Node 默认行为一致：留 500ms 写日志，然后退出让 pm2 拉起，避免带病运行
  setTimeout(() => process.exit(1), 500);
});

const PORT = process.env.PORT || 3001;
// 建表/补索引不阻塞启动：数据库异常时业务接口照常可用，失败只打 warn
ensureErrorLogsTable();
// 先补字段再补索引，再开始监听：登录接口会 SELECT admin_users.status 等新字段，
// 若边监听边补字段，冷启动瞬间请求会命中「Unknown column」。失败也照常启动，只是打 warn。
ensureSchemaColumns()
  .then(() => ensureScheduleIndexes())
  .catch((e) => console.warn('[db] 启动期表结构补齐失败（不影响启动）：', e && e.message))
  .finally(() => {
    app.listen(PORT, () => console.log(`🎹 GoldenKey server on http://localhost:${PORT}${API_PREFIX}/api`));
  });
