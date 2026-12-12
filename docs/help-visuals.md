# 帮助图片的配色与素材

核对日期：2026-11-18。配色参考平台自己的官网、公开样式文件和品牌说明，不采用下载站截图作为取色依据。下列颜色是本项目选择的代表色；除明确列出的品牌变量外，不声称是平台唯一的官方标准色。官网静态资源文件名可能随版本变化。

## 帮助长图总览

全项目现共有 **6 张离线 HTML/CSS 渲染的 1080px 竖版帮助长图**，均设置严格离线 CSP（`default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file: data:`），不发起任何外网图片、脚本或字体请求，由 [`src/help-image.mjs`](../src/help-image.mjs) 协调并发（全进程最多 2 路 Chromium 同时渲染）并在首次成功后缓存于内存：

| 模块 | 触发指令 | 源码文件 | 输出尺寸 | 降级策略 |
| --- | --- | --- | --- | --- |
| **全局指令总览** | `/帮助` · `/指令` · `/菜单` · `/help` | [`src/help-overview.html`](../src/help-overview.html) | `1080 × 3160` | 失败回退 `globalHelpText()` 纯文本 |
| **每日签到** | `/签到` · `/签到 帮助` | [`src/checkin/help.html`](../src/checkin/help.html) | `1080 × 2800` | 失败提示改发 `/签到 文档` |
| **订阅推送** | `/订阅` · `/订阅 帮助` | [`src/subscriptions/help.html`](../src/subscriptions/help.html) | `1080 × 2560` | 失败提示改发 `/订阅 文档` |
| **酒馆角色扮演** | `/酒馆` · `/酒馆 帮助` | [`src/tavern/help.html`](../src/tavern/help.html) | `1080 × 2440` | 失败提示改发 `/酒馆 文档` |
| **健康饮食管家** | `/健康` · `/健康 帮助` | [`src/health-planner/help.html`](../src/health-planner/help.html) | `1080 × 2340` | 失败回退 `healthHelpText()` 纯文本 |
| **群聊娱乐工坊** | `/玩法` · `/娱乐` | [`src/fun/help.html`](../src/fun/help.html) | `1080 × 2320` | 失败回退 `funHelpText()` 纯文本 |

---

## 全局指令总览（`/帮助`）

[`src/help-overview.html`](../src/help-overview.html)（`1080 × 3160`）采用与 Web 管理后台一致的雾蓝（`#4669ac`）与淡紫（`#8570ba`）主色调，辅以薄荷绿、晴空蓝、琥珀金、青色区分六大模块（AI 对话/识图/文件转发/网页与文档、酒馆角色羁绊、每日签到与健康管家、多平台订阅与游戏日历、娱乐工坊/点歌/世界赛解说，以及长期记忆 / 知识库 / 定时提醒 / 网页速读与群决策的青色主题），底部集中展示各子模块专属帮助指令。

## 签到帮助（`/签到 帮助`）

| 平台 | 本图主色 | 核对依据 |
| --- | --- | --- |
| 森空岛 | 荧光绿 `#C8EB21` | [官网](https://www.skland.com/) 加载的 [主题脚本](https://bbs.hycdn.cn/skland-fe-static/skland-bbs/3158.81328732.js) 明确包含 `brand_green_1: "#C8EB21"`、`brand_green_2: "#90C208"` |
| 米游社 | 亮蓝 `#00C3FF` | [官网](https://www.miyoushe.com/) 加载的 [样式文件](https://www.miyoushe.com/assets/index-BqjfWTmc.css) 包含 `.c-00c3ff` 蓝色类；同一文件还使用 `#00B1F7` 作为另一种蓝色 |
| 库街区 | 青色 `#00D2D6` | [官网](https://www.kurobbs.com/) 加载的 [主题样式](https://web-static.kurobbs.com/resource/prod/assets/index-CnHFA3OT.css) 中 `--kr-label-green: #00d2d6`、`--kr-label-deep-green: #14c4bc` |

品牌色用于卡片侧边和平台标签；正文、命令采用本地调配的深色，命令背景用对应浅色。保留阿米娅与派蒙装饰，素材与生成提示词见 [签到插画说明](../src/checkin/assets/README.md)。

## 订阅帮助（`/订阅 帮助`）

[`src/subscriptions/help.html`](../src/subscriptions/help.html)（`1080 × 2560`）整体采用安妮亚的粉色与芙莉莲的薄荷绿、米白色。插画源文件与生成提示词见 [订阅插画说明](../src/subscriptions/assets/README.md)。四种来源与游戏活动分别设置标识色：

| 来源 | 本图主色 | 核对依据 |
| --- | --- | --- |
| B 站 | 粉色 `#FB7299` | [哔哩哔哩小程序官方配置文档](https://miniapp.bilibili.com/miniprogram-docs/reference/configuration/page) 中导航栏默认色为 `#fb7299` |
| 抖音 | 黑 `#16161A`、红 `#FE2D54` | [抖音开放平台](https://open.douyin.com/) 的 [基础样式](https://lf-developer-cdn.open-douyin.com/obj/open-platform-scm/ies/tiktok_open_pc/common/base.c84dde96.css) 使用红色 `#fe2d54`；其 [公共样式](https://lf-developer-cdn.open-douyin.com/obj/open-platform-scm/ies/tiktok_open_pc/common/vendor.7bd6afbb.css) 包含深黑 `#16161a` |
| GitHub | 绿 `#0FBF3E` | [GitHub 官方品牌颜色说明](https://brand.github.com/foundations/color) 的主色 GitHub Green |
| RSS / Atom | 橙 `#EE802F` | [Mozilla Feed Icon Guidelines](https://www.mozilla.org/en-US/foundation/feed-icon-guidelines/) 说明橙白的通用 Feed 标识 |

并新增「游戏官方活动与前瞻直播」区块（`/订阅 游戏 明日方舟 | zzz | zmd | 鸣潮`）。

## 酒馆帮助（`/酒馆 帮助`）

[`src/tavern/help.html`](../src/tavern/help.html)（`1080 × 2440`）使用纯离线 HTML/CSS 与本地系统无衬线/等宽中文字体排版渲染（零外部链接与图片），采用浅蓝、淡紫、粉紫与薄荷绿分层标识基础切换、导演控制、情绪羁绊互动及作用域隔离规则，底部提供 `/酒馆 文档` 完整 PDF 教程领取入口。

## 健康饮食管家帮助（`/健康 帮助`）

[`src/health-planner/help.html`](../src/health-planner/help.html)（`1080 × 2340`）采用薄荷绿（`#047857` / `#10b981`）与晴空蓝（`#0369a1` / `#0ea5e9`）医疗健康色系，展示档案录入、禁忌偏好与餐次配比、食谱查询、拍照及自定义标签记餐（如 `/记一餐 夜宵 烧烤`、`/记一餐 (练后餐)`）、早中晚定时推送，以及私聊 `/健康 同步` / `/健康 快捷指令` 获取 Apple 健康快捷指令安装包闭环。

## 娱乐工坊帮助（`/玩法`）

[`src/fun/help.html`](../src/fun/help.html)（`1080 × 2320`）采用电玩紫（`#7e22ce`）与琥珀金（`#b45309`）主题色，集中展示运势签与群日报、名场面语录与梗图、四游十连与欧非榜、TRPG 跑团骰娘与海龟汤 / 谁是卧底规则，并明确标注群日报「不留存聊天原文」的隐私设计。

## 渲染与预览

全部六张帮助长图均由固定 HTML/CSS（及各自本地透明 PNG）离线生成，不需要从官网在线加载图片、字体或脚本。整图为运行时产物，不纳入 Git。每次修改后须检查实际 Chromium 输出尺寸、所有插画已加载、文字不溢出、不与插画重叠、底部文档或导航指令完整可见。
