// ================= 错误日志上报 / 查询 =================
// 三个来源统一落到 error_logs 表：
//   server      服务端未捕获异常、5xx 响应（自动采集）
//   admin       管理后台前端 JS 错误、接口 5xx（自动上报）
//   miniprogram 小程序 onError / onUnhandledRejection / 请求失败（自动上报）
// 查询接口仅管理员可用；上报接口公开但有限流与去重，避免被灌爆。
import pool from './db.js';

const SOURCES = ['miniprogram', 'admin', 'server'];
const LEVELS = ['error', 'warn', 'info'];

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

/** 建表：服务启动时执行一次。已有库无需迁移脚本，新表不存在就创建。 */
export async function ensureErrorLogsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS error_logs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        source VARCHAR(20) NOT NULL COMMENT '来源：miniprogram/admin/server',
        level VARCHAR(16) NOT NULL DEFAULT 'error' COMMENT '级别：error/warn/info',
        message TEXT NOT NULL COMMENT '错误摘要',
        stack TEXT COMMENT '堆栈 / 上下文',
        url VARCHAR(500) DEFAULT '' COMMENT '出错页面或接口',
        details TEXT COMMENT '附加信息（JSON）',
        role VARCHAR(32) DEFAULT '' COMMENT '上报者角色',
        user_id VARCHAR(64) DEFAULT '' COMMENT '上报者标识',
        ip VARCHAR(64) DEFAULT '' COMMENT '来源 IP',
        created_at DATETIME NOT NULL,
        KEY idx_logs_created (created_at),
        KEY idx_logs_source_level (source, level),
        KEY idx_logs_created_source (created_at, source)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端/后端错误日志'
    `);
  } catch (err) {
    // 日志表不可用不能阻断业务启动
    console.warn('[error-logs] 日志表初始化失败：', err && err.message);
  }
}

// 同一错误短时间内只记一条（例如小程序某个页面循环报错），避免刷屏
const recent = new Map();
function deduped(key) {
  const now = Date.now();
  const at = recent.get(key) || 0;
  if (now - at < 8000) return true;
  recent.set(key, now);
  if (recent.size > 2000) {
    for (const [k, v] of recent) if (now - v > 60000) recent.delete(k);
  }
  return false;
}

/** 写一条日志。任何失败都吞掉——日志系统绝不能影响业务请求。 */
export async function recordError(input: any = {}) {
  try {
    const source = SOURCES.includes(input.source) ? input.source : 'server';
    const level = LEVELS.includes(input.level) ? input.level : 'error';
    const message = clip(input.message || '未知错误', 2000);
    const key = `${source}|${level}|${message}|${clip(input.url, 300)}`;
    if (input.dedupe !== false && deduped(key)) return false;
    let details = '';
    if (input.details != null) {
      try { details = clip(typeof input.details === 'string' ? input.details : JSON.stringify(input.details), 8000); }
      catch { details = clip(String(input.details), 8000); }
    }
    await pool.query(
      `INSERT INTO error_logs
       (source, level, message, stack, url, details, role, user_id, ip, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,NOW())`,
      [source, level, message, clip(input.stack, 8000), clip(input.url, 500), details,
       clip(input.role, 32), clip(input.userId, 64), clip(input.ip, 64)]
    );
    return true;
  } catch (err) {
    console.warn('[error-logs] 写入失败：', err && err.message);
    return false;
  }
}

// 上报接口限流：同一 IP 60 秒内最多 40 条
const rateHits = new Map();
function tooFrequent(ip) {
  const now = Date.now();
  const hit = rateHits.get(ip);
  if (!hit || now - hit.t > 60000) {
    rateHits.set(ip, { t: now, n: 1 });
    return false;
  }
  hit.n += 1;
  return hit.n > 40;
}

function clientIp(req) {
  const fwd = (String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim();
  return fwd || String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);
}

/** 挂载到业务 router（统一 /goldenkey 前缀下） */
export function mountErrorLogs(api, { authenticate, requireRole }) {
  // 前端/小程序主动上报：无需登录（未登录时也要能报登录页的错误）
  api.post('/api/logs/report', async (req, res) => {
    const b = req.body || {};
    const message = String(b.message || '').trim();
    if (!message) return res.status(400).json({ error: '缺少错误信息' });
    if (tooFrequent(clientIp(req))) return res.status(429).json({ error: '上报过于频繁' });
    const ok = await recordError({
      source: b.source,
      level: b.level,
      message,
      stack: b.stack,
      url: b.url,
      details: b.details,
      role: b.role,
      userId: b.userId,
      ip: clientIp(req),
    });
    res.json({ ok });
  });

  // 查询：仅管理员
  api.get('/api/admin/logs', authenticate, requireRole('admin'), async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 20));
    const where: any[] = [];
    const params: any[] = [];
    if (SOURCES.includes(req.query.source)) { where.push('source = ?'); params.push(req.query.source); }
    if (LEVELS.includes(req.query.level)) { where.push('level = ?'); params.push(req.query.level); }
    if (req.query.from) { where.push('created_at >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where.push('created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(String(req.query.to).slice(0, 10)); }
    const kw = String(req.query.keyword || '').trim();
    if (kw) {
      where.push('(message LIKE ? OR stack LIKE ? OR url LIKE ?)');
      const like = `%${kw}%`;
      params.push(like, like, like);
    }
    const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT id,source,level,message,stack,url,details,role,user_id,ip,created_at
       FROM error_logs ${sqlWhere}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    const [counts] = await pool.query(`SELECT COUNT(*) AS total FROM error_logs ${sqlWhere}`, params);
    const [today] = await pool.query(
      `SELECT source, COUNT(*) AS n FROM error_logs WHERE created_at >= CURDATE() GROUP BY source`
    );
    const bySource = { miniprogram: 0, admin: 0, server: 0 };
    for (const r of today) if (r.source in bySource) bySource[r.source] = Number(r.n);
    res.json({
      rows,
      total: Number(counts[0]?.total || 0),
      page,
      pageSize,
      stats: { today: bySource, todayTotal: Object.values(bySource).reduce((a, b) => a + b, 0) },
    });
  });

  // 清空：可带 before=YYYY-MM-DD 只清理该日期之前，避免误删今天的记录
  api.delete('/api/admin/logs', authenticate, requireRole('admin'), async (req, res) => {
    const before = String(req.query.before || '').slice(0, 10);
    if (before && !/^\d{4}-\d{2}-\d{2}$/.test(before)) {
      return res.status(400).json({ error: '日期格式应为 YYYY-MM-DD' });
    }
    const [r] = before
      ? await pool.query('DELETE FROM error_logs WHERE created_at < ?', [before])
      : await pool.query('DELETE FROM error_logs');
    res.json({ ok: true, deleted: r.affectedRows || 0 });
  });
}
