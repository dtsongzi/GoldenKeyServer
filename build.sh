#!/bin/bash
# 构建产物：dist/ = 可直接部署的目录（运行时代码 + 生产依赖，JS 已混淆）
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
DIST="$ROOT/dist"

# 1. 清理旧产物
rm -rf "$DIST"
mkdir -p "$DIST"

# 2. 拷贝运行时必需文件（不含 .env，配置由部署脚本生成）
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$DIST/"
# server-setup.sh 是服务器前置部署用的，不进运行时产物：
#   由运维在服务器上单独执行它（建表 DDL 已内联在脚本里，无需任何 .sql 文件）。
# 运行时代码无增量迁移脚本（开发阶段统一由前置脚本从零重建）。
# backup.sh 随产物下发到部署目录，便于服务器直接配 cron 做单库备份。
for f in server.js db.js auth.js lessons.js admin-teachers.js checkins.js semesters.js error-logs.js notifications.js ops.js push.js backup.sh; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$DIST/"
done

# 3. 安装生产依赖（不含 devDependencies）
cd "$DIST"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 || npm install --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null
# 防「npm ci 产出空壳目录」：所有子包都是 0 个文件时构建也会返回 0
for p in express mysql2 cors; do
  test -f "node_modules/$p/package.json" || { echo "✗ node_modules/$p 缺失或为空目录" >&2; exit 1; }
done

# 4. 混淆 JS（dist 顶层的业务代码，node_modules 不动）
cd "$ROOT"
node obfuscate.js

echo "✅ Build complete: $DIST ($(du -sh "$DIST" | cut -f1))"
