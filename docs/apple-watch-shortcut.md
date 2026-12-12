# Apple Watch 昨日健康数据：iPhone 快捷指令一键安装与自动化验收

这份说明对应项目内置的 Apple 已签名快捷指令 **`上传昨日AppleWatch健康.shortcut`**（`src/health-planner/shortcuts/health-watch-yesterday-to-bot.shortcut`），在 **iPhone** 上读取「健康」中已经由 Apple Watch 同步的样本，每天本地时间 **12:00** 静默向 Bot 提交**前一个自然日**的核心健康数据。它与现有的 3 个「Bot 记餐写回 Apple 健康」单向指令职责分离，互不干扰。

## 一键安装（推荐，无需手工搭建）

1. **获取安装包与凭据**：
   - 在 QQ 私聊 Bot 发送 `/健康 同步`（或群聊/私聊 `/健康 快捷指令`），机器人会直接发送包含 `上传昨日AppleWatch健康.shortcut` 在内的 4 个已签名 `.shortcut` 文件；私聊同时下发服务器地址与个人 Bearer Token。
   - 也可以在 iPhone Safari 打开 `<你的服务地址>/tools/health/` 下载 `/downloads/health-watch-yesterday-to-bot.shortcut`。
2. **导入时按提示配置**。
   - 第一步：粘贴服务器地址（如 `https://VPS公网IP:3443`）；
   - 第二步：粘贴私聊 `/健康 同步` 获取的个人同步 Token；
   - 第三步（可选）：Apple Watch 来源关键词，默认 `Watch` 即可匹配 `Apple Watch` / `XXX的 Apple Watch`（若手表自定义了不含 `Watch` 的名称，请在「健康 → 步数 → 数据来源」核对后填写）。
   - 第四步（可选）保留「分批」。如 iOS 忽略小时或分钟窗口，而且需要补传完整明细，可先开启系统的「允许共享大量数据」，再填「完整」。
3. **首次解锁手动授权**。在解锁状态手动运行一次，允许读取相应的健康类别。确认访问地址是自己的 HTTPS 地址后，可选择「始终允许」。快捷指令使用系统证书信任，不支持 App 内的证书指纹校验；IP 自签名证书未安装并启用完整信任时，请优先使用「健康同步」App。
4. **配置每天 12:00 自动执行**：在「快捷指令 → 自动化 → `+` → 特定时间」选择 **12:00、每天、立即运行**（关闭「运行前询问」），选择运行「上传昨日AppleWatch健康」。
   - 默认不传输入即自动上传**昨日**数据；如需补传任意历史某一天，可通过「运行快捷指令」传入 `yyyy-MM-dd` 文本。
   - 内置采集 **15 项 Apple Watch 核心指标**（步数、`Active Calories` 活动千卡、`Resting Calories` 静息千卡、步行+跑步距离、爬楼层数、锻炼分钟、站立分钟、心率、静息心率、HRV、步行平均心率、血氧、呼吸频率、夜间腕温、睡眠阶段），使用目标日窗口。累计指标按小时聚合（`Group by: Hour`）。其他指标每次最多查询 80 条，达到上限就重查更短的时间窗，先缩到一小时，再缩到一分钟。分批合并为一次上传，服务端完成来源筛选、单位换算和睡眠裁剪。
   - 所有项目顺利上传时静默结束。部分指标无法完整读取时，上传其余指标后提示缺失项。服务器会保留同日缺失项之前已上传的记录。

> 若需要额外采集跑步动力学或有氧适能等扩展指标，可在 iPhone 快捷指令编辑器里复制任意一个指标块并更换健康类型，服务端已原生支持 [指标字典](apple-watch-metrics.md) 中的全部 26 项数量指标 + 睡眠 + 锻炼；下方也保留完整的手工搭建参考与排查清单。

若通知显示「一分钟查询达到 80 条上限」「iOS 返回了查询时间窗外的样本」或字段数量不一致，分批模式会跳过这一整项。需要补传时，在 iPhone 打开「设置 → App → 快捷指令 → 高级 → 允许共享大量数据」，在上传快捷指令顶部把第 4 个文本改成「完整」，解锁后重跑。较早系统可从「设置 → 快捷指令 → 高级」进入。完整模式会让 iOS 一次查询整天的原始样本，受系统权限和设备性能限制。运行后可用 `GET /bridge/health/watch-day?date=yesterday` 核对具体指标。[Apple：允许共享大量数据](https://support.apple.com/en-gb/guide/shortcuts/apd961a4fc65/ios)

## 先决条件与权限

1. 在 iPhone「健康」中确认手表样本已经出现，尤其检查睡眠与活动数据的**数据来源与访问权限**。首次安装后，在「快捷指令」里**手动运行一次**，逐项允许健康读取和访问服务地址；需要时选择「始终允许」。不要把第一次权限弹窗留给次日中午的锁屏自动化。[Apple：快捷指令隐私权限](https://support.apple.com/guide/shortcuts/apd961a4fc65/ios)
2. 私聊 Bot 发送 `/健康 同步` 获取个人 Bearer Token；仅存于本人手机的快捷指令或私有配置文件，不放进 QQ 群、截图、iCloud 分享链接或仓库。地址用能从 iPhone 访问且系统信任证书的 HTTPS Bot 地址，例如 `https://VPS公网IP:3443/bridge/health/watch-day`。
3. 健康读权限按系统实际列出的类型逐项批准。设备、地区、iOS/watchOS 版本及硬件能力不同，部分类型可能没有样本或根本不出现在「查找健康样本」类型选择器中。**未读到的类型省略，不能填零或空数组来代表零值。**「查找健康样本」是 Apple 文档列出的原生查找动作；Apple 也确认其可返回核心、深睡、REM 阶段，但未承诺每种 HealthKit 类型都能在快捷指令中选择。[Apple：查找与筛选动作](https://support.apple.com/guide/shortcuts/apd3c845e881/ios) · [Apple：睡眠阶段支持](https://support.apple.com/en-us/101583)

## 请求契约

`POST /bridge/health/watch-day`，请求头 `Authorization: Bearer <个人同步 Token>`，`Content-Type: application/json`。成功返回 `{"ok":true,"date":"YYYY-MM-DD"}`。只读核查可用 `GET /bridge/health/watch-day?date=YYYY-MM-DD`（亦支持 `date=today`、`date=yesterday`、`date=latest`，或省略 `date` 查询当地今天），返回 `{"ok":true,"data":…, "summary":…}`。管理后台管理员亦可调用 `GET /api/health-monitor/watch-day?userId=<QQ>&date=today|yesterday|latest|YYYY-MM-DD`。

服务端同时支持两种请求体：
1. **标准 v1 样本数组格式**（下方示例，适用于自定义脚本或手工快捷指令）；
2. **快捷指令列式上报格式**（`format: "shortcut-columns"`，内置已签名快捷指令默认使用）：每个指标发送换行分隔的 `starts`、`ends`、`values`、`units`、`sources` 列，由服务端自动按 `watchSource` 筛选手表来源、换算单位、按当地日界与睡眠窗口裁剪后再经同一 v1 校验入库。

响应来自服务端；快捷指令须核对 `ok` 与 `date`，不要仅凭 HTTP 动作执行完毕就记为成功。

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
        {"start":"2026-11-25T08:00:00+08:00","end":"2026-11-25T08:05:00+08:00","value":370,"source":"Apple Watch"}
      ]
    }
  },
  "sleep": [
    {"start":"2026-11-24T23:00:00+08:00","end":"2026-11-25T06:30:00+08:00","stage":"asleepCore","source":"Apple Watch"}
  ],
  "workouts": [
    {"start":"2026-11-25T18:00:00+08:00","end":"2026-11-25T18:35:00+08:00","type":"Outdoor Walk","source":"Apple Watch","durationMin":35}
  ]
}
```

实际上传**只包含设备确实读到的类型**。根级 `sleep`、`workouts` 没有数据时可省略；至少要有一项非空指标、睡眠或锻炼，服务端会拒绝全空请求。重传时非空指标逐指标替换，空数组或省略不删除已有数据。因此补传一项新指标时，可只提交该项；要清除某天的记录须走明确的数据管理操作，不能靠空数组。所有值均为原始样本值及指定单位，不把多个来源先盲目求和。

| `metrics` key | 单位 | 在「查找健康样本」中找相应健康类型 |
| --- | --- | --- |
| `stepCount` | `count` | 步数 / Steps |
| `activeEnergyBurned`、`basalEnergyBurned` | `kcal` | 活动能量、静息能量 |
| `appleExerciseTime`、`appleStandTime` | `min` | 锻炼时间、站立时间 |
| `distanceWalkingRunning` | `km` | 步行 + 跑步距离 |
| `flightsClimbed` | `count` | 已爬楼层 |
| `heartRate`、`restingHeartRate` | `bpm` | 心率、静息心率 |
| `walkingHeartRateAverage`、`heartRateRecoveryOneMinute` | `bpm` | 步行平均心率、运动后一分钟心率恢复 |
| `heartRateVariabilitySDNN` | `ms` | 心率变异性（SDNN） |
| `oxygenSaturation` | `%` | 血氧饱和度；若设备返回 0–1 比例，先乘 100 |
| `respiratoryRate` | `breaths/min` | 呼吸频率 |
| `appleSleepingWristTemperature` | `°C` | 睡眠手腕温度的**绝对摄氏值**；不要把健康 App 显示的相对基线偏差当绝对温度 |
| `vo2Max` | `mL/kg/min` | 有氧适能 / 最大摄氧量 |
| `walkingSpeed`、`walkingStepLength` | `m/s`、`m` | 步行速度、步长 |
| `walkingAsymmetryPercentage`、`walkingDoubleSupportPercentage`、`appleWalkingSteadiness` | `%` | 步态不对称、双支撑、步行稳定性；比例值按设备实际返回值换算 |
| `runningSpeed`、`runningPower`、`runningStrideLength` | `m/s`、`W`、`m` | 跑步速度、功率、步幅 |
| `runningVerticalOscillation`、`runningGroundContactTime` | `cm`、`ms` | 跑步垂直振幅、触地时间 |

表中是服务端接受的 key 与单位，不代表每款设备都能在快捷指令里读取全部类型。`appleWalkingSteadiness` 主要由随身携带的 iPhone 测得，不能标成 Apple Watch 独有数据。运动后的恢复数据如果设备只在健康 App 中展示摘要、没有可选原始样本类型，就不要凭空构造 `metrics` key。`workouts` 记录原始锻炼类型和起止时间；距离、活动能量、时长仅在能可靠读取时附 `distanceKm`、`activeEnergyKcal`、`durationMin`。

## 在快捷指令中搭建

以下动作名称以简体中文 iOS 为参考；系统语言和版本可能略有不同。建议先只做 `stepCount`、睡眠与一项心率，成功后再复制「单指标采集块」逐项增加。Apple 的「重复每一项」可逐条处理列表，「获取 URL 内容」的 POST 请求体可发送文件。[Apple：处理列表](https://support.apple.com/guide/shortcuts/apd9ba41d21b/ios) · [Apple：POST 请求体](https://support.apple.com/guide/shortcuts/apd58d46713f/ios)

### A. 日期与配置

1. 新建快捷指令「上传昨日 Apple Watch 健康」。顶部用「文本」保存服务地址和个人 Token，再「设定变量」命名 `ServerURL`、`HealthToken`。不要放「请求输入」动作，否则无法静默运行。
2. 「当前日期」→「调整日期」减 1 天→ `TargetDate`。以 iPhone 当前时区的**本地公历日**为准，用「格式化日期」自定义 `yyyy-MM-dd` 生成 `date`。必须是小写 `yyyy`；`YYYY` 是周所属年，跨年时可错一天/错一年。[Apple：自定义日期格式](https://support.apple.com/guide/shortcuts/apd8d9b19184/ios)
3. 优先对「当前日期」使用「格式化日期 → 自定义格式 `VV`」取得当前 IANA 时区名（如 `Asia/Shanghai`），设为 `timeZone`；Apple 快捷指令的自定义格式遵循 Unicode 日期格式，`VV` 是时区标识符。首次运行用「快速查看」确认实际结果为 `UTC` 或形如 `地区/城市`，且与 iPhone 设置的时区相符。若该设备只返回 `GMT+8`、空值或别的非 IANA 文本，改用明确的「文本」常量，并在旅行/设备时区变更后更新；校验不通过时停止上传。iPhone 时区、`timeZone` 和日期窗口必须一致。系统若使用非公历历法，先改为公历或停止自动化并人工验证日期；不要把本地日期直接当 UTC 日。
4. 对 `TargetDate` 执行「调整日期 → 获取一天的开始」得到 `DayStart`；对它「加 1 天」得到 `DayEnd`。将目标日与前一日分别格式化为 `yyyy-MM-dd`，各用「文本」拼上空格和 `18:00`，再用「日期 → 指定日期」解释为设备当地时间。使用半开区间 `[DayStart, DayEnd)`。普通指标和锻炼以**样本开始时间**落在该区间为准。睡眠另用 `SleepStart` = `TargetDate` 前一日 18:00，`SleepEnd` = `TargetDate` 当日 18:00。由于上传在次日中午进行，目标日睡眠窗口已经结束。不要用“最近 24 小时”替代这两个窗口。
5. 时间戳用「格式化日期」自定义 `yyyy-MM-dd'T'HH:mm:ssZZZZZ`，应产生带时区偏移的 ISO 文本，例如 `+08:00`。手动验收时检查夏令时地区的偏移，并检查跨年日期。`collectedAt` 取本次执行的当前时间。

### B. 单指标采集块（每种可选类型复制一次）

1. 「查找健康样本」选择**一个具体类型**。不要启用「限制」或“只取最新一条”；否则会丢失全天序列。先用它能提供的起始时间筛选缩小范围；若过滤器只支持日期而不支持精确边界，可查更宽范围，之后在「重复每一项」里做 `DayStart ≤ 开始时间 < DayEnd` 判断。
2. 在每个类型块开始时加一个**空「列表」**（删掉列表动作的默认项）并「设定变量」为 `SamplesForType`，另用「数字 0 → 设定变量」为 `SampleCount`。在「重复每一项」里，从当前样本用「获取健康样本的详细信息」分别取开始时间、结束时间、值和**来源**。若此版本动作没有来源属性，或来源为空，跳过该类型，不能填 `unknown` 并伪称手表数据。
3. 首次对照「健康 → 该类型 → 数据来源与访问权限」记录手表实际的来源名。循环里用「如果」只保留与这台 **Apple Watch** 来源名一致的样本；iPhone、第三方 App、手工录入均跳过。如果来源文本是设备名而非通用“Apple Watch”，用设备上看到的准确文本配置筛选。数值必须是有限数字且单位可转换；`NaN`、文字、空白跳过。真实零值允许，不能拿零当“没读到”的占位。
4. 对通过筛选的样本用「字典」分别加入 `start`、`end`、`value`、`source` 四个键；`start/end` 接格式化后的 ISO 文本，`value` 接数值变量，`source` 接原始来源文本。用「添加到变量 `SamplesForType`」加入这**一个字典**，`SampleCount` 加 1。循环结束后仅在 `SampleCount > 0` 时建立 `MetricItem` 字典（`unit` 为文本、`samples` 为 `SamplesForType` **列表**），再用「设定字典值」把该 `MetricItem` 写入根 `Metrics` 字典对应 key。即使只读到一条，也保持 `samples:[{…}]` 数组；不要把单条字典直接赋给 `samples`。各类型单位按表转换，例如米→千米、0–1→百分数。Apple 健康的数据来源优先级与原始样本并非一回事；健康 App 可以按类型调整来源顺序，但这不保证自行汇总原始样本时自动去重。[Apple：健康数据来源优先级](https://support.apple.com/en-us/108779)

### C. 睡眠与锻炼

1. 睡眠用「查找健康样本」选择睡眠分析/阶段，查询与 `[SleepStart, SleepEnd)` **相交**的样本：条件 `sample.start < SleepEnd && sample.end > SleepStart`。仅按开始日查找会漏掉前夜 23:00 开始、目标日早晨结束的睡眠。若查找动作不能直接表达“相交”，先查更宽的前日和目标日，再在循环内判断。
2. 睡眠块同样先建空「列表」变量 `SleepItems` 和计数器。每条先核对来源为该 Apple Watch，再剪裁为 `start = max(sample.start, SleepStart)`、`end = min(sample.end, SleepEnd)`；若剪裁后 `end ≤ start` 则跳过。用一串「如果」将动作返回的中文/英文阶段映射成固定值：`清醒/Awake → awake`、`卧床/In Bed → inBed`、`核心/Core → asleepCore`、`深度/Deep → asleepDeep`、`快速眼动/REM → asleepREM`、`睡眠/Asleep/Unspecified → asleepUnspecified`。不认识的阶段跳过并记录待核对，不能把未知阶段猜成深睡。每个片段用「字典」建 `{start,end,stage,source}`，再「添加到变量 SleepItems」；仅非空时放入根字典。不要把 `inBed` 同时算成睡着，也不要把睡眠阶段相加后再加一遍“睡眠总时长”。跨午夜、晚起以及目标日午睡都可落入同一窗口。
3. 锻炼块也先建空列表和计数器；如系统提供可读取的锻炼列表/样本，则只收该 Apple Watch 来源、开始时间在目标日的样本，保留起止、动作返回的非空原始 `type`、`source`，可读到的数值才附可选字段。逐条「字典」→「添加到变量」，非空才写入根字典。某些 iOS 版本可能无法通过原生「查找健康样本」获得完整 Workout 对象；缺失时省略 `workouts`，不要用活动能量样本推测一场锻炼。

### D. 发送与回执

1. 开始采集前建空「字典」并设为 `Metrics`；各块用「设定字典值」后务必把其**输出重新设为 `Metrics`**，否则后续块可能仍读到旧字典。根「字典」加入 `schemaVersion`（数字 1）、`date`、`timeZone`、`collectedAt`、`metrics`（`Metrics` 字典），以及计数器非零时的 `sleep`/`workouts` 列表；每次设字典值后同样保存新的输出。用所有计数器之和判断至少一条，否则「停止此快捷指令」，避免全空请求。
2. 对根字典执行「从输入中获取文本 / Get Text from Input」（在编辑器中显示为 **Get Text from Dictionary**），取得 UTF-8 JSON 文本；首次解锁调试时临时加入「快速查看」，验证后删除该动作。检查开头为 `{`、`samples`/`sleep`/`workouts` 即使只有一条仍带 `[...]`、数字没有引号。然后「URL」使用 `ServerURL`；「获取 URL 内容」设 `POST`，请求体选择**文件 / File**，文件输入为刚获得的 JSON 文本，增加请求头 `Authorization: Bearer <HealthToken>` 与 `Content-Type: application/json`。不要改用 POST 的表单键值，也不要把整段 JSON 再包成字符串。调试只发到自己的 Bot 端点，再用本接口 GET 核查，无需第三方测试站点。[Apple：请求体可发送文件](https://support.apple.com/guide/shortcuts/apd58d46713f/ios)
3. 从响应取 `ok` 与 `date`，两者正确才算提交成功。调试阶段可用「显示通知」报告目标日和成功/失败；确认后台无误后移除成功通知，保留错误记录到本机私有文件或使用系统快捷指令运行历史排查。失败时**不要推进本地成功标记**。注意快捷指令的健康读取或网络动作可能直接报错并中断，后续「如果为空」未必能接住该错误；只在动作成功但读出空列表时跳过该类型，硬错误要查运行历史并人工补传。

## 每天 12:00 静默运行

在 iPhone「快捷指令 → 自动化」添加「特定时间 / Time of Day」，设 **12:00、每天**，执行「上传昨日 Apple Watch 健康」。选择「立即运行」；较旧系统关闭「运行前询问」。在该快捷指令的详情/隐私中打开「锁定时允许运行」（若该开关出现）。「特定时间」属于 Apple 官方列出的可免确认自动化，但**动作本身仍可能要求首次授权**。先在**解锁状态**手动运行并完成所有权限弹窗；再用自动化的实际定时触发核查锁屏结果和服务端日期，不能把手动点按快捷指令当作锁屏自动化验收。[Apple：定时触发](https://support.apple.com/guide/shortcuts/apd932ff833f/ios) · [Apple：免询问运行与锁屏许可](https://support.apple.com/guide/shortcuts/apdfbdbd7123/ios)

“静默”指无交互确认或成功通知；不保证 iPhone 关机、无网、低电、权限变化、健康尚未同步或系统延后执行时准点送达。Apple 明确说明设备锁定时受保护的 HealthKit 数据可能不可查询，返回 `errorDatabaseInaccessible`；「锁定时允许运行」只允许启动快捷指令，**不能解除健康数据库保护**。锁屏失败先看自动化是否启用、权限是否在解锁状态授予，再解锁补传。若设备实际测试反复因锁屏健康读取失败，则保留中午触发作为尝试，并增加解锁后的无交互补传触发，不承诺 12:00 已成功入库。不要把 Token 放到错误通知内容里。[Apple Developer：锁屏时健康数据不可读取](https://developer.apple.com/documentation/healthkit/hkerror/code/errordatabaseinaccessible)

## 补传、幂等与多来源验收

- 主快捷指令开头读取「快捷指令输入」：为空时目标日取昨天；非空时只接收严格 `yyyy-MM-dd`，用「获取日期」解析后再「格式化日期 `yyyy-MM-dd`」与原文本比较，不相同则停止。创建另一个「补传 Apple Watch 健康」入口：先用「请求输入」询问目标日，再「运行快捷指令」把日期文本传给主快捷指令；**只有这个手动入口**需要对话框。另建一个无需提问的「补传昨日 Apple Watch 健康」入口，直接「运行快捷指令」且不传输入；可在「快捷指令 → 自动化」为「打开指定 App」或「连接家中 Wi-Fi」设置「立即运行」并调用它，在中午锁屏读取失败后、解锁使用手机时重试。额外触发与中午触发可重复调用，同日幂等。触发条件须由用户依实际习惯选择，不能保证一定发生。[Apple：可自动运行的 App/Wi-Fi 触发](https://support.apple.com/guide/shortcuts/apdfbdbd7123/ios)
- 同一 `date` 反复提交是正常补传路径。服务端以用户 + 日期归档，并对**非空指标逐项替换**；本地无需靠“已上传”标记阻止重试。重试必须发送相同日期窗口、同一时区和同一单位。若首次只采到部分指标，后续提交新增非空指标会补齐；空字段不会抹去已有值。
- 运行后用带 Token 的 `GET /bridge/health/watch-day?date=YYYY-MM-DD` 核对 `data` 和 `summary`，不要只看快捷指令的成功提示。检查边界日（午夜前后、跨月/跨年）、前夜睡眠、午睡、无锻炼日，以及 Watch 暂未同步后补传。
- 默认**只上传所选 Apple Watch 来源**，iPhone、第三方、手工录入及来源不明样本均跳过。若同一人的两块手表或不同应用重复写入同一时段，不可简单相加；服务端拒绝同一类别混入多个来源，并按实际时刻、数值和来源去除完全相同的数量样本。持续心率的同时间同数值重复记录也应去重。想纳入 iPhone 测得的步行稳定性时，需要另作明确的来源选择并在 `source` 保留实际 iPhone 名称，不可混称手表数据。
- 快捷指令没有 Apple 官方保证的“遍历所有健康类型”通用动作，也不能保证每种 HealthKit 类型在类型选择器、属性提取、后台锁屏运行中可用。实际设备上无法读取的类型应留空并在验收清单注明；若必须覆盖全部 HealthKit 类型、完整来源元数据和稳健后台调度，需要专门 iOS App 的 HealthKit 实现。[Apple：查找动作范围](https://support.apple.com/guide/shortcuts/apd3c845e881/ios)

## 实际设备验收

先在解锁状态运行一次，检查健康读取与网络权限、JSON 类型、服务端 `ok/date` 和 GET 回读。随后在设备锁屏时等一次**真正的** 12:00 自动化，检查快捷指令运行历史及 GET 回读；若读取被系统保护阻止，解锁后运行无交互补传入口。最后选一个跨午夜睡眠、一个仅一条心率样本的日期，核对数组形状、睡眠剪裁和 Watch 来源；在手表同步延迟后重传同一天，核对非空指标替换与未提交指标保留。无法在本机代替 iPhone 进行这些 HealthKit 授权和锁屏验证。
