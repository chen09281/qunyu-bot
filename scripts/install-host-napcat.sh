#!/usr/bin/env bash
set -Eeuo pipefail

# 在 Ubuntu 24.04 宿主机以原生 systemd 服务运行 LinuxQQ + NapCat Shell（脱离 Docker overlayfs）。
# 仅监听 Docker 网桥网关（默认 172.18.0.1），复用现有 data/napcat 与 data/media 目录。

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
QQBOT_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
INSTALL_DIR="${HOST_NAPCAT_INSTALL_DIR:-/opt/qunyu-napcat}"
DATA_DIR="${HOST_NAPCAT_DATA_DIR:-$QQBOT_ROOT/data}"
NAPCAT_USER="${HOST_NAPCAT_USER:-${SUDO_USER:-$(id -un)}}"
NAPCAT_GROUP="${HOST_NAPCAT_GROUP:-}"
GATEWAY_IP="${HOST_NAPCAT_GATEWAY:-172.18.0.1}"
ENV_FILE="${HOST_NAPCAT_ENV_FILE:-/etc/default/qunyu-napcat}"
SERVICE_FILE="${HOST_NAPCAT_SERVICE_FILE:-/etc/systemd/system/qunyu-napcat.service}"
DESKTOP_HOME="${HOST_NAPCAT_DESKTOP_HOME:-/var/lib/qq-desktop}"
DISABLE_MULTI_PROCESS="${HOST_NAPCAT_DISABLE_MULTI_PROCESS:-1}"
SET_HOSTNAME="${HOST_NAPCAT_SET_HOSTNAME:-}"
QQ_DEB_URL="${HOST_NAPCAT_QQ_DEB_URL:-}"
NAPCAT_ZIP_URL="${HOST_NAPCAT_ZIP_URL:-https://github.com/NapNeko/NapCatQQ/releases/latest/download/NapCat.Shell.zip}"
DOCKER_IMAGE="${HOST_NAPCAT_DOCKER_IMAGE:-}"
FORCE_EXTRACT=0
DRY_RUN=0
UNINSTALL=0
EXPLICIT_DESKTOP_HOME=0
EXPLICIT_MULTI_PROCESS=0

fail() { printf '%s\n' "$*" >&2; exit 1; }

while (($# > 0)); do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --refresh) FORCE_EXTRACT=1; shift ;;
    --user) (($# >= 2)) || fail '用法：--user <非 root 用户名>'; NAPCAT_USER="$2"; shift 2 ;;
    --group) (($# >= 2)) || fail '用法：--group <运行组名或 GID>'; NAPCAT_GROUP="$2"; shift 2 ;;
    --data-dir) (($# >= 2)) || fail '用法：--data-dir <数据目录>'; DATA_DIR="$2"; shift 2 ;;
    --install-dir) (($# >= 2)) || fail '用法：--install-dir <安装目录>'; INSTALL_DIR="$2"; shift 2 ;;
    --desktop-home) (($# >= 2)) || fail '用法：--desktop-home <QQ 桌面资料目录>'; DESKTOP_HOME="$2"; EXPLICIT_DESKTOP_HOME=1; shift 2 ;;
    --single-process) DISABLE_MULTI_PROCESS=1; EXPLICIT_MULTI_PROCESS=1; shift ;;
    --multi-process) DISABLE_MULTI_PROCESS=0; EXPLICIT_MULTI_PROCESS=1; shift ;;
    --set-hostname) (($# >= 2)) || fail '用法：--set-hostname <宿主机主机名>'; SET_HOSTNAME="$2"; shift 2 ;;
    --gateway) (($# >= 2)) || fail '用法：--gateway <IPv4 地址>'; GATEWAY_IP="$2"; shift 2 ;;
    --qq-deb-url) (($# >= 2)) || fail '用法：--qq-deb-url <LinuxQQ .deb URL>'; QQ_DEB_URL="$2"; shift 2 ;;
    --napcat-zip-url) (($# >= 2)) || fail '用法：--napcat-zip-url <NapCat.Shell.zip URL>'; NAPCAT_ZIP_URL="$2"; shift 2 ;;
    --docker-image) (($# >= 2)) || fail '用法：--docker-image <NapCat Docker 镜像>'; DOCKER_IMAGE="$2"; shift 2 ;;
    --env-file) (($# >= 2)) || fail '用法：--env-file <环境文件路径>'; ENV_FILE="$2"; shift 2 ;;
    --service-file) (($# >= 2)) || fail '用法：--service-file <systemd 单元路径>'; SERVICE_FILE="$2"; shift 2 ;;
    *)
      fail '用法：sudo bash scripts/install-host-napcat.sh [--dry-run] [--uninstall] [--refresh] [--user <用户名>] [--group <组>] [--data-dir <目录>] [--desktop-home <目录>] [--single-process|--multi-process] [--set-hostname <主机名>] [--gateway <IPv4>] [--docker-image <镜像>]'
      ;;
  esac
done

[[ "$NAPCAT_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || fail "无效的运行用户名：$NAPCAT_USER"
[[ "$NAPCAT_USER" != 'root' ]] || fail '安全限制：宿主机 NapCat 不允许以 root 用户运行，请通过 --user 指定普通用户'
if [[ -z "$NAPCAT_GROUP" ]]; then
  if ((DRY_RUN == 0)) && [[ -d "$DATA_DIR/napcat" ]] && command -v stat >/dev/null 2>&1; then
    NAPCAT_GROUP="$(stat -c '%g' "$DATA_DIR/napcat" 2>/dev/null || id -gn "$NAPCAT_USER" 2>/dev/null || printf '%s' "$NAPCAT_USER")"
  else
    NAPCAT_GROUP="$NAPCAT_USER"
  fi
fi
[[ "$NAPCAT_GROUP" =~ ^([0-9]+|[a-z_][a-z0-9_-]{0,31})$ ]] || fail "无效的运行用户组：$NAPCAT_GROUP"
[[ "$GATEWAY_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || fail "无效的 Docker 网桥网关 IP：$GATEWAY_IP"
[[ "$DISABLE_MULTI_PROCESS" == '0' || "$DISABLE_MULTI_PROCESS" == '1' ]] || fail "无效的单进程开关：$DISABLE_MULTI_PROCESS（需为 0 或 1）"
DESKTOP_HOME="${DESKTOP_HOME%/}"
[[ "$DESKTOP_HOME" == /* && "$DESKTOP_HOME" != *..* ]] || fail "无效的 QQ 桌面资料目录（必须为绝对路径）：$DESKTOP_HOME"
case "$DESKTOP_HOME" in
  ''|/home|/var|/var/lib|/etc|/opt|/usr|/tmp|/root|/bin|/sbin)
    fail "安全限制：QQ 桌面资料目录不能直接使用系统顶层目录：$DESKTOP_HOME"
    ;;
esac
if [[ -n "$SET_HOSTNAME" ]]; then
  [[ "$SET_HOSTNAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$ ]] || fail "无效的主机名：$SET_HOSTNAME"
fi

render_env_file() {
  cat <<EOF
# 群屿宿主机原生 NapCat 运行配置（由 scripts/install-host-napcat.sh 生成）
# 修改后执行：sudo systemctl restart qunyu-napcat
ACCOUNT=
NAPCAT_O3_HOOK_MODE=0
NAPCAT_BYPASS_MODE=full
NAPCAT_DISABLE_BYPASS=0
NAPCAT_DISABLE_MULTI_PROCESS=$DISABLE_MULTI_PROCESS
NAPCAT_ENABLE_VERBOSE_LOG=0
NAPCAT_PURGE_O3_CACHE=0
# 可选：NapCat 原生 SOCKS5 代理（住宅出口 IP，留空直连）
NAPCAT_PROXY_ADDRESS=
NAPCAT_PROXY_PORT=
NAPCAT_PROXY_CLOSE=
# 可选：高风险快速密码回退（仅填写 MD5，默认留空不启用）
NAPCAT_QUICK_ACCOUNT=
NAPCAT_QUICK_PASSWORD_MD5=
# 目录映射（桌面资料目录脱离 data/napcat 路径，QQ 会话仍持久化在 data/napcat/qq）
QUNYU_DATA_DIR="$DATA_DIR"
QUNYU_NAPCAT_INSTALL_DIR="$INSTALL_DIR"
QUNYU_QQ_DESKTOP_HOME="$DESKTOP_HOME"
EOF
}

render_launcher_script() {
  cat <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail

DATA_DIR="${QUNYU_DATA_DIR:?缺少 QUNYU_DATA_DIR}"
INSTALL_DIR="${QUNYU_NAPCAT_INSTALL_DIR:-/opt/qunyu-napcat}"
HOST_HOME="${QUNYU_QQ_DESKTOP_HOME:-/var/lib/qq-desktop}"
mkdir -p "$DATA_DIR/napcat/qq" "$DATA_DIR/napcat/config" "$DATA_DIR/napcat/plugins"
if [[ "${NAPCAT_PURGE_O3_CACHE:-0}" == "1" ]]; then
  rm -f "$DATA_DIR/napcat/qq/global/nt_data/mmkv/nt_mmkv_o3" "$DATA_DIR/napcat/qq/global/nt_data/mmkv/nt_mmkv_o3.crc" 2>/dev/null || true
fi
if [[ -f "$INSTALL_DIR/napcat/napcat.mjs" ]]; then
  if ! grep -q 'QUNYU_CLEAN_EXIT_ON_RESTART' "$INSTALL_DIR/napcat/napcat.mjs"; then
    sed -i 's/async function Lke(t, e) {/async function Lke(t, e) { \/* QUNYU_CLEAN_EXIT_ON_RESTART *\/ tj = !0; setTimeout(() => { try { Li?.kill("SIGKILL"); } catch {} process.exit(0); }, 300); return;/' "$INSTALL_DIR/napcat/napcat.mjs" || true
  fi
  if ! grep -q 'QUNYU_MSF_CONNECTED_BEFORE_LISTENER' "$INSTALL_DIR/napcat/napcat.mjs"; then
    sed -i 's@t\.addKernelLoginListener(Xu(c, e)), t\.connect(), await a;@(() => { /* QUNYU_MSF_CONNECTED_BEFORE_LISTENER */ let qn = !1; const q0 = c.onLoginConnected; c.onLoginConnected = () => { qn = !0; q0(); }; let qTicks = 0; const qt = setInterval(() => { if (qn || o.loginFlowInitialized || o.isLogined) { clearInterval(qt); return; } if (t.getMsfStatus() === 1) { if (++qTicks >= 2) { clearInterval(qt); e.logWarn("[Core] [Login] 检测到 MSF 在监听注册前已就绪，主动触发登录流程"); c.onLoginConnected(); } } else { qTicks = 0; } }, 400); qt.unref?.(); t.addKernelLoginListener(Xu(c, e)); t.connect(); })(), await a;@' "$INSTALL_DIR/napcat/napcat.mjs" || true
  fi
  if ! grep -q 'QUNYU_SINGLE_PROCESS_RESTART' "$INSTALL_DIR/napcat/napcat.mjs"; then
    sed -i 's@if (Ef\.isMultiProcessDisabled) {@if (Ef.isMultiProcessDisabled) { /* QUNYU_SINGLE_PROCESS_RESTART */ de.setRestartProcessCall(async () => (setTimeout(() => process.exit(0), 300), { result: !0, message: "进程重启请求已发送" }));@' "$INSTALL_DIR/napcat/napcat.mjs" || true
  fi
fi

if [[ -d "$INSTALL_DIR/napcat" ]]; then
  if [[ -d "$INSTALL_DIR/napcat/config" && ! -L "$INSTALL_DIR/napcat/config" ]]; then rm -rf "$INSTALL_DIR/napcat/config"; fi
  if [[ -d "$INSTALL_DIR/napcat/plugins" && ! -L "$INSTALL_DIR/napcat/plugins" ]]; then rm -rf "$INSTALL_DIR/napcat/plugins"; fi
  ln -sfn "$DATA_DIR/napcat/config" "$INSTALL_DIR/napcat/config"
  ln -sfn "$DATA_DIR/napcat/plugins" "$INSTALL_DIR/napcat/plugins"
fi

if [[ "${1:-}" == "--patch-only" ]]; then
  exit 0
fi

mkdir -p "$HOST_HOME/.config"
if [[ -L "$HOST_HOME/.config/QQ" || ! -e "$HOST_HOME/.config/QQ" ]]; then
  ln -sfn "$DATA_DIR/napcat/qq" "$HOST_HOME/.config/QQ"
fi

export HOME="$HOST_HOME"
export XDG_CONFIG_HOME="$HOST_HOME/.config"
export ELECTRON_DISABLE_GPU=1

ARGS=(--no-sandbox)
if [[ -n "${ACCOUNT:-}" ]]; then
  ARGS+=(-q "$ACCOUNT")
fi

_INSTALL_DIR="$INSTALL_DIR"
# 清理仅用于启动编排与空值的环境变量，避免冗余配置进入 QQ 进程环境
unset QUNYU_DATA_DIR QUNYU_NAPCAT_INSTALL_DIR QUNYU_QQ_DESKTOP_HOME \
  NAPCAT_O3_HOOK_MODE NAPCAT_BYPASS_MODE NAPCAT_PURGE_O3_CACHE
for _empty_var in ACCOUNT NAPCAT_PROXY_ADDRESS NAPCAT_PROXY_PORT NAPCAT_PROXY_CLOSE NAPCAT_QUICK_ACCOUNT NAPCAT_QUICK_PASSWORD_MD5; do
  if [[ -z "${!_empty_var:-}" ]]; then
    unset "$_empty_var"
  fi
done
unset _empty_var

if [[ -x "$_INSTALL_DIR/napcat/napcat.sh" ]]; then
  cd /opt/QQ 2>/dev/null || cd "$_INSTALL_DIR/napcat"
  exec xvfb-run -a -s "-screen 0 1280x800x24" bash "$_INSTALL_DIR/napcat/napcat.sh" "${ARGS[@]}"
fi
if [[ -f "$_INSTALL_DIR/napcat/napcat.mjs" && -x /opt/QQ/qq ]]; then
  export NAPCAT_LOAD_PATH="$_INSTALL_DIR/napcat/napcat.mjs"
  export NAPCAT_MAIN_PATH="$_INSTALL_DIR/napcat/napcat.mjs"
  cd /opt/QQ
  exec xvfb-run -a -s "-screen 0 1280x800x24" /opt/QQ/qq "${ARGS[@]}"
fi
printf '未找到 NapCat Shell 启动脚本或 /opt/QQ/qq，请检查安装目录：%s\n' "$_INSTALL_DIR" >&2
exit 1
EOF
}

render_systemd_unit() {
  cat <<EOF
[Unit]
Description=Qunyu Host-Native NapCat (LinuxQQ + NapCat Shell without Docker)
After=network-online.target docker.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$NAPCAT_USER
Group=$NAPCAT_GROUP
WorkingDirectory=/opt/QQ
EnvironmentFile=-$ENV_FILE
ExecStart=$INSTALL_DIR/run-napcat.sh
Restart=always
RestartSec=5
TimeoutStopSec=20
MemoryMax=1200M
TasksMax=256
LimitCORE=0
NoNewPrivileges=true
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
}

if ((UNINSTALL == 1)); then
  if ((DRY_RUN == 1)); then
    printf '[dry-run] 将停止并禁用 qunyu-napcat.service，移除 %s（保留 %s 数据目录）\n' "$SERVICE_FILE" "$DATA_DIR"
    exit 0
  fi
  [[ "$EUID" -eq 0 ]] || fail '卸载宿主机服务需要 root 权限，请使用 sudo 执行'
  systemctl disable --now qunyu-napcat.service 2>/dev/null || true
  rm -f "$SERVICE_FILE"
  systemctl daemon-reload
  printf '已卸载 qunyu-napcat.service（数据目录 %s 与环境配置 %s 已保留）。\n' "$DATA_DIR" "$ENV_FILE"
  exit 0
fi

if ((DRY_RUN == 1)); then
  printf '=== DRY-RUN: %s ===\n' "$ENV_FILE"
  render_env_file
  printf '\n=== DRY-RUN: %s/run-napcat.sh ===\n' "$INSTALL_DIR"
  render_launcher_script
  printf '\n=== DRY-RUN: %s ===\n' "$SERVICE_FILE"
  render_systemd_unit
  exit 0
fi

[[ "$(uname -s)" == Linux ]] || fail '本脚本仅支持 Ubuntu / Linux 宿主机'
[[ "$EUID" -eq 0 ]] || fail '安装宿主机 NapCat 服务需要 root 权限，请使用 sudo bash scripts/install-host-napcat.sh'
id "$NAPCAT_USER" >/dev/null 2>&1 || fail "宿主机不存在用户：$NAPCAT_USER"

printf '1/5 安装 Ubuntu 原生 LinuxQQ / Xvfb 运行依赖…\n'
apt-get update -qq
APT_DEPS=(xvfb curl unzip jq ca-certificates libgbm1 libnss3 libxss1 libnotify4 libxtst6 xdg-utils libdrm2)
if apt-cache show libgtk-3-0t64 >/dev/null 2>&1; then
  APT_DEPS+=(libgtk-3-0t64)
else
  APT_DEPS+=(libgtk-3-0)
fi
if apt-cache show libasound2t64 >/dev/null 2>&1; then
  APT_DEPS+=(libasound2t64)
else
  APT_DEPS+=(libasound2)
fi
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${APT_DEPS[@]}" >/dev/null

resolve_local_docker_image() {
  command -v docker >/dev/null 2>&1 || return 1
  local candidates=() env_img=""
  if [[ -n "$DOCKER_IMAGE" ]]; then
    candidates+=("$DOCKER_IMAGE")
  else
    if [[ -f "$QQBOT_ROOT/.env.ubuntu" ]]; then
      env_img="$(awk -F= '/^[[:space:]]*UBUNTU_NAPCAT_IMAGE[[:space:]]*=/{v=$2; sub(/[[:space:]]*#.*/, "", v); gsub(/^[[:space:]"\x27]+|[[:space:]"\x27]+$/, "", v); print v}' "$QQBOT_ROOT/.env.ubuntu" 2>/dev/null | tail -n 1 || true)"
    fi
    [[ -n "$env_img" ]] && candidates+=("$env_img")
    candidates+=("mlikiowa/napcat-docker:v4.18.42" "mlikiowa/napcat-docker:latest")
  fi
  for img in "${candidates[@]}"; do
    if docker image inspect "$img" >/dev/null 2>&1; then
      printf '%s' "$img"
      return 0
    fi
  done
  return 1
}

TMP_DIR="$(mktemp -d /tmp/qunyu-host-napcat.XXXXXX)"
TMP_CID=""
cleanup_tmp() {
  if [[ -n "$TMP_CID" ]]; then docker rm -f "$TMP_CID" >/dev/null 2>&1 || true; fi
  rm -rf "$TMP_DIR"
}
trap cleanup_tmp EXIT

LOCAL_IMAGE=""
if [[ -z "$QQ_DEB_URL" ]] && LOCAL_IMAGE="$(resolve_local_docker_image)"; then
  :
fi

if [[ ! -x /opt/QQ/qq || -n "$QQ_DEB_URL" || ( "$FORCE_EXTRACT" -eq 1 && -n "$LOCAL_IMAGE" ) ]]; then
  if [[ -z "$QQ_DEB_URL" && -n "$LOCAL_IMAGE" ]]; then
    printf '2/5 从本地 Docker 镜像提取原生 LinuxQQ 到 /opt/QQ（%s）…\n' "$LOCAL_IMAGE"
    TMP_CID="$(docker create "$LOCAL_IMAGE")"
    rm -rf /opt/QQ.qunyu-new
    docker cp "$TMP_CID:/opt/QQ" /opt/QQ.qunyu-new
    chmod 4755 /opt/QQ.qunyu-new/chrome-sandbox 2>/dev/null || true
    rm -rf /opt/QQ.qunyu-old
    if [[ -e /opt/QQ ]]; then mv /opt/QQ /opt/QQ.qunyu-old; fi
    mv /opt/QQ.qunyu-new /opt/QQ
    rm -rf /opt/QQ.qunyu-old
  else
    printf '2/5 安装原生 LinuxQQ（无 Docker overlayfs）…\n'
    ARCH="$(dpkg --print-architecture)"
    if [[ -z "$QQ_DEB_URL" ]]; then
      case "$ARCH" in
        amd64) QQ_DEB_URL='https://dldir1.qq.com/qqfile/qq/QQNT/Linux/QQ_3.2.15_250110_amd64_01.deb' ;;
        arm64) QQ_DEB_URL='https://dldir1.qq.com/qqfile/qq/QQNT/Linux/QQ_3.2.15_250110_arm64_01.deb' ;;
        *) fail "暂不支持的系统架构：$ARCH，请手动指定 --qq-deb-url" ;;
      esac
    fi
    curl -fL --retry 3 --connect-timeout 15 -o "$TMP_DIR/linuxqq.deb" "$QQ_DEB_URL"
    apt-get install -y -qq "$TMP_DIR/linuxqq.deb"
  fi
else
  printf '2/5 已检测到原生 /opt/QQ/qq，跳过重复提取。\n'
fi

printf '3/5 部署 NapCat Shell 到 %s…\n' "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR/napcat" "$DATA_DIR/napcat/qq" "$DATA_DIR/napcat/config" "$DATA_DIR/napcat/plugins" "$DATA_DIR/media"
if [[ ! -f "$INSTALL_DIR/napcat/napcat.mjs" || "$FORCE_EXTRACT" -eq 1 ]]; then
  if [[ -n "$LOCAL_IMAGE" ]]; then
    [[ -n "$TMP_CID" ]] || TMP_CID="$(docker create "$LOCAL_IMAGE")"
    if docker cp "$TMP_CID:/app/NapCat.Shell.zip" "$TMP_DIR/NapCat.Shell.zip" >/dev/null 2>&1; then
      mkdir -p "$TMP_DIR/nc_unzip"
      unzip -qo "$TMP_DIR/NapCat.Shell.zip" -d "$TMP_DIR/nc_unzip"
      rm -rf "$TMP_DIR/nc_unzip/config" "$TMP_DIR/nc_unzip/plugins"
      cp -rf "$TMP_DIR/nc_unzip"/* "$INSTALL_DIR/napcat/"
    else
      docker cp "$TMP_CID:/app/napcat/." "$TMP_DIR/nc_copy"
      rm -rf "$TMP_DIR/nc_copy/config" "$TMP_DIR/nc_copy/plugins" "$TMP_DIR/nc_copy/logs" "$TMP_DIR/nc_copy/cache"
      cp -rf "$TMP_DIR/nc_copy"/* "$INSTALL_DIR/napcat/"
    fi
  else
    curl -fL --retry 3 --connect-timeout 15 -o "$TMP_DIR/NapCat.Shell.zip" "$NAPCAT_ZIP_URL" \
      || fail "下载 NapCat.Shell.zip 失败（$NAPCAT_ZIP_URL）。请先拉取 mlikiowa/napcat-docker:v4.18.42 镜像或通过 --docker-image / --napcat-zip-url 指定可用源。"
    mkdir -p "$TMP_DIR/nc_unzip"
    unzip -qo "$TMP_DIR/NapCat.Shell.zip" -d "$TMP_DIR/nc_unzip"
    rm -rf "$TMP_DIR/nc_unzip/config" "$TMP_DIR/nc_unzip/plugins"
    cp -rf "$TMP_DIR/nc_unzip"/* "$INSTALL_DIR/napcat/"
  fi
fi

if [[ -f /opt/QQ/resources/app/package.json ]]; then
  cat > /opt/QQ/resources/app/loadNapCat.js <<EOF
(async () => { await import('file://' + (process.env.NAPCAT_LOAD_PATH || '$INSTALL_DIR/napcat/napcat.mjs')); })();
EOF
  python3 -c '
import json
p = "/opt/QQ/resources/app/package.json"
d = json.load(open(p, "r", encoding="utf-8"))
if d.get("main") != "./loadNapCat.js":
    d["main"] = "./loadNapCat.js"
    json.dump(d, open(p, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
' 2>/dev/null || true
fi

mkdir -p "$DESKTOP_HOME/.config"
if [[ -L "$DESKTOP_HOME/.config/QQ" || ! -e "$DESKTOP_HOME/.config/QQ" ]]; then
  ln -sfn "$DATA_DIR/napcat/qq" "$DESKTOP_HOME/.config/QQ"
fi
render_launcher_script > "$INSTALL_DIR/run-napcat.sh"
chmod 0755 "$INSTALL_DIR/run-napcat.sh"
QUNYU_DATA_DIR="$DATA_DIR" QUNYU_NAPCAT_INSTALL_DIR="$INSTALL_DIR" QUNYU_QQ_DESKTOP_HOME="$DESKTOP_HOME" "$INSTALL_DIR/run-napcat.sh" --patch-only
chown -R "$NAPCAT_USER:$NAPCAT_GROUP" "$INSTALL_DIR" "$DATA_DIR/napcat" "$DESKTOP_HOME"

upsert_env_key() {
  local file="$1" key="$2" raw_value="$3" force_update="${4:-0}"
  if grep -qE "^[[:space:]]*${key}=" "$file"; then
    if ((force_update == 1)); then
      awk -v k="$key" -v v="$raw_value" '
        BEGIN { done = 0 }
        $0 ~ ("^[[:space:]]*" k "=") && !done { print k "=" v; done = 1; next }
        { print }
      ' "$file" > "${file}.tmp" && mv -f "${file}.tmp" "$file"
    fi
  else
    printf '%s=%s\n' "$key" "$raw_value" >> "$file"
  fi
}

printf '4/5 写入环境配置 %s 与 systemd 单元 %s…\n' "$ENV_FILE" "$SERVICE_FILE"
if [[ ! -f "$ENV_FILE" ]]; then
  (umask 077; render_env_file > "$ENV_FILE")
  chown root:"$NAPCAT_GROUP" "$ENV_FILE" 2>/dev/null || true
  chmod 0640 "$ENV_FILE"
else
  sed -i 's/^NAPCAT_BYPASS_MODE=minimal$/NAPCAT_BYPASS_MODE=full/' "$ENV_FILE" 2>/dev/null || true
  upsert_env_key "$ENV_FILE" 'NAPCAT_DISABLE_MULTI_PROCESS' "$DISABLE_MULTI_PROCESS" "$EXPLICIT_MULTI_PROCESS"
  upsert_env_key "$ENV_FILE" 'NAPCAT_PURGE_O3_CACHE' '0' '0'
  upsert_env_key "$ENV_FILE" 'QUNYU_QQ_DESKTOP_HOME' "\"$DESKTOP_HOME\"" "$EXPLICIT_DESKTOP_HOME"
  chown root:"$NAPCAT_GROUP" "$ENV_FILE" 2>/dev/null || true
  chmod 0640 "$ENV_FILE"
  printf '保留已存在的 %s（已补全单进程/桌面目录默认项，未覆盖已有代理或账号配置）。\n' "$ENV_FILE"
fi
render_systemd_unit > "$SERVICE_FILE"
chmod 0644 "$SERVICE_FILE"

if [[ -n "$SET_HOSTNAME" ]]; then
  printf '正在将宿主机主机名更新为 %s…\n' "$SET_HOSTNAME"
  if command -v hostnamectl >/dev/null 2>&1; then
    hostnamectl set-hostname "$SET_HOSTNAME"
  else
    hostname "$SET_HOSTNAME"
    printf '%s\n' "$SET_HOSTNAME" > /etc/hostname
  fi
  if [[ -d /etc/cloud/cloud.cfg.d ]]; then
    printf 'preserve_hostname: true\n' > /etc/cloud/cloud.cfg.d/99-qunyu-preserve-hostname.cfg
  fi
  if [[ -f /etc/hosts ]] && ! grep -qE "(^|[[:space:]])${SET_HOSTNAME}([[:space:]]|$)" /etc/hosts; then
    printf '127.0.1.1 %s\n' "$SET_HOSTNAME" >> /etc/hosts
  fi
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  BRIDGE_SUBNET="$(ip -o -4 addr show 2>/dev/null | awk -v gw="$GATEWAY_IP/" 'index($4, gw)==1 {print $4; exit}')"
  if [[ "$BRIDGE_SUBNET" =~ ^([0-9]+\.[0-9]+)\. ]]; then
    UFW_SRC="${BASH_REMATCH[1]}.0.0/16"
  else
    UFW_SRC="${GATEWAY_IP%.*}.0/24"
  fi
  ufw allow from "$UFW_SRC" to "$GATEWAY_IP" port 6099 proto tcp comment 'qunyu-napcat-webui' >/dev/null 2>&1 || true
  ufw allow from "$UFW_SRC" to "$GATEWAY_IP" port 3000 proto tcp comment 'qunyu-napcat-onebot' >/dev/null 2>&1 || true
fi

printf '5/5 重载 systemd 并启用 qunyu-napcat.service…\n'
systemctl daemon-reload
systemctl enable qunyu-napcat.service

CURRENT_HOSTNAME="$(hostname 2>/dev/null || true)"
cat <<EOF

宿主机原生 NapCat 安装完成！请按以下步骤完成切换（零 Docker overlayfs）：
1. 在 .env.ubuntu 中设置：
   UBUNTU_NAPCAT_MODE=host
   UBUNTU_DOCKER_GATEWAY=$GATEWAY_IP
   UBUNTU_NAPCAT_MEDIA_DIR="$DATA_DIR/media"
   UBUNTU_NAPCAT_BYPASS_MODE=full
2. 更新 qq-bot 配置（自动停止并移除旧 Docker NapCat 容器）：
   sudo bash ubuntu.sh deploy
3. 启动并检查宿主机原生 NapCat：
   sudo systemctl restart qunyu-napcat
   sudo systemctl status qunyu-napcat --no-pager
   sudo journalctl -u qunyu-napcat -n 50 --no-pager
4. 如需为 NapCat 单独走干净住宅 SOCKS5 代理，请编辑 $ENV_FILE 填写 NAPCAT_PROXY_ADDRESS / NAPCAT_PROXY_PORT 后重启 qunyu-napcat。
EOF
if [[ "$CURRENT_HOSTNAME" == VM-* ]]; then
  printf '5. 提示：当前宿主机主机名为云服务器默认格式（%s），建议执行：sudo bash scripts/install-host-napcat.sh --set-hostname ubuntu-desktop && sudo systemctl restart qunyu-napcat\n' "$CURRENT_HOSTNAME"
fi
