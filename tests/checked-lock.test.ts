// 回归测试：已打卡课次在「整表替换」里即使本次未提交也绝不能被删除。
// 这里把 server.ts slots/replace 中 delIds 的过滤规则抽成纯函数验证，
// 避免依赖真实数据库；规则本身与线上代码保持一致。
import test from 'node:test';
import assert from 'node:assert/strict';

/** 与 server.ts /slots/replace 第 4 步同构：已打卡/已保留的课次都不进入删除集合 */
function computeDelIds(existingIds: number[], kept: Set<any>, checked: Set<number>): number[] {
  const localKept = new Set(kept);
  let locked = 0;
  const delIds = existingIds.filter((id) => {
    if (localKept.has(id)) return false;
    if (checked.has(Number(id))) { localKept.add(id); locked++; return false; }
    return true;
  });
  return delIds;
}

test('整表替换漏传已打卡课次时，不删除该课次', () => {
  const delIds = computeDelIds([1, 2, 3], new Set(), new Set([2]));
  assert.deepEqual(delIds, [1, 3], '已打卡的课次 2 必须保留');
});

test('已打卡课次全部漏传时，删除集合为空', () => {
  const delIds = computeDelIds([10, 11], new Set(), new Set([10, 11]));
  assert.deepEqual(delIds, []);
});

test('未打卡且未提交命中的课次，正常进入删除集合', () => {
  const delIds = computeDelIds([5, 6, 7], new Set([5]), new Set());
  assert.deepEqual(delIds, [6, 7]);
});

test('提交命中已打卡课次时，该课次在 kept 中也不会被删', () => {
  // 命中已打卡：第 3 步会 kept.add + continue，这里 kept 已含它
  const delIds = computeDelIds([8, 9], new Set([8]), new Set([8]));
  assert.deepEqual(delIds, [9]);
});
