#!/usr/bin/env bash
set -Eeuo pipefail

# 方案 A：同环境、同 QQ 版本、同数据目录临时启动官方 LinuxQQ 图形界面完成密码 + 滑块 + 短信授信，
# 优雅退出落盘后自动交回 NapCat 复用缓存快速登录（QuickLogin）。
# 所有图形通道仅绑定回环地址 127.0.0.1，由维护者通过本地 SSH 隧道按需连接。

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
QQBOT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
MODE="${QQ_GUI_MODE:-auto}"
ACCOUNT="${QQ_GUI_ACCOUNT:-}"
VNC_PORT="${QQ_GUI_VNC_PORT:-5900}"
NOVNC_PORT="${QQ_GUI_NOVNC_PORT:-6080}"
ENV_FILE="${QQ_GUI_ENV_FILE:-$QQBOT_ROOT/.env.ubuntu}"
NAPCAT_ENV_FILE="${HOST_NAPCAT_ENV_FILE:-/etc/default/qunyu-napcat}"
SKIP_RESTART=0
DRY_RUN=0

fail() { printf '%s\n' "$*" >&2; exit 1; }

while (($# > 0)); do
  case "$1" in
    --mode) (($# >= 2)) || fail '用法：--mode <auto|host|docker>'; MODE="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"; shift 2 ;;
    --account) (($# >= 2)) || fail '用法：--account <QQ 号>'; ACCOUNT="$2"; shift 2 ;;
    --vnc-port) (($# >= 2)) || fail '用法：--vnc-port <1024-65535>'; VNC_PORT="$2"; shift 2 ;;
    --novnc-port) (($# >= 2)) || fail '用法：--novnc-port <1024-65535>'; NOVNC_PORT="$2"; shift 2 ;;
    --env-file) (($# >= 2)) || fail '用法：--env-file <环境文件路径>'; ENV_FILE="$2"; shift 2 ;;
    --napcat-env) (($# >= 2)) || fail '用法：--napcat-env <宿主机 NapCat 环境文件路径>'; NAPCAT_ENV_FILE="$2"; shift 2 ;;
    --skip-restart) SKIP_RESTART=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      cat <<'EOF'
用法：sudo bash ubuntu.sh qq-gui-auth [选项]

选项：
  --mode auto|host|docker   指定 NapCat 运行模式（默认读取 .env.ubuntu 的 UBUNTU_NAPCAT_MODE）
  --account <QQ号>          授信完成后自动写入重启快速登录账号（5-20 位数字，可选）
  --vnc-port <端口>         仅绑定 127.0.0.1 的 VNC 端口（默认 5900，范围 1024-65535）
  --novnc-port <端口>       仅绑定 127.0.0.1 的 noVNC 网页端口（默认 6080，范围 1024-65535）
  --env-file <路径>         指定 .env.ubuntu 路径（默认项目根目录 .env.ubuntu）
  --napcat-env <路径>       指定 host 模式环境文件（默认 /etc/default/qunyu-napcat）
  --skip-restart            授信退出后暂不自动重启 NapCat（方便手动检查文件或配置）
  --dry-run                 仅校验参数与环境并打印执行计划，不停止服务也不改动文件
EOF
      exit 0
      ;;
    *)
      fail "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
done

case "$MODE" in
  auto|host|docker) ;;
  *) fail "无效的 --mode：$MODE（仅支持 auto、host 或 docker）" ;;
esac

for p in "$VNC_PORT" "$NOVNC_PORT"; do
  [[ "$p" =~ ^[0-9]+$ && "$p" -ge 1024 && "$p" -le 65535 ]] || fail "端口无效（须为 1024-65535 整数）：$p"
done
[[ "$VNC_PORT" != "$NOVNC_PORT" ]] || fail "VNC 端口与 noVNC 端口不能相同：$VNC_PORT"

if [[ -n "$ACCOUNT" && ! "$ACCOUNT" =~ ^[0-9]{5,20}$ ]]; then
  fail "无效的 QQ 号（需为 5-20 位纯数字）：$ACCOUNT"
fi

read_kv() {
  local file="$1" key="$2" fallback="${3:-}"
  if [[ ! -f "$file" ]]; then
    printf '%s' "$fallback"
    return 0
  fi
  local val
  val="$(awk -F= -v k="$key" '
    $0 ~ ("^[[:space:]]*" k "[[:space:]]*=") {
      v = substr($0, index($0, "=") + 1)
      sub(/[[:space:]]*#.*/, "", v)
      gsub(/^[[:space:]"\x27]+|[[:space:]"\x27]+$/, "", v)
      out = v
    }
    END { print out }
  ' "$file" 2>/dev/null || true)"
  if [[ -n "$val" ]]; then
    printf '%s' "$val"
  else
    printf '%s' "$fallback"
  fi
}

upsert_kv() {
  local file="$1" key="$2" raw_value="$3"
  [[ -f "$file" ]] || return 0
  if grep -qE "^[[:space:]]*${key}=" "$file"; then
    awk -v k="$key" -v v="$raw_value" '
      BEGIN { done = 0 }
      $0 ~ ("^[[:space:]]*" k "=") && !done { print k "=" v; done = 1; next }
      { print }
    ' "$file" > "${file}.tmp" && mv -f "${file}.tmp" "$file"
  else
    printf '%s=%s\n' "$key" "$raw_value" >> "$file"
  fi
}

generate_vnc_password() {
  local pass=""
  if command -v openssl >/dev/null 2>&1; then
    pass="$(openssl rand -base64 18 2>/dev/null | tr -dc 'A-Za-z0-9' | head -c 12 || true)"
  fi
  if ((${#pass} < 12)); then
    pass="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c 12 || true)"
  fi
  ((${#pass} >= 8)) || fail '无法生成随机 VNC 一次性密码，请检查系统随机源或安装 openssl'
  printf '%s' "$pass"
}

RESOLVED_MODE="$MODE"
if [[ "$RESOLVED_MODE" == 'auto' ]]; then
  ENV_NAPCAT_MODE="$(printf '%s' "$(read_kv "$ENV_FILE" 'UBUNTU_NAPCAT_MODE' 'docker')" | tr '[:upper:]' '[:lower:]')"
  case "$ENV_NAPCAT_MODE" in
    remote)
      fail '当前 UBUNTU_NAPCAT_MODE=remote（远程家宽 NapCat 模式）。请直接在运行 QQ/NapCat 的家用电脑图形桌面打开官方 QQ 完成密码与短信验证，无需在服务器启动图形会话。'
      ;;
    host) RESOLVED_MODE='host' ;;
    *) RESOLVED_MODE='docker' ;;
  esac
fi

print_tunnel_guide() {
  local vnc_port="$1" novnc_port="$2" vnc_pass="$3" mode_label="$4"
  cat <<EOF

======================================================================
官方 LinuxQQ 临时图形授信已就绪（模式：${mode_label}）
======================================================================
1. 在你自己的电脑新开终端建立加密 SSH 隧道（不会暴露到公网）：
   ssh -N -L ${novnc_port}:127.0.0.1:${novnc_port} -L ${vnc_port}:127.0.0.1:${vnc_port} <服务器SSH用户名>@<你的服务器域名或地址>

2. 打开本地浏览器访问 noVNC（或在客户端连接 VNC 127.0.0.1:${vnc_port}）：
   http://127.0.0.1:${novnc_port}/vnc.html?autoconnect=1&resize=scale

3. 本次一次性 VNC 密码（退出即失效）：
   ${vnc_pass}

4. 在官方 LinuxQQ 窗口内的操作要点：
   - 使用「账号密码」登录，按弹窗完成滑块及「短信设备锁验证码」验证；
   - 勾选「自动登录 / 记住登录状态」（如有选项）；
   - 登录进入主界面、看到群与好友列表加载完成后保持约 5 秒，然后尽量在界面内点退出/关闭，或回到本终端按回车触发优雅关闭；
   - 严禁强杀进程，等待脚本自动还原 NapCat 并重启后，即可在控制台「QQ 连接」点击「快速登录」。
======================================================================
EOF
}

run_host_mode() {
  local data_dir desktop_home install_dir service_name napcat_user proxy_addr proxy_port
  data_dir="$(read_kv "$NAPCAT_ENV_FILE" 'QUNYU_DATA_DIR' "$(read_kv "$ENV_FILE" 'UBUNTU_DATA_DIR' "$QQBOT_ROOT/data")")"
  desktop_home="$(read_kv "$NAPCAT_ENV_FILE" 'QUNYU_QQ_DESKTOP_HOME' '/var/lib/qq-desktop')"
  install_dir="$(read_kv "$NAPCAT_ENV_FILE" 'QUNYU_NAPCAT_INSTALL_DIR' '/opt/qunyu-napcat')"
  proxy_addr="$(read_kv "$NAPCAT_ENV_FILE" 'NAPCAT_PROXY_ADDRESS' '')"
  proxy_port="$(read_kv "$NAPCAT_ENV_FILE" 'NAPCAT_PROXY_PORT' '')"
  service_name="qunyu-napcat.service"
  napcat_user="$(systemctl show -p User --value "$service_name" 2>/dev/null || true)"
  [[ -n "$napcat_user" ]] || napcat_user="${HOST_NAPCAT_USER:-${SUDO_USER:-$(id -un)}}"

  if ((DRY_RUN == 1)); then
    cat <<EOF
[dry-run] 模式：host（宿主机原生 LinuxQQ + NapCat Shell）
[dry-run] 数据目录：${data_dir}/napcat/qq
[dry-run] 桌面资料目录软链：${desktop_home}/.config/QQ -> ${data_dir}/napcat/qq
[dry-run] 运行用户：${napcat_user}
[dry-run] 代理设置：${proxy_addr:+socks5://${proxy_addr}:${proxy_port}}${proxy_addr:-直连}
[dry-run] 执行步骤：
  1. systemctl stop ${service_name} 并等待 /opt/QQ/qq 退出（严格互斥）
  2. 确保安装 xvfb openbox x11vnc novnc websockify fonts-wqy-zenhei
  3. 临时备份 /opt/QQ/resources/app/package.json 并切换 main 为 ./app_launcher/index.js
  4. 仅在 127.0.0.1:${VNC_PORT} / 127.0.0.1:${NOVNC_PORT} 启动 Xvfb + openbox + x11vnc(-rfbauth) + websockify 与 /opt/QQ/qq
  5. 退出清理：SIGTERM 优雅等待 /opt/QQ/qq 落盘（最多 15s）-> 清理临时密码 -> 恢复 package.json 为 ./loadNapCat.js -> ${ACCOUNT:+更新 ${NAPCAT_ENV_FILE} ACCOUNT=${ACCOUNT} -> }$([[ "$SKIP_RESTART" -eq 1 ]] && printf '跳过自动重启' || printf "systemctl start %s" "$service_name")
EOF
    return 0
  fi

  [[ "$(uname -s)" == Linux ]] || fail 'host 模式仅支持 Linux / Ubuntu 宿主机'
  [[ "$EUID" -eq 0 ]] || fail 'host 模式需要修改 /opt/QQ 入口并启停 systemd 服务，请使用 sudo bash ubuntu.sh qq-gui-auth'
  [[ -x /opt/QQ/qq && -f /opt/QQ/resources/app/package.json ]] || fail '未检测到宿主机 /opt/QQ/qq，请先安装宿主机 NapCat（scripts/install-host-napcat.sh）'
  [[ "$napcat_user" != 'root' ]] || fail '安全拒绝：不能以 root 用户启动官方 QQ，请指定普通运行用户'
  id "$napcat_user" >/dev/null 2>&1 || fail "宿主机不存在运行用户：$napcat_user"

  local missing_pkgs=() pkg
  for pkg in xvfb openbox x11vnc novnc websockify; do
    command -v "${pkg/novnc/websockify}" >/dev/null 2>&1 || missing_pkgs+=("$pkg")
  done
  if ! command -v Xvfb >/dev/null 2>&1; then missing_pkgs+=(xvfb); fi
  if ! command -v x11vnc >/dev/null 2>&1; then missing_pkgs+=(x11vnc); fi
  if ! command -v openbox >/dev/null 2>&1; then missing_pkgs+=(openbox); fi
  if ! command -v websockify >/dev/null 2>&1; then missing_pkgs+=(websockify); fi
  if [[ ! -d /usr/share/novnc ]]; then missing_pkgs+=(novnc); fi
  if ! dpkg -s fonts-wqy-zenhei >/dev/null 2>&1; then missing_pkgs+=(fonts-wqy-zenhei); fi
  if ((${#missing_pkgs[@]} > 0)); then
    printf '正在安装临时图形授信依赖：%s…\n' "${missing_pkgs[*]}"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xvfb openbox x11vnc novnc websockify fonts-wqy-zenhei >/dev/null
  fi

  printf '正在停止 %s 以确保互斥访问 QQ 数据目录…\n' "$service_name"
  systemctl stop "$service_name" 2>/dev/null || true
  local stop_wait=0
  while pgrep -u "$napcat_user" -f '/opt/QQ/qq' >/dev/null 2>&1 && ((stop_wait < 20)); do
    sleep 1
    ((stop_wait += 1))
  done
  if pgrep -u "$napcat_user" -f '/opt/QQ/qq' >/dev/null 2>&1; then
    fail '检测到仍有 /opt/QQ/qq 进程未退出，为保护数据目录请先手动确认停止后再重试'
  fi

  mkdir -p "$data_dir/napcat/qq" "$desktop_home/.config"
  ln -sfn "$data_dir/napcat/qq" "$desktop_home/.config/QQ"
  chown -R "$napcat_user:$(id -gn "$napcat_user")" "$data_dir/napcat/qq" "$desktop_home"

  local pkg_json="/opt/QQ/resources/app/package.json"
  local pkg_backup pass_file display_num
  pkg_backup="$(mktemp /tmp/qunyu-qq-pkg.XXXXXX)"
  cp -f "$pkg_json" "$pkg_backup"
  pass_file="$(mktemp /tmp/qunyu-vnc-pass.XXXXXX)"
  chmod 0600 "$pass_file"
  display_num=":97"

  local XVFB_PID="" WM_PID="" VNC_PID="" WS_PID="" QQ_PID="" HOST_CLEANED=0
  cleanup_host() {
    if ((HOST_CLEANED == 1)); then return 0; fi
    HOST_CLEANED=1
    set +e
    local pid qq_real_pid
    qq_real_pid="$(pgrep -u "$napcat_user" -f '^/opt/QQ/qq --no-sandbox --disable-gpu' | head -n1 || true)"
    if [[ -n "$qq_real_pid" ]] || ([[ -n "$QQ_PID" ]] && kill -0 "$QQ_PID" 2>/dev/null); then
      printf '\n正在向官方 LinuxQQ 发送优雅退出信号并等待凭据落盘…\n'
      if [[ -n "$qq_real_pid" ]]; then
        kill -TERM "$qq_real_pid" 2>/dev/null || true
      elif [[ -n "$QQ_PID" ]]; then
        kill -TERM "$QQ_PID" 2>/dev/null || true
      fi
      local waited=0
      while ((waited < 20)); do
        if [[ -n "$qq_real_pid" ]] && kill -0 "$qq_real_pid" 2>/dev/null; then
          sleep 1
          ((waited += 1))
        elif [[ -z "$qq_real_pid" && -n "$QQ_PID" ]] && kill -0 "$QQ_PID" 2>/dev/null; then
          sleep 1
          ((waited += 1))
        else
          break
        fi
      done
      if [[ -n "$qq_real_pid" ]] && kill -0 "$qq_real_pid" 2>/dev/null; then
        kill -KILL "$qq_real_pid" 2>/dev/null || true
      fi
      if [[ -n "$QQ_PID" ]] && kill -0 "$QQ_PID" 2>/dev/null; then
        kill -KILL "$QQ_PID" 2>/dev/null || true
      fi
    fi
    pkill -u "$napcat_user" -f '^/opt/QQ/qq' 2>/dev/null || true
    pkill -u "$napcat_user" -f "websockify --web=/usr/share/novnc 127\\.0\\.0\\.1:${NOVNC_PORT}" 2>/dev/null || true
    pkill -u "$napcat_user" -f "x11vnc -display ${display_num}" 2>/dev/null || true
    pkill -u "$napcat_user" -f "DISPLAY=${display_num} .*openbox" 2>/dev/null || true
    pkill -u "$napcat_user" -f "^Xvfb ${display_num}" 2>/dev/null || true
    for pid in "$WS_PID" "$VNC_PID" "$WM_PID" "$XVFB_PID"; do
      if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
      fi
    done
    rm -f "$pass_file"
    if [[ -f "$pkg_backup" ]]; then
      cp -f "$pkg_backup" "$pkg_json"
      rm -f "$pkg_backup"
    fi
    if [[ -f "$install_dir/napcat/napcat.mjs" ]]; then
      python3 -c '
import json
p = "/opt/QQ/resources/app/package.json"
d = json.load(open(p, "r", encoding="utf-8"))
if d.get("main") != "./loadNapCat.js":
    d["main"] = "./loadNapCat.js"
    json.dump(d, open(p, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
' 2>/dev/null || true
    fi
    if [[ -n "$ACCOUNT" && -f "$NAPCAT_ENV_FILE" ]]; then
      upsert_kv "$NAPCAT_ENV_FILE" 'ACCOUNT' "$ACCOUNT"
    fi
    if ((SKIP_RESTART == 0)); then
      printf '正在恢复并启动 %s…\n' "$service_name"
      systemctl start "$service_name" || true
    else
      printf '已跳过自动重启（--skip-restart）。确认就绪后请手动执行：sudo systemctl start %s\n' "$service_name"
    fi
  }
  trap cleanup_host EXIT INT TERM HUP

  local vnc_pass
  vnc_pass="$(generate_vnc_password)"
  x11vnc -storepasswd "$vnc_pass" "$pass_file" >/dev/null 2>&1
  chown "$napcat_user:$(id -gn "$napcat_user")" "$pass_file"

  python3 -c '
import json
p = "/opt/QQ/resources/app/package.json"
d = json.load(open(p, "r", encoding="utf-8"))
d["main"] = "./app_launcher/index.js"
json.dump(d, open(p, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
'

  su -s /bin/bash "$napcat_user" -c "Xvfb $display_num -screen 0 1280x800x24 +extension GLX +render >/tmp/qunyu-gui-xvfb.log 2>&1" &
  XVFB_PID=$!
  sleep 1

  su -s /bin/bash "$napcat_user" -c "DISPLAY=$display_num HOME='$desktop_home' openbox >/tmp/qunyu-gui-openbox.log 2>&1" &
  WM_PID=$!
  sleep 1

  su -s /bin/bash "$napcat_user" -c "x11vnc -display $display_num -listen 127.0.0.1 -rfbauth '$pass_file' -rfbport $VNC_PORT -forever -shared -bg -o /tmp/qunyu-gui-x11vnc.log >/dev/null 2>&1"
  VNC_PID="$(pgrep -u "$napcat_user" -n x11vnc 2>/dev/null || true)"

  su -s /bin/bash "$napcat_user" -c "websockify --web=/usr/share/novnc 127.0.0.1:$NOVNC_PORT 127.0.0.1:$VNC_PORT >/tmp/qunyu-gui-novnc.log 2>&1" &
  WS_PID=$!

  local qq_cmd="/opt/QQ/qq --no-sandbox --disable-gpu"
  if [[ -n "$proxy_addr" && -n "$proxy_port" ]]; then
    qq_cmd="$qq_cmd --proxy-server=socks5://${proxy_addr}:${proxy_port}"
  fi
  su -s /bin/bash "$napcat_user" -c "cd /opt/QQ && DISPLAY=$display_num HOME='$desktop_home' XDG_CONFIG_HOME='$desktop_home/.config' ELECTRON_DISABLE_GPU=1 $qq_cmd >/tmp/qunyu-gui-qq.log 2>&1" &
  QQ_PID=$!

  print_tunnel_guide "$VNC_PORT" "$NOVNC_PORT" "$vnc_pass" "宿主机原生 host"
  vnc_pass=""

  printf '完成官方客户端登录并保持约 5 秒后：在 QQ 窗口点击退出，或在此终端按 Enter 键，都会自动交回并重启 NapCat（请勿直接强关 SSH 窗口）：\n'
  sleep 2
  while pgrep -u "$napcat_user" -f '^/opt/QQ/qq --no-sandbox --disable-gpu' >/dev/null 2>&1; do
    if [[ -r /dev/tty ]]; then
      if read -r -t 1 _ </dev/tty; then
        break
      fi
    elif ! read -r -t 1 _; then
      sleep 1
    else
      break
    fi
  done
}

run_docker_mode() {
  local compose_files=(-f "$QQBOT_ROOT/compose.ubuntu.yaml" -f "$QQBOT_ROOT/compose.qq-gui-auth.yaml")
  if ((DRY_RUN == 1)); then
    cat <<EOF
[dry-run] 模式：docker（同镜像版本官方 LinuxQQ 容器）
[dry-run] 环境文件：${ENV_FILE}
[dry-run] Compose 配置：compose.ubuntu.yaml + compose.qq-gui-auth.yaml（profile: qq-gui-auth）
[dry-run] 端口绑定：127.0.0.1:${VNC_PORT}:5900 与 127.0.0.1:${NOVNC_PORT}:6080
[dry-run] 执行步骤：
  1. docker compose --env-file "${ENV_FILE}" -f compose.ubuntu.yaml stop napcat
  2. 构建并启动 qq-gui-auth（一次性 VNC_PASSWORD，不写入 .env.ubuntu）
  3. 退出清理：docker compose stop -t 20 qq-gui-auth && docker compose rm -f qq-gui-auth -> ${ACCOUNT:+更新 ${ENV_FILE} UBUNTU_NAPCAT_ACCOUNT=${ACCOUNT} -> }$([[ "$SKIP_RESTART" -eq 1 ]] && printf '跳过自动重启 napcat' || printf 'up -d --no-build napcat')
EOF
    return 0
  fi

  command -v docker >/dev/null 2>&1 || fail '未安装 Docker Engine'
  docker info >/dev/null 2>&1 || fail 'Docker 不可用，请检查权限或执行 sudo bash ubuntu.sh qq-gui-auth'
  docker compose version >/dev/null 2>&1 || fail '缺少 Docker Compose 插件'
  [[ -f "$ENV_FILE" ]] || fail "未找到环境文件：$ENV_FILE（请先执行 bash ubuntu.sh deploy 生成 .env.ubuntu）"

  local vnc_pass
  vnc_pass="$(generate_vnc_password)"

  dcomp() {
    VNC_PASSWORD="$vnc_pass" QQ_GUI_VNC_PORT="$VNC_PORT" QQ_GUI_NOVNC_PORT="$NOVNC_PORT" \
      docker compose --env-file "$ENV_FILE" "${compose_files[@]}" "$@"
  }

  local DOCKER_CLEANED=0
  cleanup_docker() {
    if ((DOCKER_CLEANED == 1)); then return 0; fi
    DOCKER_CLEANED=1
    set +e
    printf '\n正在优雅关闭官方 LinuxQQ 图形授信容器（最长等待 20s 落盘）…\n'
    VNC_PASSWORD="cleanup-placeholder" QQ_GUI_VNC_PORT="$VNC_PORT" QQ_GUI_NOVNC_PORT="$NOVNC_PORT" \
      docker compose --env-file "$ENV_FILE" "${compose_files[@]}" --profile qq-gui-auth stop -t 20 qq-gui-auth >/dev/null 2>&1 || true
    VNC_PASSWORD="cleanup-placeholder" QQ_GUI_VNC_PORT="$VNC_PORT" QQ_GUI_NOVNC_PORT="$NOVNC_PORT" \
      docker compose --env-file "$ENV_FILE" "${compose_files[@]}" --profile qq-gui-auth rm -f qq-gui-auth >/dev/null 2>&1 || true
    if [[ -n "$ACCOUNT" ]]; then
      upsert_kv "$ENV_FILE" 'UBUNTU_NAPCAT_ACCOUNT' "$ACCOUNT"
    fi
    if ((SKIP_RESTART == 0)); then
      printf '正在恢复启动 NapCat 容器…\n'
      docker compose --env-file "$ENV_FILE" -f "$QQBOT_ROOT/compose.ubuntu.yaml" up -d --no-build napcat || true
    else
      printf '已跳过自动重启 NapCat（--skip-restart）。确认就绪后请手动启动 napcat 容器。\n'
    fi
  }
  trap cleanup_docker EXIT INT TERM HUP

  printf '正在停止当前 NapCat 容器以确保互斥访问 data/napcat/qq…\n'
  docker compose --env-file "$ENV_FILE" -f "$QQBOT_ROOT/compose.ubuntu.yaml" stop napcat

  printf '正在构建并启动官方 LinuxQQ 临时图形授信容器…\n'
  dcomp --profile qq-gui-auth build qq-gui-auth
  dcomp --profile qq-gui-auth up -d --no-build qq-gui-auth

  print_tunnel_guide "$VNC_PORT" "$NOVNC_PORT" "$vnc_pass" "Docker 容器"
  vnc_pass=""

  printf '完成官方客户端登录并保持约 5 秒后：关闭容器内 QQ 窗口，或在此终端按 Enter 键，都会自动停容器并重启 NapCat：\n'
  sleep 2
  while [[ -n "$(VNC_PASSWORD="watch" QQ_GUI_VNC_PORT="$VNC_PORT" QQ_GUI_NOVNC_PORT="$NOVNC_PORT" docker compose --env-file "$ENV_FILE" "${compose_files[@]}" --profile qq-gui-auth ps -q --status running qq-gui-auth 2>/dev/null || true)" ]]; do
    if [[ -r /dev/tty ]]; then
      if read -r -t 1 _ </dev/tty; then
        break
      fi
    elif ! read -r -t 1 _; then
      sleep 1
    else
      break
    fi
  done
}

if [[ "$RESOLVED_MODE" == 'host' ]]; then
  run_host_mode
else
  run_docker_mode
fi
