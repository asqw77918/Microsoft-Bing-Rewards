# Microsoft Rewards Script（微软奖励脚本）

[![Validate](https://github.com/TheNetsky/Microsoft-Rewards-Script/actions/workflows/validate.yml/badge.svg?branch=v5)](https://github.com/TheNetsky/Microsoft-Rewards-Script/actions/workflows/validate.yml)
![Version](https://img.shields.io/github/package-json/v/TheNetsky/Microsoft-Rewards-Script/v5)
[![Docker image (GHCR)](https://img.shields.io/badge/Docker-GHCR%20v5-2496ED?logo=docker&logoColor=white)](https://github.com/TheNetsky/Microsoft-Rewards-Script/pkgs/container/microsoft-rewards-script)
![Node.js](https://img.shields.io/badge/node-%3E%3D24-green)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
[![Donate](https://img.shields.io/badge/Donate-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/thenetsky)

一个 Microsoft Rewards 自动化脚本，支持 API 与浏览器两种模式、会话保存、多账户、本地化搜索，以及可选的控制 API（Control API）。

## 功能特性

- 每日任务集（Daily Set）、促销活动、打卡任务（punchcards）和奖励积分领取。
- 桌面端/移动端搜索、Bing 探索（Explore）、每日签到（Daily Check-In）和阅读赚积分（Read to Earn）。
- 可选的视觉搜索（Visual Search）和后台 Edge 浏览。
- 连续签到（Streak）进度跟踪、基于 API 的连续签到保护和积分核实上报。
- 定时运行、账户选择、会话保存，以及 Discord / Telegram / ntfy 通知。
- 控制 API：实时事件、持久化历史记录、打卡任务进度和活动积分余额监控。

具体活动因账户和地区而异。本分支为 v5 版本；更早的版本仍可在 [v3](https://github.com/TheNetsky/Microsoft-Rewards-Script/tree/v3) 和 [v4](https://github.com/TheNetsky/Microsoft-Rewards-Script/tree/v4) 分支获取。

## 近期更新（中文说明）

当前版本为 **v5.1.7**。近期主要更新集中在 Outlook 网页版 Microsoft Rewards 任务：

- **v5.1.7：完善 Outlook 设置任务收尾**
    - 任务卡点击成功后，检测 Outlook 设置页面是否打开。
    - 优先点击带有 `aria-label="关闭设置"` 或 `title="关闭设置"` 的关闭按钮；按钮点击失败时使用 `Escape` 作为备用方式。
    - 关闭设置面板后再等待并检查任务完成状态，避免设置遮罩阻塞后续卡片。
- **v5.1.6：修复跨 iframe 的点击命中检测**
    - Rewards 卡片位于跨域 iframe 时，沿 iframe 父级逐层换算卡片坐标。
    - 同时检查 Outlook 顶层页面的遮罩和浮层，避免误判为可点击后被 Fluent 层拦截。
- **v5.1.5：增加 Fluent 遮罩保护**
    - 点击前检查卡片中心的实际命中元素。
    - 临时遮罩最多等待 5 秒；持续遮挡时记录拦截元素并按卡片重试上限处理，不使用强制点击穿透遮罩。
- **v5.1.4：增强中英文及多 frame 兼容性**
    - Rewards 分组识别不再依赖固定中文标题，按页面结构和 Outlook 标识识别中英文界面。
    - 增加面板加载等待和重试，支持 Rewards 内容出现在 iframe 或新页面中。
- **v5.1.3：重构 Outlook Rewards 任务流程**
    - 只处理 Outlook「在 Outlook 中探索」分组，不处理「在必应上浏览」分组。
    - 每轮最多处理 3 张卡片，每张最多尝试 3 次；点击后返回 Outlook 等待并检查完成状态。
    - 允许任务卡跳转到任意 HTTPS 外链；任务以点击触发奖励，不要求播放视频或等待观看时长。
- **v5.1.2：发布 Outlook Rewards worker**
    - 新增 `workers.doOutlookRewards` 配置项及 `CONFIG_WORKER_OUTLOOK_REWARDS` 环境变量。
    - 支持浏览器模式和 API 模式下临时打开桌面浏览器执行 Outlook Rewards 任务。

启用方式：在 `config.json` 中设置 `workers.doOutlookRewards` 为 `true`，或设置环境变量 `CONFIG_WORKER_OUTLOOK_REWARDS=true`。详细配置和 Docker 使用方法见[安装与使用](docs/usage.md)。

## 文档

- [安装与使用](docs/usage.md) —— 本地、Nix 和 Docker 安装，账户配置、设置、命令和故障排查。
- [控制 API](docs/control-api.md) —— 认证、接口端点、运行控制、定时调度和面板数据。

## 快速开始

需要 Node.js 24 或更高版本。

```sh
npm ci
npm run install:browser
npm run build
cp env.example .env
cp config.example.json config.json
```

在 Linux 上，使用 `npx patchright install --with-deps chromium` 安装 Chromium 所需的系统库。
在 Windows 上，可用文件资源管理器或 PowerShell 的 `Copy-Item` 复制示例文件。

在 `.env` 中设置 `ACCOUNT_1_EMAIL` 及相关的登录设置，然后运行：

```sh
npm start
```

每增加一个账户，就再添加一组带编号的账户配置块。对于无密码账户，密码字段可留空。账户相关变量见 [env.example](env.example)，登录方式见[安装与使用 · 账户与会话](docs/usage.md#accounts-and-sessions)。

## 模式与设置

运行前请先编辑 [config.json](config.example.json)。

| 设置项                             | 用途                                           |
| ---------------------------------- | ---------------------------------------------- |
| `rewardsMode: "browser"`           | 通过渲染卡片和 GhostCursor 完成网页活动        |
| `rewardsMode: "api"`               | 保存登录会话，关闭浏览器后改用 HTTP 方式执行   |
| `searchSettings.parallelSearching` | 开启后，桌面端与移动端任务可并行（重叠）执行   |
| `workers`                          | 启用或禁用各个任务项                           |
| `taskDelay`                        | 各项活动之间的延迟                             |
| `searchSettings.searchDelay`       | 每次搜索之间的延迟                             |
| `searchSettings.useAccountLocale`  | 根据账户所属国家/地区选择搜索关键词            |
| `ensureStreakProtection`           | 在两种模式下均通过 HTTP 启用并校验连续签到保护 |
| `experimental`                     | 实验性可选功能，默认关闭                       |

完整选项见[设置参考](docs/usage.md#settings-reference)。

## 会话

如需在带可视浏览器的桌面上手动登录：

```sh
npm run manual-login -- user@example.com --platform both
npm run open-session -- --help
```

会话保存在 `sessionPath` 指定的目录下。请妥善保管 `.env`、本地配置、会话数据库和诊断文件，避免泄露。

## Docker

基于 `env.example` 创建 `.env`，然后检查 [compose.yaml](compose.yaml) 中的时区和调度设置。

```sh
docker compose up -d --build
docker compose logs -f
```

已发布的 v5 镜像为 `ghcr.io/thenetsky/microsoft-rewards-script:5`。若要直接使用该镜像而非本地构建，请参考 [Docker 镜像说明](docs/usage.md#docker)。

Docker 将配置持久化到 `./config`，会话保存在 `./sessions`，可选的错误快照保存在 `./diagnostics`。必要时它会根据默认配置生成 `config/config.json`。`RUN_ON_START` 控制首次运行，`CRON_SCHEDULE` 设置初始调度计划。通过控制 API 修改的调度会持久化到 `config/schedule.json`。如需启用服务，请参考[控制 API 的 Docker 配置](docs/control-api.md#docker)。

## 许可证

[GPL-3.0-or-later](LICENSE)（GNU 通用公共许可证第 3 版或更高版本）。
