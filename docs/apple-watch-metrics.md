# Apple Watch 与 Apple 健康指标参考

本文供健康饮食管家的 Apple 健康读取设计、字段校验和解读文案使用。核对日期：2026-11-26。Apple Watch、iPhone、第三方应用和手动录入都可能向“健康”写入样本；字段的存在不证明样本来自手表。以下是数据字典和产品解释，不构成诊断。

## 读取能力与证据等级

| 结论 | 证据等级 | 对本项目的含义 |
|---|---|---|
| Apple 健康能展示相应类别，HealthKit 定义了相应样本类型 | Apple 官方已证实 | 说明系统内有该类型；不说明本项目快捷指令能选到、能获得授权、能读到非空数据。 |
| “快捷指令”有原生“查找健康样本”动作，可检索和排序设备上的健康样本 | Apple 官方已证实 | 存在 iPhone 端原生读取路径；它与 HealthKit 开发框架是不同的入口。已有三个快捷指令仅做 VPS → 健康写回，不能据此声称已实现读取。 |
| 某个具体健康类型能由本机“查找健康样本”选择，并返回所需时间、数值、单位、来源 | 待逐机验证 | 按 iOS 版本、语言、设备和权限逐项实测；不能用 HealthKit 类型列表代替快捷指令动作列表。无法选取、无法验证手表来源或没有授权时省略该键，不发送零值或空样本冒充读数。 |
| 原生 HealthKit App 能读取获授权的类型 | Apple 官方已证实，但属另一实现路线 | 如需稳定覆盖更多类型，可开发 iOS App 并申请逐类型读取权限；不能把这项能力归给快捷指令。拒绝权限、只开放有限历史、设备无数据都可导致查不到。 |

依据：[快捷指令“查找与筛选”动作](https://support.apple.com/guide/shortcuts/intro-to-find-and-filter-actions-apd3c845e881/ios)、[HealthKit 数据类型](https://developer.apple.com/documentation/healthkit/data-types)、[HealthKit 授权说明](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)、[项目现有单向写回说明](health-planner.md#apple-健康快捷指令qq-直发与桥接接口)。

本机 macOS 的 `/System/Library/PrivateFrameworks/ActionKit.framework/Versions/A/Resources/WFHealthKitConstants.plist` 只列了快捷指令健康动作使用的单位（如 `kcal`、`%`、`m/s`），没有逐项健康样本选择器类型；它不能证明 iPhone 上某项可直接读取。下表“常见”是实现优先级，不是已通过设备验收。

## 产品功能与数据关系

- **Apple Intelligence / Workout Buddy**：Apple 的运动语音激励功能，用当前运动和运动历史实时生成进度及里程碑提示；不是一个叫“AI 健康分”的原始测量指标。Apple 当前列出的使用条件包含适用系统、配对支持 Apple Intelligence 的 iPhone、蓝牙耳机及特定语言/地区，不能推断所有用户均可用。[Apple Watch 使用指南](https://support.apple.com/guide/watch/apd65c7938e6/watchos)
- **Vitals（生命体征）**：把睡眠时的心率、呼吸频率、腕温、血氧（可用地区/机型）和睡眠时长与个人典型范围比较；部分新机型展示项还包括 HRV 或日间数据。它是基线解读层，不是单个原始样本。缺乏佩戴夜数、皮肤接触不良或功能地区限制时会缺项；其提示不能当诊断。[Apple Watch 使用指南](https://support.apple.com/guide/watch/vitals-apd15aa7ed96/watchos)
- **训练负荷**：Apple 把最近 7 天的运动强度与时长同此前 28 天比较，给出相对“远低于”到“远高于”的等级。不能仅由 `activeEnergyBurned` 或一天步数精确复刻；本项目可展示运动与消耗趋势，但不得把自算值命名为 Apple 训练负荷。[Apple Watch 使用指南](https://support.apple.com/guide/watch/apde4c07a6cf/watchos)
- **睡眠**：手表估计清醒、快速眼动、核心、深睡等阶段；睡眠得分是 Apple 结合睡眠时长、入睡时间一致性和中断形成的 0–100 分。阶段是估计，睡眠得分不是各阶段分钟数的简单和。[睡眠跟踪](https://support.apple.com/guide/watch/track-your-sleep-crpxel1lvun9/watchos)、[睡眠得分](https://support.apple.com/guide/watch/apded441a669/watchos)
- **Readiness（准备度）**：Apple 官方当前指南列出 Series 12 / Ultra 4、13 岁以上的 0–10 分功能，综合活动（含训练负荷和努力评分）、日夜生命体征及睡眠分，日间也会更新。Vitals 基线至少需最近 49 夜中佩戴 7 夜。属于 Apple 衍生评分，不能由本项目少量样本复刻，也不能把普通疲劳提示称为 Apple Readiness。[Apple Watch 指南](https://support.apple.com/guide/watch/readiness-flx4gnzby346/watchos)、[评分解释](https://support.apple.com/en-us/128112)

## 传输约定

数量样本使用 `metrics.{key}: {unit, samples:[{start,end,value,source}]}`。`start`/`end` 为含时区的 ISO 8601 时间，`value` 为有限数。**本项目默认仅提交已实际验证为手表来源的样本**；`source` 填设备实际来源名。来源不可核实时跳过该样本，不传 `unknown`。同一指标类别、`sleep`、`workouts` 各自只接受单一来源；重复样本由时间、数值、来源去重，不需要额外 ID。睡眠阶段与运动记录分别传 `sleep`、`workouts` 数组。

`date` 为 `timeZone` 指定 IANA 时区的目标日。普通指标和运动按**开始时间**属于该日的半开窗口 `[date 00:00, 次日 00:00)` 归档；瞬时数量样本允许 `start=end`。睡眠窗口严格为 `[前一日 18:00:00.000, date 18:00:00.000)`，上传前将与窗口相交的睡眠片段裁剪到边界内。窗口由目标时区转换为实际时刻，不能用固定 UTC 偏移或“最近 24 小时”替代。根级含 `schemaVersion=1`、`date`、`timeZone`、`collectedAt`；无数据的类别省略。

规范单位固定为下表；百分比一律用 **0–100 的 `%`**，不可把 HealthKit 百分比对象可能返回的 0–1 比值直接当 0–100 使用。加总型指标对本项目已接收的样本求和；离散型指标取范围、均值或最新值。摘要为 `count`、`min`、`max`、`avg`、`latest`，`sum` 仅用于可加总指标。缺测为缺测，不能作 0；缺失的运动时长、距离或能量摘要为 `null`，不拿墙钟时长代替。图表保留来源和采样时间。

## 指标字典

“来源”描述健康系统中该类型的常见生成设备；本项目接收时按前述来源规则筛选。除注明外，下列 `key` 与 Apple [HealthKit 类型清单](https://developer.apple.com/documentation/healthkit/data-types)一致。“健康有类型”属于 Apple 官方已证实；表内所有具体快捷指令可读性仍待目标 iPhone 验证。

| 稳定 key | 中文含义 / 规范单位 | 聚合与用途 | 快捷指令读取状态 | 常见来源、局限 |
|---|---|---|---|---|
| `stepCount` | 步数，`count` | 每日去重汇总；活动趋势 | 常见类型，待本机确认 | 手表、iPhone；多来源重叠需由健康来源优先级或去重规则解决。 |
| `distanceWalkingRunning` | 步行和跑步距离，`km` | 每日汇总；出行/跑量 | 常见类型，待本机确认 | 手表、iPhone；不能与独立运动距离无条件再加。 |
| `flightsClimbed` | 爬楼层数，`count` | 每日汇总；日常活动 | 常见类型，待本机确认 | 设备估计，楼层高度和场景会影响结果。 |
| `activeEnergyBurned` | 活动能量，`kcal` | 每日汇总；热量支出 | 常见类型，待本机确认 | 运动和日常活动估算，不能当精确摄入或运动量。 |
| `basalEnergyBurned` | 静息能量，`kcal` | 每日汇总；与活动能量组成估算总消耗 | 常见类型，待本机确认 | 估算值；不要与 BMR 公式结果再次相加。 |
| `appleExerciseTime` | 达到运动判定的时间，`min` | 每日汇总；运动圆环趋势 | 常见类型，待本机确认 | 不等同全部运动记录时长。 |
| `appleStandTime` | 站立/活动时间，`min` | 每日汇总；久坐参考 | 常见类型，待本机确认 | 与“站立小时”类别是不同类型，不替换为小时数。 |
| `heartRate` | 心率，`bpm` | 分时段范围、均值；运动或夜间趋势 | 常见类型，待本机确认 | 间歇测量；采样密度随活动变化，日均值不等于静息心率。 |
| `restingHeartRate` | 静息心率，`bpm` | 每日最新/趋势 | 常见类型，待本机确认 | Apple 会随当天资料增加而修正甚至替换估计。[类型说明](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/restingheartrate) |
| `heartRateVariabilitySDNN` | 心率变异性 SDNN，`ms` | 夜间或多日趋势 | 健康有类型，快捷指令待本机确认 | SDNN 与其他 HRV 算法不可混用；受测量场景影响。[类型说明](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/heartratevariabilitysdnn) |
| `walkingHeartRateAverage` | 步行平均心率，`bpm` | 步行期趋势 | 健康有类型，快捷指令待本机确认 | 不是全天平均心率；样本不一定每日都有。 |
| `heartRateRecoveryOneMinute` | 运动后 1 分钟心率下降量，`bpm` | 每次运动/长期趋势 | 健康有类型，快捷指令待本机确认 | 保留变化量及其符号，区别于运动结束时的绝对心率；HealthKit 将样本单位定义为 count。[类型说明](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/heartraterecoveryoneminute) |
| `oxygenSaturation` | 血氧饱和度，`%` | 同场景范围/趋势 | 版本/机型/来源受限，待本机确认 | 机型与地区限制，佩戴/运动影响读数；缺测非 0。美国部分型号 Vitals 无此项。[Vitals](https://support.apple.com/guide/watch/vitals-apd15aa7ed96/watchos) |
| `respiratoryRate` | 呼吸频率，`breaths/min` | 夜间趋势/范围 | 常见类型，待本机确认 | 睡眠时检测为常见场景；不用于诊断。[睡眠跟踪](https://support.apple.com/guide/watch/track-your-sleep-crpxel1lvun9/watchos) |
| `appleSleepingWristTemperature` | 夜间腕部温度绝对值，`°C` | 每夜样本/个人趋势 | 版本/机型/来源受限，待本机确认 | **HealthKit 存绝对值，健康 App 显示相对个人基线变化**；两者不可混传。需支持的手表与睡眠跟踪，非体温计。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/applesleepingwristtemperature)、[用户说明](https://support.apple.com/102674) |
| `vo2Max` | 心肺适能 VO₂ max 估计，`mL/kg/min` | 长期趋势/最新值 | 健康有类型，快捷指令待本机确认 | 估计最大摄氧量，不是现场测得；不是每天都有。 |
| `walkingSpeed` | 平地稳定步行速度，`m/s` | 步态趋势 | 健康有类型，快捷指令待本机确认 | 仅符合采样条件的步行，不能代替跑速。 |
| `walkingStepLength` | 步行步长，`m` | 步态趋势 | 健康有类型，快捷指令待本机确认 | 与跑步步长不同；采样条件影响可用性。 |
| `walkingAsymmetryPercentage` | 左右步态不对称比例，`%` | 长期趋势 | 健康有类型，快捷指令待本机确认 | 不等于“患病概率”，采样缺失不可解释为 0。 |
| `walkingDoubleSupportPercentage` | 双脚同时触地时间比例，`%` | 长期趋势 | 健康有类型，快捷指令待本机确认 | 场景和步速会影响；不能单项判断风险。 |
| `appleWalkingSteadiness` | 步行稳定性评分，`%` | 周级别趋势/最新值 | 版本/机型/来源受限，待本机确认 | **由 iPhone 近腰部携带时计算，不是手表直接测得**；样本通常约每 7 天产生，资料不足可更久；HealthKit 原值为 0–1，入库换算至 0–100。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/applewalkingsteadiness) |
| `runningSpeed` | 跑步速度，`m/s` | 运动期趋势 | 版本/机型/来源受限，待本机确认 | 适用跑步运动，不能与步行速度混合。 |
| `runningPower` | 跑步功率，`W` | 运动期趋势 | 版本/机型/来源受限，待本机确认 | 部分手表的户外跑生成；估算强度，非电能消耗。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/runningpower) |
| `runningStrideLength` | 跑步步长，`m` | 运动期趋势 | 版本/机型/来源受限，待本机确认 | 部分手表户外跑生成；可能经 HealthKit 合并。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/runningstridelength) |
| `runningVerticalOscillation` | 跑步垂直振幅，`cm` | 运动期趋势 | 版本/机型/来源受限，待本机确认 | 骨盆每步上下位移；部分手表户外跑生成，可能合并样本。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/runningverticaloscillation) |
| `runningGroundContactTime` | 跑步触地时间，`ms` | 运动期趋势 | 版本/机型/来源受限，待本机确认 | 每步脚与地面接触时间；部分手表户外跑生成，可能合并样本。[开发文档](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/runninggroundcontacttime) |

## Apple 衍生分数与状态：暂不作为原生上传字段

| 项目 | 单位、聚合与作用 | 原生读取证据与替代展示 |
|---|---|---|
| 运动努力评分 `workoutEffortScore` | 每次运动的 1–10 级主观/估计努力评分；逐次展示和长期趋势，不能按天直接求和。 | HealthKit 有相应类型，但“查找健康样本”是否支持未证实。保留 `workouts` 的运动时长及能量，按起止时间关联 `heartRate` 样本，不标成 Apple 努力评分。[HealthKit 类型](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier/workouteffortscore) |
| Apple 训练负荷 | “远低于”至“远高于”的相对等级；近 7 天对此前 28 天；用于安排训练。 | Apple 官方证实界面与算法描述，未证实快捷指令有直接读出的专用样本。可并列展示 7/28 天运动次数、时长和活动能量的原始趋势，名称注明是本项目汇总，不称 Apple 训练负荷。[Apple 指南](https://support.apple.com/guide/watch/apde4c07a6cf/watchos) |
| Vitals 偏离典型范围 | 典型/偏离等状态，无物理单位；按夜或按日查看，不相加；用于发现多项同时偏离。 | Apple 官方证实界面会基于个人基线提醒，但未证实快捷指令直接读取其偏离结论。替代为夜间心率、呼吸率、血氧、腕温等原始时间序列及个人趋势，不能复刻 Apple 的典型范围。[Apple 指南](https://support.apple.com/guide/watch/vitals-apd15aa7ed96/watchos) |
| Apple 睡眠分 | 0–100 分，每主夜一个分数，按夜趋势；综合时长、一致性和中断。 | 官方证实 App 展示，未证实快捷指令可直接读取评分。替代为睡眠阶段并集分钟数及 `totalAsleepMin`，不命名为 Apple 睡眠分。[Apple 指南](https://support.apple.com/guide/watch/apded441a669/watchos) |
| Apple Readiness / 准备度 | 0–10 分，日内可变化；查看当前状态与趋势，不能相加。 | 官方证实限支持机型且综合活动、Vitals、睡眠，未证实快捷指令可直接导出此分。替代为分别展示可读的睡眠、体征和活动，不生成“Apple Readiness”假分。[Apple 指南](https://support.apple.com/guide/watch/readiness-flx4gnzby346/watchos) |

## 睡眠与运动记录

`sleep` 记录健康的 `sleepAnalysis` 区间，阶段 key 固定 `awake`、`inBed`、`asleepCore`、`asleepDeep`、`asleepREM`、`asleepUnspecified`，并保留 `start`、`end`、`source`。**Apple 明确确认 iOS 16.2 起原生“查找健康样本”可以返回核心、深睡和 REM 阶段。** 在目标 iPhone 上仍需核对手表来源、授权和样本是否齐全。目标日使用前一日 18:00 至当日 18:00 的窗口，同一阶段重叠区间做并集；`inBed` 包含睡眠时间，不能与各睡眠阶段相加。`totalAsleepMin` 由睡着阶段（Core、Deep、REM、Unspecified）的区间并集计算。[HealthKit 类型](https://developer.apple.com/documentation/healthkit/data-types)、[Apple 睡眠阶段说明](https://support.apple.com/en-us/101583)、[Apple 睡眠说明](https://support.apple.com/108906)

`workouts` 记录每次运动的原始类型、起止时间、时长、距离、活动能量、来源等实际可得字段。类型保留设备返回文本，避免跨语言字符串硬编码为封闭枚举；单次运动能量已可能计入全天活动能量，汇总时不可双计。**快捷指令能否读取完整运动对象、运动努力评分和训练负荷均待目标机确认**；无法读取时省略，不从运动次数、卡路里或心率推断 Apple 算法结果。[HealthKit 类型](https://developer.apple.com/documentation/healthkit/data-types)、[训练负荷](https://support.apple.com/guide/watch/apde4c07a6cf/watchos)

## 现有系统映射

旧日表中的 `steps`、`activeEnergyKcal`、`restingEnergyKcal` 与新字典的 `stepCount`、`activeEnergyBurned`、`basalEnergyBurned` 概念相近，但旧数据没有完整时间序列、来源和去重凭据，**不得作为新采集结果回填**。新上传样本单独保存和汇总，不改写旧健康日表，也不由服务端估计缺失指标。旧流程中的 `dietaryEnergyKcal`、`proteinG`、`weightKg`、`bodyFatPct` 属于营养/体成分资料；旧“Apple 同步天数”不表示新读取已执行。[现有设计](health-planner.md)、[HealthKit 数据类型](https://developer.apple.com/documentation/healthkit/data-types)
