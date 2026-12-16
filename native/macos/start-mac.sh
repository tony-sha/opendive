#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "start-mac.sh 需要在 macOS 上运行。"
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BRIDGE="$ROOT_DIR/native/macos/build/opendive-mac-bridge"
APP="$ROOT_DIR/native/macos/build/OpenDive.app"

if [[ ! -x "$BRIDGE" || ! -d "$APP" ]]; then
  echo "检测到尚未编译原生 macOS 组件，开始编译…"
  bash "$ROOT_DIR/native/macos/build-mac.sh"
fi

if [[ ! -d "$ROOT_DIR/dist-server" || ! -d "$ROOT_DIR/dist" ]]; then
  echo "开始构建 TypeScript 服务端与 Web 面板…"
  (cd "$ROOT_DIR" && npm run build)
fi

PROVIDER="${OPENDIVE_PROVIDER:-${SKYDIVE_PROVIDER:-openai:gpt-4o}}"
PORT="${OPENDIVE_PORT:-${SKYDIVE_PORT:-8765}}"

if [[ "${1:-}" == "--app-only" ]]; then
  echo "✓ 直接启动独立 Mac App (由菜单栏 LocalServerSupervisor 自动托管本地服务)…"
  OPENDIVE_ROOT="$ROOT_DIR" OPENDIVE_WS_URL="ws://127.0.0.1:$PORT/realtime/od" open -n "$APP"
  exit 0
fi

# 关闭旧的 OpenDive 实例，避免残留连接
pkill -f "OpenDive.app/Contents/MacOS/OpenDive" 2>/dev/null || true

echo "正在启动 OpenDive 本地服务 (端口 $PORT)…"
node "$ROOT_DIR/dist-server/server/cli.js" serve \
  --port "$PORT" \
  --host 127.0.0.1 \
  --platform macos \
  --provider "$PROVIDER" \
  --static "$ROOT_DIR/dist" &
SERVER_PID=$!

cleanup() {
  pkill -f "OpenDive.app/Contents/MacOS/OpenDive" 2>/dev/null || true
  kill "$SERVER_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 等待本地服务就绪后再拉起原生 Overlay，避免出现 "正在重连"
for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

echo "✓ 本地服务已就绪: http://127.0.0.1:$PORT"
echo "✓ 正在启动原生 macOS 液态玻璃指令条 (⌃Space 呼出 · Esc 清标注 · 连按两次 Esc 急停)"
OPENDIVE_ROOT="$ROOT_DIR" OPENDIVE_WS_URL="ws://127.0.0.1:$PORT/realtime/od" open -n "$APP"

wait "$SERVER_PID"
