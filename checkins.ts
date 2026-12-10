// ================= 教师课程打卡 =================
// 数据源为排课管理的正式课次 lessons；打卡记录 lesson_checkins（一节课一次，幂等）。
// 类型：normal 打卡 / makeup 补打卡 / student_cancel 学员取消 / teacher_cancel 教师取消。
// 四者视为同一次「课程处理」的不同子动作；学员取消与课程已绑定学员联动。
// 仅 normal/makeup 累加学员课次；两种取消只记状态，不扣课次。
// 教师只能看/打卡自己的课；管理员可指定 teacherId 查看任意教师。
import pool from './db.js';
import { adjustUsedHoursByLesson, currentSemester, defaultValidUntil } from './semesters.js';
import { notifyCheckin } from './notifications.js';

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const CHECKIN_TYPES = ['normal', 'makeup', 'student_cancel', 'teacher_cancel'];
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SELECT_LESSON = `
  SELECT l.id, l.course_id, COALESCE(l.title, c.title) AS title, c.duration_min,
         c.unlimited_lessons AS course_unlimited_lessons, c.valid_months,
         l.teacher_id, t.name AS teacher_name, l.classroom_id, cr.name AS classroom_name,
         l.slot_date, l.start_time, l.end_time, l.lesson_status, l.remark, l.semester_id,
         ck.id AS checkin_id, ck.checked_at, ck.note AS checkin_note, ck.type AS checkin_raw_type,
         CASE WHEN ck.id IS NOT NULL AND DATE(ck.checked_at) <> l.slot_date THEN 1 ELSE 0 END AS is_makeup
  FROM lessons l
  LEFT JOIN courses c ON c.id=l.course_id
  LEFT JOIN teachers t ON t.id=l.teacher_id
  LEFT JOIN classrooms cr ON cr.id=l.classroom_id
  LEFT JOIN lesson_checkins ck ON ck.lesson_id=l.id`;

// 作用教师：教师强制本人；管理员可指定 teacherId（未指定=不限制）
async function scopeTeacher(req, rawId) {
  if (req.user && req.user.role === 'admin') {
    const id = Number(rawId);
    return id ? id : null;
  }
  return req.user ? req.user.teacherId : null;
}

// 切换学员时，教师只能选本人学员（报名通过本人课程，或已进入本人课次名单）；管理员不限。
// 返回错误文案；null 表示校验通过。
async function ensureMembersInScope(conn, memberIds, user) {
  if (!memberIds.length || (user && user.role === 'admin')) return null;
  const [rows] = await conn.query(
    `SELECT m.id FROM members m WHERE m.id IN (?) AND m.status=1 AND (
       EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
               WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
       OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
               WHERE ls.member_id=m.id AND l.teacher_id=?)
     )`,
    [memberIds, user.teacherId, user.teacherId]
  );
  return rows.length === memberIds.length ? null : '所选学员不存在、已封禁或不在本人名下';
}

// 学员名单只认 lesson_students：已打卡课次禁止覆盖/删除，名单即当时考勤依据。
async function studentsOf(lessonIds) {
  const approved = {};
  const pending = {};
  const uniq = [...new Set(lessonIds.map(Number).filter(Boolean))];
  if (!uniq.length) return { approved, pending };
  const [rows] = await pool.query(
    `SELECT ls.lesson_id, ls.member_id AS id, ls.status, m.name
     FROM lesson_students ls LEFT JOIN members m ON m.id=ls.member_id
     WHERE ls.lesson_id IN (?) AND ls.status IN (1,2)`,
    [uniq]
  );
  rows.forEach((r) => {
    const item = { id: r.id, name: r.name || `学员${r.id}`, status: Number(r.status) };
    const bucket = Number(r.status) === 1 ? pending : approved;
    (bucket[r.lesson_id] || (bucket[r.lesson_id] = [])).push(item);
  });
  return { approved, pending };
}

function normalizeType(r) {
  if (!r.checkin_id) return '';
  const t = String(r.checkin_raw_type || '').toLowerCase();
  if (CHECKIN_TYPES.includes(t)) return t;
  return Number(r.is_makeup) ? 'makeup' : 'normal';
}

async function listLessonsWithCheckin(req, { from, to, teacherId, memberId }) {
  const tid = await scopeTeacher(req, teacherId);
  let sql = `${SELECT_LESSON} WHERE 1=1`;
  const p: any[] = [];
  if (tid) { sql += ' AND l.teacher_id=?'; p.push(tid); }
  if (dateOk(from)) { sql += ' AND l.slot_date>=?'; p.push(from); }
  if (dateOk(to)) { sql += ' AND l.slot_date<=?'; p.push(to); }
  const mid = Number(memberId || 0);
  if (mid) {
    sql += ' AND EXISTS (SELECT 1 FROM lesson_students ls WHERE ls.lesson_id=l.id AND ls.member_id=? AND ls.status IN (1,2))';
    p.push(mid);
  }
  sql += ' ORDER BY l.slot_date, l.start_time, l.id';
  const [rows] = await pool.query(sql, p);
  const { approved, pending } = await studentsOf(rows.map((r) => r.id));
  const sem = await currentSemester();
  const today = todayStr();
  return rows.map((r) => {
    const students = approved[r.id] || [];
    const pendingStudents = pending[r.id] || [];
    const inCurrentSemester = !!sem && r.semester_id != null && String(r.semester_id) === String(sem.id);
    // 未来课程不出现任何打卡/取消按钮；当天=打卡，过去=补打卡。
    const canMarkBase = inCurrentSemester && r.lesson_status === 'normal' && !r.checkin_id;
    const canCancelBase = inCurrentSemester && r.lesson_status === 'normal' && !r.checkin_id && r.slot_date <= today;
    return {
      ...r,
      checked: !!r.checkin_id,
      hasStudents: students.length > 0,
      inCurrentSemester,
      canCheckin: canMarkBase && r.slot_date === today && students.length > 0,
      canMakeup: canMarkBase && r.slot_date < today && students.length > 0,
      canCancel: canCancelBase,
      canStudentCancel: canCancelBase && students.length > 0,
      canTeacherCancel: canCancelBase,
      checkinType: normalizeType(r),
      students,
      pendingStudents,
    };
  });
}

// 打卡成功后通知学员：站内消息 + 订阅消息（模板未配置时只写站内消息）。
// 事务提交后调用；课次/学员/课时都重新查一次，保证拿到的是扣课后的最新值。
async function notifyLessonCheckin(lessonId, memberIds) {
  const ids = [...new Set((memberIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return;
  try {
    const [rows] = await pool.query(`${SELECT_LESSON} WHERE l.id=?`, [lessonId]);
    if (!rows.length) return;
    const l = rows[0];
    const timeText = `${l.slot_date} ${String(l.start_time || '').slice(0, 5)}`;
    for (const memberId of ids) {
      const [h] = await pool.query(
        `SELECT sh.total_lessons,sh.used_lessons,sh.unlimited_lessons,sh.valid_until,m.name AS student_name,
                (SELECT MAX(e.reviewed_at) FROM enrollments e
                  WHERE e.member_id=? AND e.course_id=? AND e.status=1) AS approved_at
         FROM student_course_hours sh JOIN members m ON m.id=sh.member_id
         WHERE sh.member_id=? AND sh.course_id=?`, [memberId, l.course_id, memberId, l.course_id]
      );
      const row = h[0] || {};
      // 以课程表当前类型为准；台账 unlimited_lessons 是报名时快照，课程改类型后会过期。
      const unlimited = Number(l.course_unlimited_lessons || 0) === 1;
      const usedText = String(Math.max(Number(row.used_lessons || 0), 0));
      const remainingText = unlimited
        ? '不限'
        : String(Math.max(Number(row.total_lessons || 0) - Number(row.used_lessons || 0), 0));
      await notifyCheckin([memberId], lessonId, {
        course: l.title || '课程', time: timeText, place: l.classroom_name || '地点待定',
        teacher: l.teacher_name || '', student: row.student_name || '',
        durationMin: l.duration_min, usedText, remainingText,
        unlimitedLessons: unlimited ? 1 : 0,
        validUntil: row.valid_until || defaultValidUntil(row.approved_at, l.valid_months),
      });
    }
  } catch { /* 通知失败不影响打卡结果 */ }
}

export function mountCheckins(api, { authenticate, requireRole }) {
  const base = '/api/checkins';
  const teacherOnly = [authenticate, requireRole('teacher', 'admin')];

  // 打卡模块：区间内教师课程（含打卡状态、是否可打卡、学生）
  api.get(`${base}/lessons`, ...teacherOnly, async (req, res) => {
    res.json(await listLessonsWithCheckin(req, req.query));
  });

  // 切换本节课学员名单（不触发打卡）：教师只能改本人的课；管理员不限。
  // 已打卡课程锁定名单，必须先撤销打卡后才能修改；允许提交空名单清空。
  api.post(`${base}/lessons/:lessonId/students`, ...teacherOnly, async (req, res) => {
    const lessonId = Number(req.params.lessonId);
    if (!lessonId) return res.status(400).json({ error: '缺少课程 ID' });
    const memberIds = [...new Set((Array.isArray(req.body?.memberIds) ? req.body.memberIds : []).map(Number).filter(Boolean))];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [lessons] = await conn.query(
        'SELECT id, teacher_id FROM lessons WHERE id=? FOR UPDATE', [lessonId]
      );
      if (!lessons.length) { await conn.rollback(); return res.status(404).json({ error: '课程不存在' }); }
      const tid = await scopeTeacher(req, req.body?.teacherId);
      if (tid && String(lessons[0].teacher_id) !== String(tid)) {
        await conn.rollback();
        return res.status(403).json({ error: '只能修改本人的课程' });
      }
      const scopeErr = await ensureMembersInScope(conn, memberIds, req.user);
      if (scopeErr) {
        await conn.rollback();
        return res.status(403).json({ error: scopeErr });
      }
      const [ck] = await conn.query('SELECT id FROM lesson_checkins WHERE lesson_id=?', [lessonId]);
      if (ck.length) {
        await conn.rollback();
        return res.status(400).json({ error: '已打卡课程请先撤销打卡后再修改学员' });
      }
      await conn.query('DELETE FROM lesson_students WHERE lesson_id=?', [lessonId]);
      if (memberIds.length) {
        await conn.query(
          'INSERT INTO lesson_students (lesson_id, member_id, status) VALUES ?',
          [memberIds.map((id) => [lessonId, id, 2])]
        );
      }
      await conn.commit();
      const [students] = await conn.query(
        `SELECT ls.member_id AS id, m.name FROM lesson_students ls
         LEFT JOIN members m ON m.id=ls.member_id WHERE ls.lesson_id=?`, [lessonId]
      );
      res.json({ ok: true, students });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  });

  // 执行打卡 / 补打卡 / 学员取消 / 教师取消
  api.post(base, ...teacherOnly, async (req, res) => {
    const b = req.body || {};
    const lessonId = Number(b.lessonId);
    if (!lessonId) return res.status(400).json({ error: '缺少课程 ID' });
    const requested = String(b.type || '').toLowerCase();
    if (requested && !CHECKIN_TYPES.includes(requested)) {
      return res.status(400).json({ error: '未知的打卡类型' });
    }
    const [lesson] = await pool.query(
      'SELECT id, teacher_id, slot_date, semester_id, lesson_status FROM lessons WHERE id=?', [lessonId]
    );
    if (!lesson.length) return res.status(404).json({ error: '课程不存在' });
    const l = lesson[0];
    if (req.user.role !== 'admin' && String(l.teacher_id) !== String(req.user.teacherId)) {
      return res.status(403).json({ error: '只能打卡本人的课程' });
    }
    const sem = await currentSemester();
    if (!sem || l.semester_id == null || String(l.semester_id) !== String(sem.id)) {
      return res.status(400).json({ error: '只能处理当前学期的课程' });
    }
    const today = todayStr();
    if (l.slot_date > today) return res.status(400).json({ error: '未来日期不能打卡或取消' });
    if (l.lesson_status !== 'normal' && !requested.startsWith('cancel')) {
      return res.status(400).json({ error: '请假 / 停课的课程不能打卡' });
    }
    const isCancel = requested === 'student_cancel' || requested === 'teacher_cancel';
    const type = requested || (l.slot_date === today ? 'normal' : 'makeup');

    const [stu] = await pool.query(
      'SELECT member_id FROM lesson_students WHERE lesson_id=? AND status=2', [lessonId]
    );
    const memberIds = Array.isArray(b.memberIds)
      ? [...new Set(b.memberIds.map(Number).filter(Boolean))]
      : [];
    // 打卡/补打卡/学员取消都要求已绑定学员；只有教师取消允许无学员课程直接记录。
    const needStudents = !isCancel || requested === 'student_cancel';
    if (needStudents && !stu.length && !memberIds.length)
      return res.status(400).json({ error: '该节课没有学生信息，请先指定学员' });

    const note = String(b.note || '').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (memberIds.length) {
        const scopeErr = await ensureMembersInScope(conn, memberIds, req.user);
        if (scopeErr) {
          await conn.rollback();
          return res.status(403).json({ error: scopeErr });
        }
        if (!stu.length) {
          await conn.query('DELETE FROM lesson_students WHERE lesson_id=?', [lessonId]);
          await conn.query(
            'INSERT INTO lesson_students (lesson_id, member_id, status) VALUES ?',
            [memberIds.map((id) => [lessonId, id, 2])]
          );
        }
      }
      const [r] = await conn.query(
        'INSERT INTO lesson_checkins (lesson_id, teacher_id, slot_date, type, note) VALUES (?,?,?,?,?)',
        [lessonId, l.teacher_id, l.slot_date, type, note || null]
      );
      // 学员取消 / 教师取消不扣学员课次数
      if (!isCancel) await adjustUsedHoursByLesson(lessonId, +1, conn);
      await conn.commit();
      if (!isCancel) {
        await notifyLessonCheckin(lessonId, memberIds.length ? memberIds : stu.map((x) => x.member_id));
      }
      res.json({ ok: true, id: r.insertId, already: false, type });
    } catch (e) {
      await conn.rollback();
      if (e.code === 'ER_DUP_ENTRY') return res.json({ ok: true, already: true, type });
      throw e;
    } finally {
      conn.release();
    }
  });

  // 撤销打卡/取消记录：只有 normal/makeup 才回滚课次
  api.delete(`${base}/:lessonId`, ...teacherOnly, async (req, res) => {
    const lessonId = Number(req.params.lessonId);
    const [rows] = await pool.query(
      `SELECT ck.id, ck.type, l.teacher_id FROM lesson_checkins ck
       JOIN lessons l ON l.id=ck.lesson_id WHERE ck.lesson_id=?`, [lessonId]
    );
    if (!rows.length) return res.json({ ok: true, removed: false });
    if (req.user.role !== 'admin' && String(rows[0].teacher_id) !== String(req.user.teacherId)) {
      return res.status(403).json({ error: '只能撤销本人的记录' });
    }
    const wasCounted = rows[0].type !== 'student_cancel' && rows[0].type !== 'teacher_cancel';
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id=?', [lessonId]);
      if (wasCounted) await adjustUsedHoursByLesson(lessonId, -1, conn);
      await conn.commit();
      res.json({ ok: true, removed: true });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  });

  // 打卡统计：月份/学期汇总 + 每日分布 + 明细
  api.get(`${base}/stats`, ...teacherOnly, async (req, res) => {
    const month = String(req.query.month || '').slice(0, 7);
    const semesterId = Number(req.query.semesterId || 0);
    let from, to, semester: any = null, scope = 'month';
    if (semesterId) {
      const [ss] = await pool.query(
        'SELECT id,name,start_date,end_date FROM semesters WHERE id=? AND status=1', [semesterId]
      );
      if (!ss.length) return res.status(404).json({ error: '学期不存在或未启用' });
      semester = ss[0];
      from = semester.start_date;
      to = semester.end_date;
      scope = 'semester';
    } else {
      if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: '请提供有效的月份 YYYY-MM 或学期 ID' });
      from = `${month}-01`;
      const [y, m] = month.split('-').map(Number);
      if (y == null || m == null || Number.isNaN(y) || Number.isNaN(m)) {
        return res.status(400).json({ error: '请提供有效的月份 YYYY-MM' });
      }
      const lastDay = new Date(y, m, 0).getDate();
      to = `${month}-${String(lastDay).padStart(2, '0')}`;
    }
    const memberId = Number(req.query.memberId || 0);
    const rows = await listLessonsWithCheckin(req, { from, to, teacherId: req.query.teacherId, memberId });

    const emptyCount = () => ({ total: 0, checked: 0, normal: 0, makeup: 0, student_cancel: 0, teacher_cancel: 0 });
    const byDay: any = {};
    const byStudent: any = {};
    const summary = { ...emptyCount(), unchecked: 0, rate: 0 };
    rows.forEach((r) => {
      summary.total += 1;
      const d = r.slot_date;
      if (!byDay[d]) byDay[d] = { date: d, ...emptyCount() };
      byDay[d].total += 1;
      const key = CHECKIN_TYPES.includes(r.checkinType) ? r.checkinType : 'normal';
      if (r.checked) {
        summary.checked += 1;
        byDay[d].checked += 1;
        summary[key] += 1;
        byDay[d][key] += 1;
      }
      // 按学员维度：已确认(2)与预约中(1)都算该学员的一节课；打卡状态取本节课的处理结果
      // 选中某个学员筛选时，只汇总该学员本人，避免同课次其他学员混进来让筛选看起来"不生效"
      [...(r.students || []), ...(r.pendingStudents || [])].forEach((s) => {
        if (!s || !s.id) return;
        if (memberId && Number(s.id) !== memberId) return;
        if (!byStudent[s.id]) byStudent[s.id] = { memberId: s.id, name: s.name, ...emptyCount(), courses: {} };
        const st = byStudent[s.id];
        st.total += 1;
        if (r.checked) { st.checked += 1; st[key] += 1; }
        // 按学员 × 课程维度：同一学员在各门课程上的课次与打卡明细
        const courseKey = r.course_id ? `id:${r.course_id}` : `title:${r.title || ''}`;
        if (!st.courses[courseKey]) st.courses[courseKey] = {
          courseId: r.course_id || null, title: r.title || '未命名课程', ...emptyCount(),
        };
        const cs = st.courses[courseKey];
        cs.total += 1;
        if (r.checked) { cs.checked += 1; cs[key] += 1; }
      });
    });
    summary.unchecked = summary.total - summary.checked;
    summary.rate = summary.total ? Math.round(summary.checked * 100 / summary.total) : 0;
    const withRate = (s: any) => ({ ...s, unchecked: s.total - s.checked, rate: s.total ? Math.round(s.checked * 100 / s.total) : 0 });
    const students = Object.values(byStudent)
      .map((s: any) => ({
        ...withRate(s),
        courses: Object.values(s.courses)
          .map(withRate)
          .sort((a, b) => b.total - a.total || String(a.title).localeCompare(String(b.title), 'zh')),
      }))
      .sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name), 'zh'));
    const detailDate = dateOk(req.query.date) ? req.query.date : '';
    const details = rows
      .filter((r) => !detailDate || r.slot_date === detailDate)
      .map((r) => ({
        lessonId: r.id, date: r.slot_date, start_time: r.start_time, end_time: r.end_time,
        title: r.title, teacher_name: r.teacher_name, classroom_name: r.classroom_name,
        checked: !!r.checked, canCheckin: !!r.canCheckin, canMakeup: !!r.canMakeup,
        canCancel: !!r.canCancel, checkinType: r.checkinType, lesson_status: r.lesson_status,
        checked_at: r.checked_at, note: r.checkin_note,
        students: r.students, pendingStudents: r.pendingStudents,
      }));

    res.json({
      scope, semester, from, to, month, memberId, summary, students,
      days: Object.keys(byDay).sort().map((k) => byDay[k]),
      details,
    });
  });
}
