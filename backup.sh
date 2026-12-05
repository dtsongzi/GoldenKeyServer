#!/usr/bin/env bash
#
# GoldenKey 单库逻辑备份（mysqldump → gzip）
# ============================================================
# 在目标服务器（Ubuntu / Debian）上执行，只备份本项目的数据库：
#   1. 从 server-setup.sh 落盘的 /root/.goldenkey_secrets 读取数据库连接信息
#   2. mysqldump 单事务导出（含表结构、索引、外键、数据），gzip 压缩
#   3. 文件权限 600，同时生成 sha256 校验文件
#   4. 按保留天数清理旧备份（只删本脚本生成的命名格式）
#
# 用法：
#   sudo bash backup.sh
#   sudo BACKUP_DIR=/data/backups/goldenkey KEEP_DAYS=30 bash backup.sh
#   sudo DRY_RUN=1 bash backup.sh        # 只打印将要执行的命令，不落盘、不删旧文件
#
# 可选环境变量：
#   SECRET_FILE     密钥文件，默认 /root/.goldenkey_secrets
#   BACKUP_DIR      备份目录，默认 /var/backups/goldenkey
#   KEEP_DAYS       保留天数，默认 14（0 表示不清理）
#   MYSQL_HOST / MYSQL_PORT / MYSQL_DATABASE / MYSQL_USER / MYSQL_PASSWORD
#                   显式指定时优先，未指定则读密钥文件
#
# 定时任务示例（每天 03:10 备份）：
#   sudo crontab -e
#   10 3 * * * /bin/bash /opt/GoldenKeyServer/backup.sh >> /var/log/goldenkey-backup.log 2>&1
#
# 恢复示例：
#   gunzip -c /var/backups/goldenkey/goldenkey_20261203_031000.sql.gz \
#     | mysql -hlocalhost -u<用户> -p <库名>
# ============================================================

set -euo pipefail

if [[ -t 1 ]]; then
  C_RED='\033[0;31m'; C_GREEN='\033[0;32m'; C_YELLOW='\033[1;33m'; C_RESET='\033[0m'
else
  C_RED=''; C_GREEN=''; C_YELLOW=''; C_RESET=''
fi
log()  { echo -e "${C_GREEN}[INFO]${C_RESET} $*"; }
warn() { echo -e "${C_YELLOW}[WARN]${C_RESET} $*" >&2; }
err()  { echo -e "${C_RED}[ERROR]${C_RESET} $*" >&2; }

SECRET_FILE="${SECRET_FILE:-/root/.goldenkey_secrets}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/goldenkey}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DRY_RUN="${DRY_RUN:-0}"

# set -euo pipefail 下 grep 无匹配返回 1，必须 || true 兜底
secret_val() { { grep "^$1=" "$SECRET_FILE" 2>/dev/null || true; } | tail -1 | cut -d= -f2-; }

# 五个连接参数全部由环境变量显式给出时可以完全不依赖密钥文件
NEED_SECRET=0
for k in MYSQL_HOST MYSQL_PORT MYSQL_DATABASE MYSQL_USER MYSQL_PASSWORD; do
  [[ -n "${!k:-}" ]] || NEED_SECRET=1
done
if [[ "$NEED_SECRET" == "1" && ! -r "$SECRET_FILE" ]]; then
  err "读取不到密钥文件 ${SECRET_FILE}（请用 sudo 运行，或显式传齐数据库环境变量）"
  exit 1
fi

DB_HOST="${MYSQL_HOST:-$(secret_val MYSQL_HOST)}"
DB_PORT="${MYSQL_PORT:-$(secret_val MYSQL_PORT)}"
DB_NAME="${MYSQL_DATABASE:-$(secret_val MYSQL_DATABASE)}"
DB_USER="${MYSQL_USER:-$(secret_val MYSQL_USER)}"
DB_PASSWORD="${MYSQL_PASSWORD:-$(secret_val MYSQL_PASSWORD)}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
DB_NAME="${DB_NAME:-goldenkey}"
DB_USER="${DB_USER:-goldenkey}"

if [[ -z "$DB_PASSWORD" ]]; then
  err "未找到数据库口令：请在 ${SECRET_FILE} 中配置 MYSQL_PASSWORD=，或显式传 MYSQL_PASSWORD"
  exit 1
fi
if ! command -v mysqldump >/dev/null 2>&1; then
  err "未找到 mysqldump，请先安装：apt-get install -y mysql-client（或 mariadb-client）"
  exit 1
fi
if ! command -v gzip >/dev/null 2>&1; then
  err "未找到 gzip，请先安装 gzip"
  exit 1
fi

# 必须与 Node mysql2 的连接方式完全一致：始终走 TCP。
# MySQL CLI 的 -h localhost 会强制走 unix socket，命中的是 'user'@'localhost'；
# 而应用用 TCP 连 127.0.0.1，在 skip-name-resolve 环境里命中的是 'user'@'127.0.0.1' / '%'，
# 两个账号口令可能不同，就会出现「应用正常但 mysqldump 1045 Access denied」。
# 本地地址统一改写为 127.0.0.1 并显式 --protocol=TCP，远程库照常用 -h -P。
CONN_HOST="$DB_HOST"
if [[ "$CONN_HOST" == "localhost" ]]; then
  CONN_HOST="127.0.0.1"
fi
# --no-defaults 必须是 mysqldump 的第一个选项：忽略 /etc/my.cnf、~/.my.cnf 等配置，
# 否则配置里的 password 会覆盖 MYSQL_PWD（配置优先级高于环境变量），导致 1045。
CONN_ARGS=( --no-defaults --protocol=TCP -h "$CONN_HOST" -P "$DB_PORT" )
log "mysqldump 客户端：$(mysqldump --no-defaults --version 2>/dev/null | head -1)"

# 单库恢复不应带 GTID 集合；MySQL 8 默认导出表空间需要 PROCESS 权限，
# 应用账号通常没有该权限，显式关闭。MariaDB 无对应选项，故都按能力探测。
# 注意：不能用 grep -q（提前退出会让 mysqldump 触发 SIGPIPE，配合 pipefail 误判）。
GTID_ARG=()
NO_TABLESPACES_ARG=()
if mysqldump --help 2>/dev/null | grep -- '--set-gtid-purged' >/dev/null; then
  GTID_ARG=( --set-gtid-purged=OFF )
fi
if mysqldump --help 2>/dev/null | grep -- '--no-tablespaces' >/dev/null; then
  NO_TABLESPACES_ARG=( --no-tablespaces )
fi

STAMP="$(date +%Y%m%d_%H%M%S)"
FILE="${BACKUP_DIR}/${DB_NAME}_${STAMP}.sql.gz"
TMP="${FILE}.tmp"

if [[ "$DRY_RUN" == "1" ]]; then
  log "DRY_RUN：将备份 ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME} → ${FILE}"
  echo "MYSQL_PWD=*** mysqldump ${CONN_ARGS[*]} ${GTID_ARG[*]} ${NO_TABLESPACES_ARG[*]} --single-transaction --quick --hex-blob --default-character-set=utf8mb4 -u ${DB_USER} ${DB_NAME} | gzip -c > ${TMP}"
  if [[ "$KEEP_DAYS" != "0" ]]; then
    echo "find ${BACKUP_DIR} -maxdepth 1 -type f -name '${DB_NAME}_*.sql.gz*' -mtime +${KEEP_DAYS} -print -delete"
  fi
  exit 0
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

log "开始备份 ${DB_USER}@${DB_HOST}:${DB_PORT}/${DB_NAME}"
# 口令走环境变量，不出现在命令行/进程列表里
if ! MYSQL_PWD="$DB_PASSWORD" mysqldump "${CONN_ARGS[@]}" "${GTID_ARG[@]}" "${NO_TABLESPACES_ARG[@]}" \
    --single-transaction --quick --hex-blob \
    --default-character-set=utf8mb4 --skip-lock-tables \
    -u "$DB_USER" "$DB_NAME" | gzip -c > "$TMP"; then
  rm -f "$TMP"
  err "mysqldump 失败，未生成备份文件"
  exit 1
fi

if ! gzip -t "$TMP"; then
  rm -f "$TMP"
  err "备份文件完整性校验失败，已删除临时文件"
  exit 1
fi
chmod 600 "$TMP"
mv "$TMP" "$FILE"
sha256sum "$FILE" | awk '{print $1}' > "${FILE}.sha256"
chmod 600 "${FILE}.sha256"
log "备份完成：${FILE}（$(du -h "$FILE" | cut -f1)，sha256 已写入 ${FILE}.sha256）"

if [[ "$KEEP_DAYS" != "0" ]]; then
  OLD="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}_*.sql.gz*" -mtime "+${KEEP_DAYS}" -print)"
  if [[ -n "$OLD" ]]; then
    echo "$OLD" | while IFS= read -r f; do log "清理过期备份：${f}"; done
    find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}_*.sql.gz*" -mtime "+${KEEP_DAYS}" -delete
  else
    log "没有超过 ${KEEP_DAYS} 天的旧备份"
  fi
fi

log "当前备份列表："
find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}_*.sql.gz" -printf '%TY-%Tm-%Td %TH:%TM  %s bytes  %p\n' 2>/dev/null \
  | sort -r | head -10 || ls -lh "$BACKUP_DIR" | tail -10
