// ================= 运维监控：接口耗时 / 埋点 / 操作审计 / 数据备份 =================
// 设计原则：
//   1. 采集失败绝不影响业务请求（所有写库都 catch 吞掉）
//   2. 只记录 /api/*，路径归一化后聚合，避免 id/查询串把同类接口拆散
//   3. 备份只执行仓库自带的固定脚本，文件名严格白名单校验，杜绝路径穿越
//   4. 所有管理端查询/备份操作仅管理员可用，且写操作留审计
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import pool from './db.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKUP_DIR = process.env.OPS_BACKUP_DIR || process.env.BACKUP_DIR || '/var/backups/goldenkey';
const BACKUP_SCRIPT = path.join(HERE, 'backup.sh');
const BACKUP_NAME_RE = /^[A-Za-z0-9_]+_\d{8}_\d{6}\.sql\.gz$/;

/** 归一化接口路径：去前缀/查询串、数字 id 折叠为 :id，便于聚合统计 */
export function normalizeApiPath(input) {
  let p = (String(input || '').split('?')[0] || '').split('#')[0] || '';
  p = p.replace(/^\/goldenkey(?=\/|$)/, '');
  p = p.replace(/\/\d+(?=\/|$)/g, '/:id');
  return p.replace(/\/+$/, '') || '/';
}

/** 备份文件名白名单：必须形如 goldenkey_20261205_031000.sql.gz */
export function isSafeBackupName(name) {
  return BACKUP_NAME_RE.test(String(name || ''));
}

/** 建表：服务启动时执行，失败只告警，不阻断启动 */
export async function ensureOpsTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_request_logs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        method VARCHAR(10) NOT NULL,
        path VARCHAR(500) NOT NULL,
        duration_ms INT NOT NULL DEFAULT 0,
        status SMALLINT NOT NULL DEFAULT 0,
        role VARCHAR(32) NOT NULL DEFAULT '',
        user_id VARCHAR(64) NOT NULL DEFAULT '',
        ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at DATETIME(3) NOT NULL,
        KEY idx_api_created (created_at),
        KEY idx_api_path_created (path(120), created_at),
        KEY idx_api_duration (duration_ms)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='接口耗时与状态码采集（定期清理）'
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS track_events (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        event VARCHAR(64) NOT NULL COMMENT '事件名，如 app_launch/page_view/backup_create',
        source VARCHAR(20) NOT NULL DEFAULT 'admin' COMMENT '来源：admin/miniprogram',
        page VARCHAR(500) NOT NULL DEFAULT '',
        session_id VARCHAR(64) NOT NULL DEFAULT '',
        role VARCHAR(32) NOT NULL DEFAULT '',
        user_id VARCHAR(64) NOT NULL DEFAULT '',
        props TEXT COMMENT '附加属性（JSON）',
        ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at DATETIME(3) NOT NULL,
        KEY idx_track_created (created_at),
        KEY idx_track_event_created (event, created_at),
        KEY idx_track_source_created (source, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端/小程序埋点事件'
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        operator VARCHAR(64) NOT NULL DEFAULT '',
        role VARCHAR(32) NOT NULL DEFAULT '',
        action VARCHAR(64) NOT NULL,
        target VARCHAR(255) NOT NULL DEFAULT '',
        details TEXT,
        ip VARCHAR(64) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL,
        KEY idx_audit_created (created_at),
        KEY idx_audit_action (action, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员敏感操作审计'
    `);
  } catch (err) {
    console.warn('[ops] 监控表初始化失败：', err && err.message);
  }
}

/** 定时清理，避免采集表无限增长；启动时也跑一次 */
export async function cleanupOpsTables() {
  try {
    await pool.query('DELETE FROM api_request_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)');
    await pool.query('DELETE FROM track_events WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)');
    await pool.query('DELETE FROM admin_audit_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 180 DAY)');
  } catch (err) {
    console.warn('[ops] 监控数据清理失败：', err && err.message);
  }
}

/** 采集一次接口请求。所有异常都吞掉——监控不能拖垮业务。 */
export function recordApiRequest({ method, path: rawPath, status, durationMs, role, userId, ip }: any) {
  try {
    const p = normalizeApiPath(rawPath);
    if (p === '/api/track' || p === '/api/logs/report') return; // 避免自我观测与无限递归
    const now = new Date().toISOString().slice(0, 23).replace('T', ' ');
    pool.query(
      `INSERT INTO api_request_logs (method,path,duration_ms,status,role,user_id,ip,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [String(method || 'GET').slice(0, 10), String(p).slice(0, 500),
        Math.max(0, Math.round(Number(durationMs) || 0)), Number(status) || 0,
        String(role || '').slice(0, 32), String(userId || '').slice(0, 64),
        String(ip || '').slice(0, 64), now]
    ).catch(() => {});
  } catch { /* 忽略 */ }
}

/** 写一条埋点事件（公开上报接口与服务端主动埋点共用） */
export async function recordTrack(input: any = {}) {
  const event = String(input.event || '').trim().slice(0, 64);
  if (!event) return false;
  let props = '';
  if (input.props != null) {
    try {
      props = String(typeof input.props === 'string' ? input.props : JSON.stringify(input.props)).slice(0, 4000);
    } catch { props = ''; }
  }
  const now = new Date().toISOString().slice(0, 23).replace('T', ' ');
  await pool.query(
    `INSERT INTO track_events (event,source,page,session_id,role,user_id,props,ip,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [event, String(input.source || 'admin').slice(0, 20), String(input.page || '').slice(0, 500),
      String(input.sessionId || '').slice(0, 64), String(input.role || '').slice(0, 32),
      String(input.userId || '').slice(0, 64), props, String(input.ip || '').slice(0, 64), now]
  );
  return true;
}

/** 敏感操作留痕；失败不阻断业务 */
export function recordAudit(req, action, target = '', details: any = null) {
  try {
    let text = '';
    if (details != null) {
      try { text = String(typeof details === 'string' ? details : JSON.stringify(details)).slice(0, 4000); }
      catch { text = String(details).slice(0, 4000); }
    }
    pool.query(
      `INSERT INTO admin_audit_logs (operator,role,action,target,details,ip,created_at)
       VALUES (?,?,?,?,?,?,NOW())`,
      [String(req?.user?.username || '').slice(0, 64), String(req?.user?.role || '').slice(0, 32),
        String(action).slice(0, 64), String(target).slice(0, 255), text, String(clientIp(req)).slice(0, 64)]
    ).catch(() => {});
  } catch { /* 忽略 */ }
}

function clientIp(req) {
  const fwd = (String(req?.headers?.['x-forwarded-for'] || '').split(',')[0] || '').trim();
  return fwd || String(req?.ip || req?.socket?.remoteAddress || '');
}

function intIn(value, allowed, fallback) {
  const n = Number(value);
  return allowed.includes(n) ? n : fallback;
}

/** 从百分位样本里取 p95（样本已按耗时升序，最多 5000 条） */
function percentile(samples, p) {
  if (!samples.length) return 0;
  const idx = Math.min(samples.length - 1, Math.max(0, Math.ceil(samples.length * p) - 1));
  return Number(samples[idx].duration_ms) || 0;
}

function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter(isSafeBackupName)
      .map((name) => {
        const st = fs.statSync(path.join(BACKUP_DIR, name));
        return {
          name, size: st.size, createdAt: st.mtime,
          sha256: fs.existsSync(path.join(BACKUP_DIR, name + '.sha256')),
        };
      })
      .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  } catch {
    return [];
  }
}

function backupDirWritable() {
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    fs.accessSync(BACKUP_DIR, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

function commandExists(cmd) {
  try {
    const r = spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 && !!r.stdout.trim();
  } catch { return false; }
}

let backupRunning = false;

/** 挂载到业务 router（统一 /goldenkey 前缀下） */
export function mountOps(api, { authenticate, requireRole }) {
  // ---------- 公开埋点上报：与错误日志一样无需登录，带限流 ----------
  const hits = new Map();
  api.post('/api/track', async (req, res) => {
    const b = req.body || {};
    const event = String(b.event || '').trim();
    if (!event || event.length > 64) return res.status(400).json({ error: '事件名不合法' });
    const ip = clientIp(req);
    const now = Date.now();
    const hit = hits.get(ip);
    if (!hit || now - hit.t > 60000) hits.set(ip, { t: now, n: 1 });
    else if (++hit.n > 120) return res.status(429).json({ error: '上报过于频繁' });
    if (hits.size > 3000) {
      for (const [k, v] of hits) if (now - v.t > 60000) hits.delete(k);
    }
    const ok = await recordTrack({
      event, source: b.source === 'miniprogram' ? 'miniprogram' : 'admin',
      page: b.page, sessionId: b.sessionId, role: b.role, userId: b.userId, props: b.props, ip,
    }).catch(() => false);
    res.json({ ok });
  });

  // ---------- 总览：服务健康 + 今日关键指标 + 备份状态 ----------
  api.get('/api/admin/ops/overview', authenticate, requireRole('admin'), async (req, res) => {
    const [apiStats] = await pool.query(
      `SELECT COUNT(*) AS cnt, ROUND(AVG(duration_ms),1) AS avgMs, MAX(duration_ms) AS maxMs,
              SUM(status>=500) AS e5, SUM(status BETWEEN 400 AND 499) AS e4,
              SUM(duration_ms>=1000) AS slow
       FROM api_request_logs WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`
    );
    const [samples] = await pool.query(
      'SELECT duration_ms FROM api_request_logs WHERE created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) ORDER BY duration_ms LIMIT 5000'
    );
    const [errors] = await pool.query(
      "SELECT COUNT(*) AS cnt FROM error_logs WHERE created_at >= CURDATE() AND level='error'"
    );
    const [tracks] = await pool.query(
      'SELECT COUNT(*) AS cnt, COUNT(DISTINCT CONCAT(user_id, session_id)) AS uv FROM track_events WHERE created_at >= CURDATE()'
    );
    const [dbInfo] = await pool.query('SELECT VERSION() AS version, NOW() AS serverTime');
    const backups = listBackups();
    const mem = process.memoryUsage();
    res.json({
      runtime: {
        uptimeSec: Math.round(process.uptime()),
        node: process.version, platform: process.platform, arch: process.arch,
        pid: process.pid, buildSha: process.env.BUILD_SHA || '',
        memoryMb: {
          rss: Math.round(mem.rss / 1048576),
          heapUsed: Math.round(mem.heapUsed / 1048576),
          heapTotal: Math.round(mem.heapTotal / 1048576),
        },
      },
      db: { ok: true, version: dbInfo[0]?.version || '', serverTime: dbInfo[0]?.serverTime || '' },
      api: {
        requests24h: Number(apiStats[0]?.cnt || 0),
        avgMs: Number(apiStats[0]?.avgMs || 0),
        p95Ms: percentile(samples, 0.95),
        maxMs: Number(apiStats[0]?.maxMs || 0),
        errors5xx: Number(apiStats[0]?.e5 || 0),
        errors4xx: Number(apiStats[0]?.e4 || 0),
        slowRequests: Number(apiStats[0]?.slow || 0),
      },
      errorsToday: Number(errors[0]?.cnt || 0),
      tracksToday: Number(tracks[0]?.cnt || 0),
      tracksUvToday: Number(tracks[0]?.uv || 0),
      backup: {
        dir: BACKUP_DIR,
        ready: backupDirWritable() && fs.existsSync(BACKUP_SCRIPT) && commandExists('mysqldump'),
        scriptReady: fs.existsSync(BACKUP_SCRIPT),
        dumpReady: commandExists('mysqldump'),
        running: backupRunning,
        total: backups.length,
        latest: backups[0] || null,
      },
    });
  });

  // ---------- 接口耗时：按接口聚合 ----------
  api.get('/api/admin/ops/api-stats', authenticate, requireRole('admin'), async (req, res) => {
    const hours = intIn(req.query.hours, [1, 6, 24, 72, 168, 720], 24);
    const kw = String(req.query.keyword || '').trim().slice(0, 120);
    let where = 'created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)';
    const params = [hours];
    if (kw) { where += ' AND path LIKE ?'; params.push('%' + kw + '%'); }
    const [rows] = await pool.query(
      `SELECT method, path, COUNT(*) AS cnt, ROUND(AVG(duration_ms),1) AS avgMs,
              MAX(duration_ms) AS maxMs,
              SUM(status BETWEEN 400 AND 499) AS e4, SUM(status>=500) AS e5,
              SUM(duration_ms>=1000) AS slow
       FROM api_request_logs WHERE ${where}
       GROUP BY method, path ORDER BY cnt DESC LIMIT 200`, params
    );
    const [samples] = await pool.query(
      `SELECT duration_ms FROM api_request_logs WHERE ${where} ORDER BY duration_ms LIMIT 5000`, params
    );
    const [total] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM api_request_logs WHERE ${where}`, params
    );
    res.json({ rows, hours, total: Number(total[0]?.cnt || 0), p95Ms: percentile(samples, 0.95) });
  });

  // ---------- 接口耗时趋势（按小时） ----------
  api.get('/api/admin/ops/api-trend', authenticate, requireRole('admin'), async (req, res) => {
    const hours = intIn(req.query.hours, [1, 6, 24, 72, 168, 720], 24);
    const [rows] = await pool.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:00') AS t,
              COUNT(*) AS cnt, ROUND(AVG(duration_ms),1) AS avgMs,
              MAX(duration_ms) AS maxMs, SUM(status>=500) AS e5
       FROM api_request_logs WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
       GROUP BY t ORDER BY t`, [hours]
    );
    res.json({ rows, hours });
  });

  // ---------- 慢请求明细 ----------
  api.get('/api/admin/ops/slow-requests', authenticate, requireRole('admin'), async (req, res) => {
    const hours = intIn(req.query.hours, [1, 6, 24, 72, 168, 720], 24);
    const minMs = Math.min(60000, Math.max(50, Number(req.query.minMs) || 1000));
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
    const where = 'created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR) AND duration_ms >= ?';
    const params = [hours, minMs];
    const [rows] = await pool.query(
      `SELECT id, method, path, duration_ms, status, role, user_id, ip, created_at
       FROM api_request_logs WHERE ${where} ORDER BY duration_ms DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    const [count] = await pool.query(`SELECT COUNT(*) AS total FROM api_request_logs WHERE ${where}`, params);
    res.json({ rows, total: Number(count[0]?.total || 0), page, pageSize });
  });

  // ---------- 埋点事件明细 ----------
  api.get('/api/admin/ops/tracks', authenticate, requireRole('admin'), async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 20));
    const where: any[] = [];
    const params: any[] = [];
    const event = String(req.query.event || '').trim();
    const source = String(req.query.source || '');
    if (event) { where.push('event = ?'); params.push(event.slice(0, 64)); }
    if (['admin', 'miniprogram'].includes(source)) { where.push('source = ?'); params.push(source); }
    if (req.query.from) { where.push('created_at >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) { where.push('created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(String(req.query.to).slice(0, 10)); }
    const kw = String(req.query.keyword || '').trim();
    if (kw) { where.push('(page LIKE ? OR props LIKE ? OR user_id LIKE ?)'); params.push(...Array(3).fill('%' + kw + '%')); }
    const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT id, event, source, page, session_id, role, user_id, props, ip, created_at
       FROM track_events ${sqlWhere} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    const [count] = await pool.query(`SELECT COUNT(*) AS total FROM track_events ${sqlWhere}`, params);
    res.json({ rows, total: Number(count[0]?.total || 0), page, pageSize });
  });

  // ---------- 埋点统计：事件排行 + 每日趋势 ----------
  api.get('/api/admin/ops/track-stats', authenticate, requireRole('admin'), async (req, res) => {
    const days = intIn(req.query.days, [1, 7, 30], 7);
    const [top] = await pool.query(
      `SELECT event, COUNT(*) AS cnt, COUNT(DISTINCT CONCAT(user_id, session_id)) AS uv
       FROM track_events WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       GROUP BY event ORDER BY cnt DESC LIMIT 20`, [days]
    );
    const [trend] = await pool.query(
      `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS t, COUNT(*) AS cnt,
              COUNT(DISTINCT CONCAT(user_id, session_id)) AS uv
       FROM track_events WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
       GROUP BY t ORDER BY t`, [days]
    );
    const [source] = await pool.query(
      `SELECT source, COUNT(*) AS cnt FROM track_events WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) GROUP BY source`, [days]
    );
    res.json({ top, trend, source, days });
  });

  // ---------- 操作审计 ----------
  api.get('/api/admin/ops/audit', authenticate, requireRole('admin'), async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
    const [rows] = await pool.query(
      `SELECT id, operator, role, action, target, details, ip, created_at
       FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [pageSize, (page - 1) * pageSize]
    );
    const [count] = await pool.query('SELECT COUNT(*) AS total FROM admin_audit_logs');
    res.json({ rows, total: Number(count[0]?.total || 0), page, pageSize });
  });

  // ---------- 数据备份：列表 ----------
  api.get('/api/admin/ops/backups', authenticate, requireRole('admin'), async (req, res) => {
    recordAudit(req, 'backup_list');
    res.json({ dir: BACKUP_DIR, ready: backupDirWritable(), rows: listBackups() });
  });

  // ---------- 数据备份：立即执行 ----------
  api.post('/api/admin/ops/backups', authenticate, requireRole('admin'), async (req, res) => {
    if (backupRunning) return res.status(409).json({ error: '已有备份任务正在执行，请稍后再试' });
    if (!fs.existsSync(BACKUP_SCRIPT)) {
      return res.status(503).json({ error: '备份脚本不存在：' + BACKUP_SCRIPT, detail: BACKUP_SCRIPT });
    }
    if (!backupDirWritable()) {
      return res.status(503).json({ error: `备份目录不可写：${BACKUP_DIR}（请检查属主/权限）`, detail: BACKUP_DIR });
    }
    if (!commandExists('mysqldump')) {
      return res.status(503).json({ error: '服务器未安装 mysqldump，无法备份', detail: '请先安装 mysql-client 或 mariadb-client' });
    }
    backupRunning = true;
    const before = new Set(listBackups().map((b) => b.name));
    // 五个 MYSQL_* 由 .env 注入进程，backup.sh 显式传齐后不再依赖 root 密钥文件
    const env = { ...process.env, BACKUP_DIR, KEEP_DAYS: String(process.env.OPS_BACKUP_KEEP_DAYS || 14) };
    const child = spawn('bash', [BACKUP_SCRIPT], { env, cwd: HERE });
    let output = '';
    let finished = false;
    const timer = setTimeout(() => { if (!finished) child.kill('SIGTERM'); }, 5 * 60 * 1000);
    child.stdout.on('data', (d) => { output += String(d).slice(0, 1000); });
    child.stderr.on('data', (d) => { output += String(d).slice(0, 1000); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true; clearTimeout(timer); backupRunning = false;
      recordAudit(req, 'backup_create', '', { ok: false, error: err.message });
      if (!res.headersSent) res.status(500).json({
        error: '备份进程启动失败：' + err.message,
        detail: err.message,
        output: output.slice(-2000),
      });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true; clearTimeout(timer); backupRunning = false;
      const created = listBackups().filter((b) => !before.has(b.name));
      const ok = code === 0 && created.length > 0;
      const tail = output.slice(-2000);
      recordAudit(req, 'backup_create', created[0]?.name || '', { ok, code, output: tail });
      if (!res.headersSent) {
        if (ok) res.json({ ok: true, file: created[0]?.name || '', output: tail });
        else {
          // detail 会被前端带入错误日志上报；不能只回「退出码 1」，否则排障时看不到脚本真实输出
          const detail = tail.trim() || (code === 0
            ? '脚本执行成功，但备份目录未发现新文件（请检查 OPS_BACKUP_DIR 与脚本实际写入目录是否一致）'
            : `脚本无输出，退出码 ${code}`);
          res.status(500).json({ error: `备份失败（退出码 ${code}）`, detail, output: tail });
        }
      }
    });
  });

  // ---------- 数据备份：下载 ----------
  api.get('/api/admin/ops/backups/:name/download', authenticate, requireRole('admin'), (req, res) => {
    const name = String(req.params.name || '');
    if (!isSafeBackupName(name)) return res.status(400).json({ error: '非法备份文件名' });
    const file = path.join(BACKUP_DIR, name);
    if (!fs.existsSync(file)) return res.status(404).json({ error: '备份文件不存在' });
    recordAudit(req, 'backup_download', name);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });

  // ---------- 数据备份：删除（同时删除校验文件） ----------
  api.delete('/api/admin/ops/backups/:name', authenticate, requireRole('admin'), (req, res) => {
    const name = String(req.params.name || '');
    if (!isSafeBackupName(name)) return res.status(400).json({ error: '非法备份文件名' });
    const file = path.join(BACKUP_DIR, name);
    if (!fs.existsSync(file)) return res.status(404).json({ error: '备份文件不存在' });
    try {
      fs.unlinkSync(file);
      const sha = file + '.sha256';
      if (fs.existsSync(sha)) fs.unlinkSync(sha);
      recordAudit(req, 'backup_delete', name);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: '删除失败：' + err.message });
    }
  });
}
