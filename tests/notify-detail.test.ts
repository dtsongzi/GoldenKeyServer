// 打卡提醒备注说明：统一日程提醒模板后，thing4 必须按 Unicode 码点不超过 20 字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkinDetail } from '../notifications.js';

const len = (s: string) => Array.from(s).length;

test('有限课次、不限时间：学员 + 已上/剩余课次', () => {
  const s = checkinDetail({
    student: '点点子涵一', usedText: '12', remainingText: '8', unlimitedLessons: 0,
  });
  assert.equal(s, '点点子涵一 已上12次课/剩余8次');
  assert.ok(len(s) <= 20, `实际 ${len(s)} 字`);
});

test('不限课次、限制时间：学员 + 空格 + 有效期，两位年份且不超过 20 字', () => {
  const s = checkinDetail({
    student: '点点子涵一', unlimitedLessons: 1, validUntil: '2027-12-31',
  });
  assert.equal(s, '点点子涵一 有效期至27年12月31日');
  assert.equal(len(s), 19);
});

test('超长姓名与三位课次仍硬截到 20 字', () => {
  const s = checkinDetail({
    student: '一二三四五六七八', usedText: '100', remainingText: '100', unlimitedLessons: 0,
  });
  assert.ok(len(s) <= 20, `实际 ${len(s)} 字`);
});

test('不限课次但未配置有效期时给出兜底文案', () => {
  const s = checkinDetail({ student: '点点', unlimitedLessons: 1 });
  assert.equal(s, '点点 不限课次');
});
