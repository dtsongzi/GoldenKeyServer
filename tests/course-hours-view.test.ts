// 课程管理 / 学生管理共用同一套课时视图：验证口径统一与快照过期兜底
import test from 'node:test';
import assert from 'node:assert/strict';
import { courseHoursView } from '../course-hours-view.js';

// 模拟课程 7：课程表已改为限课次 30 节，历史行仍残留旧类型 unlimited=1、total=0
const staleLedger = {
  total_lessons: 0,
  used_lessons: 1,
  unlimited_lessons: 1,        // 历史残留快照，DDL 已删列；仍应被课程表值覆盖
  valid_until: '2026-12-19',   // 报名时快照，限课次課程应不按有效期约束
  course_unlimited: 0,          // 课程表当前值：限课次不限课时
  course_total: 30,
  valid_months: 0,
  approved_at: '2026-12-09 10:00:00',
};

test('限课次课程：以课程表类型与默认课次为准，忽略过期快照', () => {
  const v = courseHoursView(staleLedger);
  assert.equal(v.course_type, 'lessons');
  assert.equal(v.unlimited_lessons, 0);
  assert.equal(v.total_lessons, 30);
  assert.equal(v.remaining_lessons, 29);
  assert.equal(v.lessons_text, '1 / 29 课次');
  // 台账 valid_until 仍透传（管理员可能手动设过），但课程类型不受它影响
  assert.equal(v.valid_until, '2026-12-19');
});

test('管理员手动覆盖的台账课次优先于课程默认值', () => {
  const v = courseHoursView({ ...staleLedger, total_lessons: 40 });
  assert.equal(v.total_lessons, 40);
  assert.equal(v.remaining_lessons, 39);
});

test('限课时课程：课次不限，有效期按审核通过日推算', () => {
  const v = courseHoursView({
    total_lessons: 0, used_lessons: 2, unlimited_lessons: 0, valid_until: null,
    course_unlimited: 1, course_total: 0, valid_months: 12,
    approved_at: '2026-12-09 10:00:00', total_hours: 20, used_hours: 2,
  });
  assert.equal(v.course_type, 'time');
  assert.equal(v.unlimited_lessons, 1);
  assert.equal(v.total_lessons, 0);
  assert.equal(v.remaining_lessons, -1);
  assert.equal(v.valid_until, '2027-12-10');
  assert.equal(v.remaining_hours, 18);
});

test('未手动设置有效期时按审核通过日 + 月数兜底', () => {
  const v = courseHoursView({
    total_lessons: 10, used_lessons: 3, unlimited_lessons: 0, valid_until: null,
    course_unlimited: 1, course_total: 0, valid_months: 6,
    approved_at: '2026-01-30 23:59:59',
  });
  assert.equal(v.valid_until, '2026-07-31');
});
