// 课程类型二选一：限课时不限课次 / 限课次不限课时
import test from 'node:test';
import assert from 'node:assert/strict';
import { courseTypeOf, normalizeCourseLimits } from '../course-types.js';

test('限课时不限课次：写入不限课次并按有效期月数约束', () => {
  const r = normalizeCourseLimits({ course_type: 'time', valid_months: 6, total_lessons: 30 });
  assert.deepEqual(r, { ok: true, courseType: 'time', unlimited: 1, validMonths: 6 });
});

test('限课次不限课时：强制清掉有效期月数', () => {
  const r = normalizeCourseLimits({ course_type: 'lessons', total_lessons: 30, valid_months: 12 });
  assert.deepEqual(r, { ok: true, courseType: 'lessons', unlimited: 0, validMonths: 0 });
});

test('老客户端只传 unlimited_lessons 时按它推断类型', () => {
  assert.equal(normalizeCourseLimits({ unlimited_lessons: 1, valid_months: 0 }).validMonths, 12);
  assert.equal(normalizeCourseLimits({ unlimited_lessons: 0, valid_months: 12 }).validMonths, 0);
});

test('非法有效期被拒绝', () => {
  assert.equal(normalizeCourseLimits({ course_type: 'time', valid_months: 5 }).ok, false);
});

test('行数据识别课程类型', () => {
  assert.equal(courseTypeOf({ unlimited_lessons: 1 }), 'time');
  assert.equal(courseTypeOf({ unlimited_lessons: 0, valid_months: 12 }), 'lessons');
  assert.equal(courseTypeOf({ course_unlimited: 1 }), 'time');
});

test('台账旧快照与课程表当前类型冲突时，以课程表为准', () => {
  // 课程已改成限课次，但台账还留着报名时的 unlimited_lessons=1
  assert.equal(courseTypeOf({ unlimited_lessons: 1, course_unlimited: 0 }), 'lessons');
  // 课程已改成限课时，但台账还留着 0
  assert.equal(courseTypeOf({ unlimited_lessons: 0, course_unlimited: 1 }), 'time');
  assert.equal(courseTypeOf({ unlimited_lessons: 1, course_unlimited_lessons: 0 }), 'lessons');
});
