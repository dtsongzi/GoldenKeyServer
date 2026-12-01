// ================= 教师课程打卡 =================
// 数据源为排课管理的正式课次 lessons；打卡记录 lesson_checkins（一节课一次，幂等）。
// 打卡只允许对「当天」的课程操作（服务端强校验，防止绕过前端）。
// 教师只能看/打卡自己的课；管理员可指定 teacherId 查看任意教师。
import pool from './db.js';
import { adjustUsedHoursByLesson, currentSemester } from './semesters.js';

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SELECT_LESSON = `
  SELECT l.id, l.course_id, COALESCE(l.title, c.title) AS title,
         l.teacher_id, t.name AS teacher_name, l.classroom_id, cr.name AS classroom_name,
         l.slot_date, l.start_time, l.end_time, l.lesson_status, l.remark, l.semester_id,
         ck.id AS checkin_id, ck.checked_at, ck.note AS checkin_note,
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

async function studentsOf(lessonIds) {
  const map = {};
  const uniq = [...new Set(lessonIds.map(Number).filter(Boolean))];
  if (!uniq.length) return map;
  const [rows] = await pool.query(
    `SELECT ls.lesson_id, m.id, m.name FROM lesson_students ls
     LEFT JOIN members m ON m.id=ls.member_id WHERE ls.lesson_id IN (?)`,
    [uniq]
  );
  rows.forEach((r) => {
    (map[r.lesson_id] || (map[r.lesson_id] = [])).push({ id: r.id, name: r.name || `学员${r.id}` });
  });
  return map;
}

async function listLessonsWithCheckin(req, { from, to, teacherId }) {
  const tid = await scopeTeacher(req, teacherId);
  let sql = `${SELECT_LESSON} WHERE 1=1`;
  const p = [];
  if (tid) { sql += ' AND l.teacher_id=?'; p.push(tid); }
  if (dateOk(from)) { sql += ' AND l.slot_date>=?'; p.push(from); }
  if (dateOk(to)) { sql += ' AND l.slot_date<=?'; p.push(to); }
  sql += ' ORDER BY l.slot_date, l.start_time, l.id';
  const [rows] = await pool.query(sql, p);
  const sm = await studentsOf(rows.map((r) => r.id));
  const sem = await currentSemester();
  const today = todayStr();
  return rows.map((r) => {
    const students = sm[r.id] || [];
    const inCurrentSemester = !!sem && r.semester_id != null && String(r.semester_id) === String(sem.id);
    // 未来课程不出现打卡/补打卡按钮；当天=打卡，过去=补打卡。
    // 未指定学员时仍返回可打卡标记，由小程序端把按钮置灰，引导先点名单指定学员。
    const canMarkBase = inCurrentSemester && r.lesson_status === 'normal' && !r.checkin_id && r.slot_date <= today;
    return {
      ...r,
      checked: !!r.checkin_id,
      hasStudents: students.length > 0,
      inCurrentSemester,
      canCheckin: canMarkBase && r.slot_date === today,
      canMakeup: canMarkBase && r.slot_date < today,
      checkinType: !r.checkin_id ? '' : (Number(r.is_makeup) ? 'makeup' : 'normal'),
      students,
    };
  });
}

export function mountCheckins(api, { authenticate, requireRole }) {
  const base = '/api/checkins';

  const teacherOnly = [authenticate, requireRole('teacher', 'admin')];

  // 打卡模块：区间内教师课程（含打卡状态、是否可打卡、学生）
  api.get(`${base}/lessons`, ...teacherOnly, async (req, res) => {
    res.json(await listLessonsWithCheckin(req, req.query));
  });

  // 切换本节课学员名单（不触发打卡）：教师只能改本人的课；管理员不限。
  // 已打卡课程锁定名单，必须先撤销打卡后才能修改，避免课时台账与名单脱节。
  // 允许提交空名单以清空学员；清空后服务端不再允许打卡，前端按钮置灰。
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
      if (memberIds.length) {
        const [mem] = await conn.query('SELECT id FROM members WHERE id IN (?)', [memberIds]);
        if (mem.length !== memberIds.length) {
          await conn.rollback();
          return res.status(400).json({ error: '所选学员不存在' });
        }
      }
      const [ck] = await conn.query('SELECT id FROM lesson_checkins WHERE lesson_id=?', [lessonId]);
      if (ck.length) {
        await conn.rollback();
        return res.status(400).json({ error: '已打卡课程请先撤销打卡后再修改学员' });
      }
      await conn.query('DELETE FROM lesson_students WHERE lesson_id=?', [lessonId]);
      if (memberIds.length) {
        await conn.query(
          'INSERT INTO lesson_students (lesson_id, member_id) VALUES ?',
          [memberIds.map((id) => [lessonId, id])]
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

  // 执行打卡：只能对当天、本人（或管理员指定）的正常课次打卡；幂等
  api.post(base, ...teacherOnly, async (req, res) => {
    const b = req.body || {};
    const lessonId = Number(b.lessonId);
    if (!lessonId) return res.status(400).json({ error: '缺少课程 ID' });
    const [lesson] = await pool.query(
      'SELECT id, teacher_id, slot_date, semester_id, lesson_status FROM lessons WHERE id=?', [lessonId]
    );
    if (!lesson.length) return res.status(404).json({ error: '课程不存在' });
    const l = lesson[0];
    // 权限：教师只能打自己的课；管理员不限
    if (req.user.role !== 'admin' && String(l.teacher_id) !== String(req.user.teacherId)) {
      return res.status(403).json({ error: '只能打卡本人的课程' });
    }
    // 只允许当前学期的课程记录：当天=打卡，非当天=补打卡
    const sem = await currentSemester();
    if (!sem || l.semester_id == null || String(l.semester_id) !== String(sem.id)) {
      return res.status(400).json({ error: '只能打卡或补打卡当前学期的课程' });
    }
    const today = todayStr();
    if (l.slot_date > today) return res.status(400).json({ error: '未来日期不能打卡' });
    const isMakeup = l.slot_date !== today;
    if (l.lesson_status !== 'normal') return res.status(400).json({ error: '请假 / 停课的课程不能打卡' });
    // 名单由打卡页的名单入口单独维护；这里只兜底校验，正常流程下按钮在无学员时已置灰。
    const [stu] = await pool.query('SELECT member_id FROM lesson_students WHERE lesson_id=?', [lessonId]);
    const memberIds = Array.isArray(b.memberIds)
      ? [...new Set(b.memberIds.map(Number).filter(Boolean))]
      : [];
    if (!stu.length && !memberIds.length)
      return res.status(400).json({ error: '该节课没有学生信息，请先指定学员' });

    // 幂等：UNIQUE(lesson_id)，重复提交直接返回已打卡。
    // 名单写入 + 打卡记录 + 课时累加必须同一事务：否则中途失败会留下「已打卡但课时没计」，
    // 且因幂等唯一键存在，重试只会返回 already，课时永远补不上。
    const note = String(b.note || '').trim().slice(0, 255);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // 仅当原本无学员时按提交名单写入，避免误覆盖已排好的名单
      if (!stu.length && memberIds.length) {
        const [mem] = await conn.query('SELECT id FROM members WHERE id IN (?)', [memberIds]);
        if (mem.length !== memberIds.length) {
          await conn.rollback();
          return res.status(400).json({ error: '所选学员不存在' });
        }
        await conn.query('DELETE FROM lesson_students WHERE lesson_id=?', [lessonId]);
        await conn.query('INSERT INTO lesson_students (lesson_id, member_id) VALUES ?',
          [memberIds.map((id) => [lessonId, id])]);
      }
      const [r] = await conn.query(
        'INSERT INTO lesson_checkins (lesson_id, teacher_id, slot_date, note) VALUES (?,?,?,?)',
        [lessonId, l.teacher_id, l.slot_date, note || null]
      );
      // 打卡成功 = 这节课实际上了：按课时时长（结束-开始，小时）累加到每个上课学生的课程台账
      await adjustUsedHoursByLesson(lessonId, +1, conn);
      await conn.commit();
      res.json({ ok: true, id: r.insertId, already: false, type: isMakeup ? 'makeup' : 'normal' });
    } catch (e) {
      await conn.rollback();
      if (e.code === 'ER_DUP_ENTRY') return res.json({ ok: true, already: true, type: isMakeup ? 'makeup' : 'normal' });
      throw e;
    } finally {
      conn.release();
    }
  });

  // 撤销打卡（误操作兜底，教师本人或管理员）
  api.delete(`${base}/:lessonId`, ...teacherOnly, async (req, res) => {
    const lessonId = Number(req.params.lessonId);
    const rows = await pool.query(
      `SELECT ck.id, l.teacher_id FROM lesson_checkins ck
       JOIN lessons l ON l.id=ck.lesson_id WHERE ck.lesson_id=?`, [lessonId]
    );
    if (!rows[0].length) return res.json({ ok: true, removed: false });
    if (req.user.role !== 'admin' && String(rows[0][0].teacher_id) !== String(req.user.teacherId)) {
      return res.status(403).json({ error: '只能撤销本人的打卡' });
    }
    // 撤销打卡 + 回滚课时同一事务，避免只撤了打卡却残留课时（或反之）
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM lesson_checkins WHERE lesson_id=?', [lessonId]);
      await adjustUsedHoursByLesson(lessonId, -1, conn);
      await conn.commit();
      res.json({ ok: true, removed: true });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  });

  // 打卡统计：月份汇总 + 每日分布 + 打卡明细（天视图按 date 过滤 details）
  api.get(`${base}/stats`, ...teacherOnly, async (req, res) => {
    const month = String(req.query.month || '').slice(0, 7);
    const semesterId = Number(req.query.semesterId || 0);
    let from, to, semester = null, scope = 'month';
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
      // 月份最后一天：不能写死 31（如 11 月只有 30 天，MySQL 会直接报错）
      const [y, m] = month.split('-').map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      to = `${month}-${String(lastDay).padStart(2, '0')}`;
    }
    const rows = await listLessonsWithCheckin(req, { from, to, teacherId: req.query.teacherId });

    const byDay = {};
    let total = 0, checked = 0, normal = 0, makeup = 0;
    rows.forEach((r) => {
      total += 1;
      if (r.checked) {
        checked += 1;
        if (r.checkinType === 'makeup') makeup += 1;
        else normal += 1;
      }
      const d = r.slot_date;
      if (!byDay[d]) byDay[d] = { date: d, total: 0, checked: 0, normal: 0, makeup: 0 };
      byDay[d].total += 1;
      if (r.checked) {
        byDay[d].checked += 1;
        if (r.checkinType === 'makeup') byDay[d].makeup += 1;
        else byDay[d].normal += 1;
      }
    });
    const detailDate = dateOk(req.query.date) ? req.query.date : '';
    // 明细列出所选日期（或整月）的全部课程，逐节标注打卡/未打卡状态（不再只返回已打卡）
    const details = rows
      .filter((r) => !detailDate || r.slot_date === detailDate)
      .map((r) => ({
        lessonId: r.id, date: r.slot_date, start_time: r.start_time, end_time: r.end_time,
        title: r.title, teacher_name: r.teacher_name, classroom_name: r.classroom_name,
        checked: !!r.checked, canCheckin: !!r.canCheckin, canMakeup: !!r.canMakeup,
        checkinType: r.checkinType, lesson_status: r.lesson_status,
        checked_at: r.checked_at, note: r.checkin_note,
        students: r.students,
      }));

    res.json({
      scope, semester, from, to, month,
      summary: {
        total, checked, normal, makeup, unchecked: total - checked,
        rate: total ? Math.round(checked * 100 / total) : 0,
      },
      days: Object.keys(byDay).sort().map((k) => byDay[k]),
      details,
    });
  });
}
