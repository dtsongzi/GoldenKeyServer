// 管理后台消息推送：给指定学员发送站内消息（必达）+ 微信订阅消息（按通用额度尝试）。
// 权限：管理员可给全部学员发；教师只能给「报名通过本人课程」或「已进入本人课次名单」的学员发。
import {
  configuredTemplates, templateFields, templateFieldMeta, templateFieldNames, templateFieldMap,
  saveTemplateConfig, writeMessage, sendSubscribe,
} from './notifications.js';

const LABELS = {
  checkin: '打卡提醒（日程提醒）',
  remind_time_one: '上课提醒（当天7:00）',
  remind_time_two: '上课提醒（前一天22:00）',
};

const page = 'pages/messages/messages';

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
  // fields 与微信模板占位一一对应，管理后台据此动态生成输入框，不再用默认值填充。
  api.get(`${base}/templates`, ...guard, (req, res) => {
    const configured = new Map(configuredTemplates().map((t) => [t.key, t.templateId]));
    res.json(Object.keys(LABELS).map((key) => ({
      key,
      label: LABELS[key],
      configured: configured.has(key),
      templateId: configured.get(key) || '',
      fieldMap: templateFieldMap(key),
      fields: templateFields(key),
      configFields: templateFieldMeta(key),
    })));
  });

  // 管理员配置模板 ID 与占位映射，保存后立即生效（内存缓存同步更新），无需改 Secrets 重新部署。
  api.put(`${base}/template-config`, authenticate, requireRole('admin'), async (req, res) => {
    const incoming = (req.body && req.body.templates && typeof req.body.templates === 'object')
      ? req.body.templates : {};
    const payload = {};
    for (const key of Object.keys(LABELS)) {
      const item = incoming[key] || {};
      const templateId = String(item.templateId || '').trim();
      if (templateId && !/^[A-Za-z0-9_-]{20,64}$/.test(templateId)) {
        return res.status(400).json({ error: `${LABELS[key]}的模板 ID 格式不正确` });
      }
      const rawFields = (item.fields && typeof item.fields === 'object') ? item.fields : {};
      const fields = {};
      for (const name of templateFieldNames(key)) {
        const code = String(rawFields[name] || '').trim();
        if (!code) return res.status(400).json({ error: `请填写${LABELS[key]}的${name}占位字段` });
        if (!/^(thing|time|date|number|phrase|enum|character_string)\d+$/.test(code)) {
          return res.status(400).json({ error: `${name} 的占位格式不正确：${code}` });
        }
        fields[name] = code;
      }
      payload[key] = { templateId, fields };
    }
    await saveTemplateConfig(payload, req.user.uid);
    recordAudit(req, 'push_template_config', '', { templates: payload });
    res.json({ ok: true });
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
    const inputFields = (req.body?.fields && typeof req.body.fields === 'object' && !Array.isArray(req.body.fields))
      ? req.body.fields : {};
    if (!memberIds.length) return res.status(400).json({ error: '请至少选择一名学员' });
    if (memberIds.length > 100) return res.status(400).json({ error: '单次最多选择 100 名学员' });
    if (!LABELS[templateKey]) return res.status(400).json({ error: '无效的模板类型' });
    // 自定义推送：每个模板占位都必须由用户输入，服务端不做默认值，也不静默截断。
    const defs = templateFields(templateKey);
    if (!defs.length) return res.status(400).json({ error: '模板字段未配置，请先在 WX_TMPL_FIELDS 中配置' });
    const values: any = {};
    for (const f of defs) {
      const v = String(inputFields[f.name] ?? '').trim();
      if (!v) return res.status(400).json({ error: `请填写${f.label}` });
      if (f.maxLength && v.length > f.maxLength) return res.status(400).json({ error: `${f.label}最多 ${f.maxLength} 字` });
      values[f.name] = v;
    }
    // 站内消息同步展示用户填写的每一项，标题取课程名称（无课程字段时取第一项）。
    const title = String(values.course || values[defs[0].name] || '').slice(0, 120);
    const content = defs.map((f) => `${f.label}：${values[f.name]}`).join('\n').slice(0, 2000);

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
    let wxSent = 0, wxFailed = 0;
    const wxReasons: string[] = [];
    for (const memberId of targets) {
      await writeMessage(null, memberId, 'admin_push', title, content, null);
      if (configured) {
        // 用户填什么就发什么；messageData 按 WX_TMPL_FIELDS 映射到对应占位键。
        // collectReason 让微信/额度/格式的真实失败原因回传，便于运营定位（典型：time 字段格式错误 → 47003）。
        const r: any = await sendSubscribe(memberId, 0, templateKey, { ...values, page }, { collectReason: true });
        if (r && r.ok) wxSent++;
        else {
          wxFailed++;
          const reason = (r && r.reason) || '未知原因';
          if (wxReasons.indexOf(reason) < 0) wxReasons.push(reason);
        }
      }
    }
    recordAudit(req, 'push_send', '', {
      templateKey, title, fields: values, total: targets.length, wxSent, wxFailed, wxReasons,
      skipped: memberIds.length - targets.length, configured,
    });
    res.json({
      ok: true, total: targets.length, skipped: memberIds.length - targets.length,
      wxSent, wxFailed, wxReasons, wxConfigured: configured,
    });
  });
}
