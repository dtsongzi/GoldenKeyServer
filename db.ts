import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

// 轻量 .env 加载（零依赖，避免新增 dotenv）
// 本地开发把数据库口令放进同目录 .env（已被 .gitignore 忽略，不会进仓库）
const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '.env');
if (fs.existsSync(envFile)) {
  for (const raw of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const rawVal = m[2];
    if (key == null || rawVal == null) continue;
    const val = rawVal.trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

// 项目里统一用 query() 的 rows 数组语义；mysql2 官方 QueryResult 是多种结果的联合类型，
// 直接用会在每个调用点产生无意义的联合类型报错。这里收窄成稳定的项目内接口。
// 行数据保持 any：项目里大量动态列与写操作 OkPacket 混用，逐列建模成本远高于收益；
// 真正的高危点（行不存在/下标越界）由调用方的显式 guard 与上线日志负责。
type Row = any;
export interface SQLConnection {
  query(sql: string, params?: any[]): Promise<any>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}
export interface SQLPool extends SQLConnection {
  getConnection(): Promise<SQLConnection>;
}

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || '3306'),
  user: process.env.MYSQL_USER || 'root',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'goldenkey',
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4',
  dateStrings: true,
}) as unknown as SQLPool;

// 非破坏性升级：只补缺失的列和表，不 DROP、不改已有数据。
// 用于已有环境未重跑 server-setup.sh 时，新代码也能正常工作。
const EXTRA_COLUMNS = [
  ['courses', 'unlimited_lessons', "TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名台账不再按课次限制'"],
  ['courses', 'valid_months', "INT NOT NULL DEFAULT 0 COMMENT '有效期月数：0不限 3/6/12/24'"],
  ['student_course_hours', 'unlimited_lessons', "TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名时由课程配置写入'"],
  ['student_course_hours', 'valid_until', "DATE NULL COMMENT '有效期截止日；NULL=未手动设置，按报名通过次日+课程有效期月数自动兜底'"],
];

export async function ensureSchema() {
  for (const [table, column, definition] of EXTRA_COLUMNS) {
    const [rows] = await pool.query(
      'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
      [table, column]
    );
    if (!Number(rows[0]?.n)) {
      await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
      console.log(`[schema] 已补列 ${table}.${column}`);
    }
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscribe_quota (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      member_id INT NOT NULL COMMENT '学员',
      lesson_id INT NOT NULL COMMENT '课次',
      template_key VARCHAR(20) NOT NULL COMMENT 'checkin/remind_time_one/remind_time_two',
      quota INT NOT NULL DEFAULT 0 COMMENT '剩余可发送次数',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_quota (member_id, lesson_id, template_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='小程序订阅消息授权额度'
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notification_log (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      member_id INT NOT NULL,
      lesson_id INT NOT NULL,
      kind VARCHAR(20) NOT NULL COMMENT 'remind_time_one/remind_time_two',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_notice (member_id, lesson_id, kind)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='通知发送去重记录'
  `);
  // 管理后台「消息推送 → 模板配置」：DB 优先，WX_TMPL_* 环境变量作为首次部署兜底。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notification_templates (
      template_key VARCHAR(20) NOT NULL PRIMARY KEY COMMENT 'checkin/remind_time_one/remind_time_two',
      template_id VARCHAR(128) NOT NULL DEFAULT '' COMMENT '微信订阅模板 ID',
      field_map TEXT NULL COMMENT '字段映射 JSON：{"course":"thing21",...}',
      updated_by INT NULL COMMENT '最后修改的管理员 user id',
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_tmpl_key (template_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='小程序订阅消息模板配置（管理后台可改）'
  `);
}

export default pool;
export { pool };
