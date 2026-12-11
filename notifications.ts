// 通知中心：站内消息 + 微信小程序订阅消息 + 课前定时提醒。
// 模板 ID/字段映射优先读管理后台配置（notification_templates 表），环境变量仅作首次部署兜底。
import https from 'node:https';
import pool from './db.js';

const TEMPLATE_KEYS = ['checkin', 'remind_time_one', 'remind_time_two'];
export const REQUIRED_TEMPLATE_KEYS = TEMPLATE_KEYS;
// 内置兜底模板 ID：三类提醒统一使用「日程提醒」模板，配置缺失时补齐，保证订阅授权一次请求齐全。
// 与 sync-github-secrets-goldenkey.sh 保持一致。内部 key 仍分开，用于额度/去重与推送场景区分。
const SCHEDULE_TEMPLATE_ID = 'w0WCcV9wAOnvYkpPz8jyZ5AcRW2QHaqBlPXJvFirHM8';
const FALLBACK_TEMPLATE_ID = {
  checkin: SCHEDULE_TEMPLATE_ID,
  remind_time_one: SCHEDULE_TEMPLATE_ID,
  remind_time_two: SCHEDULE_TEMPLATE_ID,
};
// 已废弃的订阅模板：旧「学习结束提醒」（考勤通知）模板。三类提醒已统一到日程提醒，
// 生产库/环境变量若仍残留该 ID，授权弹窗会多出一个模板标题，且用户拒绝后仍可能有一个 accept。
// 统一在读取入口归一到日程模板，保证下发列表、额度记账、消息发送只用当前模板。
const DEPRECATED_TEMPLATE_IDS = new Set([
  'G1zqbS90A2EXxOjEuxV89j_N5QjijASCsDypAodFXrw',
]);
export function normalizeTemplateId(id: any): string {
  const s = String(id || '').trim();
  return DEPRECATED_TEMPLATE_IDS.has(s) ? SCHEDULE_TEMPLATE_ID : s;
}
// 环境变量名已与内部 key 对齐为 WX_TMPL_REMIND_TIME_ONE/TWO；
// 同时保留历史 WX_TMPL_REMIND_6H/2H 兜底，避免旧环境尚未同步 Secrets 时失效。
const ENV_TEMPLATE_ID = {
  checkin: 'WX_TMPL_CHECKIN',
  remind_time_one: 'WX_TMPL_REMIND_TIME_ONE',
  remind_time_two: 'WX_TMPL_REMIND_TIME_TWO',
};
const LEGACY_ENV_TEMPLATE_ID = {
  remind_time_one: 'WX_TMPL_REMIND_6H',
  remind_time_two: 'WX_TMPL_REMIND_2H',
};
let dbTemplateConfig = {};

// 启动后从数据库加载一次；之后管理后台保存时直接更新内存缓存，无需重启。
export async function loadTemplateConfig() {
  const [rows] = await pool.query('SELECT template_key, template_id, field_map FROM notification_templates');
  const next = {};
  for (const r of rows || []) {
    let fields = {};
    try { fields = JSON.parse(r.field_map || '{}'); } catch { fields = {}; }
    next[r.template_key] = { templateId: r.template_id || '', fields };
  }
  dbTemplateConfig = next;
}

export async function saveTemplateConfig(config, adminId = null) {
  for (const key of TEMPLATE_KEYS) {
    const item = (config && config[key]) || {};
    const templateId = String(item.templateId || '').trim();
    const fields = (item.fields && typeof item.fields === 'object') ? item.fields : {};
    dbTemplateConfig[key] = { templateId, fields: { ...fields } };
    await pool.query(
      `INSERT INTO notification_templates (template_key, template_id, field_map, updated_by)
       VALUES (?,?,?,?)
       ON DUPLICATE KEY UPDATE template_id=VALUES(template_id), field_map=VALUES(field_map), updated_by=VALUES(updated_by)`,
      [key, templateId, JSON.stringify(fields), adminId || null]
    );
  }
}

function templateIds() {
  const result = {};
  for (const key of TEMPLATE_KEYS) {
    result[key] = normalizeTemplateId(
      dbTemplateConfig[key]?.templateId
      || process.env[ENV_TEMPLATE_ID[key]]
      || process.env[LEGACY_ENV_TEMPLATE_ID[key]]
      || ''
    );
  }
  return result;
}

function fieldMapping() {
  let envMap = {};
  try { envMap = JSON.parse(process.env.WX_TMPL_FIELDS || '{}'); } catch { envMap = {}; }
  const result = {};
  for (const key of TEMPLATE_KEYS) {
    // DB 中的每一项（包括空串）都会覆盖环境变量，允许管理员显式停用某个占位。
    result[key] = { ...(envMap[key] || {}), ...(dbTemplateConfig[key]?.fields || {}) };
  }
  return result;
}

// 模板字段映射由 WX_TMPL_FIELDS 按 key 配置；三类提醒统一使用日程提醒的五个占位：
// course=课程名称 / time=上课时间 / place=上课地点 / teacher=上课教师 / detail=备注说明。
// 例：{"checkin":{"course":"thing21","time":"time19","place":"thing20","teacher":"thing22","detail":"thing4"}}
// thing* 限 20 字，time* / date* 保留原值（需符合微信时间格式）。
function messageData(key, ctx) {
  const map = fieldMapping()[key] || {};
  const raw = {
    course: ctx.course || '',
    time: ctx.time || '',
    place: ctx.place || '',
    teacher: ctx.teacher || '',
    duration: ctx.duration || '',
    detail: ctx.detail || '',
  };
  const data = {};
  for (const [field, value] of Object.entries(raw)) {
    const fieldKey = map[field];
    if (!fieldKey || !value) continue;
    const text = String(value);
    data[fieldKey] = { value: /^(time|date)\d+$/.test(fieldKey) ? text : text.slice(0, 20) };
  }
  return data;
}

// 课程时长：courses.duration_min（每节分钟数）转人类可读文本，写入备注说明 / 学习时长。
function durationText(minutes) {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  if (!m) return '';
  if (m < 60) return `${m}分钟`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}小时${r}分钟` : `${h}小时`;
}

let tokenCache = { token: '', expiresAt: 0 };
async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const appid = process.env.WX_APPID || '';
  const secret = process.env.WX_SECRET || '';
  if (!appid || !secret) return '';
  const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appid)}&secret=${encodeURIComponent(secret)}`;
  const body = await httpGet(url);
  if (!body || !body.access_token) return '';
  tokenCache = { token: body.access_token, expiresAt: Date.now() + (Number(body.expires_in || 7200) - 300) * 1000 };
  return tokenCache.token;
}

function httpGet(url): Promise<any> {
  return new Promise((resolve) => {
    https.get(url, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

function httpPost(url, payload): Promise<any> {
  return new Promise((resolve) => {
    const data = JSON.stringify(payload);
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.write(data);
    req.end();
  });
}

export function configuredTemplates() {
  const ids = templateIds();
  return TEMPLATE_KEYS.filter((k) => ids[k]).map((key) => ({ key, templateId: ids[key] }));
}

// 订阅授权必须用「齐全」的模板列表：配置缺失时用内置兜底补齐，再按 templateId 去重。
// 三类提醒统一使用日程提醒模板，去重后只剩一个模板 ID，一次授权即可覆盖打卡与两种上课提醒。
export function subscribeTemplateList() {
  const ids = templateIds();
  const seen = new Set<string>();
  const out: Array<{ key: string; templateId: string }> = [];
  for (const key of TEMPLATE_KEYS) {
    const id = ids[key] || FALLBACK_TEMPLATE_ID[key];
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push({ key, templateId: id });
    }
  }
  return out;
}

// 管理后台「消息推送」用：把模板占位一一拆成可填写的输入项。
// 顺序与微信模板字段一致，label 用业务语义，code 是实际下发给微信的 thing5/time19 等键。
const FIELD_META = {
  course: { label: '课程名称' },
  time: { label: '上课时间', type: 'time' },
  place: { label: '上课地点' },
  teacher: { label: '上课教师' },
  duration: { label: '学习时长' },
  detail: { label: '备注说明' },
};
const TEMPLATE_FIELD_ORDER = {
  checkin: ['course', 'time', 'place', 'teacher', 'detail'],
  remind_time_one: ['course', 'time', 'place', 'teacher', 'detail'],
  remind_time_two: ['course', 'time', 'place', 'teacher', 'detail'],
};

// 配置编辑器用：列出模板应有的全部字段（即使还没配占位），code 为空表示待配置。
export function templateFieldMeta(key) {
  const map = fieldMapping()[key] || {};
  return (TEMPLATE_FIELD_ORDER[key] || []).map((name) => {
    const code = map[name] || '';
    const isTime = /^(time|date)\d+$/.test(code);
    return {
      name,
      code,
      label: FIELD_META[name]?.label || name,
      type: FIELD_META[name]?.type || (isTime ? 'time' : 'text'),
      maxLength: isTime ? null : 20,
    };
  });
}

// 发送表单用：只返回已配置占位的字段，避免给微信下发空字段。
export function templateFields(key) {
  return templateFieldMeta(key).filter((f) => !!f.code);
}

export function templateFieldNames(key) {
  return (TEMPLATE_FIELD_ORDER[key] || []).slice();
}

export function templateFieldMap(key) {
  return { ...(fieldMapping()[key] || {}) };
}

// 微信一次性订阅的真实规则：一个模板 ID 授权一次 = 1 条下发额度，发一条扣一条。
// 本项目三类提醒（前一天 22:00 / 当天 07:00 / 打卡）共用同一个「日程提醒」模板 ID，
// 因此额度必须按学员「共享」记账，不能再给每个 template_key 各加一条（那只是本地账面假象，
// 微信侧第二条起会回 43101）。统一写到 template_key='shared'，按 lesson_id 区分通用/专属。
const SHARED_QUOTA_KEY = 'shared';

// 学生授权后记账：一次授权 = 总额度 +1。
// lessonIds 非空 → 记到具体课次；为空 → 记通用额度（lesson_id=0），覆盖该学员后续所有课次。
// 发送时优先扣课次专属额度，没有再扣通用额度；notification_log 仍保证每节课每种提醒只发一次。
export async function grantQuota(memberId, lessonIds, acceptedTemplateIds) {
  // 注意：参数不能叫 templateIds，否则会遮蔽本文件的全局函数 templateIds()，导致下面 templateIds() 调用报 is not a function。
  const ids = [...new Set((Array.isArray(acceptedTemplateIds) ? acceptedTemplateIds : []).map(String).filter(Boolean))];
  const lessons = [...new Set((Array.isArray(lessonIds) ? lessonIds : []).map(Number).filter(Boolean))];
  if (!memberId || !ids.length) return { granted: 0 };
  // 授权回来的模板 ID 只要命中当前生效的任一模板（含兜底）就算有效。
  // 三类提醒共用同一 ID，命中任意一个即代表微信给了 1 条额度，只加 1 次。
  const effectiveIds = templateIds();
  const valid = new Set<string>();
  for (const key of TEMPLATE_KEYS) {
    const id = effectiveIds[key] || FALLBACK_TEMPLATE_ID[key];
    if (id) valid.add(normalizeTemplateId(id));
  }
  const accepted = ids.some((id) => valid.has(normalizeTemplateId(id)));
  if (!accepted) return { granted: 0 };
  const targets = lessons.length ? lessons : [0];
  const rows: any[] = targets.map((lessonId) => [memberId, lessonId, SHARED_QUOTA_KEY, 1]);
  await pool.query(
    `INSERT INTO subscribe_quota (member_id,lesson_id,template_key,quota) VALUES ?
     ON DUPLICATE KEY UPDATE quota = LEAST(quota + 1, 20)`,
    [rows]
  );
  return { granted: rows.length };
}

export function sharedQuotaKey() { return SHARED_QUOTA_KEY; }

// 共享额度：不再按 template_key 区分，课次专属优先、其次通用；兼容历史遗留的 3 个 key 行。
async function hasQuota(memberId, lessonId) {
  const [rows] = await pool.query(
    'SELECT 1 FROM subscribe_quota WHERE member_id=? AND quota > 0 AND lesson_id IN (?, 0) LIMIT 1',
    [memberId, lessonId]
  );
  return rows.length > 0;
}

// 扣减共享额度：先扣课次专属，再扣通用。历史遗留的 3 个 key 行同样参与，避免老数据作废。
async function consumeQuota(memberId, lessonId) {
  let [r] = await pool.query(
    'UPDATE subscribe_quota SET quota = quota - 1 WHERE member_id=? AND lesson_id=? AND quota > 0 LIMIT 1',
    [memberId, lessonId]
  );
  if (r.affectedRows > 0) return true;
  [r] = await pool.query(
    'UPDATE subscribe_quota SET quota = quota - 1 WHERE member_id=? AND lesson_id=0 AND quota > 0 LIMIT 1',
    [memberId]
  );
  return r.affectedRows > 0;
}

export async function writeMessage(conn, memberId, type, title, content, relatedId = null) {
  if (!memberId) return;
  const run = (sql, params) => (conn ? conn.query(sql, params) : pool.query(sql, params));
  await run(
    'INSERT INTO messages (member_id,type,title,content,related_id) VALUES (?,?,?,?,?)',
    [memberId, type, String(title || '').slice(0, 120), String(content || ''), relatedId || null]
  );
}

// 打卡提醒统一使用日程提醒模板：课程名称 / 上课时间 / 上课地点 / 上课教师 / 备注说明。
// 备注说明按课程类型填充：
//   有限课次、不限时间：学员 已上X次课/剩余Y次
//   不限课次、限制时间：学员 有效期至YY年M月D日（两位年份 + 空格，5 字姓名时最长 19 字）
// 微信 thing 字段按 Unicode 码点限 20 字；先按语义精简，最后仍硬截到 20。
function formatValidUntil(value) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(value || '').trim().slice(0, 10));
  if (!m || m[1] == null || m[2] == null || m[3] == null) return '';
  return `${m[1].slice(-2)}年${Number(m[2])}月${Number(m[3])}日`;
}

export function checkinDetail(ctx) {
  const name = Array.from(String(ctx?.student || '').trim()).slice(0, 5).join('');
  const unlimited = Number(ctx?.unlimitedLessons || 0) === 1;
  const valid = formatValidUntil(ctx?.validUntil);
  let text: string;
  if (unlimited && valid) {
    text = `${name} 有效期至${valid}`;
  } else if (unlimited) {
    text = `${name} 不限课次`;
  } else {
    const used = String(ctx?.usedText || '—');
    const remaining = String(ctx?.remainingText || '—');
    text = `${name} 已上${used}次课/剩余${remaining}次`;
  }
  return Array.from(text).slice(0, 20).join('');
}

// 教师打卡成功后调用（事务提交后）：给每位已确认学员写站内消息，并尝试发订阅消息。
// 完整信息写站内消息，微信卡片只放日程提醒模板的五个字段。
export async function notifyCheckin(memberIds, lessonId, ctx) {
  const ids = [...new Set((memberIds || []).map(Number).filter(Boolean))];
  const course = ctx.course || '课程';
  const time = ctx.time || '';
  const place = ctx.place || '地点待定';
  const teacher = ctx.teacher || '';
  const usedText = ctx.usedText || '—';
  const remainingText = ctx.remainingText || '—';
  const hoursText = `已上 ${usedText} 节 / 剩余 ${remainingText} 节`;
  const duration = durationText(ctx.durationMin);
  const detail = checkinDetail(ctx);
  for (const memberId of ids) {
    const content = `到课（消耗 1 节）\n${hoursText}\n课程：${course}\n上课时间：${time}\n上课地点：${place}${duration ? '\n课程时长：' + duration : ''}${teacher ? '\n上课老师：' + teacher : ''}${ctx.student ? '\n学员：' + ctx.student : ''}`;
    await writeMessage(null, memberId, 'lesson_checkin', '学员考勤通知', content, lessonId);
    await sendSubscribe(memberId, lessonId, 'checkin', {
      course, time, place, teacher, detail, page: 'pages/records/records',
    });
  }
}

// time* 占位只接受微信认可的时间格式：YYYY-MM-DD HH:mm 或 YYYY-MM-DD HH:mm:ss。
// 管理后台手工推送容易填成任意文字，微信会回 47003；提前拦截并给出明确原因。
export function isWechatTime(value: any): boolean {
  const s = String(value || '').trim();
  return /^\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}(:\d{2})?$/.test(s);
}

// 发送订阅消息：无模板/无 openid/无额度时静默跳过，绝不阻断业务事务。
// options.collectReason=true 时返回 { ok, reason }，供管理后台推送收集微信真实失败原因；
// 定时任务/打卡等调用方不传该参数，保持原有的 boolean 返回，行为不变。
export async function sendSubscribe(memberId, lessonId, key, ctx, options?: { collectReason?: boolean }): Promise<any> {
  const fail = (reason: string) => options?.collectReason ? { ok: false, reason } : false;
  const done = () => options?.collectReason ? { ok: true } : true;
  try {
    const templateId = templateIds()[key];
    // lessonId=0 表示管理后台主动推送，只消费通用额度；课次提醒仍传具体 lessonId。
    if (!templateId) return fail('微信模板未配置');
    if (!memberId || lessonId === undefined || lessonId === null) return fail('发送参数不完整');
    if (!(await hasQuota(memberId, lessonId))) return fail('未订阅或无可用额度');
    const [members] = await pool.query('SELECT openid FROM members WHERE id=? AND status=1', [memberId]);
    if (!members.length || !members[0].openid) return fail('学员未绑定微信');
    const token = await getAccessToken();
    if (!token) return fail('微信 access_token 获取失败');
    const data = messageData(key, ctx);
    if (!Object.keys(data).length) return fail('模板字段为空');
    // 提前校验时间格式，避免把 47003 这种不友好错误抛给运营人员。
    const map = fieldMapping()[key] || {};
    for (const [field, value] of Object.entries({ time: ctx.time, duration: ctx.duration })) {
      const code = map[field];
      if (code && /^time\d+$/.test(code) && value && !isWechatTime(value)) {
        return fail(`${FIELD_META[field]?.label || field}格式应为 YYYY-MM-DD HH:mm`);
      }
    }
    const result = await httpPost(
      `https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${encodeURIComponent(token)}`,
      {
        touser: members[0].openid,
        template_id: templateId,
        page: ctx.page || 'pages/bookings/bookings',
        miniprogram_state: process.env.WX_MINIPROGRAM_STATE || 'formal',
        lang: 'zh_CN',
        data,
      }
    );
    if (!(result && result.errcode === 0)) {
      // 微信侧失败必须留痕：模板字段缺失通常是 47003，模板 ID 不匹配是 40037。
      console.error('[subscribe] send failed', { key, memberId, lessonId, templateId, result });
      return fail(`微信拒绝(${result?.errcode})：${result?.errmsg || '参数错误'}`);
    }
    // 发送成功才扣额度，避免模板字段不匹配等失败白白浪费学生授权
    await consumeQuota(memberId, lessonId);
    return done();
  } catch (e) {
    console.error('[subscribe] send exception', { key, memberId, lessonId, error: e && e.message });
    return fail('发送异常，请查看服务端日志');
  }
}

const pad = (n) => String(n).padStart(2, '0');
const datePart = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// 上课提醒改为两个「日历固定时刻」，不再做每小时轮询：
// - remind_time_one：上课当天 07:00 → 处理「今天」的课
// - remind_time_two：上课前一天 22:00 → 处理「明天」的课
// 每天由链式定时器在这两个时刻各触发一次，到点按 slot_date 精确查课次，
// 发送仍由 notification_log 唯一键 (member_id, lesson_id, kind) 保证每节课每种提醒只发一次。
// 历史 key remind6h/remind2h 已重命名并迁移数据库记录；
// 环境变量名同步为 WX_TMPL_REMIND_TIME_ONE/TWO，旧名仅作兜底兼容。
type RemindBatch = { key: string; hour: number; dayOffset: number };
type Trigger = { batch: RemindBatch; at: Date };
const MORNING_BATCH: RemindBatch = { key: 'remind_time_one', hour: 7, dayOffset: 0 };    // 当天 07:00 提醒当天的课
const EVENING_BATCH: RemindBatch = { key: 'remind_time_two', hour: 22, dayOffset: 1 };   // 前一天 22:00 提醒明天的课
const REMIND_BATCHES: RemindBatch[] = [MORNING_BATCH, EVENING_BATCH];
// 启动时若刚错过触发点（重启/部署窗口），在这个时间内补发一次；notification_log 去重，不会重复骚扰。
const CATCHUP_MS = 15 * 60 * 1000;

// 课次 start_time 是本地时间字符串，必须按本地时区构造，避免服务器 UTC 时差 8 小时。
function localStartMillis(row) {
  const d = String(row.slot_date || '').split('-').map(Number);
  const t = String(row.start_time || '').split(':').map(Number);
  if (d.length !== 3 || t.length < 2 || d.some(Number.isNaN) || t.slice(0, 2).some(Number.isNaN)) return null;
  if (d[0] == null || d[1] == null || d[2] == null || t[0] == null || t[1] == null) return null;
  return new Date(d[0], d[1] - 1, d[2], t[0], t[1], t[2] || 0).getTime();
}

// 真正发送：写站内消息 + 尝试微信订阅消息。
async function sendReminder(row, key) {
  const [ins] = await pool.query(
    'INSERT IGNORE INTO notification_log (member_id,lesson_id,kind) VALUES (?,?,?)',
    [row.member_id, row.lesson_id, key]
  );
  if (!ins.affectedRows) return;
  const timeText = `${row.slot_date} ${String(row.start_time || '').slice(0, 5)}`;
  const course = row.course_title || '课程';
  const place = row.classroom_name || '地点待定';
  const teacher = row.teacher_name || '';
  const duration = durationText(row.duration_min);
  const content = `您预约的「${course}」将于 ${timeText} 上课。${teacher ? teacher + ' 老师 · ' : ''}${place}${duration ? ' · ' + duration : ''}，请准时到课。`;
  await writeMessage(null, row.member_id, 'booking_reminder', '上课提醒', content, row.lesson_id);
  // 当天 07:00 / 前一天 22:00 只是发送触发时机，不出现在模板内容中；备注说明放课程时长。
  await sendSubscribe(row.member_id, row.lesson_id, key, {
    course, time: timeText, place, teacher, duration, detail: duration, page: 'pages/bookings/bookings',
  });
}

// 按触发日 + dayOffset 得到目标上课日期。导出以便测试钉死「22:00 只覆盖次日、07:00 只覆盖当天」。
export function reminderTargetDate(batch: { dayOffset: number }, triggerDate: Date): string {
  const target = new Date(triggerDate.getFullYear(), triggerDate.getMonth(), triggerDate.getDate() + batch.dayOffset);
  return datePart(target);
}

// 未开课的课次才提醒：start_time <= 触发时刻的（含 07:00 批次当天早课）跳过，不补发已开课的提醒。
export function isUpcomingLesson(row: any, triggerMs: number): boolean {
  const startMs = localStartMillis(row);
  return startMs != null && startMs > triggerMs;
}

// 到点执行一个批次：按触发日 + dayOffset 得到目标上课日期，只查该日的课次。
// slot_date 条件命中 lessons.idx_date，不做全表扫描；已开课（含 07:00 当批次的早课）跳过不补发。
async function fireBatch(batch, triggerDate) {
  const targetDate = reminderTargetDate(batch, triggerDate);
  const triggerMs = triggerDate.getTime();
  const [rows] = await pool.query(
    `SELECT l.id AS lesson_id, l.slot_date, l.start_time,
            COALESCE(l.title,c.title) AS course_title, t.name AS teacher_name,
            cr.name AS classroom_name, c.duration_min, ls.member_id
     FROM lessons l
     JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     WHERE l.lesson_status='normal' AND l.slot_date=?`,
    [targetDate]
  );
  for (const r of rows) {
    if (!isUpcomingLesson(r, triggerMs)) continue;
    try { await sendReminder(r, batch.key); } catch { /* 单次失败不影响其它提醒 */ }
  }
}

// 计算下一个触发点：今天 07:00 / 22:00 中还没到的最早一个，都过了就是明天 07:00。
function nextTrigger(now = new Date()): Trigger {
  for (const b of REMIND_BATCHES) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), b.hour, 0, 0);
    if (at.getTime() > now.getTime()) return { batch: b, at };
  }
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { batch: MORNING_BATCH, at: new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 7, 0, 0) };
}

// 计算最近一个已过去的触发点，用于启动时短窗口补发。
function lastTrigger(now = new Date()): Trigger {
  let best: Trigger | null = null;
  for (const b of REMIND_BATCHES) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), b.hour, 0, 0);
    if (at.getTime() <= now.getTime() && (!best || at.getTime() > best.at.getTime())) best = { batch: b, at };
  }
  if (!best) {
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    best = { batch: EVENING_BATCH, at: new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 22, 0, 0) };
  }
  return best;
}

let firing = false;
async function runBatch(batch, at) {
  if (firing) return;
  firing = true;
  try { await fireBatch(batch, at); }
  catch (e) { console.error('[reminder] batch failed', { key: batch.key, error: e && e.message }); }
  finally { firing = false; }
}

// 链式单次定时器：每次只挂一个触发点，触发后再挂下一个。无轮询、无常驻扫描。
function scheduleNext() {
  const { batch, at } = nextTrigger();
  const timer = setTimeout(async () => {
    await runBatch(batch, at);
    scheduleNext();
  }, Math.max(0, at.getTime() - Date.now()));
  timer.unref();
}

export function startReminderScheduler() {
  // 启动补发：仅覆盖刚错过的 15 分钟窗口，避免部署/重启刚好卡在整点导致整批漏发。
  const recent = lastTrigger();
  const elapsed = Date.now() - recent.at.getTime();
  if (elapsed >= 0 && elapsed <= CATCHUP_MS) runBatch(recent.batch, recent.at).then(scheduleNext);
  else scheduleNext();
}
