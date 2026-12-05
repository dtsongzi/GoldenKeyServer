// 管理后台消息推送：给指定学员发送站内消息（必达）+ 微信订阅消息（按通用额度尝试）。
// 权限：管理员可给全部学员发；教师只能给「报名通过本人课程」或「已进入本人课次名单」的学员发。
import { configuredTemplates, writeMessage, sendSubscribe } from './notifications.js';

const LABELS = {
  checkin: '学员考勤通知',
  remind6h: '上课提醒（课前6小时）',
  remind2h: '上课提醒（课前2小时）',
};

const page = 'pages/messages/messages';

function timeText(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 教师可见学员条件：报名本人已上架课程（status=1）或已进入本人课次名单。
const SCOPE_SQL = `(
  EXISTS (SELECT 1 FROM enrollments e JOIN courses c ON c.id=e.course_id
          WHERE e.member_id=m.id AND e.status=1 AND c.teacher_id=?)
  OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
             WHERE ls.member_id=m.id AND l.teacher_id=?)
)`;

const STUDENT_SELECT = `SELECT m.id, m.name, m.phone, m.status,
  EXISTS(SELECT 1 FROM members x WHERE x.id=m.id AND x.openid IS NOT NULL AND x.openid<>'') AS has_openid
  FROM members m WHERE m.status=1`;

export function mountPush(api, { q, authenticate, requireRole, recordAudit }) {
  const base = '/api/admin/push';
  const guard = [authenticate, requireRole('admin', 'teacher')];

  // 可选模板：三个模板都列出，configured=false 表示服务端未配置模板 ID，只能写站内消息。
  api.get(`${base}/templates`, ...guard, (req, res) => {
    const configured = new Set(configuredTemplates().map((t) => t.key));
    res.json(Object.keys(LABELS).map((key) => ({
      key, label: LABELS[key], configured: configured.has(key),
    })));
  });

  // 可选学员：管理员全部；教师仅本人课程相关学员（与 /api/teacher/students 口径一致）。
  api.get(`${base}/students`, ...guard, async (req, res) => {
    if (req.user.role === 'teacher' && !req.user.teacherId) {
      return res.status(403).json({ error: '教师账号未绑定教师档案，无法查看学员' });
    }
    const rows = req.user.role === 'admin'
      ? await q(`${STUDENT_SELECT} ORDER BY m.name`)
      : await q(`${STUDENT_SELECT} AND ${SCOPE_SQL} ORDER BY m.name`,
        [req.user.teacherId, req.user.teacherId]);
    res.json(rows);
  });

  // 发送：站内消息无条件写入；微信按通用额度（lesson_id=0）尝试，失败不影响站内消息。
  api.post(`${base}/send`, ...guard, async (req, res) => {
    const memberIds = [...new Set((Array.isArray(req.body?.memberIds) ? req.body.memberIds : [])
      .map(Number).filter(Boolean))];
    const templateKey = String(req.body?.templateKey || '');
    const title = String(req.body?.title || '').trim().slice(0, 120);
    const content = String(req.body?.content || '').trim().slice(0, 2000);
    if (!memberIds.length) return res.status(400).json({ error: '请至少选择一名学员' });
    if (memberIds.length > 100) return res.status(400).json({ error: '单次最多选择 100 名学员' });
    if (!LABELS[templateKey]) return res.status(400).json({ error: '无效的模板类型' });
    if (!title || !content) return res.status(400).json({ error: '请填写通知标题和内容' });

    // 服务端二次校验学员范围，避免绕过前端给他人课程的学员推送。
    let targets = memberIds;
    if (req.user.role === 'teacher') {
      if (!req.user.teacherId) return res.status(403).json({ error: '教师账号未绑定教师档案' });
      // q() 返回的已是 rows 数组本身，不要再解构一层，否则拿到的是第一行对象、没有 .map。
      const allowed = await q(
        `SELECT m.id FROM members m WHERE m.id IN (?) AND m.status=1 AND ${SCOPE_SQL}`,
        [memberIds, req.user.teacherId, req.user.teacherId]
      );
      const ok = new Set(allowed.map((r) => Number(r.id)));
      targets = memberIds.filter((id) => ok.has(id));
      if (!targets.length) return res.status(403).json({ error: '所选学员均不在您的课程范围内' });
    } else {
      const valid = await q('SELECT id FROM members WHERE id IN (?) AND status=1', [memberIds]);
      const ok = new Set(valid.map((r) => Number(r.id)));
      targets = memberIds.filter((id) => ok.has(id));
    }

    const configured = configuredTemplates().some((t) => t.key === templateKey);
    const now = timeText();
    let wxSent = 0, wxFailed = 0;
    for (const memberId of targets) {
      await writeMessage(null, memberId, 'admin_push', title, content, null);
      if (configured) {
        // 模板字段必须全部给出，否则微信返回 47003（data.xxx is empty），只有站内消息能收到。
        // messageData 会按 WX_TMPL_FIELDS 只取当前模板需要的字段，多余字段自动忽略。
        const ok = await sendSubscribe(memberId, 0, templateKey, {
          course: title, time: now,
          place: '详见站内消息', teacher: '详见站内消息', duration: '详见站内消息',
          detail: content, page,
        });
        if (ok) wxSent++; else wxFailed++;
      }
    }
    recordAudit(req, 'push_send', '', {
      templateKey, title, total: targets.length, wxSent, wxFailed,
      skipped: memberIds.length - targets.length, configured,
    });
    res.json({
      ok: true, total: targets.length, skipped: memberIds.length - targets.length,
      wxSent, wxFailed, wxConfigured: configured,
    });
  });
}
