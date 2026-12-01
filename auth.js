// 统一密码哈希：Node 内置 scrypt + 随机盐，零第三方依赖。
// 存储格式：scrypt$<saltHex>$<hashHex>
// 兼容策略：历史明文密码仍可登录，登录成功后由调用方调用 upgradePassword 升级为哈希。
// 说明：测试阶段不做数据迁移，但明文兼容只在「登录成功」瞬间发生，不影响业务数据。
import crypto from 'node:crypto';

const PREFIX = 'scrypt$';
// admin_users.password 是 VARCHAR(128)：前缀7 + salt32hex + 分隔符1 + hash64hex = 104 字符，留有余量。
// 不再用 64 字节（总长 168 会触发 ER_DATA_TOO_LONG，且测试阶段不改列宽）。
const KEYLEN = 32;

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain ?? ''), salt, KEYLEN);
  return `${PREFIX}${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function isHashed(stored) {
  return typeof stored === 'string' && stored.startsWith(PREFIX);
}

export function verifyPassword(plain, stored) {
  if (stored == null) return false;
  const s = String(stored);
  if (!isHashed(s)) {
    // 历史明文：直接比对（供旧账号平滑升级，不写入新明文）
    return String(plain ?? '') === s;
  }
  const parts = s.slice(PREFIX.length).split('$');
  if (parts.length !== 2) return false;
  try {
    const salt = Buffer.from(parts[0], 'hex');
    const expected = Buffer.from(parts[1], 'hex');
    const actual = crypto.scryptSync(String(plain ?? ''), salt, expected.length || KEYLEN);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// 登录成功后把旧明文升级为哈希；已经是哈希则原样返回。
// 返回 null 表示无需更新数据库。
export function upgradePassword(plain, stored) {
  return isHashed(stored) ? null : hashPassword(plain);
}
