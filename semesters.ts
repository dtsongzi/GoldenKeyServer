// ================= 学期 + 学生课程课时 =================
// 学期：管理员录入完整学期名称（如 2026-2027学年上学期）并指定日期范围；同一时刻仅一个「当前学期」。
// 课时：课程属性 hours（与学期无关）；每名学生每门课一条台账（总课时 / 已上课时，单位小时）。
//       报名审核通过时初始化台账；教师打卡时按该节课时长累加已上课时；管理员/教师可手动修正。
import pool from './db.js';

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const dateStr = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

// 报名通过后的第一天为起算日：截止日期 = 通过日期 + 1 天 + 课程有效期月数。
// valid_months <= 0 表示不限，返回 null。按 UTC 计算并做月末夹取，避免时区与 1/31 + 1 月溢出问题。
function addMonthsClamped(d: Date, months: number) {
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
  const target = new Date(Date.UTC(y, mo + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target;
}
export function defaultValidUntil(reviewedAt, validMonths) {
  const months = Number(validMonths || 0);
  if (!Number.isInteger(months) || months <= 0) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(reviewedAt || '').trim());
  if (!m || m[1] == null || m[2] == null || m[3] == null) return null;
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  const end = addMonthsClamped(start, months);
  return `${end.getUTCFullYear()}-${pad2(end.getUTCMonth() + 1)}-${pad2(end.getUTCDate())}`;
}

// 当前学期：优先取 is_current=1；没有时退回「今天所在且启用」的学期；再没有取最近的一个启用学期
export async function currentSemester() {
  const [rows] = await pool.query(
    `SELECT * FROM semesters WHERE status=1
     ORDER BY is_current DESC,
              CASE WHEN CURDATE() BETWEEN start_date AND end_date THEN 0 ELSE 1 END,
              start_date DESC LIMIT 1`
  );
  return rows[0] || null;
}

// 解析某日期所属学期（排课越界校验用）。
// 指定 semesterId 时：必须存在、启用，且日期落在该学期范围内。
// 未指定时：日期必须落在某个启用学期范围内；没有学期则拒绝排课，需管理员先创建。
export async function resolveSemesterSlot(slotDate, givenId) {
  const [all] = await pool.query('SELECT id,name,start_date,end_date,status FROM semesters ORDER BY start_date');
  const enabled = all.filter((s) => s.status === 1);
  if (!enabled.length) return { ok: false, error: '尚未创建学期，请先在「学期管理」创建学期后再排课' };

  if (givenId != null && givenId !== '') {
    const s = enabled.find((x) => String(x.id) === String(givenId));
    if (!s) return { ok: false, error: '所选学期不存在或已停用' };
    if (!dateOk(slotDate) || slotDate < s.start_date || slotDate > s.end_date) {
      return { ok: false, error: `上课日期需在该学期范围内（${s.start_date} ~ ${s.end_date}）` };
    }
    return { ok: true, semester_id: s.id };
  }

  const hit = enabled.find((s) => dateOk(slotDate) && slotDate >= s.start_date && slotDate <= s.end_date);
  if (!hit) {
    return { ok: false, error: '上课日期超出所有学期范围，请先创建对应学期或调整日期' };
  }
  return { ok: true, semester_id: hit.id };
}

// 报名审核通过时初始化课次台账：总课次取 courses.total_lessons，总时长取 courses.hours（仅教师统计）。
// 有效期按「报名通过后的第一天 + 课程有效期月数」自动得出；教师手动改过的值不会被覆盖。
// 已存在台账只补 0 / NULL 值，不覆盖管理员手工修正过的数据。
export async function ensureCourseHours(memberId, courseId, reviewedAt?: any) {
  if (!memberId || !courseId) return;
  const [c] = await pool.query(
    'SELECT hours,total_lessons,unlimited_lessons,valid_months FROM courses WHERE id=?', [courseId]
  );
  const hours = round2(c[0]?.hours || 0);
  const lessons = Number(c[0]?.total_lessons || 0);
  const unlimited = Number(c[0]?.unlimited_lessons || 0) === 1 ? 1 : 0;
  const months = Number(c[0]?.valid_months || 0);
  const validUntil = defaultValidUntil(reviewedAt || dateStr(new Date()), months);
  await pool.query(
    `INSERT INTO student_course_hours
       (member_id,course_id,total_lessons,unlimited_lessons,valid_until,used_lessons,total_hours,used_hours)
     VALUES (?,?,?,?,?,0,?,0)
     ON DUPLICATE KEY UPDATE
       total_lessons = CASE WHEN total_lessons=0 THEN VALUES(total_lessons) ELSE total_lessons END,
       unlimited_lessons = VALUES(unlimited_lessons),
       valid_until = COALESCE(valid_until, VALUES(valid_until)),
       total_hours = CASE WHEN total_hours=0 THEN VALUES(total_hours) ELSE total_hours END`,
    [memberId, courseId, lessons, unlimited, validUntil, hours]
  );
}

// 打卡 / 撤销打卡时增减课次台账：used_lessons +1/-1（对外口径），used_hours 同时按节时长累计（仅教师统计）。
// 学员取消/教师取消不调用本函数，因此不扣学员课次数。
export async function adjustUsedHoursByLesson(lessonId, direction, conn: any = null) {
  // conn 由调用方传入时，所有语句都走同一事务连接（打卡/撤销打卡与台账累加必须原子）；
  // 未传则退回连接池，兼容手工修正等独立调用。
  const run = (sql, params) => conn ? conn.query(sql, params) : pool.query(sql, params);
  const [rows] = await run(
    `SELECT l.id, l.course_id, l.slot_date, l.start_time, l.end_time
     FROM lessons l WHERE l.id=?`, [lessonId]
  );
  if (!rows.length) return 0;
  const l = rows[0];
  if (!l.course_id) return 0; // 没有归属课程，无法归集台账
  const hours = round2((minOfTime(l.end_time) - minOfTime(l.start_time)) / 60);
  // 与打卡写入口径统一：只有已确认（status=2）的学员才扣课次。
  // 之前用 IN (1,2) 会把「预约中」的学员也算进课次消耗，导致未确认就扣课。
  const [stu] = await run('SELECT member_id FROM lesson_students WHERE lesson_id=? AND status=2', [lessonId]);
  const members = stu.map((r) => r.member_id).filter(Boolean);
  if (!members.length) return 0;
  const deltaLesson = direction >= 0 ? 1 : -1;
  const deltaHours = direction >= 0 ? hours : -hours;
  for (const memberId of members) {
    await run(
      `INSERT INTO student_course_hours
         (member_id,course_id,total_lessons,unlimited_lessons,valid_until,used_lessons,total_hours,used_hours)
       VALUES (?,?,0,0,NULL,GREATEST(?,0),0,GREATEST(?,0))
       ON DUPLICATE KEY UPDATE
         used_lessons = GREATEST(used_lessons + ?, 0),
         used_hours = GREATEST(ROUND(used_hours + ?, 2), 0)`,
      [memberId, l.course_id, deltaLesson, deltaHours, deltaLesson, deltaHours]
    );
  }
  return members.length;
}

function minOfTime(t) {
  const [h, m, s] = String(t || '00:00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0) + (s || 0) / 60;
}

// 批量删除课次前回滚课次台账：凡已打卡（normal/makeup）的学员，used_lessons/used_hours 各减回来。
// 与 reset 路径口径一致，避免「课没了但课次已扣」的残留。conn 必须传入以复用调用方事务。
// 仅回滚打卡过的（ck.type IN normal/makeup），取消类打卡本就没扣，无需回滚。
export async function rollbackLessonHoursBatch(lessonIds, conn) {
  if (!lessonIds || !lessonIds.length) return 0;
  const [rows] = await conn.query(
    `SELECT l.course_id, ls.member_id,
            ROUND(TIME_TO_SEC(TIMEDIFF(l.end_time,l.start_time))/3600,2) AS hrs
     FROM lessons l
     JOIN lesson_checkins ck ON ck.lesson_id=l.id AND ck.type IN ('normal','makeup')
     JOIN lesson_students ls ON ls.lesson_id=l.id
     WHERE l.id IN (?) AND l.course_id IS NOT NULL`, [lessonIds]
  );
  for (const r of rows) {
    await conn.query(
      `UPDATE student_course_hours
       SET used_lessons=GREATEST(used_lessons-1,0),
           used_hours=GREATEST(ROUND(used_hours-?,2),0)
       WHERE member_id=? AND course_id=?`,
      [Number(r.hrs) || 0, r.member_id, r.course_id]
    );
  }
  return rows.length;
}

// 台账视图：对外一律课次数；小时字段保留仅供教师总体时长统计。
// 教师未手动设置截止日期时，按报名审核通过日 +1 天 + 课程有效期月数实时兜底，保证各页面口径一致。
async function hoursView(rows) {
  return rows.map((r) => {
    const used = Number(r.used_lessons || 0);
    // 台账里的 unlimited_lessons / total_lessons 是报名时快照，课程类型或默认课次改过后会过期；
    // 一律以课程表当前值为准，台账总课次为 0 时视为未初始化，用课程默认课次兜底。
    const unlimited = Number(r.course_unlimited ?? r.unlimited_lessons ?? 0) === 1;
    const ledgerTotal = Number(r.total_lessons || 0);
    const total = unlimited ? 0 : (ledgerTotal > 0 ? ledgerTotal : Number(r.course_total || 0));
    const remaining = unlimited ? -1 : Math.max(total - used, 0);
    return {
      ...r,
      total_lessons: total,
      used_lessons: used,
      unlimited_lessons: unlimited ? 1 : 0,
      course_type: unlimited ? 'time' : 'lessons',
      remaining_lessons: remaining,
      valid_until: r.valid_until || defaultValidUntil(r.approved_at, r.valid_months),
      total_hours: round2(r.total_hours),
      used_hours: round2(r.used_hours),
      remaining_hours: round2(Math.max(round2(r.total_hours) - round2(r.used_hours), 0)),
      lessons_text: unlimited ? '不限课次' : `${used} / ${remaining} 课次`,
    };
  });
}

export function mountSemesters(api, { authenticate, requireRole }) {
  const adminOnly = [authenticate, requireRole('admin')];
  const staff = [authenticate, requireRole('admin', 'teacher')];

  // ---- 学期：列表 / 当前学期（学员展示标签用，公开） ----
  api.get('/api/semesters', async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM semesters ORDER BY start_date DESC, id DESC');
    res.json(rows);
  });
  api.get('/api/semesters/current', async (req, res) => {
    res.json(await currentSemester());
  });

  // ---- 学期管理（管理员） ----
  api.get('/api/admin/semesters', ...adminOnly, async (req, res) => {
    const [rows] = await pool.query(
      `SELECT s.*, (SELECT COUNT(*) FROM lessons l WHERE l.semester_id=s.id) AS lesson_count
       FROM semesters s ORDER BY s.start_date DESC, s.id DESC`
    );
    res.json(rows);
  });

  api.post('/api/admin/semesters', ...adminOnly, async (req, res) => {
    const b = req.body || {};
    // 学期名称由管理员完整录入，不再拆成「学期名 + 上/下学期」两个字段。
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: '请填写学期名称' });
    if (!dateOk(b.start_date) || !dateOk(b.end_date)) return res.status(400).json({ error: '请选择有效的起止日期' });
    if (b.start_date > b.end_date) return res.status(400).json({ error: '结束日期不能早于开始日期' });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (b.is_current) await conn.query('UPDATE semesters SET is_current=0');
      const [r] = await conn.query(
        `INSERT INTO semesters (name,start_date,end_date,status,is_current,remark)
         VALUES (?,?,?,?,?,?)`,
        [name, b.start_date, b.end_date, b.status === 0 ? 0 : 1, b.is_current ? 1 : 0, String(b.remark || '').trim() || null]
      );
      await conn.commit();
      res.json({ ok: true, id: r.insertId });
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  });

  api.put('/api/admin/semesters/:id', ...adminOnly, async (req, res) => {
    const b = req.body || {};
    const id = Number(req.params.id);
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: '请填写学期名称' });
    if (!dateOk(b.start_date) || !dateOk(b.end_date)) return res.status(400).json({ error: '请选择有效的起止日期' });
    if (b.start_date > b.end_date) return res.status(400).json({ error: '结束日期不能早于开始日期' });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (b.is_current) await conn.query('UPDATE semesters SET is_current=0');
      await conn.query(
        `UPDATE semesters SET name=?,start_date=?,end_date=?,status=?,is_current=?,remark=? WHERE id=?`,
        [name, b.start_date, b.end_date,
         b.status === 0 ? 0 : 1, b.is_current ? 1 : 0, String(b.remark || '').trim() || null, id]
      );
      await conn.commit();
      res.json({ ok: true });
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  });

  api.post('/api/admin/semesters/:id/current', ...adminOnly, async (req, res) => {
    const id = Number(req.params.id);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE semesters SET is_current=0');
      const [r] = await conn.query('UPDATE semesters SET is_current=1 WHERE id=? AND status=1', [id]);
      await conn.commit();
      if (!r.affectedRows) return res.status(400).json({ error: '学期不存在或已停用' });
      res.json({ ok: true });
    } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  });

  api.delete('/api/admin/semesters/:id', ...adminOnly, async (req, res) => {
    const id = Number(req.params.id);
    const [used] = await pool.query('SELECT COUNT(*) AS c FROM lessons WHERE semester_id=?', [id]);
    if (used[0]?.c) return res.status(400).json({ error: `该学期下已有 ${used[0].c} 节课，不能删除` });
    await pool.query('DELETE FROM semesters WHERE id=?', [id]);
    res.json({ ok: true });
  });

  // ---- 学生课程课时台账（管理员 / 教师） ----
  api.get('/api/admin/course-hours', ...staff, async (req, res) => {
    const where = ['1=1'];
    const p: any[] = [];
    if (req.query.memberId) { where.push('h.member_id=?'); p.push(Number(req.query.memberId)); }
    if (req.query.courseId) { where.push('h.course_id=?'); p.push(Number(req.query.courseId)); }
    if (req.user.role === 'teacher') { where.push('c.teacher_id=?'); p.push(req.user.teacherId); }
    const [rows] = await pool.query(
      `SELECT h.*, m.name AS member_name, m.phone AS member_phone,
              c.title AS course_title, c.hours AS course_hours,
              c.unlimited_lessons AS course_unlimited, c.valid_months, c.total_lessons AS course_total,
              (SELECT MAX(e.reviewed_at) FROM enrollments e
                WHERE e.member_id=h.member_id AND e.course_id=h.course_id AND e.status=1) AS approved_at,
              t.name AS teacher_name
       FROM student_course_hours h
       JOIN members m ON m.id=h.member_id
       JOIN courses c ON c.id=h.course_id
       LEFT JOIN teachers t ON t.id=c.teacher_id
       WHERE ${where.join(' AND ')} ORDER BY m.name, c.title`, p
    );
    res.json(await hoursView(rows));
  });

  api.put('/api/admin/course-hours/:memberId/:courseId', ...staff, async (req, res) => {
    const memberId = Number(req.params.memberId);
    const courseId = Number(req.params.courseId);
    const b = req.body || {};
    if (b.total_lessons == null && b.used_lessons == null && b.total_hours == null && b.used_hours == null
        && !Object.prototype.hasOwnProperty.call(b, 'valid_until')) {
      return res.status(400).json({ error: '请提供总课次数、已上课次数或有效期截止日期' });
    }
    if (req.user.role === 'teacher') {
      const [own] = await pool.query('SELECT teacher_id FROM courses WHERE id=?', [courseId]);
      if (!own.length || String(own[0].teacher_id) !== String(req.user.teacherId)) {
        return res.status(403).json({ error: '只能修改自己名下课程的课次数' });
      }
    }
    const sets: any[] = [];
    const vals: any[] = [];
    let bad = '';
    const intField = (key, column, label) => {
      if (b[key] == null) return;
      const v = Number(b[key]);
      if (!Number.isInteger(v) || v < 0) { bad = `${label}须为非负整数`; return; }
      sets.push(`${column}=?`); vals.push(v);
    };
    intField('total_lessons', 'total_lessons', '总课次数');
    intField('used_lessons', 'used_lessons', '已上课次数');
    if (bad) return res.status(400).json({ error: bad });
    if (b.total_hours != null) {
      const v = Number(b.total_hours);
      if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: '总时长须为非负数字' });
      sets.push('total_hours=?'); vals.push(round2(v));
    }
    if (b.used_hours != null) {
      const v = Number(b.used_hours);
      if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: '已上时长须为非负数字' });
      sets.push('used_hours=?'); vals.push(round2(v));
    }
    // 有效期截止日期：传 null / 空串表示清除手动设置（回到自动兜底或不限）
    if (Object.prototype.hasOwnProperty.call(b, 'valid_until')) {
      if (b.valid_until == null || b.valid_until === '') {
        sets.push('valid_until=NULL');
      } else {
        const s = String(b.valid_until).slice(0, 10);
        if (!dateOk(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) {
          return res.status(400).json({ error: '有效期截止日期格式须为 YYYY-MM-DD' });
        }
        sets.push('valid_until=?'); vals.push(s);
      }
    }
    // 台账不存在则先补一条（总课次/时长取课程默认值），再按传入字段更新
    await pool.query(
      `INSERT INTO student_course_hours (member_id,course_id,total_lessons,used_lessons,total_hours,used_hours)
       SELECT ?,?,COALESCE(total_lessons,0),0,COALESCE(hours,0),0 FROM courses WHERE id=?
       ON DUPLICATE KEY UPDATE member_id=member_id`,
      [memberId, courseId, courseId]
    );
    await pool.query(
      `UPDATE student_course_hours SET ${sets.join(',')} WHERE member_id=? AND course_id=?`,
      [...vals, memberId, courseId]
    );
    const [rows] = await pool.query(
      `SELECT h.*, m.name AS member_name, c.title AS course_title FROM student_course_hours h
       JOIN members m ON m.id=h.member_id JOIN courses c ON c.id=h.course_id
       WHERE h.member_id=? AND h.course_id=?`, [memberId, courseId]
    );
    res.json((await hoursView(rows))[0]);
  });

  // ---- 学员端：我的课程课时 ----
  api.get('/api/app/my/course-hours', authenticate, requireRole('student'), async (req, res) => {
    const [rows] = await pool.query(
      `SELECT h.*, c.title AS course_title, c.category,
              c.unlimited_lessons AS course_unlimited, c.valid_months, c.total_lessons AS course_total,
              (SELECT MAX(e.reviewed_at) FROM enrollments e
                WHERE e.member_id=h.member_id AND e.course_id=h.course_id AND e.status=1) AS approved_at,
              t.name AS teacher_name
       FROM student_course_hours h
       JOIN courses c ON c.id=h.course_id
       LEFT JOIN teachers t ON t.id=c.teacher_id
       WHERE h.member_id=? ORDER BY c.title`, [req.user.memberId]
    );
    res.json(await hoursView(rows));
  });
}
