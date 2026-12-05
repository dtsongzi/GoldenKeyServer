// 运维监控纯函数测试：不依赖数据库，可直接 node --test tests/ops.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeApiPath, isSafeBackupName } from '../ops.js';

test('接口路径归一化：去前缀与查询串，数字 id 折叠', () => {
  assert.equal(normalizeApiPath('/goldenkey/api/admin/courses/123/detail?x=1'), '/api/admin/courses/:id/detail');
  assert.equal(normalizeApiPath('/api/app/bookings/42/cancel'), '/api/app/bookings/:id/cancel');
  assert.equal(normalizeApiPath('/goldenkey/api'), '/api');
  assert.equal(normalizeApiPath(''), '/');
});

test('接口路径归一化：同类请求聚合为同一条', () => {
  const a = normalizeApiPath('/goldenkey/api/admin/lessons/1?from=2026-01-01');
  const b = normalizeApiPath('/goldenkey/api/admin/lessons/2?from=2026-02-01');
  assert.equal(a, b);
});

test('备份文件名白名单：只接受脚本生成的格式，拒绝路径穿越', () => {
  assert.equal(isSafeBackupName('goldenkey_20261205_031000.sql.gz'), true);
  assert.equal(isSafeBackupName('goldenkey_20261205_031000.sql.gz.sha256'), false);
  assert.equal(isSafeBackupName('../etc/passwd'), false);
  assert.equal(isSafeBackupName('/var/backups/goldenkey/goldenkey_20261205_031000.sql.gz'), false);
  assert.equal(isSafeBackupName('goldenkey_20261205_031000.sql.gz;rm -rf /'), false);
  assert.equal(isSafeBackupName(''), false);
});
