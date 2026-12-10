import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import pool, { ensureSchema } from './db.js';
import { mountLessons, setLessonStudents } from './lessons.js';
import { subscribeTemplateList, REQUIRED_TEMPLATE_KEYS, grantQuota, loadTemplateConfig, startReminderScheduler, writeMessage, sendSubscribe } from './notifications.js';
import { mountAdminTeachers } from './admin-teachers.js';
import { mountCheckins } from './checkins.js';
import { mountSemesters, ensureCourseHours, rollbackLessonHoursBatch } from './semesters.js';
import { courseHoursView, courseHoursViewMany } from './course-hours-view.js';
import { ensureErrorLogsTable, recordError, mountErrorLogs } from './error-logs.js';
import { ensureOpsTables, cleanupOpsTables, recordApiRequest, mountOps, recordAudit } from './ops.js';
import { mountPush } from './push.js';
import { hashPassword, verifyPassword } from './auth.js';
import { normalizeCourseLimits as courseLimitsOf, courseTypeOf } from './course-types.js';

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
    const durationMs = Date.now() - t0;
    console.log(`[api] ${req.method} ${req.originalUrl} → ${status} ${durationMs}ms`);
    // 运维监控：耗时/状态码落库，按归一化路径聚合，供管理后台「运维监控」查询
    recordApiRequest({
      method: req.method, path: req.originalUrl || req.path, status, durationMs,
      role: req.user?.role, userId: req.user?.uid || req.user?.username, ip: req.ip,
    });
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
        details: { method: req.method, status, durationMs, response: body },
      });
    }
  });
  next();
});

// q() 是各模块共用的轻量查询封装：SELECT 返回 rows 数组，写操作返回 OkPacket。
// 显式返回 any 是为了兼容这两种运行时形态；空值/下标仍由 strictNullChecks +
// noUncheckedIndexedAccess 在调用方拦截。
const q = async (sql: string, params: any[] = []): Promise<any> => {
  const [rows] = await pool.query(sql, params);
  return rows;
};

// ---------------- 轻量 JWT 风格 token（HMAC 签名，无需第三方依赖） ----------------
// token 签名密钥：AUTH_SECRET（与部署脚本/CI 一致），缺省用开发默认值
const SECRET = process.env.AUTH_SECRET || 'goldenkey-dev-secret';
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
  if (data == null || sig == null) return null;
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
      // status 为 0 视为停用（建表默认 1）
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
  const out: any[] = [];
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
function parseTeacherPhotos(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => !!x) : [];
  } catch {
    return [];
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
    `SELECT id,title,category,description,cover_image,price,duration_min,sort,unlimited_lessons,valid_months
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
    courses: withCourseType(courses),
  });
});

api.get('/api/courses', async (req, res) => {
  const rows = await q(
    `SELECT c.*, t.name AS teacher_name
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id
     WHERE c.status=1 ORDER BY c.sort`
  );
  res.json(withCourseType(rows));
});
api.get('/api/courses/:id', async (req, res) => {
  const [row] = await q(
    `SELECT c.*, t.name AS teacher_name, t.bio AS teacher_bio
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id WHERE c.id=?`,
    [req.params.id]
  );
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(withCourseType({ ...row, photos: parseCoursePhotos(row.photos) }));
});

// 会员档案 / 记录 / 消息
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
// 一键已读：只操作当前登录学员自己的消息，memberId 取自 token，不信任请求体
api.post('/api/messages/read-all', authenticate, async (req, res) => {
  if (!req.user || req.user.role !== 'student' || !req.user.memberId) {
    return res.status(403).json({ error: '仅学员可操作自己的消息' });
  }
  // q() 对 UPDATE 直接返回 mysql2 的 OkPacket，不是 rows 数组，不能再解构
  const r = await q('UPDATE messages SET is_read=1 WHERE member_id=? AND is_read=0', [req.user.memberId]);
  res.json({ ok: true, updated: r?.affectedRows || 0 });
});

// ================= 鉴权 =================
api.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body || {};
  const [u] = await q('SELECT id,username,role,teacher_id,password,status FROM admin_users WHERE username=?', [username || '']);
  if (!u || !verifyPassword(password, u.password)) return res.status(401).json({ error: '用户名或密码错误' });
  if (Number(u.status) === 0) return res.status(403).json({ error: '账号已停用，请联系管理员' });
  // 学生账号属于小程序端，不允许登录商家管理后台
  if (u.role === 'student') return res.status(403).json({ error: '该账号为学员账号，请在小程序端登录' });
  const token = signToken({
    uid: u.id, username: u.username, role: u.role, teacherId: u.teacher_id || null,
    pwdFp: passwordFingerprint(u.password),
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
  res.json(withCourseType(rows));
});
// 课程照片：base64 data URL 的 JSON 数组，不限制张数（体积总量仍受请求体 8mb 上限约束）。
// 与教师照片同口径：只接受 data:image/ 开头的字符串，单张截断 4MB 防止异常数据塞爆库。
function coursePhotosOf(v) {
  if (v === undefined || v === null || v === '') return '[]';
  if (typeof v !== 'string') return null;
  let arr;
  try { arr = JSON.parse(v); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  const clean = arr
    .filter((x) => typeof x === 'string' && x)
    .map((x) => String(x).slice(0, 4 * 1024 * 1024));
  if (clean.some((x) => x.indexOf('data:image/') !== 0)) return null;
  return JSON.stringify(clean);
}
function parseCoursePhotos(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => !!x) : [];
  } catch { return []; }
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
// 课程限额统一为二选一：course_type=time 限课时不限课次 / lessons 限课次不限课时。
// 老客户端只传 unlimited_lessons 时由 courseLimitsOf（course-types.ts）推断并归一化。
const withCourseType = (rows: any) => Array.isArray(rows)
  ? rows.map((r) => ({ ...r, course_type: courseTypeOf(r) }))
  : (rows ? { ...rows, course_type: courseTypeOf(rows) } : rows);

// 预约前的课时/有效期硬校验：不限课时只看有效期；有限课时还要扣掉已上 + 在途预约。
// 返回 null 表示可预约，否则返回给前端的错误文案。学员台账未建时按课程默认课次兜底。
async function bookingQuotaError(memberId, courseId, lessonIds, conn: any = null) {
  const run = conn ? (sql, params) => conn.query(sql, params) : q;
  const [rows] = await run(
    `SELECT c.total_lessons AS course_total, c.unlimited_lessons AS course_unlimited, c.valid_months,
            h.total_lessons, h.used_lessons, h.valid_until,
            (SELECT MAX(e.reviewed_at) FROM enrollments e
              WHERE e.member_id=? AND e.course_id=c.id AND e.status=1) AS approved_at
     FROM courses c
     LEFT JOIN student_course_hours h ON h.member_id=? AND h.course_id=c.id
     WHERE c.id=?`,
    [memberId, memberId, courseId]
  );
  if (!rows.length) return '课程不存在';
  // 与展示页同一视图函数：课程类型、总课次、有效期的判定口径完全一致。
  const s = courseHoursView(rows[0]);
  // 限课时不限课次：只看有效期；限课次不限课时：只看课次，不再检查有效期。
  if (s.course_type === 'time') {
    if (s.valid_until && String(s.valid_until) < todayStr()) return '课程有效期已结束，不能继续预约';
    return null;
  }
  const total = Number(s.total_lessons || 0);
  const used = Number(s.used_lessons || 0);
  const ids = [...new Set((lessonIds || []).map(Number).filter(Boolean))];
  const [active] = await run(
    `SELECT COUNT(*) c FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
     WHERE ls.member_id=? AND l.course_id=? AND ls.status IN (1,2) AND l.slot_date>=CURDATE()
       AND ls.lesson_id NOT IN (?)`,
    [memberId, courseId, ids.length ? ids : [0]]
  );
  const available = Math.max(total - used - Number(active[0]?.c || 0), 0);
  if (available < ids.length) return `剩余课次不足，当前可预约 ${available} 节`;
  return null;
}

// 管理员：新建
api.post('/api/admin/courses', authenticate, requireRole('admin'), async (req, res) => {
  const { title, category, description, cover_image, photos, price, duration_min, total_lessons, teacher_id, status, sort } = req.body;
  const lc = validLessonCount(total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const limits = courseLimitsOf(req.body || {});
  if (!limits.ok) return res.status(400).json({ error: limits.error });
  // 限课时课程不设总课次；限课次课程不设有效期（由 courseLimitsOf 兜底）
  const lessons = limits.courseType === 'time' ? 0 : lc.value;
  const photoJson = coursePhotosOf(photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  const duration = courseDurationOf(duration_min);
  const r = await q(
    `INSERT INTO courses (title,category,description,cover_image,photos,price,duration_min,total_lessons,unlimited_lessons,valid_months,hours,teacher_id,status,sort)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [title, category, description, cover_image, photoJson, price || 0, duration,
     lessons, limits.unlimited, limits.validMonths, courseHoursOf(duration, lessons), teacher_id || null, status ?? 1, sort || 0]
  );
  res.json({ ok: true, id: r.insertId });
});
// 管理员：更新
api.put('/api/admin/courses/:id', authenticate, requireRole('admin'), async (req, res) => {
  const b = req.body;
  const lc = validLessonCount(b.total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const limits = courseLimitsOf(b);
  if (!limits.ok) return res.status(400).json({ error: limits.error });
  const lessons = limits.courseType === 'time' ? 0 : lc.value;
  const duration = courseDurationOf(b.duration_min);
  const photoJson = coursePhotosOf(b.photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  await q(
    `UPDATE courses SET title=?,category=?,description=?,cover_image=?,photos=?,price=?,duration_min=?,total_lessons=?,unlimited_lessons=?,valid_months=?,hours=?,teacher_id=?,status=?,sort=? WHERE id=?`,
    [b.title, b.category, b.description, b.cover_image, photoJson, b.price, duration,
     lessons, limits.unlimited, limits.validMonths, courseHoursOf(duration, lessons), b.teacher_id, b.status, b.sort, req.params.id]
  );
  res.json({ ok: true });
});
// 管理员：删除课程
// 已打卡课次不可变更：外键 fk_lesson_course 是 ON DELETE SET NULL，删课程会把已打卡课次的 course_id 抹成 NULL，
// 等于变相变更了考勤依据。若被已打卡课次引用，先拒绝并提示撤销打卡。
api.delete('/api/admin/courses/:id', authenticate, requireRole('admin'), async (req, res) => {
  const [used] = await q(
    `SELECT COUNT(*) c FROM lessons l JOIN lesson_checkins ck ON ck.lesson_id=l.id WHERE l.course_id=?`,
    [req.params.id]
  );
  if (Number(used.c) > 0)
    return res.status(400).json({ error: '该课程已被已打卡课次使用，请先撤销相关打卡后再删除' });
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
  res.json(withCourseType(rows));
});
// 教师：提交新课申请（status=2 待审核）
api.post('/api/teacher/courses', authenticate, requireRole('teacher'), async (req, res) => {
  const { title, category, description, cover_image, photos, price, duration_min, total_lessons, sort } = req.body;
  const lc = validLessonCount(total_lessons);
  if (!lc.ok) return res.status(400).json({ error: lc.error });
  const limits = courseLimitsOf(req.body || {});
  if (!limits.ok) return res.status(400).json({ error: limits.error });
  const lessons = limits.courseType === 'time' ? 0 : lc.value;
  const photoJson = coursePhotosOf(photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  const duration = courseDurationOf(duration_min);
  const r = await q(
    `INSERT INTO courses (title,category,description,cover_image,photos,price,duration_min,total_lessons,unlimited_lessons,valid_months,hours,teacher_id,status,sort)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,2,?)`,
    [title, category, description, cover_image, photoJson, price || 0, duration,
     lessons, limits.unlimited, limits.validMonths, courseHoursOf(duration, lessons), req.user.teacherId, sort || 0]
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
  const limits = courseLimitsOf(b);
  if (!limits.ok) return res.status(400).json({ error: limits.error });
  const lessons = limits.courseType === 'time' ? 0 : lc.value;
  const duration = courseDurationOf(b.duration_min);
  const photoJson = coursePhotosOf(b.photos);
  if (photoJson === null) return res.status(400).json({ error: '课程照片格式错误' });
  // 缺省值显式转空串，避免字段未提交时被写成 NULL（两端表单都会全量提交）
  await q(
    `UPDATE courses SET title=?,category=?,description=?,cover_image=?,photos=?,duration_min=?,total_lessons=?,unlimited_lessons=?,valid_months=?,hours=? WHERE id=?`,
    [title, String(b.category ?? ''), String(b.description ?? ''), String(b.cover_image ?? ''), photoJson, duration,
     lessons, limits.unlimited, limits.validMonths, courseHoursOf(duration, lessons), req.params.id]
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
  // 取数字段与计算口径统一到 course-hours-view：课程管理 / 学生管理 / 学员端共用同一实现。
  // approved_at 与学生管理一致取 MAX(reviewed_at)，避免重复报名时两页默认有效期不同。
  const students = await q(
    `SELECT m.id, m.name, m.phone, e.id AS enrollment_id,
            sh.total_lessons, sh.used_lessons, sh.valid_until,
            sh.total_hours, sh.used_hours,
            c.unlimited_lessons AS course_unlimited, c.valid_months, c.total_lessons AS course_total,
            (SELECT MAX(e2.reviewed_at) FROM enrollments e2
              WHERE e2.member_id=m.id AND e2.course_id=c.id AND e2.status=1) AS approved_at,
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
  const view = courseHoursViewMany(students);
  // 课次分布已统一到「上课记录」页：由 records 接口按同一筛选条件生成
  return { course: withCourseType(course), students: view };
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

// 管理员：全部学生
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
  let scopeSql = '', scopeP: any[] = [];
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
function recordsQuery(user: any, filters: any = {}) {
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
  const p: any[] = [];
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
  const sets: any[] = [], p: any[] = [];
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
// 删除教室：先解除统一数据源 lessons 的引用，避免历史课表丢失教室信息。
// 但已打卡课次的教室属于考勤依据，不允许被置空（含外键 ON DELETE SET NULL 的间接变更），先拒绝并提示撤销打卡。
api.delete('/api/admin/classrooms/:id', authenticate, requireRole('admin'), async (req, res) => {
  const [used] = await q(
    `SELECT COUNT(*) c FROM lessons l JOIN lesson_checkins ck ON ck.lesson_id=l.id WHERE l.classroom_id=?`,
    [req.params.id]
  );
  if (Number(used.c) > 0)
    return res.status(400).json({ error: '该教室已被已打卡课次使用，请先撤销相关打卡后再删除' });
  await q('UPDATE lessons SET classroom_id=NULL WHERE classroom_id=?', [req.params.id]);
  await q('DELETE FROM classrooms WHERE id=?', [req.params.id]);
  res.json({ ok: true });
});

// ================= 概览统计 + 图表聚合 =================
// 统一走 lessons + lesson_students + lesson_checkins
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
const LESSON_SELECT = `
  SELECT l.id, l.series_id, l.source, l.semester_id, l.course_id,
         COALESCE(l.title, c.title) AS title,
         l.teacher_id, t.name AS teacher_name,
         l.classroom_id, cr.name AS classroom_name,
         l.slot_date, l.start_time, l.end_time, l.remark, l.lesson_status,
         ck.id AS checkin_id, ck.type AS checkin_type, ck.checked_at, ck.note AS checkin_note
  FROM lessons l
  LEFT JOIN courses c ON c.id=l.course_id
  LEFT JOIN teachers t ON t.id=l.teacher_id
  LEFT JOIN classrooms cr ON cr.id=l.classroom_id
  LEFT JOIN lesson_checkins ck ON ck.lesson_id=l.id`;

const normLessonTime = (t) => {
  const s = String(t || '').trim();
  return s.length === 5 ? `${s}:00` : s.slice(0, 8);
};

async function lessonStudentsMap(ids) {
  const map = {};
  const uniq = [...new Set(ids.map(Number).filter(Boolean))];
  if (!uniq.length) return map;
  const rows = await q(
    `SELECT ls.lesson_id, ls.member_id, ls.status, m.name
     FROM lesson_students ls LEFT JOIN members m ON m.id=ls.member_id
     WHERE ls.lesson_id IN (?) ORDER BY ls.member_id`, [uniq]
  );
  for (const r of rows) {
    (map[r.lesson_id] ||= []).push({
      id: Number(r.member_id), name: r.name || `学员${r.member_id}`, status: Number(r.status),
    });
  }
  return map;
}

// 统一对外 lesson 结构：两端快照与接口都使用这一份字段
function shapeLesson(l, students: any[] = []) {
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
    // 已打卡：排课页置灰且锁定编辑/删除，需先撤销打卡才能变更
    checked: !!l.checkin_id,
    checkinType: l.checkin_id ? String(l.checkin_type || 'normal') : '',
    checkedAt: l.checked_at || null,
    checkinNote: l.checkin_note || null,
    students: students.map((s) => ({ id: Number(s.id), name: s.name })),
    student_ids: students.map((s) => Number(s.id)),
  };
}

// setLessonStudents 统一由 lessons.js 导出（见顶部 import），避免两处实现漂移。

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

  // 管理员：小程序里可代任意教师排课（教师侧页面顶部可切换教师）
  if (role === 'admin') {
    const token = signToken({
      uid: u.id, username: u.username, role: 'admin', teacherId: null, memberId: null,
      pwdFp: passwordFingerprint(u.password),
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
    pwdFp: passwordFingerprint(u.password),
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
  const lessonIds = Array.isArray(b.lessonIds) && b.lessonIds.length
    ? [...new Set(b.lessonIds.map(Number).filter(Boolean))]
    : [];
  if (!teacherId) return res.status(400).json({ error: '缺少必要参数' });
  if (!lessonIds.length) return res.status(400).json({ error: '请先选择至少一个课次' });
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
    const targets: any[] = [];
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
    const quotaErr = await bookingQuotaError(req.user.memberId, courseId, targets.map((x) => x.id), conn);
    if (quotaErr) { await conn.rollback(); return res.status(409).json({ error: quotaErr }); }
    const created: any[] = [];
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
// 「我的预约」同时展示预约成功(status=2)与预约中(status=1)：
// 提交申请后 lesson_students.status=1，旧接口只查 status=2，学生跳过来看到 0 条。
api.get('/api/app/bookings', authenticate, requireRole('student'), async (req, res) => {
  const rows = await q(
    `SELECT l.id, l.slot_date, l.start_time, l.end_time, l.course_id,
            COALESCE(l.title, c.title) AS title, t.name AS teacher_name, cr.name AS classroom_name,
            ls.status AS booking_status,
            EXISTS(SELECT 1 FROM lesson_checkins ck WHERE ck.lesson_id=l.id AND ck.type IN ('normal','makeup')) AS checked_in
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     WHERE ls.member_id=? AND ls.status IN (1,2)
     ORDER BY l.slot_date DESC,l.start_time DESC`,
    [req.user.memberId]
  );
  const today = todayStr();
  res.json(rows.map((r) => {
    const status = Number(r.booking_status);
    // 已打卡（正常/补打卡）的课次视为已完成：不能取消，否则课时台账与上课记录会错乱
    const done = Number(r.checked_in) > 0;
    return {
      id: r.id, slot_date: r.slot_date, start_time: normLessonTime(r.start_time), end_time: normLessonTime(r.end_time),
      course_title: r.title, course_id: r.course_id, duration_min: null, cover_image: null,
      teacher_name: r.teacher_name, teacher_avatar: null, classroom_name: r.classroom_name,
      status, checked_in: done, startText: hhmm(r.start_time), endText: hhmm(r.end_time),
      statusText: done ? '课程已完成' : status === 1 ? '预约中' : '预约成功',
      canCancel: r.slot_date >= today && !done,
    };
  }));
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
    // 服务端硬校验：前端 canCancel 只是展示层，直接调接口同样不能取消已打卡/已过期的课次
    const [checked] = await conn.query(
      "SELECT 1 FROM lesson_checkins WHERE lesson_id=? AND type IN ('normal','makeup') LIMIT 1", [l.id]
    );
    if (checked.length) {
      await conn.rollback();
      return res.status(400).json({ error: '课程已完成打卡，不能取消预约' });
    }
    if (l.slot_date < todayStr()) {
      await conn.rollback();
      return res.status(400).json({ error: '课程日期已过，不能取消预约' });
    }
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

// 小程序订阅消息：下发齐全的模板 ID（配置缺失时用内置兜底补齐），授权结果按课次记账。
// 当天 07:00 / 前一天 22:00 共用日程提醒模板 ID，按 templateId 去重，避免小程序授权接口收到重复 ID。
api.get('/api/app/subscribe/templates', authenticate, requireRole('student'), (req, res) => {
  res.json(subscribeTemplateList());
});
// 学员订阅状态：必须是「全部必备模板都有可用额度」才算订阅齐全。
// 只授权其中一类（如仅考勤、未课前提醒）会导致另一类消息无额度发不出去，此时返回 false 继续引导补齐。
// 报名/预约页进入时预取缓存，点击时在手势内同步判断是否要引导订阅。
api.get('/api/app/subscribe/status', authenticate, requireRole('student'), async (req, res) => {
  // 按 template_key 汇总真实可用额度（通用额度 lesson_id=0 与课次专属额度都算）。
  // 原来的 GROUP BY 只取键、不 SUM，导致「有一条额度记录」就被当成订阅齐全，
  // 额度实际已用完时仍返回 subscribed=true，前端据此显示成功 —— 必须改为统计条数。
  const [rows] = await pool.query(
    'SELECT template_key, SUM(quota) AS quota FROM subscribe_quota WHERE member_id=? AND quota>0 GROUP BY template_key',
    [req.user.memberId]
  );
  const quotaByKey = {};
  for (const r of rows || []) quotaByKey[r.template_key] = Number(r.quota) || 0;
  const missing = REQUIRED_TEMPLATE_KEYS.filter((k) => !(quotaByKey[k] > 0));
  // 每节课会各发一条 checkin / remind_time_one / remind_time_two，
  // 可取的最小轮数受额度最少的一类限制，作为「还能覆盖多少节课」的口径返回前端展示。
  const perLesson = REQUIRED_TEMPLATE_KEYS.length
    ? Math.min(...REQUIRED_TEMPLATE_KEYS.map((k) => quotaByKey[k] || 0))
    : 0;
  const totalQuota = Object.keys(quotaByKey).reduce((a, k) => a + (quotaByKey[k] || 0), 0);
  res.json({ subscribed: missing.length === 0, missing, quotaByKey, perLesson, totalQuota });
});
api.post('/api/app/subscribe/grant', authenticate, requireRole('student'), async (req, res) => {
  const lessonIds = Array.isArray(req.body?.lessonIds) ? req.body.lessonIds : [];
  const templateIds = Array.isArray(req.body?.templateIds) ? req.body.templateIds : [];
  const r = await grantQuota(req.user.memberId, lessonIds, templateIds);
  res.json({ ok: true, ...r });
});
// 取消订阅：清空该学员全部订阅额度（通用 + 课次专属），使后续提醒不再发送。
// 微信没有程序化取消授权的 API，服务端额度清零即等于停止推送；微信侧「总是保持」
// 的授权由前端引导用户到「服务通知」里关闭。notification_log 去重记录保留，
// 避免重新订阅后对同一节课重复补发。
api.post('/api/app/subscribe/cancel', authenticate, requireRole('student'), async (req, res) => {
  const [r] = await pool.query('DELETE FROM subscribe_quota WHERE member_id=?', [req.user.memberId]);
  res.json({ ok: true, removed: Number(r && r.affectedRows || 0) });
});

// ---------- 教师：概览 / 已上架课程 / 可约时段 / 学生预约 ----------
// 与网页端教师概览共用 teacherOverviewStats，避免两端数字口径不一致。
api.get('/api/app/teacher/overview', authenticate, requireRole('teacher'), async (req, res) => {
  res.json(await teacherOverviewStats(req.user.teacherId));
});

// 教师本人可见名下全部课程（含待审核/未通过），便于在「我的课程」跟踪申请状态；
// 管理员指定 teacherId 代看时仍只取已上架课程，避免管理视图被申请单污染。
api.get('/api/app/teacher/courses', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const tid = await teacherScope(req, req.query.teacherId);
  if (!tid) return res.json([]);
  const onlyPublished = req.user.role !== 'teacher';
  const rows = await q(
    `SELECT c.id,c.title,c.category,c.description,c.cover_image,c.duration_min,c.total_lessons,c.hours,c.status,c.teacher_id,
            c.unlimited_lessons,c.valid_months,
            t.name AS teacher_name,
            (SELECT COUNT(*) FROM lessons l WHERE l.course_id=c.id AND l.lesson_status='normal' AND l.slot_date>=CURDATE()) AS open_slots,
            (SELECT COUNT(*) FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.course_id=c.id AND l.slot_date>=CURDATE()) AS upcoming
     FROM courses c LEFT JOIN teachers t ON c.teacher_id=t.id
     WHERE c.teacher_id=? ${onlyPublished ? 'AND c.status=1' : ''} ORDER BY c.sort,c.id`,
    [tid]
  );
  res.json(withCourseType(rows));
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

// 批量关闭时段：教师本人可关闭自己的时段（含已预约的：会先取消该预约并通知学员；已打卡课次保留）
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
    // 先过滤出本人课次：名单/打卡/课时回滚若用原始 ids，传入他人课次 id 时会出现
    // 「课没删掉但名单/打卡/课时被清空」的越权破坏。
    const [own] = await conn.query('SELECT id FROM lessons WHERE id IN (?) AND teacher_id=?', [ids, tid]);
    const ownIds = own.map((x) => x.id);
    if (!ownIds.length) {
      await conn.commit();
      return res.json({ ok: true, deleted: 0, canceled: 0, skippedCheckedIn: 0 });
    }
    // 已打卡课次是考勤与扣课依据，禁止关闭/删除；只处理未打卡课次。
    const [checkedRows] = await conn.query(
      'SELECT DISTINCT lesson_id FROM lesson_checkins WHERE lesson_id IN (?)', [ownIds]
    );
    const checked = new Set(checkedRows.map((x) => Number(x.lesson_id)));
    const deletableIds = ownIds.filter((id) => !checked.has(Number(id)));
    const skippedCheckedIn = ownIds.length - deletableIds.length;
    if (!deletableIds.length) {
      await conn.commit();
      return res.json({ ok: true, deleted: 0, canceled: 0, skippedCheckedIn });
    }
    const [booked] = await conn.query(
      `SELECT ls.member_id, l.id AS lesson_id, l.slot_date, l.start_time
       FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
       WHERE l.id IN (?)`,
      [deletableIds]
    );
    await rollbackLessonHoursBatch(deletableIds, conn);
    await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [deletableIds]);
    await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [deletableIds]);
    const [r] = await conn.query('DELETE FROM lessons WHERE id IN (?)', [deletableIds]);
    if (booked.length) {
      const msgRows = booked.map((b) => [
        b.member_id, 'booking_cancel', '课程安排已调整',
        `教师调整了 ${b.slot_date} ${hhmm(b.start_time)} 的课程安排，原课程已取消，请选择其它时间。`, b.lesson_id,
      ]);
      await conn.query(`INSERT INTO messages (member_id,type,title,content,related_id) VALUES ?`, [msgRows]);
    }
    await conn.commit();
    res.json({ ok: true, deleted: r.affectedRows || 0, canceled: booked.length, skippedCheckedIn });
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
api.delete('/api/app/teacher/slots', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, deleteTeacherSlots);

// 一键重置：删除该教师某一学期（或任意日期范围）内的可约时段（已打卡课次保留），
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
    // 已打卡课次不参与重置：考勤记录与学员名单必须保留。
    let checked = new Set();
    if (ids.length) {
      const [checkedRows] = await conn.query(
        'SELECT DISTINCT lesson_id FROM lesson_checkins WHERE lesson_id IN (?)', [ids]
      );
      checked = new Set(checkedRows.map((x) => Number(x.lesson_id)));
    }
    const deletableIds = ids.filter((id) => !checked.has(Number(id)));
    const skippedCheckedIn = ids.length - deletableIds.length;
    let canceled = 0;
    if (deletableIds.length) {
      const [affected] = await conn.query(
        `SELECT ls.member_id, l.id, l.slot_date, l.start_time
         FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id WHERE l.id IN (?)`, [deletableIds]
      );
      await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [deletableIds]);
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [deletableIds]);
      for (const a of affected) {
        await conn.query(
          `INSERT INTO messages (member_id,type,title,content,related_id)
           VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
          [a.member_id, `教师重置了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.id]
        );
        canceled++;
      }
      await conn.query('DELETE FROM lessons WHERE id IN (?) AND teacher_id=?', [deletableIds, tid]);
    }
    await conn.commit();
    res.json({ ok: true, deleted: deletableIds.length, canceled, skippedCheckedIn, from, to });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// 整张课表替换：客户端提交学期内「最终的完整课表」，服务端自行 diff 对齐，客户端不再传 removes/items。
// 这样快照与保存的数据结构完全一致（都是整张课表），且不再依赖客户端传来的旧 slot id（快照跨保存后 id 会失效）。
// 对齐规则（按 date + start_time 为身份）：
//   - 提交里有、库里也有 → 复用原行（保住预约/status），仅更新 end/course/classroom
//   - 提交里有、库里没有 → 新增
//   - 库里有、提交里没有 → 删除并取消预约、通知学员（等价于用户删掉了该时段）
//   - 已打卡课次 → 整体锁定：既不更新也不删除，名单原样保留
api.post('/api/app/teacher/slots/replace', authenticate, requireRole('teacher', 'admin'), teacherWriteOnly, async (req, res) => {
  const b = req.body || {};
  const tid = await teacherScope(req, b.teacherId);
  if (!tid) return res.status(400).json({ error: '未指定教师' });
  const { from, to } = b;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || '')))
    return res.status(400).json({ error: `课表日期范围错误（from=${from || '空'}, to=${to || '空'}）` });
  if (String(from) > String(to)) return res.status(400).json({ error: `开始日期不能晚于结束日期（${from} > ${to}）` });
  // 两端数据模式一致：快照与保存都提交同一份 lessons 数组（snake_case）。
  const raw = Array.isArray(b.lessons) ? b.lessons : [];

  // 课程归属与时段合法性先校验，避免事务中途失败
  const courseIds = [...new Set(raw.map((s) => Number(s.course_id)).filter(Boolean))];
  const courses = courseIds.length
    ? await q('SELECT id,teacher_id,status FROM courses WHERE id IN (?)', [courseIds])
    : [];
  const courseMap = new Map<string, any>(courses.map((c) => [String(c.id), c]));
  const normalized: any[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    const date = String(s.slot_date || '');
    // 带上第几条与具体日期/范围，管理员日志里能直接定位是哪节课越界
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > to)
      return res.status(400).json({ error: `课表日期超出范围（第${i + 1}条 ${date || '空'}，允许 ${from}~${to}）` });
    const cid = Number(s.course_id) || 0;
    if (cid) {
      const c = courseMap.get(String(cid));
      if (!c || c.status !== 1 || String(c.teacher_id) !== String(tid))
        return res.status(403).json({ error: `只能安排该教师名下已上架课程（第${i + 1}条 课程${cid}）` });
    }
    const startV = s.start_time, endV = s.end_time;
    const st = minOf(startV);
    let en = minOf(endV);
    // 历史课次 end_time 可能为 NULL（shapeLesson 补成空串，小程序基线 composeSchedule 直接透传），
    // 空串会被 minOf 解析成 0 从而 en<=st 报 400。仅当 end 确实为空时按 1 小时补出结束时间，
    // 避免整学期保存被一条老数据卡死；非空的非法值（如 00:00）仍然如实报错，不掩盖脏数据。
    if (!String(endV == null ? '' : endV).trim() && Number.isFinite(st)) en = st + 60;
    if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st || en - st < MIN_LESSON_LEN || st < 6 * 60 || en > 24 * 60)
      return res.status(400).json({ error: `课表时段不合法（第${i + 1}条 ${date} ${startV || ''}-${endV == null || endV === '' ? '空' : endV}）` });
    // 名单只读 student_ids（唯一保存字段）
    const students = Array.isArray(s.student_ids)
      ? s.student_ids.map((x) => (x && typeof x === 'object' ? x.id : x)).filter((x) => x != null)
      : null;
    normalized.push({
      id: Number(s.id) || 0,   // 已创建课次带原 id：改时间时据此原地更新，而不是删旧建新
      date, st, en, cid, roomId: Number(s.classroom_id) || 0,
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
    const byKey = new Map<string, any>(existing.map((r) => [`${r.slot_date}|${hhmm(r.start_time)}`, r]));
    const byId = new Map<string, any>(existing.map((r) => [String(r.id), r]));
    // 已打卡课次整体锁定：时间、课程、教室、名单都不允许被整表保存覆盖。
    let checked = new Set();
    if (existing.length) {
      const [checkedRows] = await conn.query(
        'SELECT DISTINCT lesson_id FROM lesson_checkins WHERE lesson_id IN (?)',
        [existing.map((r) => r.id)]
      );
      checked = new Set(checkedRows.map((x) => Number(x.lesson_id)));
    }
    const kept = new Set();
    let skipped = 0, locked = 0;

    // 2) 同一批里重复的 date|start 只保留第一条
    const seen = new Set();
    const deduped: any[] = [];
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
      // 已打卡课次只允许原样保留，不执行 UPDATE，也不覆盖学生名单。
      if (old && checked.has(Number(old.id))) {
        kept.add(old.id);
        locked++;
        continue;
      }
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
      // 学生名单：显式带 student_ids 才覆盖；基线不带则保留库中已有名单。
      // 已打卡课次的名单是考勤/扣课依据，保存课表不得覆盖（要改先撤销打卡）。
      if (s.students !== undefined) {
        const [checked] = await conn.query('SELECT 1 FROM lesson_checkins WHERE lesson_id=? LIMIT 1', [lessonId]);
        if (!checked.length) {
          // 用保存点包住名单写入：即便某段名单写入失败，也不能留下「删了旧名单、新名单没写进去」的半成品
          await conn.query('SAVEPOINT roster_write');
          try {
            await setLessonStudents(conn, lessonId, s.students);
            await conn.query('RELEASE SAVEPOINT roster_write');
          } catch {
            await conn.query('ROLLBACK TO SAVEPOINT roster_write');
            await conn.query('RELEASE SAVEPOINT roster_write');
            assignFail++;
          }
        }
      }
    }

    // 4) 库里有、最终课表里没有的时段：删除课程及其学生/打卡关联，并通知被取消的学生。
    //    已打卡课次的整体锁定必须在这里兜底：即使它本次没有被提交（漏传/故意不传），
    //    也绝不能删除——否则一次整表保存就能删掉已打卡课次及其打卡记录（fk_ck_lesson 级联），
    //    与「已打卡不可覆盖/删除/变更，除非先撤销打卡」冲突。未提交的已打卡课次计入 locked。
    const delIds = existing
      .map((r) => r.id)
      .filter((id) => {
        if (kept.has(id)) return false;
        if (checked.has(Number(id))) { kept.add(id); locked++; return false; }
        return true;
      });
    let canceled = 0;
    if (delIds.length) {
      // 纵深防御：删除前再查一次打卡记录（覆盖事务期间并发打卡的情况），已打卡的一律不删、不通知。
      const [guardChecked] = await conn.query(
        'SELECT DISTINCT lesson_id FROM lesson_checkins WHERE lesson_id IN (?)', [delIds]
      );
      const guardSet = new Set(guardChecked.map((x: any) => Number(x.lesson_id)));
      const safeDelIds = delIds.filter((id) => !guardSet.has(Number(id)));
      const lockedByGuard = delIds.length - safeDelIds.length;
      locked += lockedByGuard;
      if (safeDelIds.length) {
        const [affected] = await conn.query(
          `SELECT ls.member_id, ls.lesson_id, l.slot_date, l.start_time
           FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
           WHERE ls.lesson_id IN (?)`, [safeDelIds]
        );
        await rollbackLessonHoursBatch(safeDelIds, conn);
        await conn.query('DELETE FROM lesson_students WHERE lesson_id IN (?)', [safeDelIds]);
        await conn.query('DELETE FROM lesson_checkins WHERE lesson_id IN (?)', [safeDelIds]);
        await conn.query('DELETE FROM lessons WHERE id IN (?) AND teacher_id=?', [safeDelIds, tid]);
        for (const a of affected) {
          await conn.query(
            `INSERT INTO messages (member_id,type,title,content,related_id)
             VALUES (?, 'booking_cancel', '课程安排已调整', ?, ?)`,
            [a.member_id, `教师调整了 ${a.slot_date} ${hhmm(a.start_time)} 的课程安排，原课程已取消。`, a.lesson_id]
          );
          canceled++;
        }
      }
      delIds.length = 0;
      delIds.push(...safeDelIds);
    }

    await conn.commit();
    res.json({ ok: true, created, updated, deleted: delIds.length, canceled, skipped, locked, assignFail, total: normalized.length });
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
      'SELECT id,course_id FROM lessons WHERE teacher_id=? AND slot_date=? AND start_time=? FOR UPDATE',
      [tid, slotDate, stHms]
    );
    if (!lessons.length) { await conn.rollback(); return res.status(404).json({ error: '该时段不存在，请先保存课表' }); }
    const lessonId = lessons[0].id;
    const [checked] = await conn.query('SELECT 1 FROM lesson_checkins WHERE lesson_id=? LIMIT 1', [lessonId]);
    if (checked.length) {
      await conn.rollback();
      return res.status(400).json({ error: '该课次已打卡，请先撤销打卡后再更换学员' });
    }
    if (lessons[0].course_id) {
      const quotaErr = await bookingQuotaError(memberId, lessons[0].course_id, [lessonId], conn);
      if (quotaErr) { await conn.rollback(); return res.status(409).json({ error: quotaErr }); }
    }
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

// ---------- 预约审核（网页端管理员/教师 + 小程序教师端共用） ----------
// status：1 预约中（待审核） / 2 已确认 / 3 已拒绝。学员主动取消是直接删除名单行，不占 3。
const BOOKING_STATUS_TEXT = { 1: '预约中', 2: '已确认', 3: '已拒绝' };

async function listBookingRequests({ status, teacherId }) {
  const where = ["ls.status IN (1,2,3)", "l.lesson_status='normal'"];
  const p: any[] = [];
  if (status !== undefined && status !== null && status !== '') { where.push('ls.status=?'); p.push(status); }
  if (teacherId) { where.push('l.teacher_id=?'); p.push(teacherId); }
  const rows = await q(
    `SELECT ls.lesson_id AS id, ls.member_id, ls.status AS booking_status,
            ls.requested_at, ls.approved_at,
            DATE_FORMAT(ls.requested_at,'%Y-%m-%d %H:%i') AS requested_text,
            DATE_FORMAT(ls.approved_at,'%Y-%m-%d %H:%i') AS approved_text,
            l.slot_date, l.start_time, l.end_time, l.teacher_id,
            COALESCE(l.title,c.title) AS course_title,
            cr.name AS classroom_name, t.name AS teacher_name,
            m.name AS member_name, m.phone AS member_phone, m.avatar AS member_avatar
     FROM lesson_students ls
     JOIN lessons l ON l.id=ls.lesson_id
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     LEFT JOIN members m ON m.id=ls.member_id
     WHERE ${where.join(' AND ')}
     ORDER BY FIELD(ls.status,1,2,3), l.slot_date DESC, l.start_time DESC, ls.lesson_id DESC`,
    p
  );
  return rows.map((r) => ({
    ...r,
    status: Number(r.booking_status),
    statusText: BOOKING_STATUS_TEXT[r.booking_status] || '未知',
    startText: hhmm(r.start_time), endText: hhmm(r.end_time),
  }));
}

// 通用审核：教师只能审本人课次，管理员可审全部；通过前校验该课次尚无其他已确认预约。
async function reviewBookingRequest(lessonId, memberId, user, action, note = '') {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const ownSql = user.role === 'teacher'
      ? 'SELECT id,course_id FROM lessons WHERE id=? AND teacher_id=? FOR UPDATE'
      : 'SELECT id,course_id FROM lessons WHERE id=? FOR UPDATE';
    const ownParams = user.role === 'teacher' ? [lessonId, user.teacherId] : [lessonId];
    const [rows] = await conn.query(ownSql, ownParams);
    if (!rows.length) {
      await conn.rollback();
      const isTeacher = user.role === 'teacher';
      return { error: isTeacher ? '只能审核本人课次的预约' : '课次不存在', code: isTeacher ? 403 : 404 };
    }
    const [mine] = await conn.query(
      'SELECT status FROM lesson_students WHERE lesson_id=? AND member_id=? FOR UPDATE', [lessonId, memberId]
    );
    if (!mine.length || Number(mine[0].status) !== 1) {
      await conn.rollback();
      return { error: '预约申请不存在或已处理', code: 400 };
    }
    const status = action === 'approve' ? 2 : 3;
    if (status === 2) {
      const [taken] = await conn.query(
        'SELECT 1 FROM lesson_students WHERE lesson_id=? AND member_id<>? AND status=2 LIMIT 1', [lessonId, memberId]
      );
      if (taken.length) { await conn.rollback(); return { error: '该课次已有确认的预约', code: 409 }; }
      if (rows[0].course_id) {
        const quotaErr = await bookingQuotaError(memberId, rows[0].course_id, [lessonId], conn);
        if (quotaErr) { await conn.rollback(); return { error: quotaErr, code: 409 }; }
      }
    }
    await conn.query(
      'UPDATE lesson_students SET status=?, approved_at=? WHERE lesson_id=? AND member_id=?',
      [status, status === 2 ? new Date() : null, lessonId, memberId]
    );
    const content = status === 2
      ? '您的预约申请已通过审核，请准时到课。'
      : `您的预约申请未通过审核${note ? '：' + note : ''}。`;
    await conn.query(
      `INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,?,?,?,?)`,
      [memberId, status === 2 ? 'booking_success' : 'booking_cancel',
       status === 2 ? '预约已通过' : '预约未通过', content, lessonId]
    );
    await conn.commit();
    return { ok: true, status, statusText: BOOKING_STATUS_TEXT[status] };
  } catch (e) {
    await conn.rollback();
    return { error: e.message, code: 500 };
  } finally {
    conn.release();
  }
}

// 小程序教师端：沿用原接口，行为不变（不传备注）
api.post('/api/app/teacher/bookings/:lessonId/review', authenticate, requireRole('teacher'), async (req, res) => {
  const lessonId = Number(req.params.lessonId);
  const memberId = Number(req.body?.memberId);
  const action = String(req.body?.action || '');
  if (!lessonId || !memberId || !['approve', 'reject'].includes(action)) {
    return res.status(400).json({ error: '缺少必要参数' });
  }
  const r = await reviewBookingRequest(lessonId, memberId, req.user, action);
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
  res.json(r);
});

// 网页端管理员 / 教师：预约审核列表、统计、审核（与报名审核同页不同分区）
api.get('/api/admin/bookings', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const teacherId = req.user.role === 'teacher' ? req.user.teacherId : (req.query.teacherId || null);
  res.json(await listBookingRequests({ status: req.query.status, teacherId }));
});

api.get('/api/admin/bookings/stats', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const teacherId = req.user.role === 'teacher' ? req.user.teacherId : (req.query.teacherId || null);
  const rows = await q(
    `SELECT ls.status, COUNT(*) c
     FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
     WHERE ls.status IN (1,2,3) AND l.lesson_status='normal'
       ${teacherId ? 'AND l.teacher_id=?' : ''}
     GROUP BY ls.status`,
    teacherId ? [teacherId] : []
  );
  const out = { total: 0, pending: 0, approved: 0, rejected: 0 };
  const key = { 1: 'pending', 2: 'approved', 3: 'rejected' };
  rows.forEach((r) => { out[key[r.status]] = r.c; out.total += r.c; });
  res.json(out);
});

api.put('/api/admin/bookings/:lessonId/review', authenticate, async (req, res) => {
  if (!['admin', 'teacher'].includes(req.user.role)) return res.status(403).json({ error: '无权限' });
  const lessonId = Number(req.params.lessonId);
  const memberId = Number(req.body?.memberId);
  const action = String(req.body?.action || '');
  const note = String(req.body?.note || '').slice(0, 200);
  if (!lessonId || !memberId || !['approve', 'reject'].includes(action))
    return res.status(400).json({ error: '缺少必要参数或无效的审核操作' });
  const r = await reviewBookingRequest(lessonId, memberId, req.user, action, note);
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
  res.json(r);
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
  // 报名通过：初始化该学员这门课的课时台账（有效期从审核通过日的次日与课程有效期月数推算）
  if (pass) {
    const [fresh] = await q('SELECT reviewed_at FROM enrollments WHERE id=?', [id]);
    await ensureCourseHours(row.member_id, row.course_id, fresh?.[0]?.reviewed_at);
  }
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
async function listEnrollments({ status, teacherId, memberId }: any): Promise<any> {
  const where = ['1=1'];
  const p: any[] = [];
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
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
  res.json(r);
});

// ---------- 小程序学员：课程列表（带我的报名状态） ----------
api.get('/api/app/courses', authenticate, requireRole('student'), async (req, res) => {
  // 可约时段一次性预聚合再 LEFT JOIN：统一从 lessons 统计，课程/时段变多也不会退化成逐课子查询。
  const rows = await q(
    `SELECT c.*, t.name AS teacher_name,
            COALESCE(os.open_slots,0) AS open_slots,
            e.status AS enroll_status, e.id AS enrollment_id, e.review_note,
            sh.total_lessons, sh.used_lessons, sh.valid_until,
            c.valid_months, c.total_lessons AS course_total,
            (SELECT MAX(e2.reviewed_at) FROM enrollments e2
              WHERE e2.member_id=? AND e2.course_id=c.id AND e2.status=1) AS approved_at,
            c.unlimited_lessons AS course_unlimited,
            sh.total_hours, sh.used_hours
     FROM courses c LEFT JOIN teachers t ON t.id=c.teacher_id
     LEFT JOIN (
       SELECT course_id, COUNT(*) AS open_slots
       FROM lessons
       WHERE lesson_status='normal' AND slot_date>=CURDATE() AND course_id IS NOT NULL
       GROUP BY course_id
     ) os ON os.course_id=c.id
     LEFT JOIN enrollments e ON e.course_id=c.id AND e.member_id=?
     LEFT JOIN student_course_hours sh ON sh.course_id=c.id AND sh.member_id=?
     WHERE c.status=1 ORDER BY c.sort,c.id`,
    [req.user.memberId, req.user.memberId, req.user.memberId]
  );
  res.json(courseHoursViewMany(rows).map((r: any) => {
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
  if (r.error) return res.status(r.code || 500).json({ error: r.error });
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

// 运维监控：埋点上报 / 接口耗时 / 操作审计 / 数据备份（管理端查询全部仅管理员）
mountOps(api, { authenticate, requireRole });

// 消息推送：管理员/教师给指定学员发站内消息 + 微信订阅消息
mountPush(api, { q, authenticate, requireRole, recordAudit });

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
  // 附带服务端调用栈，供前端/小程序上报到错误日志，避免只有一句「服务器内部错误」无法定位。
  // 已在此处记录到 error_logs(source=server)，这里再随响应返回让前端那条日志也带上，便于在后台一处看全。
  const serverStack = err && err.stack ? String(err.stack).slice(0, 2000) : '';
  res.status(500).json({ error: '服务器内部错误', detail, stack: serverStack });
});

// 只有一个前缀：/goldenkey/api/*（网页端、小程序都走这里）
app.use(API_PREFIX, api);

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
// 非破坏性补列/补表：已有环境缺新字段时自动补齐，绝不 DROP 表。
// 必须 await 完成后再监听，避免请求先进来命中旧表结构。
await ensureSchema().catch((e) => console.error('[schema] 自动补列失败：', e && e.message));
// 模板配置以管理后台为准；DB 读取失败时继续用环境变量兜底，不阻塞启动。
await loadTemplateConfig().catch((e) => console.error('[template-config] 加载失败，暂用环境变量：', e && e.message));
// 建表不阻塞启动：数据库异常时业务接口照常可用，失败只打 warn
ensureErrorLogsTable();
// 运维监控表：同上，新代码先部署也能自动建表；每小时清理过期采集数据
ensureOpsTables();
cleanupOpsTables();
setInterval(cleanupOpsTables, 60 * 60 * 1000).unref();
// 上课提醒（当天 07:00 / 前一天 22:00）：每天两个固定时刻触发，按 slot_date 精确查课；过期不补发。无模板配置时仍写站内消息。
startReminderScheduler();
app.listen(PORT, () => console.log(`🎹 GoldenKey server on http://localhost:${PORT}${API_PREFIX}/api`));
