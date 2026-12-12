# 启动、停止与重启

版本 1.1.0。命令均在应用目录执行。新安装首次打开页面创建账号；已有安装使用原账号。停止或重启不会删除持久化数据，运行日志会清空。

## Ubuntu

```bash
sudo bash ubuntu.sh deploy
sudo bash ubuntu.sh deploy --recreate-napcat   # 仅在需要强制重建 NapCat 容器时使用
sudo bash ubuntu.sh status
sudo bash ubuntu.sh logs
sudo bash ubuntu.sh stop
sudo docker compose --env-file .env.ubuntu -f compose.ubuntu.yaml start napcat qq-bot
sudo bash ubuntu.sh restart
```

> 默认 `sudo bash ubuntu.sh deploy` 只重建 `qq-bot`，保留已有的 NapCat 容器及 QQ 登录状态；首次部署且 NapCat 容器不存在时才拉取并启动。修改 NapCat 镜像、网卡 MAC 或环境变量后，如需应用这些变更，明确执行 `sudo bash ubuntu.sh deploy --recreate-napcat`，该命令会重建 NapCat，执行前确认 QQ 登录状态和缓存备份。

### 脱离 Docker / 机房 IP 的三种运行模式（`UBUNTU_NAPCAT_MODE`）

- `docker`（默认）：同机 Docker 运行 NapCat，支持在 `.env.ubuntu` 配置 `UBUNTU_NAPCAT_BYPASS_MODE`（默认 `full`，与 `o3HookMode=0` 搭配；支持 `minimal`/`off` 排查）、`UBUNTU_NAPCAT_O3_HOOK_MODE` 以及原生 SOCKS5 代理 `UBUNTU_NAPCAT_PROXY_HOST` / `UBUNTU_NAPCAT_PROXY_PORT`。
- `host`（VPS 宿主机原生 systemd，脱离 Docker `overlayfs`）：执行 `sudo bash scripts/install-host-napcat.sh` 从本机 NapCat 镜像（或显式传入下载源）安装宿主机原生 LinuxQQ + NapCat Shell，并在 `.env.ubuntu` 设置 `UBUNTU_NAPCAT_MODE=host` 与 `UBUNTU_NAPCAT_MEDIA_DIR` 后运行 `sudo bash ubuntu.sh deploy`。
- `remote`（家宽 / 远程设备跑 NapCat，反向 WebSocket 连 `/onebot/ws`）：见 [远程 NapCat 接入指南](REMOTE-NAPCAT.md)。

只重启后台：

```bash
sudo docker compose --env-file .env.ubuntu -f compose.ubuntu.yaml restart qq-bot
```

## Mac Docker

启动 Docker Desktop 后：

```bash
npm run deploy
docker compose -f compose.integrated.yaml stop
docker compose -f compose.integrated.yaml start
docker compose -f compose.integrated.yaml restart qq-bot
```

## 纯 Node 后台

包内有构建好的 `dist` 时：

```bash
npm run start:prebuilt
```

修改过前端源码时：

```bash
npm ci
npm start
```

在运行终端按 `Ctrl+C` 停止。不要同时启动多个后台争用同一端口。

## 二维码无法生成或登录服务尚未就绪

告警邮件取不到二维码时会提供后台「QQ 连接」入口。收到 `w21` 后，先在该页检查登录状态并按需扫码。收到 `1006514` 时先复查发送链路。QQ 状态重新显示在线后，可私聊 Bot 触发一条正常回复，只有同一账号成功发送才确认这类故障恢复。

掉线邮件附上告警检查或实时事件之前两分钟的 Bot 运行日志摘要，按北京时间排列。摘要最多显示 20 条，包含已识别的连接、登录与发送事件。完整运行日志可在后台查看。

系统不再限制固定的机器人 QQ 号，登录哪个 QQ 账号即自动使用该账号；自动快速登录仅针对本次 Bot 运行中已通过 OneBot 验证的账号并核对当前离线状态。

已确认的 QQ 全局故障由「QQ 连接」告警。QQ 离线期间继续检查来源。检测到 QQ 重新登录后，跳过之前积压的订阅及未发送的分片。需要核验连接时，可使用登录后新发布的订阅或正常聊天回复。同样的规则适用于整个 OneBot 发送链路确认中断后恢复。单次发送超时或媒体失败仍按原退避重试。

独立的来源读取、媒体准备和 QQ 投递故障连续三次异常后，按平台、阶段和错误类别在两分钟内合并邮件。同一故障在恢复前不重复提醒；恢复后的新故障仍受同一订阅来源六小时冷却限制，恢复通知需对应的阶段连续三次正常或降级可用。

普通二维码获取和刷新不会自动清空 `data/napcat/qq` 或重启 NapCat。若二维码持续无法生成或“登录服务尚未就绪”超时卡住，先使用[诊断脚本](napcat-diagnostics.md)记录容器进程、内存与登录状态；在后台可先点击“重启 NapCat 服务”（保留本地会话缓存）。若重启后仍卡在未就绪状态，说明本地旧会话缓存异常，再点击后台中的“退出 QQ 登录”（备份并清理 `data/napcat/qq` 后重启）即可恢复扫码。避免未经备份直接手动删除 QQ 登录数据。

备份、恢复、密码重置和问题排查见 [维护文档](delivery/02-运行维护与问题排查.md)。
