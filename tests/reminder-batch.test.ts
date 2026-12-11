// 上课提醒定时批次：确认「前一天22:00只发次日有课的学员」「当天07:00只发当天有课的学员」。
// 这两个批次靠 slot_date 精确命中对应上课日，再 JOIN lesson_students(status 1/2) 只取该课的在册学员；
// 本测试用纯函数钉死目标日期计算与「未开课才发」判断，SQL 侧只读对应日期与在册状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { reminderTargetDate, isUpcomingLesson } from '../notifications.js';

const MORNING = { key: 'remind_time_one', hour: 7, dayOffset: 0 };
const EVENING = { key: 'remind_time_two', hour: 22, dayOffset: 1 };
const at = (y, m, d, h, mi = 0) => new Date(y, m - 1, d, h, mi, 0);

test('当天07:00批次：目标上课日 = 当天，不覆盖其他日期', () => {
  // 周三 07:00 触发 → 只查周三的课；周二、周四的学员都不在该批次名单内。
  const trigger = at(2026, 12, 9, 7);
  assert.equal(reminderTargetDate(MORNING, trigger), '2026-12-09');
});

test('前一天22:00批次：目标上课日 = 次日，不覆盖当天', () => {
  // 周三 22:00 触发 → 只查周四（次日）的课；周三当天有课但不在次日名单内。
  const trigger = at(2026, 12, 9, 22);
  assert.equal(reminderTargetDate(EVENING, trigger), '2026-12-10');
});

test('跨月边界：12-31晚22:00批次指向次年01-01', () => {
  const trigger = at(2026, 12, 31, 22);
  assert.equal(reminderTargetDate(EVENING, trigger), '2027-01-01');
});

test('跨年边界：01-01晚22:00批次指向01-02', () => {
  const trigger = at(2027, 1, 1, 22);
  assert.equal(reminderTargetDate(EVENING, trigger), '2027-01-02');
});

test('当天07:00批次：07:00之后开课才发，已开课（含早课）跳过', () => {
  const trigger = at(2026, 12, 9, 7);
  const t = trigger.getTime();
  // 当天 08:30 的课：还没开 → 发
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-09', start_time: '08:30' }, t), true);
  // 当天 07:00 整开课：不算「未开课」→ 跳过（当晚22:00批次已提醒过）
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-09', start_time: '07:00' }, t), false);
  // 当天 06:40 的早课：已开 → 跳过
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-09', start_time: '06:40' }, t), false);
});

test('前一天22:00批次：次日任何时段的课都未开课，全部可发', () => {
  const trigger = at(2026, 12, 9, 22);
  const t = trigger.getTime();
  // 次日 08:30 / 14:00 / 19:00 都晚于今晚22:00 → 全部可发
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-10', start_time: '08:30' }, t), true);
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-10', start_time: '14:00' }, t), true);
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-10', start_time: '19:00' }, t), true);
});

test('无有效开课时间的异常行不会发送', () => {
  const t = at(2026, 12, 9, 7).getTime();
  assert.equal(isUpcomingLesson({ slot_date: '', start_time: '08:00' }, t), false);
  assert.equal(isUpcomingLesson({ slot_date: '2026-12-09', start_time: '' }, t), false);
});
