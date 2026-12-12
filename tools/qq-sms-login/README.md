# QQ 密码 + 腾讯短信设备验证辅助服务

这是一个**可选、旧协议、实验性**的 go-cqhttp 登录辅助容器，供「QQ 连接 → QQ密码 + 短信验证」使用。它与「管理控制台短信验证码登录」完全无关：

- 控制台短信登录验证的是管理员身份。
- 本服务使用 QQ 密码启动登录，并在腾讯要求设备验证时，通过 go-cqhttp 的 `RequestSMS` / `SubmitSMS` 流程提交绑定手机收到的验证码。

## 重要限制

- go-cqhttp 上游已停止维护。本服务固定使用 `v1.2.0`，并校验官方发布包的 SHA-256；**不保证当前 QQ 协议仍允许登录**。
- 不绕过滑块、设备锁或风控。需要滑块时显示腾讯官方验证地址，由用户人工完成后提交 ticket；图片验证码或其他不支持的阶段会明确失败。
- 当前环境没有真实 QQ 凭据，交付前只能验证状态机、接口和模拟登录流程，不能声称真实腾讯短信登录已经通过。
- 默认 NapCat 仍是推荐方案。不要频繁尝试密码登录，避免触发账号风控。

## 架构

```text
QQ 连接页
  → qq-bot /api/qq-sms/*（管理员会话 + 输入校验 + 限流）
  → qq-sms-login:18080（独立 Token）
  → Go supervisor
  → go-cqhttp 子进程（真实密码、短信和 ticket 流程）
  → OneBot HTTP :3000 + 事件上报 /onebot/events
```

supervisor 只保留必要的登录阶段和脱敏手机号，不返回原始协议日志。QQ 密码仅用于生成权限为 `0600` 的临时配置，协议端开始读取后立即删除；停止流程时再次清理。设备与会话缓存单独保留，便于后续复用登录。

## 配置项

| 环境变量 | 用途 |
| --- | --- |
| `QQ_SMS_LOGIN_URL` | qq-bot 访问辅助服务的地址，Compose 中为 `http://qq-sms-login:18080` |
| `QQ_SMS_LOGIN_TOKEN` | qq-bot 与辅助服务共享的管理 Token，至少 32 个随机字符 |
| `QQ_SMS_ONEBOT_URL` | 辅助服务对应的 OneBot 地址，Compose 中为 `http://qq-sms-login:3000` |
| `QQ_SMS_ONEBOT_TOKEN` | go-cqhttp OneBot HTTP API 的 Access Token |
| `QQ_SMS_EVENT_URL` | OneBot 事件上报地址，默认 `http://qq-bot:3080/onebot/events` |
| `QQ_SMS_EVENT_SECRET` | 上报 HMAC 密钥，应设置为控制台现有的 `webhookToken` |
| `QQ_SIGN_SERVER_URL` | 可选签名服务；旧协议遇到 Code 45 时可能需要 |
| `QQ_SIGN_SERVER_KEY` | 可选签名服务 Key |
| `QQ_SIGN_SERVER_AUTHORIZATION` | 可选签名服务 Authorization |

管理端口 `18080` 和 OneBot 端口 `3000` 只通过 Compose 内部网络暴露，不应映射到公网。

## 使用 Compose 启动

1. 在 `.env` 中设置自己的随机值，不要提交真实凭据：

```dotenv
QQ_SMS_LOGIN_URL=http://qq-sms-login:18080
QQ_SMS_LOGIN_TOKEN=替换为至少32字符的随机值
QQ_SMS_ONEBOT_URL=http://qq-sms-login:3000
QQ_SMS_ONEBOT_TOKEN=替换为另一个随机值
QQ_SMS_EVENT_SECRET=替换为控制台现有的webhookToken
```

2. 构建并显式启用 profile：

```bash
docker compose -f compose.integrated.yaml -f compose.qq-sms.yaml --profile qq-sms up -d --build
```

Ubuntu Compose 可将第一个文件换成 `compose.ubuntu.yaml`。该操作会构建/更新容器，属于部署动作，应只在用户明确要求时执行。

3. 在控制台「QQ 连接 → NapCat 管理连接」中保存：

- OneBot HTTP 服务端地址：`http://qq-sms-login:3000`
- OneBot Access Token：与 `QQ_SMS_ONEBOT_TOKEN` 相同

4. 如果 NapCat 已登录，先通过「退出 QQ 登录」结束当前会话。**不要同时让 NapCat 和 go-cqhttp 登录同一个账号。**后端也会在另一端已在线时拒绝重复登录。

5. 回到登录卡片，选择「QQ密码 + 短信验证」：

- 输入 QQ 号和密码并开始登录。
- 出现验证手机后，点击发送验证码。
- 输入实际收到的 6 位短信验证码。
- 如果出现滑块，打开腾讯官方验证页，人工完成后提交 ticket。
- 页面只有在协议端报告成功且 OneBot 返回同一 QQ 号、真实在线时才显示「QQ 在线」。

## 返回 NapCat

先在短信面板取消协议端登录，再把 OneBot 地址和 Token 改回 NapCat 对应配置，然后使用原有二维码流程。不要仅切换页面标签，就假设底层协议端已经切换。

## 测试

辅助服务测试使用假的 go-cqhttp 子进程，覆盖密码登录、短信选择、短信提交、人工 ticket、错误处理、临时密码清理和手机号脱敏：

```bash
docker run --rm -v "$PWD/tools/qq-sms-login:/src" -w /src golang:1.22-alpine go test ./...
```

完整镜像构建：

```bash
docker build -t qunyu-qq-sms-login:test ./tools/qq-sms-login
```

真实 QQ 密码、短信送达、腾讯风控和 OneBot 消息链路仍须在获得授权的测试账号上单独验证。
