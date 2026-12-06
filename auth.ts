// 统一密码哈希：Node 内置 scrypt + 随机盐，零第三方依赖。
// 存储格式：scrypt$<saltHex>$<hashHex>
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
  if (!isHashed(s)) return false;
  const parts = s.slice(PREFIX.length).split('$');
  if (parts.length !== 2) return false;
  try {
    const saltHex = parts[0], expectedHex = parts[1];
    if (saltHex == null || expectedHex == null) return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    const actual = crypto.scryptSync(String(plain ?? ''), salt, expected.length || KEYLEN);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
