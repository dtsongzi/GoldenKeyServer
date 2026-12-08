// 通知中心：站内消息 + 微信小程序订阅消息 + 课前定时提醒。
// 模板 ID/字段映射优先读管理后台配置（notification_templates 表），环境变量仅作首次部署兜底。
import https from 'node:https';
import pool from './db.js';

const TEMPLATE_KEYS = ['checkin', 'remind6h', 'remind2h'];
export const REQUIRED_TEMPLATE_KEYS = TEMPLATE_KEYS;
// 内置兜底模板 ID：配置缺失时补齐，保证订阅授权弹窗一次请求齐全。
// 与 sync-github-secrets-goldenkey.sh、小程序 utils/config.ts 保持一致。
const FALLBACK_TEMPLATE_ID = {
  checkin: 'G1zqbS90A2EXxOjEuxV89j_N5QjijASCsDypAodFXrw',
  remind6h: 'w0WCcV9wAOnvYkpPz8jyZ5AcRW2QHaqBlPXJvFirHM8',
  remind2h: 'w0WCcV9wAOnvYkpPz8jyZ5AcRW2QHaqBlPXJvFirHM8',
};
const ENV_TEMPLATE_ID = {
  checkin: 'WX_TMPL_CHECKIN',
  remind6h: 'WX_TMPL_REMIND_6H',
  remind2h: 'WX_TMPL_REMIND_2H',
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
    result[key] = dbTemplateConfig[key]?.templateId || process.env[ENV_TEMPLATE_ID[key]] || '';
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

// 模板字段映射由 WX_TMPL_FIELDS 按 key 配置，例如：
// {"checkin":{"course":"thing5","duration":"thing2","detail":"thing4"},
//  "remind6h":{"course":"thing21","time":"time19","place":"thing20","teacher":"thing22","detail":"thing4"}}
// 语义字段：course 课程名 / time 上课时间 / place 地点 / teacher 教师 / duration 课程时长 / detail 备注或温馨提示。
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
// 考勤通知（checkin）与课前提醒（remind6h/remind2h 共用 ID）两类都要一次授权，
// 否则只授权其中一类时，另一类消息会因无额度永远发不出去。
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
  checkin: ['course', 'duration', 'detail'],
  remind6h: ['course', 'time', 'place', 'teacher', 'detail'],
  remind2h: ['course', 'time', 'place', 'teacher', 'detail'],
};
const FIELD_LABEL_OVERRIDE = { checkin: { detail: '温馨提示' } };

// 配置编辑器用：列出模板应有的全部字段（即使还没配占位），code 为空表示待配置。
export function templateFieldMeta(key) {
  const map = fieldMapping()[key] || {};
  return (TEMPLATE_FIELD_ORDER[key] || []).map((name) => {
    const code = map[name] || '';
    const isTime = /^(time|date)\d+$/.test(code);
    return {
      name,
      code,
      label: (FIELD_LABEL_OVERRIDE[key] || {})[name] || FIELD_META[name]?.label || name,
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

// 学生授权后记账：一次授权只够发一条。
// lessonIds 非空 → 记到具体课次；为空 → 记通用额度（lesson_id=0），覆盖该学员后续所有课次。
// 发送时优先扣课次专属额度，没有再扣通用额度；notification_log 仍保证每节课每种提醒只发一次。
export async function grantQuota(memberId, lessonIds, acceptedTemplateIds) {
  // 注意：参数不能叫 templateIds，否则会遮蔽本文件的全局函数 templateIds()，导致下面 templateIds() 调用报 is not a function。
  const ids = [...new Set((Array.isArray(acceptedTemplateIds) ? acceptedTemplateIds : []).map(String).filter(Boolean))];
  const lessons = [...new Set((Array.isArray(lessonIds) ? lessonIds : []).map(Number).filter(Boolean))];
  if (!memberId || !ids.length) return { granted: 0 };
  // 一个模板 ID 可对应多个 key（课前 6 小时 / 前一天 22:00 共用日程提醒模板），用 Map 收集全部，避免后者覆盖前者。
  // 用齐全映射（配置缺失时补兜底 ID），保证学生授权兜底模板时也能正确记账。
  const byTemplate = new Map();
  const effectiveIds = templateIds();
  for (const key of TEMPLATE_KEYS) {
    const id = effectiveIds[key] || FALLBACK_TEMPLATE_ID[key];
    if (!id) continue;
    if (!byTemplate.has(id)) byTemplate.set(id, []);
    byTemplate.get(id).push(key);
  }
  const keys = [...new Set(ids.flatMap((id) => byTemplate.get(id) || []).filter((k) => TEMPLATE_KEYS.includes(k)))];
  if (!keys.length) return { granted: 0 };
  const targets = lessons.length ? lessons : [0];
  const rows: any[] = [];
  // 每行必须与下面的列清单一一对应：member_id, lesson_id, template_key, quota。
  for (const lessonId of targets) for (const key of keys) rows.push([memberId, lessonId, key, 1]);
  await pool.query(
    `INSERT INTO subscribe_quota (member_id,lesson_id,template_key,quota) VALUES ?
     ON DUPLICATE KEY UPDATE quota = LEAST(quota + 1, 20)`,
    [rows]
  );
  return { granted: rows.length };
}

async function hasQuota(memberId, lessonId, key) {
  const [rows] = await pool.query(
    'SELECT quota FROM subscribe_quota WHERE member_id=? AND template_key=? AND quota > 0 AND lesson_id IN (?, 0) LIMIT 1',
    [memberId, key, lessonId]
  );
  return rows.length > 0;
}

async function consumeQuota(memberId, lessonId, key) {
  let [r] = await pool.query(
    'UPDATE subscribe_quota SET quota = quota - 1 WHERE member_id=? AND lesson_id=? AND template_key=? AND quota > 0',
    [memberId, lessonId, key]
  );
  if (r.affectedRows > 0) return true;
  [r] = await pool.query(
    'UPDATE subscribe_quota SET quota = quota - 1 WHERE member_id=? AND lesson_id=0 AND template_key=? AND quota > 0',
    [memberId, key]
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

// 教师打卡成功后调用（事务提交后）：给每位已确认学员写站内消息，并尝试发订阅消息。
// usedText / remainingText 为「X 节」或「不限」，由调用方按学员台账扣课后的最新值算好。
// 模板2（学习结束提醒）：课程名称=thing5 / 学习时长=thing2（课程时长）/ 温馨提示=thing4（师生 + 课时）。
// 微信 thing 字段上限 20 个字符（按 Unicode 码点计，中文一个算一个）；提示里同时塞教师名、学员名和课时，
// 必须精简：师生名各截到 5 字并去重，课时用「已X/剩Y」紧凑写法，整体再截到 20 字，保证不超限。
// 完整课时与师生信息仍写在站内消息里，微信卡片只放得下多少放多少。
function checkinDetail(teacher, student, usedText, remainingText) {
  const clip = (s, max) => Array.from(String(s || '').trim()).slice(0, max).join('');
  const who = [clip(teacher, 5), clip(student, 5)].filter(Boolean).join('/');
  const hours = `已${usedText || '—'}/剩${remainingText || '—'}`;
  const text = who ? `${who} ${hours}` : hours;
  return Array.from(text).slice(0, 20).join('');
}

export async function notifyCheckin(memberIds, lessonId, ctx) {
  const ids = [...new Set((memberIds || []).map(Number).filter(Boolean))];
  const course = ctx.course || '课程';
  const time = ctx.time || '';
  const hoursText = `已上 ${ctx.usedText || '—'} 节 / 剩余 ${ctx.remainingText || '—'}`;
  const duration = durationText(ctx.durationMin);
  // 温馨提示：教师 / 学员 + 精简课时，硬限 20 字；完整内容走站内消息。
  const detail = checkinDetail(ctx.teacher, ctx.student, ctx.usedText, ctx.remainingText);
  for (const memberId of ids) {
    const content = `到课（消耗 1 节）\n${hoursText}\n课程：${course}\n上课时间：${time}${duration ? '\n课程时长：' + duration : ''}${ctx.teacher ? '\n上课老师：' + ctx.teacher : ''}${ctx.student ? '\n学员：' + ctx.student : ''}`;
    await writeMessage(null, memberId, 'lesson_checkin', '学员考勤通知', content, lessonId);
    await sendSubscribe(memberId, lessonId, 'checkin', {
      course, duration, detail, page: 'pages/records/records',
    });
  }
}

// 发送订阅消息：无模板/无 openid/无额度时静默跳过，绝不阻断业务事务。
export async function sendSubscribe(memberId, lessonId, key, ctx) {
  try {
    const templateId = templateIds()[key];
    // lessonId=0 表示管理后台主动推送，只消费通用额度；课次提醒仍传具体 lessonId。
    if (!templateId || !memberId || lessonId === undefined || lessonId === null) return false;
    if (!(await hasQuota(memberId, lessonId, key))) return false;
    const [members] = await pool.query('SELECT openid FROM members WHERE id=? AND status=1', [memberId]);
    if (!members.length || !members[0].openid) return false;
    const token = await getAccessToken();
    if (!token) return false;
    const data = messageData(key, ctx);
    if (!Object.keys(data).length) return false;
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
      return false;
    }
    // 发送成功才扣额度，避免模板字段不匹配等失败白白浪费学生授权
    await consumeQuota(memberId, lessonId, key);
    return true;
  } catch (e) {
    console.error('[subscribe] send exception', { key, memberId, lessonId, error: e && e.message });
    return false;
  }
}

const pad = (n) => String(n).padStart(2, '0');
const datePart = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timePart = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// 上课提醒的两类触发时刻：
// - remind6h：课前 6 小时（相对课次开课时刻）
// - remind2h：上课前一天 22:00（绝对时刻，沿用历史 key/模板 ID 不做数据迁移）
// sendAt 均返回毫秒时间戳；前一天 22:00 按本地时区构造，解析失败返回 null 跳过。
const REMINDERS = [
  { key: 'remind6h', sendAt: (row, startMs) => startMs - 6 * 60 * 60 * 1000 },
  { key: 'remind2h', sendAt: (row) => {
    const parts = String(row.slot_date || '').split('-').map(Number);
    const [y, mo, day] = parts;
    if (parts.length !== 3 || y == null || mo == null || day == null || [y, mo, day].some(Number.isNaN)) return null;
    // day 传 day-1 会自动回退到前一天；月份用 mo-1（JS 月份从 0 起）。
    return new Date(y, mo - 1, day - 1, 22, 0, 0).getTime();
  } },
];
const SCAN_INTERVAL_MS = 60 * 60 * 1000;
// 前一天 22:00 距开课最远约 26 小时（次日 23:59 开课），扫描窗口须覆盖到该发送时刻，
// 否则提前一天晚上 22:00 的提醒永远轮不到登记。取 28 小时留余量。
const SCAN_WINDOW_HOURS = 28;
const pending = new Map();

// 课次 start_time 是本地时间字符串，必须按本地时区构造，避免服务器 UTC 时差 8 小时。
function localStartMillis(row) {
  const d = String(row.slot_date || '').split('-').map(Number);
  const t = String(row.start_time || '').split(':').map(Number);
  if (d.length !== 3 || t.length < 2 || d.some(Number.isNaN) || t.slice(0, 2).some(Number.isNaN)) return null;
  if (d[0] == null || d[1] == null || d[2] == null || t[0] == null || t[1] == null) return null;
  return new Date(d[0], d[1] - 1, d[2], t[0], t[1], t[2] || 0).getTime();
}

// 真正发送：notification_log 的唯一键 (member_id, lesson_id, kind) 保证每节课每种提醒只发一次。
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
  // 课前 6h / 前一天 22:00 只是发送触发时机，不出现在模板内容中；备注说明放课程时长。
  await sendSubscribe(row.member_id, row.lesson_id, key, {
    course, time: timeText, place, teacher, duration, detail: duration, page: 'pages/bookings/bookings',
  });
}

function scheduleReminder(row, key, delayMs) {
  const id = `${row.lesson_id}:${row.member_id}:${key}`;
  if (pending.has(id)) return;
  const timer = setTimeout(async () => {
    pending.delete(id);
    try { await sendReminder(row, key); } catch { /* 单次失败不影响其它提醒 */ }
  }, delayMs);
  timer.unref();
  pending.set(id, timer);
}

// 每小时扫描一次，但查询只做「登记」：找出未来 28 小时内开课的课次，
// 把其中发送时刻落在下一小时内的提醒交给短定时器，在「课前 6 小时」或「前一天 22:00」精确发出。
// 发送时刻已过（例如扫描时只剩半小时）则直接跳过，不补发、不骚扰。
// slot_date + start_time 范围条件可命中 lessons.idx_date，不做全表扫描。
async function scanReminders() {
  const now = Date.now();
  const from = new Date(now);
  const to = new Date(now + SCAN_WINDOW_HOURS * 60 * 60 * 1000);
  const fromDate = datePart(from), fromTime = timePart(from);
  const toDate = datePart(to), toTime = timePart(to);
  const [rows] = await pool.query(
    `SELECT l.id AS lesson_id, l.slot_date, l.start_time,
            COALESCE(l.title,c.title) AS course_title, t.name AS teacher_name,
            cr.name AS classroom_name, c.duration_min, ls.member_id
     FROM lessons l
     JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     WHERE l.lesson_status='normal'
       AND l.slot_date BETWEEN ? AND ?
       AND (l.slot_date > ? OR (l.slot_date = ? AND l.start_time >= ?))
       AND (l.slot_date < ? OR (l.slot_date = ? AND l.start_time <= ?))`,
    [fromDate, toDate, fromDate, fromDate, fromTime, toDate, toDate, toTime]
  );
  for (const r of rows) {
    const startMs = localStartMillis(r);
    if (!startMs || startMs <= now) continue;
    for (const { key, sendAt: calcSendAt } of REMINDERS) {
      const sendAt = calcSendAt(r, startMs);
      if (sendAt == null || sendAt < now || sendAt >= now + SCAN_INTERVAL_MS) continue;
      scheduleReminder(r, key, Math.max(0, sendAt - now));
    }
  }
}

let scanning = false;
async function runScan() {
  if (scanning) return;
  scanning = true;
  try { await scanReminders(); }
  catch { /* 单次扫描失败不影响下一次 */ }
  finally { scanning = false; }
}

export function startReminderScheduler() {
  setTimeout(runScan, 15000).unref();
  setInterval(runScan, SCAN_INTERVAL_MS).unref();
}
