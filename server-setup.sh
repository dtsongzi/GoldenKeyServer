#!/usr/bin/env bash
#
# GoldenKey 服务端一键前置部署（环境准备 + 建表/非破坏性升级，正式环境单套）
# ============================================================
# 对标 ReviewMaster 的 server-setup.sh：单文件自包含，建表 DDL 内联在本脚本中，
# 不依赖任何外部 .sql 文件。在目标服务器（Ubuntu / Debian）上一次性完成：
#   1. 基础工具 + Node.js + MySQL/MariaDB + PM2（各自可用 SKIP_* 跳过）
#   2. 数据库 goldenkey 与最小权限账号 goldenkey（只授权它自己的库）
#   3. 表结构：默认非破坏性——只补缺失列/缺失表，绝不 DROP、不改已有数据；
#      空库首次安装或显式 RESET_DB=1 时才用内联 DDL 重建（会清空业务数据）。
#   4. 生成 AUTH_SECRET / ADMIN_PASSWORD 并持久化（重跑沿用旧值，无需反复改 GitHub）
#   5. 创建部署目录 /opt/GoldenKeyServer 并统一 chown 给部署用户
#   6. 打印需要填入 GitHub Secrets 的清单（只有正式环境；留空项需自行填写）
#
# 适用系统：Ubuntu 20.04/22.04、Debian 11/12
# 运行要求：以 root 或具备 sudo 权限的用户执行
#
# 用法示例（只需传本脚本，无需任何 .sql 文件）：
#   scp server-setup.sh root@YOUR_ECS:/tmp/
#   sudo bash /tmp/server-setup.sh
#   sudo MYSQL_ROOT_PASSWORD='既有root密码' bash /tmp/server-setup.sh
#   sudo SKIP_NODE=1 SKIP_PM2=1 bash /tmp/server-setup.sh
#   sudo SKIP_MYSQL=1 MYSQL_HOST=x MYSQL_USER=u MYSQL_PASSWORD=p MYSQL_DATABASE=d bash /tmp/server-setup.sh
#
# 可选环境变量：
#   NODE_VERSION        Node 版本，默认 20（与 deploy.yml 一致）
#   MYSQL_ROOT_PASSWORD MySQL root 密码；既有数据库传原密码，新装可不传（自动生成）
#   MYSQL_HOST / MYSQL_PORT     默认 127.0.0.1 / 3306
#   MYSQL_DATABASE     库名，默认 goldenkey
#   MYSQL_USER         应用账号，默认 goldenkey
#   MYSQL_PASSWORD     应用账号密码；不传则自动生成（重跑沿用旧值）
#   AUTH_SECRET        token 签名密钥；不传则自动生成（重跑沿用旧值）
#   ADMIN_USERNAME     后台管理员账号，默认 admin
#   ADMIN_PASSWORD     后台管理员口令；不传则自动生成（重跑沿用旧值）
#   DEPLOY_USER        部署目录属主（GitHub Actions 的 SSH 用户），默认 $SUDO_USER
#   DEPLOY_PATH        部署目录，默认 /opt/GoldenKeyServer
#   SKIP_NODE=1        跳过 Node.js 安装
#   SKIP_MYSQL=1       跳过 MySQL 安装及建库建账号（外部托管数据库时用，仍会执行建表）
#   SKIP_PM2=1         跳过 PM2 安装
#   SKIP_DB_INIT=1     跳过建表与非破坏性升级（只想装环境时用）
#   RESET_DB=1         显式清空并重建全部表（破坏性，默认关闭；仅用于初始化/重置）
#
# 安全说明：
#   - 既有数据库绝不重装、不改 root 密码/认证方式（保护服务器上其他服务）
#   - 应用账号只授权自己的库，不给全局权限
#   - 口令/令牌不在终端回显明文，只输出长度；明文统一存 ${SECRET_FILE}（权限 600）
#   - 默认重跑脚本不会 DROP 任何业务表；如需清库必须显式 RESET_DB=1
# ============================================================

set -euo pipefail

# ---------- 颜色输出（非终端时关闭）----------
if [[ -t 1 ]]; then
  C_RED='\033[0;31m'; C_GREEN='\033[0;32m'; C_YELLOW='\033[1;33m'; C_CYAN='\033[0;36m'; C_RESET='\033[0m'
else
  C_RED=''; C_GREEN=''; C_YELLOW=''; C_CYAN=''; C_RESET=''
fi
log()  { echo -e "${C_GREEN}[INFO]${C_RESET} $*"; }
warn() { echo -e "${C_YELLOW}[WARN]${C_RESET} $*" >&2; }
err()  { echo -e "${C_RED}[ERROR]${C_RESET} $*" >&2; }
step() { echo -e "${C_CYAN}==>${C_RESET} $*"; }

# ---------- 参数 ----------
NODE_VERSION="${NODE_VERSION:-20}"
MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-}"
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
DB_NAME="${MYSQL_DATABASE:-goldenkey}"
DB_USER="${MYSQL_USER:-goldenkey}"
DB_PASSWORD="${MYSQL_PASSWORD:-}"
AUTH_SECRET="${AUTH_SECRET:-}"
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
DEPLOY_USER="${DEPLOY_USER:-${SUDO_USER:-$(whoami)}}"
DEPLOY_PATH="${DEPLOY_PATH:-/opt/GoldenKeyServer}"
SECRET_FILE="/root/.goldenkey_secrets"
SKIP_NODE="${SKIP_NODE:-0}"
SKIP_MYSQL="${SKIP_MYSQL:-0}"
SKIP_PM2="${SKIP_PM2:-0}"
SKIP_DB_INIT="${SKIP_DB_INIT:-0}"

export DEBIAN_FRONTEND=noninteractive

# ---------- 工具函数 ----------
is_installed() { command -v "$1" >/dev/null 2>&1; }
mask_len() { if [[ -n "$1" ]]; then printf 'len=%s' "${#1}"; else printf '未设置'; fi; }

gen_pwd() {
  if is_installed openssl; then
    openssl rand -base64 18 2>/dev/null | tr -dc 'A-Za-z0-9' | head -c 24
  else
    date +%s%N | sha256sum | head -c 24
  fi
}
gen_secret() {
  if is_installed openssl; then
    openssl rand -base64 48
  else
    date +%s%N | sha256sum | head -c 64
  fi
}

# set -euo pipefail 下 grep 无匹配返回 1，必须 || true 兜底
secret_val() { { grep "^$1=" "$SECRET_FILE" 2>/dev/null || true; } | tail -1 | cut -d= -f2-; }

upsert_secret() {
  local key="$1" val="$2" line found=0 tmp
  tmp="$(mktemp)"
  if [[ -f "$SECRET_FILE" ]]; then
    while IFS= read -r line || [[ -n "$line" ]]; do
      case "$line" in
        "$key="*) printf '%s\n' "$key=$val" >>"$tmp"; found=1 ;;
        *)        printf '%s\n' "$line" >>"$tmp" ;;
      esac
    done <"$SECRET_FILE"
  fi
  [[ "$found" == "1" ]] || printf '%s\n' "$key=$val" >>"$tmp"
  mv "$tmp" "$SECRET_FILE"
  chmod 600 "$SECRET_FILE"
}

# SQL 单引号转义（管理员口令允许包含特殊字符）
sql_quote() {
  local s="${1//\\/\\\\}"
  s="${s//\'/\'\'}"
  printf "'%s'" "$s"
}

# ---------- 前置断言 ----------
if [[ $EUID -ne 0 ]]; then
  err "请以 root 或使用 sudo 运行此脚本（例如：sudo bash server-setup.sh）"
  exit 1
fi
if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="$ID"
else
  err "无法识别的 Linux 发行版（缺少 /etc/os-release）"
  exit 1
fi
case "$OS_ID" in
  ubuntu|debian) : ;;
  *) warn "本脚本主要面向 Ubuntu/Debian 编写，当前系统为 '$OS_ID'，如需运行可能需手动调整" ;;
esac

# 令牌/管理员口令：显式环境变量 > secret 文件里的旧值（重跑沿用，本次后面再补生成）
[[ -n "$AUTH_SECRET" ]] || AUTH_SECRET="$(secret_val AUTH_SECRET)"
[[ -n "$ADMIN_PASSWORD" ]] || ADMIN_PASSWORD="$(secret_val ADMIN_PASSWORD)"

# ---------- 1. 基础工具 ----------
step "1/6 安装基础工具"
apt-get update -y
apt-get install -y -q curl gnupg ca-certificates openssl

# ---------- 2. Node.js ----------
step "2/6 Node.js 运行环境"
if [[ "$SKIP_NODE" == "1" ]]; then
  warn "已设置 SKIP_NODE=1，跳过 Node.js 安装"
elif is_installed node && node -v 2>/dev/null | grep -q "v${NODE_VERSION}"; then
  log "Node.js 已满足版本要求（$(node -v)），跳过"
else
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh || true
  apt-get install -y -q nodejs
  rm -f /tmp/nodesource_setup.sh
  log "Node.js 安装完成：$(node -v)，npm $(npm -v)"
fi

# ---------- 3~4. MySQL + 账号 ----------
if [[ "$SKIP_MYSQL" == "1" ]]; then
  warn "已设置 SKIP_MYSQL=1，跳过 MySQL 安装及建库建账号（下方 Secrets 的 MYSQL_* 请填外部数据库现有值）"
  [[ -n "$DB_PASSWORD" ]] || { err "SKIP_MYSQL=1 时必须显式提供 MYSQL_PASSWORD（外部数据库现有口令）"; exit 1; }
else
  step "3/6 MySQL/MariaDB 安装与检测"

  # 重跑幂等：未显式传密码时沿用上次生成的密码
  [[ -n "$MYSQL_ROOT_PASSWORD" ]] || MYSQL_ROOT_PASSWORD="$(secret_val MYSQL_ROOT_PASSWORD)"
  [[ -n "$DB_PASSWORD" ]] || DB_PASSWORD="$(secret_val MYSQL_PASSWORD)"

  DB_BIN=""
  if is_installed mysqld; then DB_BIN=mysqld
  elif is_installed mariadbd; then DB_BIN=mariadbd
  elif is_installed mysql; then DB_BIN=mysql
  fi

  DB_WAS_EXISTING=0
  if [[ -n "$DB_BIN" ]]; then
    DB_WAS_EXISTING=1
    log "检测到既有数据库（${DB_BIN}），跳过重装（保留服务器上其他依赖该库的服务）"
  else
    apt-get install -y -q mysql-server
  fi

  systemctl enable mysql 2>/dev/null || systemctl enable mariadb 2>/dev/null || true
  systemctl start mysql 2>/dev/null || systemctl start mariadb 2>/dev/null || true

  # 等待 socket 就绪（必须在探测 root 连接方式之前）
  for i in $(seq 1 30); do
    if [[ -S /var/run/mysqld/mysqld.sock ]] || systemctl is-active --quiet mysql 2>/dev/null || systemctl is-active --quiet mariadb 2>/dev/null; then break; fi
    sleep 1
  done

  if mysql -V 2>/dev/null | grep -qi mariadb; then DB_FLAVOR="mariadb"; else DB_FLAVOR="mysql"; fi
  log "检测到数据库类型：${DB_FLAVOR}"

  # root 连接方式：先探测 socket 免密（Ubuntu root/sudo 通常可用），避免非交互环境卡在 read
  ROOT_BY_SOCKET=0
  ROOT_CONN=( -u root )
  if mysql -u root -e "SELECT 1" >/dev/null 2>&1; then
    ROOT_BY_SOCKET=1
    log "MySQL root 免密连接成功（socket 认证），无需输入密码"
  else
    if [[ -z "$MYSQL_ROOT_PASSWORD" ]]; then
      if [[ -t 0 ]]; then
        printf '请输入既有 MySQL 的 root 密码（输入不回显）: ' >&2
        read -r -s MYSQL_ROOT_PASSWORD || true
        printf '\n' >&2
      fi
      if [[ -z "$MYSQL_ROOT_PASSWORD" ]]; then
        err "无法免密连接 MySQL root 且未提供密码。请显式传参重跑：sudo MYSQL_ROOT_PASSWORD='原密码' bash server-setup.sh（脚本不会修改既有 root 密码）。"
        exit 1
      fi
    fi
    ROOT_CONN=( -u root -p"${MYSQL_ROOT_PASSWORD}" )
    if ! mysql "${ROOT_CONN[@]}" -e "SELECT 1" >/dev/null 2>&1; then
      err "MYSQL_ROOT_PASSWORD 连接失败，请检查密码是否正确。"
      exit 1
    fi
  fi

  if [[ "$DB_WAS_EXISTING" == "1" ]]; then
    log "已连接既有数据库 root（保持原密码/认证不变，以保护其他依赖服务）"
  elif [[ "$ROOT_BY_SOCKET" == "1" ]]; then
    # 新装库：把 root 从 socket 认证切成密码认证，与打印的 secret 保持一致
    [[ -n "$MYSQL_ROOT_PASSWORD" ]] || { MYSQL_ROOT_PASSWORD="$(gen_pwd)"; warn "已自动生成 MySQL root 密码"; }
    if [[ "$DB_FLAVOR" == "mariadb" ]]; then
      SQL_ROOT_AUTH="IDENTIFIED BY '${MYSQL_ROOT_PASSWORD}'"
    else
      SQL_ROOT_AUTH="IDENTIFIED WITH mysql_native_password BY '${MYSQL_ROOT_PASSWORD}'"
    fi
    mysql -u root <<SQL || true
ALTER USER 'root'@'localhost' ${SQL_ROOT_AUTH};
FLUSH PRIVILEGES;
SQL
    ROOT_CONN=( -u root -p"${MYSQL_ROOT_PASSWORD}" )
    if ! mysql "${ROOT_CONN[@]}" -e "SELECT 1" >/dev/null 2>&1; then
      err "设置 root 密码后连接失败，请检查数据库配置。"
      exit 1
    fi
  fi

  # 先补齐应用账号密码，再构造认证语法（避免空密码被写进 SQL）
  [[ -n "$DB_PASSWORD" ]] || { DB_PASSWORD="$(gen_pwd)"; warn "已自动生成应用账号密码"; }
  if [[ "$DB_FLAVOR" == "mariadb" ]]; then
    AUTH_DB="IDENTIFIED BY '${DB_PASSWORD}'"
  else
    AUTH_DB="IDENTIFIED WITH mysql_native_password BY '${DB_PASSWORD}'"
  fi

  step "4/6 创建数据库与最小权限账号"
  mysql "${ROOT_CONN[@]}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' ${AUTH_DB};
ALTER USER '${DB_USER}'@'localhost' ${AUTH_DB};
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,ALTER,DROP,INDEX ON \`${DB_NAME}\`.* TO '${DB_USER}'@'localhost';
FLUSH PRIVILEGES;
SQL
  log "数据库就绪：${DB_NAME}/${DB_USER}（应用账号仅有自己的库的 DDL/DML 权限）"
fi

# ---------- 5. 从零建表（DDL 内联，无外部文件依赖）----------
if [[ "$SKIP_DB_INIT" == "1" ]]; then
  warn "已设置 SKIP_DB_INIT=1，跳过 DROP 与建表"
else
  step "5/6 从零建表（DROP 全部表 → 内联 DDL 重建 → 建管理员）"
  if [[ "$MYSQL_HOST" == "localhost" || "$MYSQL_HOST" == "127.0.0.1" ]]; then
    APP_CONN=( -h localhost -P "$MYSQL_PORT" -u "$DB_USER" -p"$DB_PASSWORD" )
  else
    APP_CONN=( -h "$MYSQL_HOST" -P "$MYSQL_PORT" -u "$DB_USER" -p"$DB_PASSWORD" )
  fi
  if ! mysql "${APP_CONN[@]}" -e "SELECT 1" >/dev/null 2>&1; then
    err "应用账号连接数据库失败：${DB_USER}@${MYSQL_HOST}:${MYSQL_PORT}/${DB_NAME}（密码不显示）"
    exit 1
  fi

  # 默认非破坏性：绝不 DROP 表。只有显式 RESET_DB=1（或空库首次安装）才重建。
  TABLE_COUNT="$(mysql "${APP_CONN[@]}" -N -B -e \
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='$DB_NAME' AND TABLE_TYPE='BASE TABLE'" 2>/dev/null || echo 0)"
  if [[ "${RESET_DB:-0}" == "1" ]]; then
    warn "RESET_DB=1：将 DROP 当前库全部表，业务数据不可恢复"
    DROP_SQL="$(mysql "${APP_CONN[@]}" -N -B -e \
      "SELECT CONCAT('DROP TABLE IF EXISTS \`', TABLE_NAME, '\`;') FROM information_schema.TABLES WHERE TABLE_SCHEMA='$DB_NAME' AND TABLE_TYPE='BASE TABLE'" 2>/dev/null || true)"
    mysql "${APP_CONN[@]}" "$DB_NAME" <<SQL
SET FOREIGN_KEY_CHECKS = 0;
${DROP_SQL}
SET FOREIGN_KEY_CHECKS = 1;
SQL
    log "已 DROP 当前库全部表（原 ${TABLE_COUNT} 张）"
    RUN_DDL=1
  elif [[ "$TABLE_COUNT" == "0" ]]; then
    log "当前库为空，执行首次建表"
    RUN_DDL=1
  else
    log "检测到 ${TABLE_COUNT} 张已有表：跳过 DROP 与重建，仅执行非破坏性补列/补表"
    RUN_DDL=0
  fi

  # ===== 表结构唯一来源：内联 DDL（首次安装 / RESET_DB=1 时执行） =====
  # 用带引号的 <<'SQL'，保证中文注释、单引号、括号等原样传给 MySQL，不被 shell 展开。
  if [[ "$RUN_DDL" == "1" ]]; then
  mysql "${APP_CONN[@]}" "$DB_NAME" <<'SQL'
SET NAMES utf8mb4;

-- 工作室简介（单条记录，id=1）
CREATE TABLE IF NOT EXISTS studio_profile (
  id INT PRIMARY KEY DEFAULT 1,
  name VARCHAR(100) NOT NULL DEFAULT 'GoldenKey 钢琴工作室',
  intro TEXT,
  address VARCHAR(255),
  phone VARCHAR(32),
  cover_image VARCHAR(512),
  business_hours VARCHAR(128) DEFAULT '周二至周日 10:00 - 21:00',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 教师
CREATE TABLE IF NOT EXISTS teachers (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(50) NOT NULL,
  gender VARCHAR(8) COMMENT '男/女/保密',
  title VARCHAR(50) DEFAULT '钢琴教师',
  bio TEXT,
  resume LONGTEXT COMMENT '个人履历介绍（教师介绍页展示）',
  photos LONGTEXT COMMENT '教师照片，base64 data URL 的 JSON 数组',
  avatar LONGTEXT COMMENT '教师头像，base64 data URL（照片上传）',
  phone VARCHAR(32),
  email VARCHAR(128),
  joined_at DATE COMMENT '入职日期',
  remark VARCHAR(255),
  sort INT DEFAULT 0,
  status TINYINT DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 课程（total_lessons = 报名默认总课次数；hours = 课程总时长，仅供教师总体时长统计）
CREATE TABLE IF NOT EXISTS courses (
  id INT PRIMARY KEY AUTO_INCREMENT,
  title VARCHAR(120) NOT NULL,
  category VARCHAR(50) DEFAULT '钢琴课',
  description TEXT,
  cover_image LONGTEXT COMMENT '课程封面，base64 data URL',
  photos LONGTEXT NULL COMMENT '课程照片，base64 data URL 的 JSON 数组（不限数量）',
  price DECIMAL(10,2) DEFAULT 0,
  duration_min INT DEFAULT 60,
  total_lessons INT NOT NULL DEFAULT 0 COMMENT '课程默认总课次数（与学期无关）',
  unlimited_lessons TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名台账不再按课次限制',
  valid_months INT NOT NULL DEFAULT 0 COMMENT '有效期月数：0不限 3/6/12/24',
  hours DECIMAL(10,2) NOT NULL DEFAULT 0 COMMENT '课程总时长（小时，仅教师总体时长统计用）',
  teacher_id INT,
  status TINYINT DEFAULT 1 COMMENT '1上架 0下架/申请未通过 2教师申请待审核',
  sort INT DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (teacher_id) REFERENCES teachers(id) ON DELETE SET NULL
);

-- 会员（学生）
CREATE TABLE IF NOT EXISTS members (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(50) NOT NULL,
  gender VARCHAR(8) COMMENT '男/女/保密',
  age TINYINT UNSIGNED COMMENT '年龄',
  phone VARCHAR(32),
  avatar VARCHAR(512),
  openid VARCHAR(64) COMMENT '微信 openid（快捷登录用）',
  source VARCHAR(16) NOT NULL DEFAULT 'admin' COMMENT 'admin 后台录入 / self 小程序自助注册',
  balance DECIMAL(10,2) DEFAULT 0 COMMENT '账户余额',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1正常 0封禁 2已删除',
  remark VARCHAR(255),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_members_openid (openid),
  KEY idx_members_status (status)
);

-- 教室（琴房）
CREATE TABLE IF NOT EXISTS classrooms (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL COMMENT '教室/琴房名称',
  capacity INT NOT NULL DEFAULT 1 COMMENT '同时容纳人数',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1可用 0停用',
  sort INT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_name (name)
);

-- 课程报名与审核
-- status: 0 待审核 / 1 已通过 / 2 已拒绝 / 3 已撤销
CREATE TABLE IF NOT EXISTS enrollments (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL COMMENT '报名学员',
  course_id INT NOT NULL COMMENT '报名课程',
  teacher_id INT NULL COMMENT '课程归属教师（冗余，便于按教师筛选）',
  status TINYINT NOT NULL DEFAULT 0 COMMENT '0待审核 1已通过 2已拒绝 3已撤销',
  remark VARCHAR(255) NULL COMMENT '学员报名留言',
  review_note VARCHAR(255) NULL COMMENT '审核备注',
  reviewed_by INT NULL COMMENT 'admin_users.id',
  reviewed_by_role VARCHAR(20) NULL COMMENT 'admin / teacher / system',
  reviewed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_member_course (member_id, course_id),
  KEY idx_course_status (course_id, status),
  KEY idx_teacher_status (teacher_id, status),
  KEY idx_member_status (member_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='课程报名与审核';

-- 排课课程实例
CREATE TABLE IF NOT EXISTS lessons (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  series_id VARCHAR(40) NULL COMMENT '批量循环排课的系列ID，NULL=单次独立课',
  source VARCHAR(12) NOT NULL DEFAULT 'single' COMMENT 'single 单次 / series 循环系列',
  semester_id INT NULL COMMENT '所属学期 semesters.id',
  course_id INT NULL COMMENT '课程',
  title VARCHAR(120) NULL COMMENT '课程名称快照',
  teacher_id INT NULL COMMENT '授课教师（一节课一位）',
  classroom_id INT NULL COMMENT '教室（一节课一间）',
  slot_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  remark VARCHAR(500) NULL,
  lesson_status VARCHAR(16) NOT NULL DEFAULT 'normal' COMMENT 'normal 正常 / leave 请假 / suspended 停课',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_date (slot_date),
  KEY idx_series (series_id),
  KEY idx_teacher_time (teacher_id, slot_date, start_time),
  KEY idx_room_time (classroom_id, slot_date, start_time)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='排课课程实例（网站排课，与小程序预约各自独立）';

-- 课程-学生（一节课多学生）；status: 1预约中 2已确认 3已取消
CREATE TABLE IF NOT EXISTS lesson_students (
  lesson_id INT NOT NULL,
  member_id INT NOT NULL,
  status TINYINT NOT NULL DEFAULT 2 COMMENT '1预约中 2已确认 3已取消',
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at DATETIME NULL,
  PRIMARY KEY (lesson_id, member_id),
  KEY idx_member (member_id),
  KEY idx_lesson_status (lesson_id, status),
  KEY idx_member_status (member_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='课程-学生（一节课多学生，含预约审核状态）';

-- 教师课程打卡记录（一节课一次，幂等）
CREATE TABLE IF NOT EXISTS lesson_checkins (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  lesson_id INT NOT NULL COMMENT '关联 lessons.id',
  teacher_id INT NULL COMMENT '打卡教师（冗余便于统计）',
  slot_date DATE NOT NULL COMMENT '课程日期',
  type VARCHAR(20) NOT NULL DEFAULT 'normal' COMMENT 'normal打卡 makeup补打卡 student_cancel学员取消 teacher_cancel教师取消',
  note VARCHAR(255) NULL COMMENT '打卡备注',
  checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_lesson (lesson_id),
  KEY idx_teacher_date (teacher_id, slot_date),
  KEY idx_type (type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='教师课程打卡/取消记录';

-- 学期（管理员录入完整名称，日期范围由管理员指定）
CREATE TABLE IF NOT EXISTS semesters (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(80) NOT NULL COMMENT '学期完整名称，如 2026-2027学年上学期',
  start_date DATE NOT NULL COMMENT '学期开始日期',
  end_date DATE NOT NULL COMMENT '学期结束日期',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1启用 0停用',
  is_current TINYINT NOT NULL DEFAULT 0 COMMENT '1当前学期（同一时刻仅一个）',
  remark VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_dates (start_date, end_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学期';

-- 学生课程课次台账（每学生每门课一条，与学期无关）
-- total_lessons/used_lessons 为对外口径的课次数；total_hours/used_hours 仅供教师总体时长统计
CREATE TABLE IF NOT EXISTS student_course_hours (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL COMMENT '学员',
  course_id INT NOT NULL COMMENT '课程',
  total_lessons INT NOT NULL DEFAULT 0 COMMENT '总课次数',
  unlimited_lessons TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名时由课程配置写入',
  valid_until DATE NULL COMMENT '有效期截止日；NULL=未手动设置，按报名通过日次日+课程有效期月数自动计算',
  used_lessons INT NOT NULL DEFAULT 0 COMMENT '已上课次数',
  total_hours DECIMAL(10,2) NOT NULL DEFAULT 0 COMMENT '总时长（小时，仅教师统计用）',
  used_hours DECIMAL(10,2) NOT NULL DEFAULT 0 COMMENT '已上时长（小时，仅教师统计用）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_member_course (member_id, course_id),
  KEY idx_member (member_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='学生课程课次台账（与学期无关）';

-- 会员消息
CREATE TABLE IF NOT EXISTS messages (
  id INT PRIMARY KEY AUTO_INCREMENT,
  member_id INT,
  type VARCHAR(32) COMMENT 'booking_reminder/booking_success/booking_cancel/lesson_checkin/enroll_submit/enroll_approved/enroll_rejected',
  title VARCHAR(120),
  content TEXT,
  is_read TINYINT DEFAULT 0,
  related_id INT COMMENT '关联 booking id',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE SET NULL
);

-- 小程序订阅消息授权额度：一次授权只够发一条，按课次+模板分别记账
CREATE TABLE IF NOT EXISTS subscribe_quota (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL COMMENT '学员',
  lesson_id INT NOT NULL COMMENT '课次',
  template_key VARCHAR(20) NOT NULL COMMENT 'checkin/remind_time_one/remind_time_two',
  quota INT NOT NULL DEFAULT 0 COMMENT '剩余可发送次数',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_quota (member_id, lesson_id, template_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='小程序订阅消息授权额度';

-- 通知去重：当天 07:00 / 前一天 22:00 提醒每课次每学员每类只发一次
CREATE TABLE IF NOT EXISTS notification_log (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL,
  lesson_id INT NOT NULL,
  kind VARCHAR(20) NOT NULL COMMENT 'remind_time_one/remind_time_two',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_notice (member_id, lesson_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='通知发送去重记录';

-- 后台账号（商家端 / 教师 / 学员登录）
CREATE TABLE IF NOT EXISTS admin_users (
  id INT PRIMARY KEY AUTO_INCREMENT,
  username VARCHAR(50) NOT NULL UNIQUE,
  password VARCHAR(128) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'admin' COMMENT 'admin 管理员 / teacher 教师 / student 学员',
  teacher_id INT NULL COMMENT '教师账号关联的教师ID',
  member_id INT NULL COMMENT '学员账号关联的会员ID',
  is_initial TINYINT NOT NULL DEFAULT 0 COMMENT '1当前密码仍为初始密码',
  initial_password VARCHAR(64) NULL COMMENT '初始密码（管理员页展示）',
  status TINYINT NOT NULL DEFAULT 1 COMMENT '1启用 0停用',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  KEY idx_admin_member (member_id)
);

-- 错误日志：前端（管理后台/小程序）与服务端错误统一落库，后台管理员可查看
CREATE TABLE IF NOT EXISTS error_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  source VARCHAR(20) NOT NULL COMMENT '来源：miniprogram/admin/server',
  level VARCHAR(16) NOT NULL DEFAULT 'error' COMMENT '级别：error/warn/info',
  message TEXT NOT NULL COMMENT '错误摘要',
  stack TEXT COMMENT '堆栈 / 上下文',
  url VARCHAR(500) DEFAULT '' COMMENT '出错页面或接口',
  details TEXT COMMENT '附加信息（JSON）',
  role VARCHAR(32) DEFAULT '' COMMENT '上报者角色',
  user_id VARCHAR(64) DEFAULT '' COMMENT '上报者标识',
  ip VARCHAR(64) DEFAULT '' COMMENT '来源 IP',
  created_at DATETIME NOT NULL,
  KEY idx_logs_created (created_at),
  KEY idx_logs_source_level (source, level),
  KEY idx_logs_created_source (created_at, source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端/后端错误日志';

-- 运维监控：接口耗时与状态码（7 天）、埋点事件（30 天）、管理员敏感操作审计（180 天）
CREATE TABLE IF NOT EXISTS api_request_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  method VARCHAR(10) NOT NULL,
  path VARCHAR(500) NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  status SMALLINT NOT NULL DEFAULT 0,
  role VARCHAR(32) NOT NULL DEFAULT '',
  user_id VARCHAR(64) NOT NULL DEFAULT '',
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  KEY idx_api_created (created_at),
  KEY idx_api_path_created (path(120), created_at),
  KEY idx_api_duration (duration_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='接口耗时与状态码采集（定期清理）';

CREATE TABLE IF NOT EXISTS track_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event VARCHAR(64) NOT NULL COMMENT '事件名',
  source VARCHAR(20) NOT NULL DEFAULT 'admin' COMMENT '来源：admin/miniprogram',
  page VARCHAR(500) NOT NULL DEFAULT '',
  session_id VARCHAR(64) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  user_id VARCHAR(64) NOT NULL DEFAULT '',
  props TEXT COMMENT '附加属性（JSON）',
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  KEY idx_track_created (created_at),
  KEY idx_track_event_created (event, created_at),
  KEY idx_track_source_created (source, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端/小程序埋点事件';

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operator VARCHAR(64) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  action VARCHAR(64) NOT NULL,
  target VARCHAR(255) NOT NULL DEFAULT '',
  details TEXT,
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL,
  KEY idx_audit_created (created_at),
  KEY idx_audit_action (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员敏感操作审计';

-- 核心新表外键：集中补建（放在所有 CREATE TABLE 之后，避免引用尚未创建的表）。
-- 全部 ON DELETE 采用 SET NULL / CASCADE 以配合业务里的软删除与事务删除流程。
ALTER TABLE lessons
  ADD CONSTRAINT fk_lesson_course FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_lesson_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_lesson_room FOREIGN KEY (classroom_id) REFERENCES classrooms(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_lesson_semester FOREIGN KEY (semester_id) REFERENCES semesters(id) ON DELETE SET NULL;
ALTER TABLE lesson_students
  ADD CONSTRAINT fk_ls_lesson FOREIGN KEY (lesson_id) REFERENCES lessons(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_ls_member FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE;
ALTER TABLE lesson_checkins
  ADD CONSTRAINT fk_ck_lesson FOREIGN KEY (lesson_id) REFERENCES lessons(id) ON DELETE CASCADE;
ALTER TABLE student_course_hours
  ADD CONSTRAINT fk_sch_member FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_sch_course FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE;
ALTER TABLE admin_users
  ADD CONSTRAINT fk_au_teacher FOREIGN KEY (teacher_id) REFERENCES teachers(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_au_member FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE SET NULL;
SQL
  else
    # 非破坏性升级：只补缺失列与缺失表，不 DROP、不改已有数据。
    for spec in \
      "courses|unlimited_lessons|TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名台账不再按课次限制'" \
      "courses|valid_months|INT NOT NULL DEFAULT 0 COMMENT '有效期月数：0不限 3/6/12/24'" \
      "student_course_hours|unlimited_lessons|TINYINT NOT NULL DEFAULT 0 COMMENT '1不限课时，报名时由课程配置写入'" \
      "student_course_hours|valid_until|DATE NULL COMMENT '有效期截止日；NULL=未手动设置，按报名通过次日+课程有效期月数自动计算'"; do
      IFS='|' read -r t_name c_name c_def <<< "$spec"
      col_count="$(mysql "${APP_CONN[@]}" -N -B -e \
        "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='$DB_NAME' AND TABLE_NAME='$t_name' AND COLUMN_NAME='$c_name'" 2>/dev/null || echo 0)"
      if [[ "$col_count" == "0" ]]; then
        mysql "${APP_CONN[@]}" "$DB_NAME" -e "ALTER TABLE \`$t_name\` ADD COLUMN \`$c_name\` $c_def"
        log "已补列 ${t_name}.${c_name}"
      fi
    done
    mysql "${APP_CONN[@]}" "$DB_NAME" <<'SQL'
CREATE TABLE IF NOT EXISTS subscribe_quota (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL COMMENT '学员',
  lesson_id INT NOT NULL COMMENT '课次',
  template_key VARCHAR(20) NOT NULL COMMENT 'checkin/remind_time_one/remind_time_two',
  quota INT NOT NULL DEFAULT 0 COMMENT '剩余可发送次数',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_quota (member_id, lesson_id, template_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='小程序订阅消息授权额度';
CREATE TABLE IF NOT EXISTS notification_log (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT NOT NULL,
  lesson_id INT NOT NULL,
  kind VARCHAR(20) NOT NULL COMMENT 'remind_time_one/remind_time_two',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_notice (member_id, lesson_id, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='通知发送去重记录';
CREATE TABLE IF NOT EXISTS api_request_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  method VARCHAR(10) NOT NULL,
  path VARCHAR(500) NOT NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  status SMALLINT NOT NULL DEFAULT 0,
  role VARCHAR(32) NOT NULL DEFAULT '',
  user_id VARCHAR(64) NOT NULL DEFAULT '',
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  KEY idx_api_created (created_at),
  KEY idx_api_path_created (path(120), created_at),
  KEY idx_api_duration (duration_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='接口耗时与状态码采集（定期清理）';
CREATE TABLE IF NOT EXISTS track_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event VARCHAR(64) NOT NULL COMMENT '事件名',
  source VARCHAR(20) NOT NULL DEFAULT 'admin' COMMENT '来源：admin/miniprogram',
  page VARCHAR(500) NOT NULL DEFAULT '',
  session_id VARCHAR(64) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  user_id VARCHAR(64) NOT NULL DEFAULT '',
  props TEXT COMMENT '附加属性（JSON）',
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL,
  KEY idx_track_created (created_at),
  KEY idx_track_event_created (event, created_at),
  KEY idx_track_source_created (source, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='前端/小程序埋点事件';
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operator VARCHAR(64) NOT NULL DEFAULT '',
  role VARCHAR(32) NOT NULL DEFAULT '',
  action VARCHAR(64) NOT NULL,
  target VARCHAR(255) NOT NULL DEFAULT '',
  details TEXT,
  ip VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL,
  KEY idx_audit_created (created_at),
  KEY idx_audit_action (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员敏感操作审计';
SQL
  fi

  # 管理员账号（系统可登录的最低要求，不属于演示数据）
  # 初始密码以 scrypt 哈希入库（格式与 auth.js 的 hashPassword 完全一致）。
  # 哈希直接用 Node 内置 crypto 内联生成：本脚本通过 scp 单独传到服务器 /tmp，
  # 所在目录未必有 auth.js，默认 cwd（如 /opt/goldenkeyScript）更没有，不能依赖相对路径 import。
  [[ -n "$ADMIN_PASSWORD" ]] || ADMIN_PASSWORD="$(gen_pwd)"
  ADMIN_HASH="$(node -e 'const c=require("node:crypto");const s=c.randomBytes(16);const h=c.scryptSync(String(process.argv[1]||""),s,32);process.stdout.write("scrypt$"+s.toString("hex")+"$"+h.toString("hex"))' "$ADMIN_PASSWORD")"
  mysql "${APP_CONN[@]}" "$DB_NAME" -e \
    "INSERT IGNORE INTO admin_users (username, password, role) VALUES ($(sql_quote "$ADMIN_USERNAME"), $(sql_quote "$ADMIN_HASH"), 'admin')"

  NEW_COUNT="$(mysql "${APP_CONN[@]}" -N -B -e \
    "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='$DB_NAME' AND TABLE_TYPE='BASE TABLE'" 2>/dev/null || echo 0)"
  if [[ "$RUN_DDL" == "1" ]]; then
    log "已按内联 DDL 重建 ${NEW_COUNT} 张表，并创建管理员账号 ${ADMIN_USERNAME}"
    warn "业务数据已被清空（教师/课程/学员/排课等请在后台重新录入）"
  else
    log "非破坏性升级完成：${NEW_COUNT} 张表与现有业务数据均已保留，缺失列/表已补齐"
  fi
fi

# ---------- 6. 令牌/口令持久化 + PM2 + 部署目录 ----------
step "6/6 PM2 与部署目录"

# 旧值已在开头读取；这里只处理本次仍为空的情况
[[ -n "$AUTH_SECRET" ]] || { AUTH_SECRET="$(gen_secret)"; warn "已自动生成 AUTH_SECRET"; }
[[ -n "$ADMIN_PASSWORD" ]] || { ADMIN_PASSWORD="$(gen_pwd)"; warn "已自动生成 ADMIN_PASSWORD"; }

# 持久化（含数据库口令），供下次重跑沿用；明文不回显
upsert_secret MYSQL_ROOT_PASSWORD "$MYSQL_ROOT_PASSWORD"
upsert_secret MYSQL_HOST "$MYSQL_HOST"
upsert_secret MYSQL_PORT "$MYSQL_PORT"
upsert_secret MYSQL_DATABASE "$DB_NAME"
upsert_secret MYSQL_USER "$DB_USER"
upsert_secret MYSQL_PASSWORD "$DB_PASSWORD"
upsert_secret AUTH_SECRET "$AUTH_SECRET"
upsert_secret ADMIN_USERNAME "$ADMIN_USERNAME"
upsert_secret ADMIN_PASSWORD "$ADMIN_PASSWORD"
log "口令/令牌已保存到 ${SECRET_FILE}（权限 600），下次重跑不会变化"

if [[ "$SKIP_PM2" == "1" ]]; then
  warn "已设置 SKIP_PM2=1，跳过 PM2 安装"
elif is_installed pm2; then
  log "PM2 已安装（$(pm2 -v)），跳过"
else
  npm install -g pm2
  log "PM2 安装完成：$(pm2 -v)"
  warn "部署用户首次请执行 'pm2 startup' 注册开机自启（部署工作流已包含 pm2 save）"
fi

mkdir -p "$DEPLOY_PATH"
chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$DEPLOY_PATH"
chmod 755 "$DEPLOY_PATH"
log "部署目录 ${DEPLOY_PATH} 已就绪，属主 ${DEPLOY_USER}"

# 备份目录：运维监控页「立即备份 / 下载」由应用进程写文件，必须与 SSH 部署账号同属主
BACKUP_DIR="${OPS_BACKUP_DIR:-/var/backups/goldenkey}"
mkdir -p "$BACKUP_DIR"
chown -R "$DEPLOY_USER":"$DEPLOY_USER" "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
log "备份目录 ${BACKUP_DIR} 已就绪，属主 ${DEPLOY_USER}"

echo ""
echo -e "${C_GREEN}========== 环境准备完成 ==========${C_RESET}"
echo "Node.js : $(node -v 2>/dev/null || echo '未安装')"
echo "MySQL   : $(mysql -V 2>/dev/null | head -1 || echo '未安装')"
echo "PM2     : $(pm2 -v 2>/dev/null || echo '未安装')"
echo "数据库  : ${DB_USER}@${MYSQL_HOST}:${MYSQL_PORT}/${DB_NAME}"
echo "密码备份: ${SECRET_FILE}（权限 600；含 root/应用账号口令与令牌）"
echo "口令长度（明文不回显）: MYSQL_ROOT_PASSWORD=$(mask_len "$MYSQL_ROOT_PASSWORD") MYSQL_PASSWORD=$(mask_len "$DB_PASSWORD") AUTH_SECRET=$(mask_len "$AUTH_SECRET") ADMIN_PASSWORD=$(mask_len "$ADMIN_PASSWORD")"

cat <<EOF

================================================================
请把下面这些值填到 GitHub 仓库 Settings → Secrets and variables → Actions
（GoldenKey 只有正式环境，全部填仓库级 Secrets 即可）
================================================================
口令/令牌不在此处回显明文，仅显示长度；明文统一保存在 ${SECRET_FILE}（权限 600）。
查看方式：sudo grep '^键名=' ${SECRET_FILE}  或  sudo cat ${SECRET_FILE}

【需自行填写（脚本无法生成）】
ECS_HOST       = 服务器公网 IP
ECS_USER       = SSH 用户名（须与部署目录属主 ${DEPLOY_USER} 一致）
ECS_PORT       = SSH 端口，留空走默认 22
ECS_SSH_KEY    = SSH 私钥全文（-----BEGIN OPENSSH PRIVATE KEY----- ...）
WX_APPID       = 小程序 AppID（不填则微信一键登录不可用）
WX_SECRET      = 小程序 AppSecret（同上）

【脚本已生成，按长度核对后填入】
MYSQL_HOST     = ${MYSQL_HOST}
MYSQL_PORT     = ${MYSQL_PORT}
MYSQL_DATABASE = ${DB_NAME}
MYSQL_USER     = ${DB_USER}
MYSQL_PASSWORD = $(mask_len "$DB_PASSWORD")   # 明文键 MYSQL_PASSWORD
AUTH_SECRET    = $(mask_len "$AUTH_SECRET")   # 明文键 AUTH_SECRET
ADMIN_USERNAME = ${ADMIN_USERNAME}
ADMIN_PASSWORD = $(mask_len "$ADMIN_PASSWORD")  # 明文键 ADMIN_PASSWORD

================================================================
校验命令（部署后）：
  curl https://你的域名/goldenkey/api/health
  pm2 list                       # 应看到 goldenkey-server 进程
  mysql -u${DB_USER} -p -e 'SHOW TABLES' ${DB_NAME}
================================================================
EOF
