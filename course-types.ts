// 课程限额类型：项目统一为二选一，不再允许「既限课次又限时间」或两者都不限。
// time    = 限课时不限课次：按有效期约束，unlimited_lessons=1，valid_months>0
// lessons = 限课次不限课时：按总课次约束，unlimited_lessons=0，valid_months=0
export type CourseType = 'time' | 'lessons';

export const VALID_MONTHS = [3, 6, 12, 24];

// 课程类型以「课程表当前值」为准。
// 台账已不再保存 unlimited_lessons 快照；有 course_unlimited / course_unlimited_lessons 别名时优先取课程表值，
// row.unlimited_lessons 仅用于兼容老客户端请求体与历史缓存行。
export function courseTypeOf(row: any): CourseType {
  const unlimited = row?.course_unlimited_lessons ?? row?.course_unlimited ?? row?.unlimited_lessons;
  return Number(unlimited) === 1 ? 'time' : 'lessons';
}

export function normalizeCourseLimits(body: any): {
  ok: boolean;
  error?: string;
  courseType?: CourseType;
  unlimited?: number;
  validMonths?: number;
} {
  const raw = body?.course_type ?? body?.courseType;
  const legacyUnlimited = body?.unlimited_lessons === true || Number(body?.unlimited_lessons) === 1;
  // 新客户端传 course_type；老客户端只传 unlimited_lessons 时按它推断，避免把历史限课次课程误改类型。
  const explicitType = raw === 'time' || raw === 'lessons';
  const type: CourseType = explicitType ? raw : (legacyUnlimited ? 'time' : 'lessons');
  if (type === 'time') {
    const n = Number(body?.valid_months ?? NaN);
    // 老客户端只给了 unlimited_lessons=1、没有合法月数时，兜底一年
    if (!explicitType && !VALID_MONTHS.includes(n)) {
      return { ok: true, courseType: 'time', unlimited: 1, validMonths: 12 };
    }
    if (!VALID_MONTHS.includes(n)) return { ok: false, error: '有效期只能是 3 / 6 / 12 / 24 个月' };
    return { ok: true, courseType: 'time', unlimited: 1, validMonths: n };
  }
  return { ok: true, courseType: 'lessons', unlimited: 0, validMonths: 0 };
}
