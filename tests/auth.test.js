// 密码哈希单元测试：node --test tests/auth.test.js
// 不依赖数据库，可直接 CI 跑。覆盖 P0「密码明文」修复的正确性。
import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, isHashed, upgradePassword } from '../auth.js';

test('hashPassword 产出 scrypt 格式且每次盐不同', () => {
  const a = hashPassword('123456');
  const b = hashPassword('123456');
  assert.ok(isHashed(a));
  assert.match(a, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(a.length <= 128, '哈希必须能存进 VARCHAR(128) 的 password 列');
  assert.notEqual(a, b, '同样明文两次哈希应因随机盐而不同');
});

test('verifyPassword 正确/错误密码', () => {
  const h = hashPassword('MyP@ssw0rd');
  assert.equal(verifyPassword('MyP@ssw0rd', h), true);
  assert.equal(verifyPassword('wrong', h), false);
  assert.equal(verifyPassword('', h), false);
  assert.equal(verifyPassword('myp@ssw0rd', h), false, '大小写敏感');
});

test('verifyPassword 兼容历史明文，且不把明文当哈希', () => {
  assert.equal(isHashed('plain123'), false);
  assert.equal(verifyPassword('plain123', 'plain123'), true);
  assert.equal(verifyPassword('wrong', 'plain123'), false);
});

test('upgradePassword 仅对明文返回新哈希，对已哈希返回 null', () => {
  const h = hashPassword('abc123');
  assert.equal(upgradePassword('abc123', h), null);
  const up = upgradePassword('abc123', 'abc123');
  assert.ok(isHashed(up));
  assert.equal(verifyPassword('abc123', up), true);
});

test('损坏的哈希不会误判通过', () => {
  assert.equal(verifyPassword('x', 'scrypt$broken'), false);
  assert.equal(verifyPassword('x', 'scrypt$$'), false);
  assert.equal(verifyPassword('x', null), false);
  assert.equal(verifyPassword('x', undefined), false);
});
