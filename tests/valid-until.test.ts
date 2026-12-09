// 有效期默认截止日：报名通过后的第一天起算 + 课程有效期月数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultValidUntil } from '../semesters.js';

test('报名通过后次日 + 12 个月', () => {
  assert.equal(defaultValidUntil('2026-12-09 15:30:00', 12), '2027-12-10');
});

test('通过日为月末时按 UTC 加月并夹取，不跨月溢出', () => {
  assert.equal(defaultValidUntil('2026-01-30 23:59:59', 1), '2026-02-28');
});

test('不限有效期月数时不生成截止日', () => {
  assert.equal(defaultValidUntil('2026-12-09 15:30:00', 0), null);
});

test('缺少审核时间时不生成截止日', () => {
  assert.equal(defaultValidUntil(null, 12), null);
});
