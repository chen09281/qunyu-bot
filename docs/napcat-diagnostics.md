# NapCat 只读诊断

在 Linux Docker 主机的项目目录运行，无需重启或更新容器。脚本需要 Python 3、Docker CLI、读取本地 `data/napcat/config/webui.json` 和主机 `/proc/<PID>/environ` 的权限；通常用 `sudo` 运行才能识别精确 Worker。登录状态查询借用已运行的 `qq-bot` 容器中的 Node，不要求 NapCat 镜像有 Node。默认采样 5 次，间隔 60 秒，耗时约 4 分钟；可用 `--samples 1` 立即获取一次快照。

```bash
python3 scripts/napcat-diagnostics.py --samples 1
python3 scripts/napcat-diagnostics.py --output data/napcat-diagnostics.jsonl
```

Ubuntu 自定义 `UBUNTU_DATA_DIR` 时，指定实际配置目录：

```bash
python3 scripts/napcat-diagnostics.py --config-dir /path/to/data/napcat/config --output /path/to/data/napcat-diagnostics.jsonl
```

输出是每次运行一行 JSON。`--output` 默认单文件上限 1 MiB，并保留 3 份轮转文件；可以用 `--max-bytes`（4096–10485760）和 `--keep`（1–10）调整。默认输出文件建议放在不会提交的 `data/` 下。脚本只输出固定字段：镜像标签、实际镜像 ID 与仓库 digest、可取得的 QQ/NapCat 版本、Docker 重启与 OOM 标志、每次采样时最近 24 小时日志中识别到的 V8 堆 OOM 时间、进程 PID/RSS、容器内存、WebUI/QQ 登录状态。`worker` 只在主机 `/proc` 中找到环境标记 `NAPCAT_WORKER_PROCESS=1` 时给出精确主机 PID、容器内 PID、主机 PPID 和 RSS；否则为 `null`。`processes` 的 PID 是 Docker 主机 PID。版本或状态取不到时为 `null`/`unavailable`，不要据此推断服务正常。

脚本只在内存中读取 WebUI Token，将其经 Docker exec 标准输入传给 `qq-bot` 容器内 Node 查询 `http://napcat:6099`；容器名称不同时使用 `--probe-container` 指定。启用二次验证时报告 `requires_2fa`，不会尝试验证码。版本文件通过 NapCat 容器中的 `sh` 读取固定路径的前 64 KiB，在主机上仅提取合法版本号。不会输出凭据、原始 Docker 日志、QQ 聊天内容或完整配置。OOM 日志检查最多读取最近 24 小时的末 500 行，只记录匹配 V8 堆 OOM 的时间戳；NapCat 版本无法从文件取得时会从日志中提取版本号。命令及网络请求均有超时；脚本不执行重启、清缓存、部署或推送。

Docker `OOMKilled=false` 与 `RestartCount=0` 不能排除容器内 Worker 自身 V8 堆耗尽退出。若 RSS 接近容器限额、时间戳反复出现，先保存诊断 JSON 并分析 Worker 的内存增长。此前 2026-11-14 已观察到五次 Worker V8 堆 OOM，包含北京时间 16:05 和 21:27 的记录，Docker 重启次数为 0 且 `OOMKilled=false`；RSSHub 同期出现 -352/503。2 GiB 主机环境不宜直接增大 V8 堆上限。

本地离线测试（模拟 Docker 命令和登录 API 响应，不使用真实凭据）：

```bash
python3 -m unittest discover -s test -p 'napcat_diagnostics_test.py'
```
