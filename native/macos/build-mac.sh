#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-mac.sh must be run on macOS (detected: $(uname -s))."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
APP_DIR="$BUILD_DIR/OpenDive.app"
ICON_SRC="$SCRIPT_DIR/assets/AppIcon-1024.png"
ICONSET_DIR="$BUILD_DIR/OpenDive.iconset"
ICNS_OUT="$APP_DIR/Contents/Resources/OpenDive.icns"
APP_RUNTIME_DIR="$APP_DIR/Contents/Resources/app"
ENTITLEMENTS_PLIST="$SCRIPT_DIR/entitlements.plist"
NODE_ENTITLEMENTS_PLIST="$SCRIPT_DIR/node-entitlements.plist"
HELPER_DIR="$APP_DIR/Contents/Helpers"
HELPER_BRIDGE="$HELPER_DIR/opendive-mac-bridge"
HELPER_NODE="$HELPER_DIR/node"

mkdir -p "$BUILD_DIR" "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources" "$HELPER_DIR"

if [[ ! -f "$ICON_SRC" ]]; then
  echo "缺少应用图标母版: $ICON_SRC"
  exit 1
fi

if [[ ! -f "$ENTITLEMENTS_PLIST" ]]; then
  echo "缺少 Hardened Runtime 权限配置文件: $ENTITLEMENTS_PLIST"
  exit 1
fi

if [[ ! -f "$NODE_ENTITLEMENTS_PLIST" ]]; then
  echo "缺少 Node.js 运行时权限配置文件: $NODE_ENTITLEMENTS_PLIST"
  exit 1
fi

if [[ ! -d "$ROOT_DIR/dist" || ! -f "$ROOT_DIR/dist-server/server/cli.js" ]]; then
  echo "[0/5] 未检测到 dist/ 或 dist-server/，自动执行 npm run build..."
  (cd "$ROOT_DIR" && npm run build)
fi

if [[ ! -d "$ROOT_DIR/node_modules/ws" ]]; then
  echo "❌ 错误: 缺少运行时依赖 node_modules/ws，请先在仓库根目录运行 npm install" >&2
  exit 1
fi

echo "[1/5] 生成多分辨率 macOS 应用图标 (OpenDive.icns)..."
rm -rf "$ICONSET_DIR"
mkdir -p "$ICONSET_DIR"
sips -z 16 16     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16.png" >/dev/null
sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16@2x.png" >/dev/null
sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32.png" >/dev/null
sips -z 64 64     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32@2x.png" >/dev/null
sips -z 128 128   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128.png" >/dev/null
sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256.png" >/dev/null
sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512.png" >/dev/null
sips -z 1024 1024 "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512@2x.png" >/dev/null
iconutil -c icns "$ICONSET_DIR" -o "$ICNS_OUT"
rm -rf "$ICONSET_DIR"

echo "[2/5] 编译原生 macOS 常驻截屏/操控守护进程 (ScreenCaptureKit + AXUIElement + CGEvent)..."
swiftc -O -parse-as-library "$SCRIPT_DIR/OpenDiveBridge.swift" \
  -framework AppKit \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework ApplicationServices \
  -framework Carbon \
  -framework ScreenCaptureKit \
  -o "$BUILD_DIR/opendive-mac-bridge"

cp -f "$BUILD_DIR/opendive-mac-bridge" "$HELPER_BRIDGE"
chmod 755 "$BUILD_DIR/opendive-mac-bridge" "$HELPER_BRIDGE"

echo "[3/5] 编译原生 macOS 全屏透明叠加层、菜单栏托管应用与中文语音浮窗 (OpenDive.app)..."
swiftc -O "$SCRIPT_DIR/OpenDiveMacApp.swift" \
  -framework AppKit \
  -framework AVFoundation \
  -framework Speech \
  -framework CoreGraphics \
  -framework ApplicationServices \
  -framework Carbon \
  -framework Security \
  -o "$APP_DIR/Contents/MacOS/OpenDive"

APP_VERSION="$(node -e 'try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version;if(v)process.stdout.write(String(v));}catch{}' "$ROOT_DIR/package.json" 2>/dev/null || true)"
APP_VERSION="${OPENDIVE_VERSION:-${APP_VERSION:-0.1.1}}"

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>OpenDive</string>
  <key>CFBundleExecutable</key>
  <string>OpenDive</string>
  <key>CFBundleIconFile</key>
  <string>OpenDive</string>
  <key>CFBundleIdentifier</key>
  <string>oss.opendive.app</string>
  <key>CFBundleName</key>
  <string>OpenDive</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSScreenCaptureUsageDescription</key>
  <string>OpenDive 需要屏幕录制权限以实时查看桌面内容。</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>OpenDive 需要麦克风权限以支持实时语音指令操控。</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>OpenDive 需要语音识别权限以将你的语音转为桌面指令。</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>OpenDive 需要辅助功能与自动化权限以安全执行桌面点击与输入操作。</string>
</dict>
</plist>
PLIST

echo "[3.5/5] 打包自包含 Node.js 运行时与服务端产物 (Contents/Resources/app + Contents/Helpers/node)..."
NODE_SRC="${OPENDIVE_NODE_BIN:-${SKYDIVE_NODE_BIN:-}}"
if [[ -z "$NODE_SRC" ]]; then
  NODE_SRC="$(command -v node || true)"
fi
if [[ -z "$NODE_SRC" || ! -x "$NODE_SRC" ]]; then
  for candidate in "/opt/homebrew/bin/node" "/usr/local/bin/node"; do
    if [[ -x "$candidate" ]]; then
      NODE_SRC="$candidate"
      break
    fi
  done
fi
if [[ -z "$NODE_SRC" || ! -x "$NODE_SRC" ]]; then
  echo "❌ 错误: 未找到可用 Node.js 可执行文件，无法打包自包含应用（可通过 OPENDIVE_NODE_BIN 指定）。" >&2
  exit 1
fi

cp -fL "$NODE_SRC" "$HELPER_NODE"
chmod 755 "$HELPER_NODE"

NODE_ARCHS="$(lipo -archs "$HELPER_NODE" 2>/dev/null || file "$HELPER_NODE")"
echo "  -> 内置 Node.js: $NODE_SRC ($NODE_ARCHS)"
if otool -L "$HELPER_NODE" | grep -qE '/opt/homebrew/|/usr/local/Cellar/'; then
  echo "⚠️  警告: 当前 Node.js 依赖 Homebrew 动态库，可能无法在未安装 Homebrew 的机器上运行；建议使用官方/nvm 静态发布版 Node.js。" >&2
fi

rm -rf "$APP_RUNTIME_DIR"
mkdir -p "$APP_RUNTIME_DIR/node_modules"
cp -R "$ROOT_DIR/dist" "$APP_RUNTIME_DIR/dist"
cp -R "$ROOT_DIR/dist-server" "$APP_RUNTIME_DIR/dist-server"
cp -f "$ROOT_DIR/package.json" "$APP_RUNTIME_DIR/package.json"
cp -R "$ROOT_DIR/node_modules/ws" "$APP_RUNTIME_DIR/node_modules/ws"
find "$APP_DIR" -name ".DS_Store" -delete

echo "[4/5] 探测签名证书并签名 (Info.plist + Entitlements + 校验)..."
VALID_IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null | grep -E '^[[:space:]]*[0-9]+\)[[:space:]]+[0-9A-Fa-f]{40}[[:space:]]+"' || true)"

SIGN_ID=""
SIGN_LABEL=""
SIGN_MODE=""

parse_identity_line() {
  local line="$1"
  SIGN_ID="$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.+)"[[:space:]]*$/\1/')"
  SIGN_LABEL="$(printf '%s\n' "$line" | sed -E 's/^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.+)"[[:space:]]*$/\2/')"
}

REQ_CODESIGN_IDENTITY="${OPENDIVE_CODESIGN_IDENTITY:-${SKYDIVE_CODESIGN_IDENTITY:-}}"
if [[ -n "$REQ_CODESIGN_IDENTITY" ]]; then
  if [[ "$REQ_CODESIGN_IDENTITY" == "-" ]]; then
    SIGN_ID="-"
    SIGN_LABEL="ad-hoc (-)"
    SIGN_MODE="adhoc"
  else
    MATCHED_LINE="$(printf '%s\n' "$VALID_IDENTITIES" | grep -F -- "$REQ_CODESIGN_IDENTITY" | head -n 1 || true)"
    if [[ -z "$MATCHED_LINE" ]]; then
      echo "❌ 错误: 指定的 OPENDIVE_CODESIGN_IDENTITY 未在有效签名钥匙串中找到: $REQ_CODESIGN_IDENTITY" >&2
      echo "   请运行 'security find-identity -v -p codesigning' 检查可用证书。" >&2
      exit 1
    fi
    parse_identity_line "$MATCHED_LINE"
    if [[ "$SIGN_LABEL" == Developer\ ID\ Application:* ]]; then
      SIGN_MODE="developer-id"
    else
      SIGN_MODE="dev"
    fi
  fi
else
  DEV_ID_LINE="$(printf '%s\n' "$VALID_IDENTITIES" | grep -E '"Developer ID Application:' | head -n 1 || true)"
  if [[ -n "$DEV_ID_LINE" ]]; then
    parse_identity_line "$DEV_ID_LINE"
    SIGN_MODE="developer-id"
  else
    LOCAL_DEV_LINE="$(printf '%s\n' "$VALID_IDENTITIES" | grep -E '"(Apple Development:|OpenDive Local Dev|SkyDive Local Dev)' | head -n 1 || true)"
    if [[ -n "$LOCAL_DEV_LINE" ]]; then
      parse_identity_line "$LOCAL_DEV_LINE"
      SIGN_MODE="dev"
    else
      SIGN_ID="-"
      SIGN_LABEL="ad-hoc (-)"
      SIGN_MODE="adhoc"
    fi
  fi
fi

echo "  -> 使用签名身份: $SIGN_LABEL (mode: $SIGN_MODE)"

if [[ "$SIGN_MODE" == "developer-id" ]]; then
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$BUILD_DIR/opendive-mac-bridge"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$HELPER_BRIDGE"
  codesign --force --options runtime --timestamp --entitlements "$NODE_ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$HELPER_NODE"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$APP_DIR/Contents/MacOS/OpenDive"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$APP_DIR"
elif [[ "$SIGN_MODE" == "dev" ]]; then
  codesign --force --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$BUILD_DIR/opendive-mac-bridge"
  codesign --force --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$HELPER_BRIDGE"
  codesign --force --entitlements "$NODE_ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$HELPER_NODE"
  codesign --force --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$APP_DIR/Contents/MacOS/OpenDive"
  codesign --force --entitlements "$ENTITLEMENTS_PLIST" --sign "$SIGN_ID" "$APP_DIR"
else
  codesign --force --sign - "$BUILD_DIR/opendive-mac-bridge"
  codesign --force --sign - "$HELPER_BRIDGE"
  codesign --force --sign - "$HELPER_NODE"
  codesign --force --sign - "$APP_DIR/Contents/MacOS/OpenDive"
  codesign --force --deep --sign - "$APP_DIR"
fi

codesign --verify --deep --strict "$APP_DIR"
echo "  -> codesign --verify --deep --strict 校验通过"

NOTARIZE_PROFILE="${OPENDIVE_NOTARIZE_PROFILE:-${SKYDIVE_NOTARIZE_PROFILE:-}}"
if [[ -n "$NOTARIZE_PROFILE" ]]; then
  if [[ "$SIGN_MODE" != "developer-id" ]]; then
    echo "❌ 错误: OPENDIVE_NOTARIZE_PROFILE 公证仅支持正式 'Developer ID Application:' 证书 (当前: $SIGN_LABEL)" >&2
    exit 1
  fi
  echo "[4.5/5] 正在提交 Apple Notarization (profile: $NOTARIZE_PROFILE)..."
  NOTARIZE_ZIP="$BUILD_DIR/OpenDive-notarize.zip"
  rm -f "$NOTARIZE_ZIP"
  ditto -c -k --keepParent "$APP_DIR" "$NOTARIZE_ZIP"
  xcrun notarytool submit "$NOTARIZE_ZIP" --keychain-profile "$NOTARIZE_PROFILE" --wait
  xcrun stapler staple "$APP_DIR"
  rm -f "$NOTARIZE_ZIP"
  echo "  -> 公证与 Staple 完成"
fi

echo "[5/5] 刷新 LaunchServices 图标与权限绑定..."
touch "$APP_DIR"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || true
fi

INSTALLED_APP=""
if [[ "${OPENDIVE_INSTALL_APP:-0}" == "1" || "${SKYDIVE_INSTALL_APP:-0}" == "1" ]]; then
  TARGET_APP="/Applications/OpenDive.app"
  echo "  -> 安装到固定路径: $TARGET_APP"
  rm -rf "$TARGET_APP"
  ditto "$APP_DIR" "$TARGET_APP"
  if [[ -x "$LSREGISTER" ]]; then
    "$LSREGISTER" -f "$TARGET_APP" >/dev/null 2>&1 || true
  fi
  INSTALLED_APP="$TARGET_APP"
fi

echo "✓ 编译完成:"
echo "  - $BUILD_DIR/opendive-mac-bridge"
echo "  - $HELPER_BRIDGE (包内自包含 helper)"
echo "  - $HELPER_NODE (包内自包含 Node.js)"
echo "  - $APP_RUNTIME_DIR (包内自包含服务端 + Web UI)"
echo "  - $APP_DIR"
if [[ -n "$INSTALLED_APP" ]]; then
  echo "  - $INSTALLED_APP (已安装)"
fi
echo ""

if [[ "$SIGN_MODE" == "adhoc" ]]; then
  echo "======================================================================"
  echo "⚠️  当前使用 ad-hoc 临时签名 (--sign -)。"
  echo "   每次重新编译会变更 cdhash，可能导致 macOS TCC 要求重新授权"
  echo "   「屏幕录制」「辅助功能」「麦克风」「语音识别」权限。"
  echo "   导入正式 'Developer ID Application' 证书到钥匙串后，"
  echo "   重新运行 npm run mac:build 即可自动启用 Hardened Runtime 正式签名，"
  echo "   授权将永久保留且可配合 OPENDIVE_NOTARIZE_PROFILE 完成公证。"
  echo "======================================================================"
  echo ""
fi

echo "请在「系统设置 → 隐私与安全性」中为 OpenDive 开启「录屏与系统录音」「辅助功能」「麦克风」「语音识别」权限。"
echo "可直接双击打开 ${INSTALLED_APP:-$APP_DIR}（内置本地服务自动拉起与托管），或运行："
echo "  OPENAI_API_KEY=sk-... npm run mac:start"
