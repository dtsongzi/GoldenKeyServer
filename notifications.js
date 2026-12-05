// 通知中心：站内消息 + 微信小程序订阅消息 + 课前定时提醒。
// 订阅消息模板 ID 由环境变量配置（见 .env.example）；未配置时只写站内消息，不影响主流程。
import https from 'node:https';
import pool from './db.js';

const TEMPLATE_KEYS = ['checkin', 'remind6h', 'remind2h'];

function templateIds() {
  return {
    checkin: process.env.WX_TMPL_CHECKIN || '',
    remind6h: process.env.WX_TMPL_REMIND_6H || '',
    remind2h: process.env.WX_TMPL_REMIND_2H || '',
  };
}

function fieldMapping() {
  try { return JSON.parse(process.env.WX_TMPL_FIELDS || '{}'); } catch { return {}; }
}

// 默认字段名按常见模板约定：thing1=课程、time2=时间、thing3=详情。
// 若模板关键字不同，在 WX_TMPL_FIELDS 里按 {"checkin":{"course":"thing1","time":"time2","detail":"thing3"}} 覆盖。
function messageData(key, ctx) {
  const defaults = { course: 'thing1', time: 'time2', detail: 'thing3' };
  const map = { ...defaults, ...(fieldMapping()[key] || {}) };
  const raw = {
    course: String(ctx.course || '').slice(0, 20),
    time: String(ctx.time || ''),
    detail: String(ctx.detail || '').slice(0, 20),
  };
  const data = {};
  for (const [field, value] of Object.entries(raw)) {
    const fieldKey = map[field];
    if (fieldKey && value) data[fieldKey] = { value };
  }
  return data;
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

function httpGet(url) {
  return new Promise((resolve) => {
    https.get(url, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

function httpPost(url, payload) {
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

// 学生授权成功后把额度记到具体课次：一次授权只够发一条，6h/2h 各需一次授权。
export async function grantQuota(memberId, lessonIds, templateIds) {
  const ids = [...new Set((Array.isArray(templateIds) ? templateIds : []).map(String).filter(Boolean))];
  const lessons = [...new Set((Array.isArray(lessonIds) ? lessonIds : []).map(Number).filter(Boolean))];
  if (!memberId || !ids.length || !lessons.length) return { granted: 0 };
  const byTemplate = Object.fromEntries(Object.entries(templateIds()).map(([k, v]) => [v, k]));
  const keys = [...new Set(ids.map((id) => byTemplate[id]).filter((k) => TEMPLATE_KEYS.includes(k)))];
  if (!keys.length) return { granted: 0 };
  const rows = [];
  for (const lessonId of lessons) for (const key of keys) rows.push([memberId, lessonId, key]);
  await pool.query(
    `INSERT INTO subscribe_quota (member_id,lesson_id,template_key,quota) VALUES ?
     ON DUPLICATE KEY UPDATE quota = LEAST(quota + 1, 20)`,
    [rows]
  );
  return { granted: rows.length };
}

async function hasQuota(memberId, lessonId, key) {
  const [rows] = await pool.query(
    'SELECT quota FROM subscribe_quota WHERE member_id=? AND lesson_id=? AND template_key=? AND quota > 0',
    [memberId, lessonId, key]
  );
  return rows.length > 0;
}

async function consumeQuota(memberId, lessonId, key) {
  const [r] = await pool.query(
    'UPDATE subscribe_quota SET quota = quota - 1 WHERE member_id=? AND lesson_id=? AND template_key=? AND quota > 0',
    [memberId, lessonId, key]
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
// remainingText 为「X 节」或「不限」，由调用方按学员台账算好。
export async function notifyCheckin(memberIds, lessonId, ctx) {
  const ids = [...new Set((memberIds || []).map(Number).filter(Boolean))];
  const course = ctx.course || '课程';
  const time = ctx.time || '';
  const detail = `${ctx.teacher ? ctx.teacher + ' 老师' : ''}${ctx.remainingText ? ' · 剩余 ' + ctx.remainingText : ''}`;
  for (const memberId of ids) {
    const content = `到课（消耗 1 节，剩余 ${ctx.remainingText || '—'}）\n课程：${course}\n上课时间：${time}${ctx.teacher ? '\n上课老师：' + ctx.teacher : ''}`;
    await writeMessage(null, memberId, 'lesson_checkin', '学员考勤通知', content, lessonId);
    await sendSubscribe(memberId, lessonId, 'checkin', {
      course, time, detail, page: 'pages/records/records',
    });
  }
}

// 发送订阅消息：无模板/无 openid/无额度时静默跳过，绝不阻断业务事务。
export async function sendSubscribe(memberId, lessonId, key, ctx) {
  try {
    const templateId = templateIds()[key];
    if (!templateId || !memberId || !lessonId) return false;
    if (!(await hasQuota(memberId, lessonId, key))) return false;
    const [members] = await pool.query('SELECT openid FROM members WHERE id=? AND status=1', [memberId]);
    if (!members.length || !members[0].openid) return false;
    const token = await getAccessToken();
    if (!token) return false;
    const data = messageData(key, ctx);
    if (!Object.keys(data).length) return false;
    const result = await httpPost(
      `https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=${encodeURIComponent(token)}`,
      { touser: members[0].openid, template_id: templateId, page: ctx.page || 'pages/bookings/bookings', data }
    );
    if (!(result && result.errcode === 0)) return false;
    // 发送成功才扣额度，避免模板字段不匹配等失败白白浪费学生授权
    await consumeQuota(memberId, lessonId, key);
    return true;
  } catch {
    return false;
  }
}

const pad = (n) => String(n).padStart(2, '0');
const datePart = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timePart = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// 每小时扫描一次：窗口取「当前时刻起的一小时」，覆盖所有落在下一小时内的提醒时刻。
// 相邻窗口首尾相接，每个课次/学员/类型只会命中一次；最多提前 60 分钟发送，不会延迟到课后。
// 用 slot_date + start_time 的范围条件代替 TIMESTAMP() 函数，便于命中 lessons.idx_date。
async function scanReminders(key, hours) {
  const now = Date.now();
  const from = new Date(now + hours * 60 * 60000);
  const to = new Date(now + (hours * 60 + 60) * 60000);
  const fromDate = datePart(from), fromTime = timePart(from);
  const toDate = datePart(to), toTime = timePart(to);
  const [rows] = await pool.query(
    `SELECT l.id AS lesson_id, l.slot_date, l.start_time, l.course_id,
            COALESCE(l.title,c.title) AS course_title, t.name AS teacher_name,
            cr.name AS classroom_name, ls.member_id, m.name AS member_name
     FROM lessons l
     JOIN lesson_students ls ON ls.lesson_id=l.id AND ls.status IN (1,2)
     LEFT JOIN courses c ON c.id=l.course_id
     LEFT JOIN teachers t ON t.id=l.teacher_id
     LEFT JOIN classrooms cr ON cr.id=l.classroom_id
     LEFT JOIN members m ON m.id=ls.member_id
     WHERE l.lesson_status='normal'
       AND l.slot_date BETWEEN ? AND ?
       AND (l.slot_date > ? OR (l.slot_date = ? AND l.start_time >= ?))
       AND (l.slot_date < ? OR (l.slot_date = ? AND l.start_time <= ?))`,
    [fromDate, toDate, fromDate, fromDate, fromTime, toDate, toDate, toTime]
  );
  for (const r of rows) {
    const [ins] = await pool.query(
      'INSERT IGNORE INTO notification_log (member_id,lesson_id,kind) VALUES (?,?,?)',
      [r.member_id, r.lesson_id, key]
    );
    if (!ins.affectedRows) continue;
    const timeText = `${r.slot_date} ${String(r.start_time || '').slice(0, 5)}`;
    const course = r.course_title || '课程';
    const detail = `${r.teacher_name ? r.teacher_name + ' 老师 · ' : ''}${r.classroom_name || '地点待定'}`;
    const content = `您预约的「${course}」将于 ${timeText} 上课。${detail}，请准时到课。`;
    await writeMessage(null, r.member_id, 'booking_reminder', '上课提醒', content, r.lesson_id);
    await sendSubscribe(r.member_id, r.lesson_id, key, { course, time: timeText, detail, page: 'pages/bookings/bookings' });
  }
}

let scanning = false;
async function runScan() {
  if (scanning) return;
  scanning = true;
  try {
    await scanReminders('remind6h', 6);
    await scanReminders('remind2h', 2);
  } catch { /* 单次扫描失败不影响下一次 */ } finally { scanning = false; }
}

export function startReminderScheduler() {
  setTimeout(runScan, 15000).unref();
  setInterval(runScan, 60 * 60 * 1000).unref();
}
