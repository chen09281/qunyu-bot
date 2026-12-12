#!/usr/bin/env bash
set -Eeuo pipefail

# 临时图形授信入口：在同一 NapCat 镜像环境内恢复官方 LinuxQQ 原生入口，
# 通过 Xvfb + x11vnc + noVNC 提供一次性密码保护的加密隧道桌面会话。

trap '' SIGPIPE

VNC_PASS="${VNC_PASSWORD:-}"
if ((${#VNC_PASS} < 8)); then
  printf '安全拒绝：必须提供至少 8 个字符的 VNC_PASSWORD\n' >&2
  exit 1
fi
unset VNC_PASSWORD

VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
for p in "$VNC_PORT" "$NOVNC_PORT"; do
  [[ "$p" =~ ^[0-9]+$ && "$p" -ge 1024 && "$p" -le 65535 ]] || {
    printf '端口无效：%s\n' "$p" >&2
    exit 1
  }
done

# 仅在临时容器层把 LinuxQQ 入口切回官方原生桌面启动器，不触碰持久化数据目录。
if [[ -f /opt/QQ/resources/app/package.json ]]; then
  python3 -c '
import json
p = "/opt/QQ/resources/app/package.json"
d = json.load(open(p, "r", encoding="utf-8"))
d["main"] = "./app_launcher/index.js"
json.dump(d, open(p, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
'
fi

# 复刻 NapCat 官方容器环境伪装逻辑，确保生成相同设备指纹与运行用户归属。
rm -rf /tmp/.X1-lock
rm -f /.dockerenv /.dockerinit /run/.containerenv /run/systemd/container /dev/.dockerenv

HOSTNAME_VAL="$(hostname 2>/dev/null || true)"
if [[ "$HOSTNAME_VAL" == *docker* || "$HOSTNAME_VAL" == *container* || "$HOSTNAME_VAL" == *lxc* ]] \
  || [[ "$HOSTNAME_VAL" =~ ^[a-f0-9]{12,}$ ]]; then
  hostname localhost 2>/dev/null || true
  printf 'localhost\n' > /etc/hostname 2>/dev/null || true
fi

FAKE_CGROUP_DIR="/tmp/fake_cgroup"
mkdir -p "$FAKE_CGROUP_DIR"
for cfile in /proc/self/cgroup /proc/1/cgroup; do
  if [[ -f "$cfile" ]]; then
    FAKE_CG="$FAKE_CGROUP_DIR/cgroup_$(basename "$(dirname "$cfile")")_$(basename "$cfile")"
    sed \
      -e 's|/docker/|/system.slice/|g' \
      -e 's|/docker-|/system.slice/|g' \
      -e 's|/lxc/|/system.slice/|g' \
      -e 's|/podmaster|/system.slice/|g' \
      -e 's|/podman/|/system.slice/|g' \
      -e 's|/kubepods/|/system.slice/|g' \
      -e 's|/containerd/|/system.slice/|g' \
      -e 's|/buildkit/|/system.slice/|g' \
      "$cfile" > "$FAKE_CG" 2>/dev/null || true
    mount --bind "$FAKE_CG" "$cfile" 2>/dev/null || true
  fi
done

: "${NAPCAT_UID:=1000}"
: "${NAPCAT_GID:=1000}"
usermod -o -u "$NAPCAT_UID" napcat 2>/dev/null || true
groupmod -o -g "$NAPCAT_GID" napcat 2>/dev/null || true
usermod -g "$NAPCAT_GID" napcat 2>/dev/null || true

mkdir -p /app/.config/QQ /home/napcat/.config
ln -sfn /app/.config/QQ /home/napcat/.config/QQ
chown -R "${NAPCAT_UID}:${NAPCAT_GID}" /app/.config/QQ /home/napcat 2>/dev/null || true

# 禁止 core dump，避免 Electron/QQ 预留虚拟地址空间在崩溃时写满磁盘。
ulimit -c 0 2>/dev/null || true
echo 0 > /proc/self/coredump_filter 2>/dev/null || true

PASS_FILE="$(mktemp /tmp/qunyu-vnc-pass.XXXXXX)"
chmod 0600 "$PASS_FILE"
x11vnc -storepasswd "$VNC_PASS" "$PASS_FILE" >/dev/null 2>&1
VNC_PASS=""
chown "${NAPCAT_UID}:${NAPCAT_GID}" "$PASS_FILE" 2>/dev/null || true

XVFB_PID=""
WM_PID=""
VNC_PID=""
WS_PID=""
QQ_PID=""

cleanup() {
  local pid
  if [[ -n "$QQ_PID" ]] && kill -0 "$QQ_PID" 2>/dev/null; then
    kill -TERM "$QQ_PID" 2>/dev/null || true
    local waited=0
    while kill -0 "$QQ_PID" 2>/dev/null && ((waited < 15)); do
      sleep 1
      ((waited += 1))
    done
    if kill -0 "$QQ_PID" 2>/dev/null; then
      kill -KILL "$QQ_PID" 2>/dev/null || true
    fi
  fi
  for pid in "$WS_PID" "$VNC_PID" "$WM_PID" "$XVFB_PID"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  rm -f "$PASS_FILE"
}
trap cleanup EXIT INT TERM

gosu napcat Xvfb :1 -screen 0 1280x800x24 +extension GLX +render >/tmp/qq-gui-xvfb.log 2>&1 &
XVFB_PID=$!
sleep 1

gosu napcat env DISPLAY=:1 HOME=/home/napcat openbox >/tmp/qq-gui-openbox.log 2>&1 &
WM_PID=$!
sleep 1

gosu napcat x11vnc -display :1 -rfbauth "$PASS_FILE" -rfbport "$VNC_PORT" -forever -shared -bg -o /tmp/qq-gui-x11vnc.log >/dev/null 2>&1 || true
VNC_PID="$(pgrep -u "${NAPCAT_UID}" -n x11vnc 2>/dev/null || true)"

NOVNC_WEB="/usr/share/novnc"
if [[ ! -d "$NOVNC_WEB" ]]; then
  printf '未找到 noVNC 静态页面目录：%s\n' "$NOVNC_WEB" >&2
  exit 1
fi
gosu napcat websockify --web="$NOVNC_WEB" "$NOVNC_PORT" "127.0.0.1:${VNC_PORT}" >/tmp/qq-gui-novnc.log 2>&1 &
WS_PID=$!

QQ_ARGS=(--no-sandbox --disable-gpu)
if [[ -n "${NAPCAT_PROXY_ADDRESS:-}" && -n "${NAPCAT_PROXY_PORT:-}" ]]; then
  QQ_ARGS+=("--proxy-server=socks5://${NAPCAT_PROXY_ADDRESS}:${NAPCAT_PROXY_PORT}")
fi

printf '官方 LinuxQQ 图形授信窗口已启动（VNC :%s / noVNC :%s）。请在本地完成登录并正常退出或关闭脚本触发优雅落盘。\n' "$VNC_PORT" "$NOVNC_PORT"

gosu napcat env DISPLAY=:1 HOME=/home/napcat XDG_CONFIG_HOME=/home/napcat/.config ELECTRON_DISABLE_GPU=1 \
  /opt/QQ/qq "${QQ_ARGS[@]}" >/tmp/qq-gui-qq.log 2>&1 &
QQ_PID=$!

set +e
wait "$QQ_PID"
QQ_EXIT=$?
set -e
QQ_PID=""
exit "$QQ_EXIT"
