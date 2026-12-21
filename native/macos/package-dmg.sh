#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "package-dmg.sh must be run on macOS (detected: $(uname -s))."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
APP_DIR="$BUILD_DIR/OpenDive.app"

PKG_VERSION="$(node -e 'try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version;if(v)process.stdout.write(String(v));}catch{}' "$ROOT_DIR/package.json" 2>/dev/null || true)"
VERSION="${OPENDIVE_VERSION:-${PKG_VERSION:-0.1.1}}"
ARCH="${OPENDIVE_ARCH:-arm64}"
DMG_NAME="OpenDive-v${VERSION}-${ARCH}.dmg"
DMG_OUT="$BUILD_DIR/$DMG_NAME"

STAGING_DIR=""
MOUNT_DIR=""

cleanup() {
  if [[ -n "$MOUNT_DIR" && -d "$MOUNT_DIR" ]]; then
    if mount | grep -Fq " on $MOUNT_DIR "; then
      hdiutil detach "$MOUNT_DIR" -quiet || hdiutil detach "$MOUNT_DIR" -force -quiet || true
    fi
    rm -rf "$MOUNT_DIR"
  fi
  if [[ -n "$STAGING_DIR" && -d "$STAGING_DIR" ]]; then
    rm -rf "$STAGING_DIR"
  fi
}
trap cleanup EXIT INT TERM

echo "[1/4] 构建 Web UI、TypeScript 服务端与自包含 OpenDive.app..."
(cd "$ROOT_DIR" && npm run build && npm run mac:build)

if [[ ! -d "$APP_DIR" ]]; then
  echo "❌ 错误: 未找到构建产物 $APP_DIR" >&2
  exit 1
fi

echo "[2/4] 准备 DMG 临时打包目录 (OpenDive.app + Applications 软链接)..."
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/opendive-dmg-staging.XXXXXX")"
ditto "$APP_DIR" "$STAGING_DIR/OpenDive.app"
ln -s /Applications "$STAGING_DIR/Applications"
find "$STAGING_DIR" -name ".DS_Store" -delete

# APFS compression can make du understate the space needed when files are copied
# into the image. Round logical sizes to 4 KiB, including directory/link overhead,
# and use whichever estimate is larger before reserving 20% + 32 MiB for the FS.
STAGING_ALLOCATED_KB="$(du -sk "$STAGING_DIR" | awk '{print $1}')"
STAGING_LOGICAL_KB="$(find "$STAGING_DIR" -exec stat -f '%z' {} + | awk '
  { blocks = int(($1 + 4095) / 4096); kb += (blocks > 0 ? blocks : 1) * 4 }
  END { printf "%.0f\n", kb }
')"
STAGING_KB="$STAGING_ALLOCATED_KB"
if (( STAGING_LOGICAL_KB > STAGING_KB )); then
  STAGING_KB="$STAGING_LOGICAL_KB"
fi
DMG_SIZE_MB=$(( (STAGING_KB + (STAGING_KB + 4) / 5 + 32768 + 1023) / 1024 ))
echo "  -> 镜像容量: ${DMG_SIZE_MB} MiB (staging: ${STAGING_ALLOCATED_KB} KiB allocated, ${STAGING_LOGICAL_KB} KiB logical + overhead)"

echo "[3/4] 生成压缩镜像 $DMG_OUT..."
rm -f "$DMG_OUT"
hdiutil create \
  -volname "OpenDive" \
  -srcfolder "$STAGING_DIR" \
  -size "${DMG_SIZE_MB}m" \
  -ov \
  -format UDZO \
  "$DMG_OUT"

echo "[4/4] 挂载验证 DMG 完整性与深度签名..."
MOUNT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/opendive-dmg-verify.XXXXXX")"
hdiutil attach "$DMG_OUT" -nobrowse -readonly -mountpoint "$MOUNT_DIR" >/dev/null

test -d "$MOUNT_DIR/OpenDive.app"
test -L "$MOUNT_DIR/Applications"
test -x "$MOUNT_DIR/OpenDive.app/Contents/MacOS/OpenDive"
test -x "$MOUNT_DIR/OpenDive.app/Contents/Helpers/opendive-mac-bridge"
test -x "$MOUNT_DIR/OpenDive.app/Contents/Helpers/node"
test -x "$MOUNT_DIR/OpenDive.app/Contents/Helpers/opendive-mcp"
test -x "$MOUNT_DIR/OpenDive.app/Contents/Helpers/opendive"
test -f "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/dist/index.html"
test -f "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/dist-server/server/cli.js"
test -f "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/dist-server/mcp/cli.js"
test -f "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/native/macos/OpenDiveBridge.swift"
test -f "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/native/macos/bridge-source.sha256"
test -d "$MOUNT_DIR/OpenDive.app/Contents/Resources/app/node_modules/ws"

codesign --verify --deep --strict "$MOUNT_DIR/OpenDive.app"
echo "  -> DMG 内 OpenDive.app 深度签名与自包含运行时校验通过"

hdiutil detach "$MOUNT_DIR" -quiet
rmdir "$MOUNT_DIR"
MOUNT_DIR=""

DMG_SIZE="$(du -h "$DMG_OUT" | awk '{print $1}')"
echo "✓ DMG 打包完成: $DMG_OUT ($DMG_SIZE)"
