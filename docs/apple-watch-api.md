# Apple Watch 健康日数据 API 文档

本文档说明健康管理插件中用于 **上传昨日 Apple Watch 健康数据** 与 **读取已保存当日 / 指定日数据** 的全部 HTTP 接口规范、鉴权方式、数据结构、指标字典与错误码。

相关文档：[指标字典与分析](apple-watch-metrics.md) · [iPhone 快捷指令一键安装与 12:00 自动化](apple-watch-shortcut.md) · [健康饮食管家总览](health-planner.md)

---

## 1. 接口总览与鉴权

| 接口 | 方法 | 鉴权方式 | 用途 |
| --- | --- | --- | --- |
| `/bridge/health/watch-day` | `POST` | `Authorization: Bearer <个人同步 Token>` | 上传并按日期幂等保存 Apple Watch 健康数据（支持标准 v1 与快捷指令列式上报） |
| `/bridge/health/watch-day` | `GET` | `Authorization: Bearer <个人同步 Token>` | 获取当前用户已保存的当天 / 昨日 / 最新 / 指定日期数据与统计摘要 |
| `/api/health-monitor/watch-day` | `GET` | 管理员登录态 Cookie（`/api/login`） | 管理后台 / 外部受信任管理端查询指定用户已保存的 Watch 数据与可用日期列表 |

### 通用约定

- **个人同步 Token 获取**：在 QQ **私聊**机器人发送 `/健康 同步` 获取；发送 `/健康 同步 重置` 可立即轮换并作废旧 Token。服务端按 Token 自动定位归属用户，无法跨用户读取或写入。
- **传输安全与缓存**：公网部署建议全程使用 HTTPS。所有读取响应均包含 `Cache-Control: no-store`。
- **限频与体积上限**：
  - `/bridge/health/*` 按源 IP 限频 **60 次/分钟**（超限返回 `429`）；
  - `POST /bridge/health/watch-day` 单次请求体上限 **16 MiB**；
  - 校验后单日样本上限 **30,000 条**（`shortcut-columns` 过滤前原始行上限 **120,000 行**）。
- **加密存储**：明细按 `(用户不可逆索引, date)` 存入 `data/health-planner/watch-days.sqlite`，正文使用 AES-256-GCM 加密，权限 `0600`，随项目加密备份一并保存。

---

## 2. 上传 Apple Watch 日数据

`POST /bridge/health/watch-day`

### 请求头

```http
Authorization: Bearer <个人同步 Token>
Content-Type: application/json
```

> `Content-Type` 必须为 `application/json`（可带 `; charset=utf-8`），否则返回 `415`。

---

### 方式 A：标准 v1 样本数组格式（推荐脚本 / 自建 App 使用）

仓库的 `ios/` 目录提供 iPhone App 源码与安装说明。App 可从 Xcode 安装，使用以下请求格式。

```json
{
  "schemaVersion": 1,
  "date": "2026-11-25",
  "timeZone": "Asia/Shanghai",
  "collectedAt": "2026-11-26T12:00:15+08:00",
  "metrics": {
    "stepCount": {
      "unit": "count",
      "samples": [
        {
          "start": "2026-11-25T08:00:00+08:00",
          "end": "2026-11-25T08:05:00+08:00",
          "value": 370,
          "source": "Apple Watch"
        }
      ]
    },
    "heartRate": {
      "unit": "bpm",
      "samples": [
        {
          "start": "2026-11-25T09:12:00+08:00",
          "end": "2026-11-25T09:12:00+08:00",
          "value": 72,
          "source": "Apple Watch"
        }
      ]
    }
  },
  "sleep": [
    {
      "start": "2026-11-24T23:00:00+08:00",
      "end": "2026-11-25T06:30:00+08:00",
      "stage": "asleepCore",
      "source": "Apple Watch"
    }
  ],
  "workouts": [
    {
      "start": "2026-11-25T18:00:00+08:00",
      "end": "2026-11-25T18:35:00+08:00",
      "type": "Outdoor Walk",
      "source": "Apple Watch",
      "durationMin": 35,
      "distanceKm": 3.2,
      "activeEnergyKcal": 185
    }
  ]
}
```

#### 字段说明（标准 v1）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `number` | 是 | 固定为 `1` |
| `date` | `string` | 是 | 目标自然日 `YYYY-MM-DD`（按 `timeZone` 解释，例如昨天） |
| `timeZone` | `string` | 是 | IANA 时区名（如 `Asia/Shanghai`、`America/Los_Angeles`、`UTC`） |
| `collectedAt` | `string` | 是 | 采集时间，必须为带偏移的 ISO 8601 时间戳（如 `2026-11-26T12:00:15+08:00` 或 `...Z`） |
| `metrics` | `object` | 否 | 指标字典，键必须属于第 6 节的 26 个规范 key；无数据可省略、`null` 或空数组 |
| `metrics.<key>.unit` | `string` | 是 | 必须严格等于第 6 节规定的规范单位 |
| `metrics.<key>.samples` | `array` | 是 | 样本数组：`{ start, end, value, source }`；`start` 的当地日期须等于 `date`，允许瞬时样本 `start === end` |
| `sleep` | `array` | 否 | 睡眠片段数组：`{ start, end, stage, source }`；须严格落在 `[前一日 18:00:00.000, date 18:00:00.000]` 窗口内且 `end > start` |
| `workouts` | `array` | 否 | 锻炼数组：`{ start, end, type, source, durationMin?, distanceKm?, activeEnergyKcal? }`；`start` 当地日期须等于 `date` 且 `end > start` |

> 约束：`metrics`、`sleep`、`workouts` 三者至少包含 1 条有效记录（全空返回 `400`）；同一指标、`sleep`、`workouts` 内部各自只允许单一 `source`。

---

### 方式 B：快捷指令列式上报格式（`format: "shortcut-columns"`）

内置已签名快捷指令 `上传昨日AppleWatch健康.shortcut` 默认使用此格式，将批量提取的各列以换行符 `\n` 拼接上传，由服务端统一完成**手表来源筛选、多单位自动换算、严格自然日界过滤、中英文睡眠阶段映射与跨午夜睡眠窗口裁剪**。

```json
{
  "schemaVersion": 1,
  "format": "shortcut-columns",
  "date": "2026-11-25",
  "timeZone": "Asia/Shanghai",
  "collectedAt": "2026-11-26T12:00:05+08:00",
  "watchSource": "Watch",
  "rawMetrics": {
    "stepCount": {
      "grouped": "hour",
      "starts": "2026-11-25T08:00:00+08:00\n2026-11-25T09:00:00+08:00",
      "values": "1,250\n300",
      "units": "count\ncount",
      "sources": "张三的 Apple Watch\n张三的 Apple Watch"
    },
    "oxygenSaturation": {
      "starts": "2026-11-25T03:00:00+08:00",
      "ends": "2026-11-25T03:00:00+08:00",
      "values": "0.98",
      "units": "%",
      "sources": "张三的 Apple Watch"
    }
  },
  "rawSleep": {
    "starts": "2026-11-24T23:00:00+08:00\n2026-11-25T01:00:00+08:00",
    "ends": "2026-11-25T01:00:00+08:00\n2026-11-25T02:00:00+08:00",
    "values": "核心\n深度",
    "sources": "张三的 Apple Watch\n张三的 Apple Watch"
  }
}
```

#### 服务端自动处理规则（`shortcut-columns`）

- **`watchSource`**：可选，默认 `"Watch"`（大小写不敏感子串匹配，传 `"*"` 或 `"all"` 保留任意非空来源）；同一指标命中多块手表时自动选取样本数最多的主来源，过滤 iPhone 与第三方 App 样本。
- **`grouped: "hour"`**（可选，仅限累计类指标）：当快捷指令使用 `Group by: Hour` 对步数、活动/静息热量、步行+跑步距离、爬楼层数、锻炼/站立分钟按小时聚合时，iOS 系统汇总器可能省略 `sources` 或返回通用来源名；服务端将优先保留匹配的 Watch 来源，否则自动继承同一请求中已识别的 Watch 主来源（缺省兜底 `"Apple Health (Watch)"`）。`ends` 列可省略（默认为各样本 `starts`）。
- **日期与窗口过滤**：只保留 `start` 落在 `date` 当地自然日 `[00:00, 次日 00:00)` 内的数量样本；`rawSleep` 自动保留与 `[前日 18:00, 当日 18:00)` 相交的片段并裁剪到边界。
- **单位自动换算**：支持 `m`/`mi`/`yd`/`ft` → `km`、`cal`/`kJ`/`J` → `kcal`、`s`/`hr` → `min`、`count/min`/`次/分` → `bpm` 或 `breaths/min`、`degF`/`°F` → `°C`、血氧 `0..1` 比例自动换算为 `0..100%`、`km/h`/`mph` → `m/s`、`cm`/`mm`/`in` → `m`、千分位逗号（如 `"1,250"`）自动清洗。
- **中英文睡眠阶段映射**：支持 `Awake/清醒`、`In Bed/卧床/卧床时间`、`Core/核心/核心睡眠`、`Deep/深度/深度睡眠`、`REM/快速眼动/快速眼动睡眠`、`Asleep/Unspecified/睡眠/睡眠时间`。

---

### 幂等合并与冲突规则

- 同一 `(用户, date)` 多次上传时：
  - 本次请求中**非空**的 `metrics.<key>` 会整项替换该指标旧样本；
  - 省略、`null` 或空样本列表的指标会**保留服务端已存数据**，不会清空旧值；
  - 非空 `sleep` / `workouts` 整组替换，空列表或省略保留旧值；
  - 相同 `(startInstant, endInstant, value, source)` 样本自动去重。
- **冲突保护（返回 `409`）**：若该日已有记录且本次 `timeZone` 与原记录不一致，或本次 `collectedAt` 早于已存记录的 `collectedAt`，服务端拒绝覆盖以防旧数据回滚。

### 成功响应（`200 OK`）

```json
{
  "ok": true,
  "date": "2026-11-25"
}
```

---

## 3. 获取已保存的 Apple Watch 数据（个人 Token）

`GET /bridge/health/watch-day`

### 请求头

```http
Authorization: Bearer <个人同步 Token>
```

### 查询参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `date` | `string` | 否 | 支持以下取值：<br>• **省略** 或 `today`：按该用户最新一条保存记录所用的 `timeZone` 计算**当地今天**；<br>• `yesterday`：按上述 `timeZone` 计算**当地昨天**（适合在每日 12:00 同步完昨日数据后直接拉取）；<br>• `latest`：直接返回该用户已保存的**最近一天**数据；<br>• `YYYY-MM-DD`：精确查询指定自然日（如 `2026-11-25`）。 |

> 传入空字符串 `?date=` 或非法日期（如 `?date=2026-02-30`）返回 `400`。若该日尚无记录返回 `404`。

### 成功响应（`200 OK`）

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "date": "2026-11-25",
    "timeZone": "Asia/Shanghai",
    "collectedAt": "2026-11-26T12:00:15+08:00",
    "metrics": {
      "stepCount": {
        "unit": "count",
        "samples": [
          {
            "start": "2026-11-25T08:00:00+08:00",
            "end": "2026-11-25T08:05:00+08:00",
            "value": 370,
            "source": "Apple Watch"
          }
        ]
      }
    },
    "sleep": [
      {
        "start": "2026-11-24T23:00:00+08:00",
        "end": "2026-11-25T06:30:00+08:00",
        "stage": "asleepCore",
        "source": "Apple Watch"
      }
    ],
    "workouts": []
  },
  "summary": {
    "metrics": {
      "stepCount": {
        "unit": "count",
        "source": "Apple Watch",
        "count": 1,
        "min": 370,
        "max": 370,
        "avg": 370,
        "latest": 370,
        "sum": 370
      }
    },
    "sleep": {
      "source": "Apple Watch",
      "segmentCount": 1,
      "stageMinutes": {
        "asleepCore": 450
      },
      "totalAsleepMin": 450
    },
    "workouts": null
  }
}
```

#### `summary` 计算口径

- **`summary.metrics.<key>`**：包含 `unit`、`source`、`count`、`min`、`max`、`avg`（样本算术均值，保留最多 3 位小数）、`latest`（按 `end` 最晚样本的值）；仅**可加总型指标**额外包含 `sum`。
- **`summary.sleep`**：无睡眠样本时为 `null`。各阶段 `stageMinutes` 对同阶段重叠区间求并集分钟数；`totalAsleepMin` 对全部睡着阶段（`asleepCore` / `asleepDeep` / `asleepREM` / `asleepUnspecified`）求并集分钟数，排除 `awake` 和 `inBed`（若仅有 `awake`/`inBed` 则为 `null`）。
- **`summary.workouts`**：无锻炼样本时为 `null`。包含 `source`、`count`、`totalDurationMin`、`totalDistanceKm`、`totalActiveEnergyKcal`；三项汇总字段仅在每场锻炼均携带该字段时求和，任一场缺失则返回 `null`。

---

## 4. 管理员查询接口（管理后台登录态）

`GET /api/health-monitor/watch-day`

供管理后台或已登录管理员脚本读取指定成员的 Apple Watch 日数据（不会返回个人同步 Token）。

### 鉴权

需要管理员会话 Cookie（先通过 `POST /api/login` 获取），未登录返回 `401`。个人 Bearer Token 不能访问此接口。

### 查询参数

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `userId` | `string` | 否 | 目标成员 QQ 号（5–20 位数字）；省略时自动选择首个已有 Watch 数据的用户（或首个已建档用户） |
| `date` | `string` | 否 | 同 `/bridge/health/watch-day`：`today`（省略默认）、`yesterday`、`latest` 或 `YYYY-MM-DD` |

### 成功响应（`200 OK`）

```json
{
  "ok": true,
  "userId": "51001",
  "date": "2026-11-25",
  "availableDays": ["2026-11-25", "2026-11-24"],
  "data": { "...": "同第 3 节 data" },
  "summary": { "...": "同第 3 节 summary" }
}
```

### 当日无数据时响应（`404 Not Found`）

```json
{
  "error": "该日尚未上传 Apple Watch 数据",
  "userId": "51001",
  "availableDays": ["2026-11-25", "2026-11-24"]
}
```

> `availableDays` 最多返回最近 60 个已存日期（按日期倒序），方便调用方快速发现可查询的历史日期。

---

## 5. 错误响应与 HTTP 状态码

所有错误统一返回 JSON：`{"error": "中文原因说明"}`。

| HTTP 状态码 | 含义 | 常见触发原因 |
| --- | --- | --- |
| `400` | 请求参数或样本校验失败 | `date` 格式无效或为空、非 IANA 时区、未知指标 key、单位不匹配、数值越界或非整数、样本时间不在目标日/睡眠窗内、同一类别混用多个来源、全空上报 |
| `401` | 未鉴权或凭据失效 | 缺失 `Authorization: Bearer <Token>`、Token 错误/已重置，或管理接口未登录 |
| `404` | 资源不存在 | 目标日期尚未上传 Watch 数据，或管理接口指定的 `userId` 不存在 |
| `405` | 方法不允许 | 对接口使用了不支持的 HTTP 方法（桥接接口返回 `Allow: GET, POST`） |
| `409` | 采集记录冲突 | 同一日期已存在不同时区的记录，或本次 `collectedAt` 早于服务端已存记录 |
| `413` | 请求体过大 | `POST /bridge/health/watch-day` 请求体超过 16 MiB |
| `415` | 媒体类型不支持 | `POST` 请求的 `Content-Type` 不是 `application/json` |
| `429` | 触发限频 | `/bridge/health/*` 单 IP 超过 60 次/分钟 |

---

## 6. 支持的指标字典（26 项数量指标 + 睡眠 + 锻炼）

### 数量指标（`metrics.<key>` / `rawMetrics.<key>`）

| key | 中文说明 | 规范单位 | 合法范围 | 摘要含 `sum` | 内置快捷指令默认采集 |
| --- | --- | --- | --- | :---: | :---: |
| `stepCount` | 步数 | `count`（整数） | `0` – `10,000,000` | 是 | 是 |
| `activeEnergyBurned` | 活动能量 | `kcal` | `0` – `1,000,000` | 是 | 是 |
| `basalEnergyBurned` | 静息能量 | `kcal` | `0` – `1,000,000` | 是 | 是 |
| `appleExerciseTime` | 锻炼分钟数 | `min` | `0` – `100,000` | 是 | 是 |
| `appleStandTime` | 站立分钟数 | `min` | `0` – `100,000` | 是 | 是 |
| `distanceWalkingRunning` | 步行 + 跑步距离 | `km` | `0` – `10,000` | 是 | 是 |
| `flightsClimbed` | 已爬楼层 | `count`（整数） | `0` – `100,000` | 是 | 是 |
| `heartRate` | 心率 | `bpm` | `1` – `1,000` | 否 | 是 |
| `restingHeartRate` | 静息心率 | `bpm` | `1` – `1,000` | 否 | 是 |
| `heartRateVariabilitySDNN` | 心率变异性 SDNN | `ms` | `0` – `100,000` | 否 | 是 |
| `walkingHeartRateAverage` | 步行平均心率 | `bpm` | `1` – `1,000` | 否 | 是 |
| `heartRateRecoveryOneMinute` | 运动后 1 分钟心率恢复 | `bpm` | `-1,000` – `1,000` | 否 | 按需扩展 |
| `oxygenSaturation` | 血氧饱和度 | `%` | `0` – `100` | 否 | 是 |
| `respiratoryRate` | 呼吸频率 | `breaths/min` | `0` – `1,000` | 否 | 是 |
| `appleSleepingWristTemperature` | 夜间腕部温度（绝对值） | `°C` | `0` – `100` | 否 | 是 |
| `vo2Max` | 有氧适能 VO₂ max | `mL/kg/min` | `0` – `100` | 否 | 按需扩展 |
| `walkingSpeed` | 步行速度 | `m/s` | `0` – `100` | 否 | 按需扩展 |
| `walkingStepLength` | 步行步长 | `m` | `0` – `100` | 否 | 按需扩展 |
| `walkingAsymmetryPercentage` | 步态不对称 | `%` | `0` – `100` | 否 | 按需扩展 |
| `walkingDoubleSupportPercentage` | 双支撑时间比例 | `%` | `0` – `100` | 否 | 按需扩展 |
| `appleWalkingSteadiness` | 步行稳定性（iPhone 测得） | `%` | `0` – `100` | 否 | 按需扩展 |
| `runningSpeed` | 跑步速度 | `m/s` | `0` – `100` | 否 | 按需扩展 |
| `runningPower` | 跑步功率 | `W` | `0` – `100,000` | 否 | 按需扩展 |
| `runningStrideLength` | 跑步步长 | `m` | `0` – `100` | 否 | 按需扩展 |
| `runningVerticalOscillation` | 跑步垂直振幅 | `cm` | `0` – `1,000` | 否 | 按需扩展 |
| `runningGroundContactTime` | 跑步触地时间 | `ms` | `0` – `100,000` | 否 | 按需扩展 |

### 睡眠阶段枚举（`sleep[].stage`）

`awake`（清醒）、`inBed`（卧床）、`asleepCore`（核心睡眠）、`asleepDeep`（深度睡眠）、`asleepREM`（快速眼动）、`asleepUnspecified`（未分类睡眠）。

---

## 7. 调用示例

### `curl` 上传与查询

IP 自签名部署可将 VPS 的 `data/ip-https/server.crt` 通过可信方式复制到本机，并用 `--cacert` 校验；iPhone App 改为在设置中保存证书指纹，无需安装描述文件。使用系统已信任的证书时可省略 `--cacert`。

```bash
export HEALTH_BASE="https://VPS公网IP:3443"
export HEALTH_TOKEN="你的个人同步Token"
export HEALTH_CA="server.crt"

# 1. 上传昨日数据（标准 v1 JSON）
curl --fail-with-body \
  --cacert "$HEALTH_CA" \
  -H "Authorization: Bearer $HEALTH_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @watch-day.json \
  "$HEALTH_BASE/bridge/health/watch-day"

# 2. 获取已保存的当天数据（按用户最新数据所用时区计算今天）
curl --fail-with-body \
  --cacert "$HEALTH_CA" \
  -H "Authorization: Bearer $HEALTH_TOKEN" \
  "$HEALTH_BASE/bridge/health/watch-day"

# 3. 获取昨日刚同步的数据 / 最近一天数据 / 指定日期数据
curl --fail-with-body -H "Authorization: Bearer $HEALTH_TOKEN" "$HEALTH_BASE/bridge/health/watch-day?date=yesterday"
curl --fail-with-body -H "Authorization: Bearer $HEALTH_TOKEN" "$HEALTH_BASE/bridge/health/watch-day?date=latest"
curl --fail-with-body -H "Authorization: Bearer $HEALTH_TOKEN" "$HEALTH_BASE/bridge/health/watch-day?date=2026-11-25"
```

### Python 读取示例（供后续 AI 分析脚本使用）

```python
import requests

BASE = "https://VPS公网IP:3443"
TOKEN = "你的个人同步Token"

resp = requests.get(
    f"{BASE}/bridge/health/watch-day",
    params={"date": "yesterday"},  # 或 "today" / "latest" / "2026-11-25"
    headers={"Authorization": f"Bearer {TOKEN}"},
    verify="server.crt",
    timeout=15,
)
resp.raise_for_status()
payload = resp.json()

print("日期:", payload["data"]["date"])
print("步数:", payload["summary"]["metrics"].get("stepCount"))
print("睡眠:", payload["summary"]["sleep"])
```
