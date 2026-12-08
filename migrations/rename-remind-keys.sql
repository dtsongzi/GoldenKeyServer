-- 迁移：上课提醒 template_key 重命名（可重跑，不 DROP 表、不改表结构）
--   remind6h → remind_time_one （上课当天 07:00）
--   remind2h → remind_time_two （上课前一天 22:00）
-- 背景：key 名从「相对课前小时」改为「固定时间点」语义；额度/去重/模板配置必须跟着迁移，
--       否则学员已授权的额度会失效、去重记录对不上。
-- 幂等：UPDATE IGNORE 先直接改名；若新旧 key 行并存导致唯一键冲突，旧行保留，
--       随后把新行额度补到 max(旧,新)，再删除残留旧行。重复执行无副作用。
-- 注意：应用账号只有库内 DML 权限（无 CREATE/DROP ROUTINE），故不使用存储过程。

-- 1) subscribe_quota：授权额度
UPDATE IGNORE subscribe_quota SET template_key='remind_time_one' WHERE template_key='remind6h';
UPDATE IGNORE subscribe_quota SET template_key='remind_time_two' WHERE template_key='remind2h';
-- 冲突合并：新 key 行额度取新旧最大值，保证授权次数不丢失
UPDATE subscribe_quota n
JOIN subscribe_quota o ON o.member_id=n.member_id AND o.lesson_id=n.lesson_id
   AND o.template_key='remind6h' AND n.template_key='remind_time_one'
SET n.quota = GREATEST(n.quota, o.quota);
UPDATE subscribe_quota n
JOIN subscribe_quota o ON o.member_id=n.member_id AND o.lesson_id=n.lesson_id
   AND o.template_key='remind2h' AND n.template_key='remind_time_two'
SET n.quota = GREATEST(n.quota, o.quota);
DELETE FROM subscribe_quota WHERE template_key IN ('remind6h','remind2h');

-- 2) notification_log：发送去重记录（唯一键 member_id,lesson_id,kind）
UPDATE IGNORE notification_log SET kind='remind_time_one' WHERE kind='remind6h';
UPDATE IGNORE notification_log SET kind='remind_time_two' WHERE kind='remind2h';
DELETE FROM notification_log WHERE kind IN ('remind6h','remind2h');

-- 3) notification_templates：后台模板配置（表由 ensureSchema 创建；空库/新库无旧 key 时这些语句也安全）
UPDATE IGNORE notification_templates SET template_key='remind_time_one' WHERE template_key='remind6h';
UPDATE IGNORE notification_templates SET template_key='remind_time_two' WHERE template_key='remind2h';
DELETE FROM notification_templates WHERE template_key IN ('remind6h','remind2h');
