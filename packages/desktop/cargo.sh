#!/bin/sh
# 兼容旧脚本习惯的转发入口；根目录 npm run desktop:* 已改由跨平台脚本 packages/desktop/scripts/cargo.ts 驱动。
set -eu
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/scripts/cargo.ts" "$@"
