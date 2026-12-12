# 远程 / 家宽 NapCat 反向 WebSocket 接入指南（路线 A）

当云服务器位于公网机房（如腾讯云 CVM）且在 Docker 容器内遭遇腾讯 O3 周期性 `KickedOffLine` 时，最治本的方案是将 **NapCat 迁到家里常开的电脑 / Mac / NAS / 软路由**（真实桌面环境 + 真实家庭宽带 IP），让 NapCat **主动出站**通过 OneBot11 反向 WebSocket 连接到 VPS 上的 `qq-bot`。

- 家里设备 **无需公网 IP、无需端口映射**；
- VPS 上的 `qq-bot`、聊天记录、插件、定时任务与管理后台 **全部原地保留**；
- 图片/语音（≤ 8 MB）自动转 `base64://` 跨机发送；视频与群文件通过带 HMAC 签名、120 秒自动过期的临时链接 `/onebot/media/<token>/<filename>` 安全中转。

## 1. 在 VPS 侧确认配置

1. 打开 VPS 上的 `.env.ubuntu`：
   ```dotenv
   UBUNTU_NAPCAT_MODE=remote
   # 填写管理后台公网访问地址（用于跨机发送大视频/群文件时签发临时媒体下载链接）
   UBUNTU_PUBLIC_ORIGIN=http://<你的VPS公网IP或域名>:3080
   ```
   *(若已配置 HTTPS 反向代理，建议填写 `https://bot.example.com` 并启用 `UBUNTU_COOKIE_SECURE=true`，同时在反代放行 `/onebot/ws` 的 WebSocket `Upgrade` 请求头。)*
2. 在管理后台「设置 → 连接配置」或 `data/config.json` 中查看 `webhookToken`（或 `onebotToken`，反向 WS 两者皆支持鉴权）。
3. 停止 VPS 上旧的 Docker `napcat` 容器，并用 `remote` 模式重新部署 `qq-bot`：
   ```bash
   sudo docker compose --env-file .env.ubuntu -f compose.ubuntu.yaml stop napcat
   sudo bash ubuntu.sh deploy
   ```

## 2. 在家宽设备配置 NapCat 反向 WebSocket 客户端

在家里常驻设备（macOS / Windows / Linux 桌面或 NAS）安装并启动原生 NapCat，登录后打开 NapCat WebUI（或编辑 `onebot11_<QQ号>.json`），在 `network.websocketClients` 中新增一条客户端连接：

```json
{
  "network": {
    "websocketClients": [
      {
        "name": "qunyu-vps",
        "enable": true,
        "url": "ws://<你的VPS公网IP或域名>:3080/onebot/ws",
        "messagePostFormat": "array",
        "reportSelfMessage": false,
        "reconnectInterval": 5000,
        "token": "<填写 VPS 上的 webhookToken>",
        "debug": false,
        "heartInterval": 30000
      }
    ]
  }
}
```

- 如有 HTTPS/WSS 反代，请把 `url` 改为 `wss://<你的域名>/onebot/ws`。
- `qq-bot` 支持 `Authorization: Bearer <token>`（NapCat 默认方式）以及 `?access_token=<token>` 查询参数鉴权。

## 3. Nginx 反向代理参考（如使用 HTTPS/WSS）

```nginx
location /onebot/ws {
  proxy_pass http://127.0.0.1:3080/onebot/ws;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 120s;
}
```

## 4. 验收检查

1. 在 VPS 管理后台「QQ 连接」页面刷新状态：即使未开放家里 NapCat 的 `6099` 端口，后台也会通过反向 WebSocket 自动显示 **「QQ 在线（远程 NapCat 模式）」**。
2. 在测试群中分别测试：普通文字回复、图片回复、链接解析（图集/视频）以及文档发送。
3. 若家宽网络短暂波动，NapCat 会在 5 秒后自动重连 `/onebot/ws`；若长时间断连，`qq-bot` 会通过实时断线感知在管理邮箱中告警通知。
