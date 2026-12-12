#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
IP="${1:-}"
fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Linux ]] || fail '请在 VPS 上运行此脚本。'
[[ $EUID -eq 0 ]] || fail '请使用 sudo bash scripts/setup-ip-https.sh <VPS公网IPv4>。'
python3 - "$IP" <<'PY'
import ipaddress,sys
try:
    address=ipaddress.IPv4Address(sys.argv[1])
    if not address.is_global: raise ValueError
except ValueError:
    raise SystemExit('请提供有效的公网 IPv4 地址。')
PY
command -v openssl >/dev/null || fail '未安装 OpenSSL。'
command -v docker >/dev/null || fail '未安装 Docker。'
cd "$ROOT"
[[ -f .env.ubuntu ]] || fail '未找到 .env.ubuntu，请先完成 Ubuntu 部署。'

CERT_DIR="$ROOT/data/ip-https"
install -d -m 700 "$CERT_DIR"
CERT="$CERT_DIR/server.crt"
KEY="$CERT_DIR/server.key"
PORT="${UBUNTU_IP_HTTPS_PORT:-3443}"
[[ "$PORT" =~ ^[0-9]+$ ]] && ((PORT >= 1 && PORT <= 65535)) || fail 'UBUNTU_IP_HTTPS_PORT 必须为有效端口。'

if [[ -f "$CERT" || -f "$KEY" ]]; then
    [[ -f "$CERT" && -f "$KEY" ]] || fail '证书或私钥不完整，请先备份并移走 data/ip-https 中的旧文件。'
    openssl x509 -in "$CERT" -noout -checkend 0 >/dev/null || fail '现有证书已过期，请备份并更新后再运行。'
    openssl x509 -in "$CERT" -noout -ext subjectAltName | grep -F "IP Address:$IP" >/dev/null \
        || fail '现有证书不包含此 IP；为避免覆盖，请先备份并更新证书。'
else
    umask 077
    TEMP_KEY="$CERT_DIR/.server.key.$$"
    TEMP_CERT="$CERT_DIR/.server.crt.$$"
    trap 'rm -f "$TEMP_KEY" "$TEMP_CERT"' EXIT
    openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$TEMP_KEY" >/dev/null 2>&1
    openssl req -new -x509 -sha256 -days 825 -key "$TEMP_KEY" -out "$TEMP_CERT" \
        -subj "/CN=$IP" \
        -addext "subjectAltName=IP:$IP" \
        -addext 'basicConstraints=critical,CA:TRUE' \
        -addext 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign' \
        -addext 'extendedKeyUsage=serverAuth'
    chmod 600 "$TEMP_KEY"
    chmod 644 "$TEMP_CERT"
    mv "$TEMP_KEY" "$KEY"
    mv "$TEMP_CERT" "$CERT"
    trap - EXIT
fi

chmod 600 "$KEY"
chmod 644 "$CERT"
compose() { docker compose --env-file .env.ubuntu -f compose.ubuntu.yaml "$@"; }
compose up -d --no-deps ip-https
MAPPED="$(compose port ip-https 3443)" || fail '无法读取 IP HTTPS 端口映射。'
PORT="${MAPPED##*:}"
command -v curl >/dev/null || fail '未安装 curl，无法验证 HTTPS 服务。'
ready=0
for ((count=0; count<30; count++)); do
    if curl --fail --silent --show-error --max-time 3 --cacert "$CERT" \
        --resolve "$IP:$PORT:127.0.0.1" "https://$IP:$PORT/health" >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 1
done
if ((ready == 0)); then
    compose logs --tail=40 ip-https >&2 || true
    fail 'IP HTTPS 健康检查失败，请检查上方日志。'
fi

FINGERPRINT="$(openssl x509 -in "$CERT" -noout -fingerprint -sha256 | cut -d= -f2)"
printf '\nIP HTTPS 地址：https://%s:%s\nSHA256=%s\n' "$IP" "$PORT" "$FINGERPRINT"
printf '%s\n' '在 iPhone「健康同步 → 设置」中填入以上地址和指纹。公网安全组需放行对应 TCP 端口。'
