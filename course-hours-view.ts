// 学生课程课次/时长视图：课程管理与学生管理共用同一套取数字段和计算口径。
// 设计原则：
//   1. 课程类型（unlimited_lessons）与时间/课次额度（valid_months/total_lessons）只认 courses 表当前值，
//      台账已移除同名快照列；total_lessons/valid_until 仍保留管理员手动覆盖值。
//   2. 台账 total_lessons=0 / valid_until=NULL 表示「未单独设置」，回退到课程当前默认值；
//      非 0 / 非 NULL 表示管理员手动覆盖，优先采用。
//   3. 所有接口统一调用本模块的 courseHoursView，避免 SQL 与 JS 各算一套导致两页口径漂移。
import { courseTypeOf } from './course-types.js';

const pad2 = (n) => String(n).padStart(2, '0');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// 报名通过后的第一天为起算日：截止日期 = 通过日期 + 1 天 + 课程有效期月数。
// valid_months <= 0 表示不限，返回 null。按 UTC 计算并做月末夹取，避免时区与 1/31 + 1 月溢出问题。
function addMonthsClamped(d: Date, months: number) {
  const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
  const target = new Date(Date.UTC(y, mo + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target;
}
export function defaultValidUntil(reviewedAt, validMonths) {
  const months = Number(validMonths || 0);
  if (!Number.isInteger(months) || months <= 0) return null;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(reviewedAt || '').trim());
  if (!m || m[1] == null || m[2] == null || m[3] == null) return null;
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  const end = addMonthsClamped(start, months);
  return `${end.getUTCFullYear()}-${pad2(end.getUTCMonth() + 1)}-${pad2(end.getUTCDate())}`;
}

// 共享 SELECT 字段片段：别名固定为 sh（台账）、c（课程）、m（学员）。
// 凡展示学生课次/有效期的接口都用它，确保 approved_at、course_total 等来源一致。
// 讲师/教师名、bookings 等页面专属字段由各接口自行追加。
export const HOURS_SELECT_FIELDS = `
  CASE WHEN COALESCE(sh.total_lessons,0)>0 THEN sh.total_lessons ELSE c.total_lessons END AS total_lessons,
  COALESCE(sh.used_lessons,0) AS used_lessons,
  sh.valid_until,
  c.unlimited_lessons AS course_unlimited,
  COALESCE(c.unlimited_lessons,0) AS unlimited_lessons,
  c.valid_months,
  c.total_lessons AS course_total,
  (SELECT MAX(e.reviewed_at) FROM enrollments e
    WHERE e.member_id=sh.member_id AND e.course_id=sh.course_id AND e.status=1) AS approved_at,
  COALESCE(sh.total_hours,c.hours,0) AS total_hours,
  COALESCE(sh.used_hours,0) AS used_hours
`;

// 统一计算：输入行需包含 HOURS_SELECT_FIELDS 列出的字段；缺失时按 0/null 兜底。
export function courseHoursView(row: any) {
  const used = Number(row?.used_lessons || 0);
  const unlimited = courseTypeOf(row) === 'time';
  const ledgerTotal = Number(row?.total_lessons || 0);
  const total = unlimited ? 0 : (ledgerTotal > 0 ? ledgerTotal : Number(row?.course_total || 0));
  const remaining = unlimited ? -1 : Math.max(total - used, 0);
  const totalHours = round2(row?.total_hours);
  const usedHours = round2(row?.used_hours);
  return {
    ...row,
    total_lessons: total,
    used_lessons: used,
    unlimited_lessons: unlimited ? 1 : 0,
    course_type: unlimited ? 'time' : 'lessons',
    remaining_lessons: remaining,
    // 限课次不限课时不受有效期约束：历史台账可能残留手动设置的有效期，统一置空避免误展示/误校验。
    valid_until: unlimited ? (row?.valid_until || defaultValidUntil(row?.approved_at, row?.valid_months)) : null,
    total_hours: totalHours,
    used_hours: usedHours,
    remaining_hours: round2(Math.max(totalHours - usedHours, 0)),
    lessons_text: unlimited ? '不限课次' : `${used} / ${remaining} 课次`,
  };
}

export const courseHoursViewMany = (rows: any[]) => (rows || []).map(courseHoursView);
