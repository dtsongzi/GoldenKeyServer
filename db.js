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
    const val = m[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

// 数据库连接参数支持两套变量名：
//   标准名（部署脚本/CI 用）：MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
//   旧名（历史 .env 用）    ：DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME
// 标准名优先，都缺省时用下面代码里的默认值。
function pick(names, fallback) {
  for (const n of names) {
    const v = process.env[n];
    if (v !== undefined && v !== '') return v;
  }
  return fallback;
}

const pool = mysql.createPool({
  host: pick(['MYSQL_HOST', 'DB_HOST'], '127.0.0.1'),
  port: Number(pick(['MYSQL_PORT', 'DB_PORT'], '3306')),
  user: pick(['MYSQL_USER', 'DB_USER'], 'root'),
  password: pick(['MYSQL_PASSWORD', 'DB_PASSWORD'], ''),
  database: pick(['MYSQL_DATABASE', 'DB_NAME'], 'goldenkey'),
  waitForConnections: true,
  connectionLimit: 10,
  charset: 'utf8mb4',
  dateStrings: true,
});

// 课表热路径索引补齐：线上库无需重建/迁移，启动时按 information_schema 检查后补建。
// 与 ensureErrorLogsTable 同样「不阻断启动」——索引仅影响速度，失败只告警。
export async function ensureScheduleIndexes() {
  const wanted = [
    ['bookings', 'idx_b_teacher_slot', 'teacher_id, slot_date, start_time, status'],
    ['bookings', 'idx_b_member_date', 'member_id, slot_date'],
    ['availability', 'idx_avail_status_date', 'status, slot_date'],
    ['lesson_students', 'idx_lesson_status', 'lesson_id, status'],
    ['lesson_students', 'idx_member_status', 'member_id, status'],
    ['lesson_checkins', 'idx_type', 'type'],
    ['members', 'idx_members_status', 'status'],
  ];
  for (const [table, name, cols] of wanted) {
    try {
      const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.statistics
         WHERE table_schema=DATABASE() AND table_name=? AND index_name=? LIMIT 1`,
        [table, name]
      );
      if (rows.length) continue;
      await pool.query(`CREATE INDEX ${name} ON ${table} (${cols})`);
      console.log(`[db] 已补建索引 ${name} ON ${table}(${cols})`);
    } catch (err) {
      console.warn(`[db] 索引 ${name} 补建失败（不影响业务）：`, err && err.message);
    }
  }
}

// 新增字段惰性补齐：线上库不 DROP、不迁移，启动时按 information_schema 检查后 ALTER。
// 全部失败只告警不阻断启动；字段名与 server-setup.sh 保持一致。
export async function ensureSchemaColumns() {
  const wanted = [
    ['courses', 'cover_image', "LONGTEXT COMMENT '课程封面 base64'"],
    ['courses', 'photos', "LONGTEXT NULL COMMENT '课程照片 base64 data URL 的 JSON 数组'"],
    ['courses', 'total_lessons', "INT NOT NULL DEFAULT 0 COMMENT '默认总课次数'"],
    // 教师资料：头像/照片是 base64 data URL，履历可能很长，老库缺列时惰性补齐
    ['teachers', 'resume', 'LONGTEXT NULL'],
    ['teachers', 'photos', 'LONGTEXT NULL'],
    ['teachers', 'avatar', 'LONGTEXT NULL'],
    ['members', 'status', "TINYINT NOT NULL DEFAULT 1 COMMENT '1正常 0封禁 2已删除'"],
    ['lesson_students', 'status', "TINYINT NOT NULL DEFAULT 2 COMMENT '1预约中 2已确认 3已取消'"],
    ['lesson_students', 'requested_at', 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
    ['lesson_students', 'approved_at', 'DATETIME NULL'],
    ['lesson_checkins', 'type', "VARCHAR(20) NOT NULL DEFAULT 'normal' COMMENT '打卡类型'"],
    ['student_course_hours', 'total_lessons', 'INT NOT NULL DEFAULT 0'],
    ['student_course_hours', 'used_lessons', 'INT NOT NULL DEFAULT 0'],
    ['admin_users', 'is_initial', 'TINYINT NOT NULL DEFAULT 0'],
    ['admin_users', 'initial_password', 'VARCHAR(64) NULL'],
    ['admin_users', 'status', "TINYINT NOT NULL DEFAULT 1 COMMENT '1启用 0停用'"],
  ];
  for (const [table, column, definition] of wanted) {
    try {
      const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema=DATABASE() AND table_name=? AND column_name=? LIMIT 1`,
        [table, column]
      );
      if (rows.length) continue;
      await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
      console.log(`[db] 已补建字段 ${table}.${column}`);
    } catch (err) {
      console.warn(`[db] 字段 ${table}.${column} 补建失败（不影响启动）：`, err && err.message);
    }
  }

  // 老库的字段可能已存在但类型过短（如 courses.cover_image 仍是 VARCHAR(512)，
  // 装不下 base64 封面），只补「缺失字段」不够，这里按目标类型纠正。
  const retype = [
    ['courses', 'cover_image', 'longtext', "LONGTEXT NULL COMMENT '课程封面 base64'"],
    ['courses', 'photos', 'longtext', "LONGTEXT NULL COMMENT '课程照片 base64 data URL 的 JSON 数组'"],
    ['teachers', 'avatar', 'longtext', 'LONGTEXT NULL'],
    ['teachers', 'photos', 'longtext', 'LONGTEXT NULL'],
  ];
  for (const [table, column, expectedType, definition] of retype) {
    try {
      const [rows] = await pool.query(
        `SELECT COLUMN_TYPE FROM information_schema.columns
         WHERE table_schema=DATABASE() AND table_name=? AND column_name=? LIMIT 1`,
        [table, column]
      );
      if (!rows.length) continue; // 上一步会补建
      if (String(rows[0].COLUMN_TYPE || '').toLowerCase() === expectedType) continue;
      await pool.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${definition}`);
      console.log(`[db] 已纠正字段类型 ${table}.${column} → ${expectedType}`);
    } catch (err) {
      console.warn(`[db] 字段 ${table}.${column} 类型纠正失败（不影响启动）：`, err && err.message);
    }
  }
}

export default pool;
export { pool };
