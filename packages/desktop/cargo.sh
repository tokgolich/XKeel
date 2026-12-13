#!/bin/sh
# 桌面壳的 cargo 入口（根目录 npm run desktop:*）。rustup 安装时用了 --no-modify-path，这里兜底找 ~/.cargo/bin。
set -eu
CARGO="$(command -v cargo 2>/dev/null || true)"
[ -n "$CARGO" ] || CARGO="$HOME/.cargo/bin/cargo"
if [ ! -x "$CARGO" ]; then
  echo "[minkgo] 没有找到 cargo：先安装 Rust（见 packages/desktop/README.md）" >&2
  exit 1
fi
cd "$(dirname "$0")/src-tauri"
case "${1:-}" in
  check)
    "$CARGO" fmt --check
    "$CARGO" clippy --all-targets -- -D warnings
    "$CARGO" test
    ;;
  dev) "$CARGO" run ;;
  build)
    # Phase 3c-1：自包含安装包（包内 Node + 打包后的 Daemon + 控制台），ad-hoc 签名，只出 arm64
    (cd ../../.. && npm run build)
    node ../scripts/prepare-bundle.ts
    # CI=true：做 dmg 时跳过用 AppleScript 驱动 Finder 摆图标（会弹自动化权限、可能卡住）
    CI=true "$CARGO" tauri build --bundles app,dmg --config tauri.bundle.conf.json
    APP=target/release/bundle/macos/MinkGo.app
    /usr/bin/codesign --verify --deep --strict "$APP"
    echo "[minkgo] 签名校验通过（ad-hoc）：$APP"
    MINKGO_BUNDLE_DIR="$APP/Contents/Resources/runtime" node ../scripts/bundle-check.ts
    du -sh "$APP" target/release/bundle/dmg/*.dmg
    ;;
  *) echo "用法：cargo.sh check|dev|build" >&2; exit 2 ;;
esac
