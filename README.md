# 雨课堂 DDL 助手（Yuketang DDL Helper）

[![CI](https://github.com/Mashiachers/yuketang-ddl-helper/actions/workflows/ci.yml/badge.svg)](https://github.com/Mashiachers/yuketang-ddl-helper/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/yuketang-connector)](https://www.npmjs.com/package/yuketang-connector)
[![Release](https://img.shields.io/github/v/release/Mashiachers/yuketang-ddl-helper)](https://github.com/Mashiachers/yuketang-ddl-helper/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**An open-source, local-first browser extension and standalone MCP/CLI connector for Yuketang.**

纯本地、零外部服务器依赖的 **Chrome / Edge Manifest V3 扩展 + 独立本机 MCP / CLI 连接器**。聚焦三件真正高频的事：**全课程 DDL 手账与 `.ics` 日历**、**课程课件批量下载与图片课件无损合 PDF**、**直接接入 Claude Desktop / Cursor / Codex / T3 Code 查课、查作业、下课件**。

> **当前版本**：`v0.5.1`（`npx -y yuketang-connector` 一键零扩展微信扫码直连 MCP + 打 Tag 自动发 GitHub Release & npm publish 流水线）。已在**长江雨课堂**实盘验证 72 门课程全链路：纯 Node 独立模式列课 **~300 ms**、热缓存并发查询 **~3 ms**、单课 66 份课件发现 **~2.25 s**、5–6 MB 高清多页图片课件无损合 PDF **约 1–2 秒**。

- **双模式本机接入（任选其一）**：
  - **独立微信扫码模式（推荐 AI / MCP 用户）**：一条 `npx -y yuketang-connector --login` 微信扫码一次即可，**无需 Chrome、无需安装扩展、无需开启开发者模式**，会话以 `0600` 权限原子保存在本机。
  - **免 Cookie 浏览器桥接模式（可选）**：通过 `127.0.0.1` 加密配对回环 WebSocket 复用浏览器登录态，支持 MV3 Service Worker 后台直连，Cookie 永不离开浏览器，扩展零新增权限。
- **按需同步与并发加速**：列课秒级返回，单课资料按需拉取（不扫描历史学期）；读写分离并发 + Singleflight 去重 + 内存热索引缓存 + 流水线并发拉取与单次分配 PDF 合并。

---

## 界面预览（离线演示数据）

| 待办手账（浅色暖纸） | 待办手账（深色暖炭） | 课程资源中心（首屏直出课件） |
| :---: | :---: | :---: |
| <img src="docs/images/claude-board-light.png" width="265" alt="雨课堂待办手账浅色演示截图" /> | <img src="docs/images/claude-board-dark.png" width="265" alt="雨课堂待办手账深色演示截图" /> | <img src="docs/images/claude-resources-light.png" width="265" alt="雨课堂课程资源中心演示截图" /> |

---

## 3 步快速上手

### 方式一：只用浏览器扩展（零命令行，无需 Node.js）

适合日常查看全课程 DDL、导出 `.ics` 日历、下载课件与合并图片课件 PDF：

1. **下载解压**：前往 [**Releases**](https://github.com/Mashiachers/yuketang-ddl-helper/releases/latest) 下载 `yuketang-ddl-helper-v0.5.1.zip`，解压到固定目录（如 `D:\yuketang-ddl-helper\`）。
2. **加载扩展**：打开 `chrome://extensions/`（或 `edge://extensions/`），开启右上角 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择包含 `manifest.json` 的解压目录。
3. **打开雨课堂**：登录雨课堂网页，点击右下角悬浮入口即可使用 **待办看板**、**课程资源** 与 **设置**（未登录可在「设置」开启 **演示模式** 体验）。

<details>
<summary>展开查看 Chrome / Edge 加载已解压扩展截图</summary>

<img width="766" height="136" alt="开启浏览器扩展开发者模式" src="https://github.com/user-attachments/assets/1d4e79ba-af2b-4ef3-bcda-534c526225ea" />
<img width="998" height="581" alt="加载已解压的扩展程序" src="https://github.com/user-attachments/assets/078bc596-9a6c-4c61-b7ad-61b2101396e6" />

</details>

---

### 方式二：接入 AI 客户端（纯 Node 本机 MCP，需 Node.js >= 22）

#### 推荐：独立微信扫码登录（零浏览器扩展、无需开发者模式）

1. **一条命令完成微信扫码登录**（自动弹出本机 `127.0.0.1` 暖纸风微信扫码页，会话仅保存在本机 `0600` 文件 `~/.yuketang-connector/session.default.json`）：
   ```powershell
   # 方式 A：通过 npm 直接 npx 运行（无需手动下载）
   npx -y yuketang-connector --login

   # 方式 B：离线安装 Release 中的 yuketang-connector-0.5.1.tgz
   npm install ./yuketang-connector-0.5.1.tgz
   npx yuketang-connector --login

   # 方式 C：从源码构建运行
   npm ci && npm run build:node
   node dist-node/mcp.mjs --login
   ```
   > 退出登录执行 `npx -y yuketang-connector --logout`；切换雨课堂分支可设置 `YUKETANG_ORIGIN=https://www.yuketang.cn` 等。

2. **在 AI 客户端添加 stdio MCP 配置**（Claude Desktop / Cursor / Codex / T3 Code）：
   ```json
   {
     "mcpServers": {
       "yuketang": {
         "command": "npx",
         "args": ["-y", "yuketang-connector"]
       }
     }
   }
   ```
   > 从源码构建运行时，把 `command` / `args` 改为 `"command": "node", "args": ["C:/path/to/yuketang-ddl-helper/dist-node/mcp.mjs"]` 即可。想先用离线假数据试跑，可加 `"env": { "YUKETANG_DEMO": "1" }`。

<details>
<summary>备选：免 Cookie 浏览器扩展桥接模式（Cookie 永不离开浏览器，需配合方式一扩展）</summary>

1. 运行 `node dist-node/mcp.mjs --pair`（或 `npx yuketang-mcp --pair`）生成一次性配对码。
2. 在扩展弹窗底部 **「本机 MCP 桥接」** 粘贴 `ykt1:...` 配对码点 **「配对」**（配对后即使关掉所有雨课堂网页，只要 Chrome 运行即可后台直连）。
3. 在上方 MCP 配置中加上 `"env": { "YUKETANG_BRIDGE": "1" }`。

<img src="docs/images/v0.3-bridge-pairing.png" width="720" alt="浏览器扩展与本机 MCP 免 Cookie 配对示意图" />

</details>

连接成功后，直接对 AI 说「列出我的雨课堂课程」「看看《数字信号处理》有哪些未交作业和课件」「把第 3 章幻灯片下载成 PDF」即可；下载与导出文件按课程子目录存放在 `~/Yuketang-exports/`（可用 `YUKETANG_OUTPUT_DIR` 自定义）。

#### 常见提示速查

| 提示 / 错误码 | 原因与解决方法 |
| :--- | :--- |
| `bridge-offline` / 弹窗「等待连接」 | AI 客户端尚未启动 MCP 进程；发起一次雨课堂对话或重启客户端即可自动连上。 |
| `yuketang-tab-not-open` | 仅在请求未指定站点 `origin` 且无雨课堂标签页在线时触发；打开任意雨课堂页面或配置 `YUKETANG_ORIGIN` 即可自动后台直连。 |
| `bridge-auth-failed` / 配对码失效 | 运行过 `--reset-pair` 或更换了状态目录；重新执行 `--pair` 并在弹窗重新配对。 |
| `unauthorized` | 本机登录会话或浏览器雨课堂登录已过期；运行 `yuketang-mcp --login` 重新微信扫码（或刷新浏览器雨课堂）即可。 |
| `port-in-use` | 默认回环端口 `24680` 被占用；设置 `YUKETANG_BRIDGE_PORT` 更换端口并重新配对。 |
| `sharp-missing` | PNG/WebP 幻灯片转 PDF 需要可选依赖 `sharp`；在安装目录执行 `npm install sharp`（JPEG 课件无需 `sharp`）。 |

完整配置、CLI 命令与 9 个 MCP 工具说明见 [Node 连接器与 MCP 指南](docs/NODE_CONNECTOR.md)。

---

## 核心能力

- **全课程 DDL 手账 & `.ics` 日历**：多分支自动探测 + Shadow DOM 样式隔离；按日期分组展示（今天 / 明天 / 本周 / 稍后 / 截止待定 / 已逾期 / 已完成），支持「截止待定」与个人目标 DDL（老师补设时自动切换）；一键导出 RFC 5545 三级提醒 `.ics` 日历（`-P3D` / `-P1D` / `-PT3H`），稳定 `UID` 去重。
- **课程课件 & 图片课件无损合 PDF**：分页扫描章节、课件（PDF / PPT / 图片幻灯片）、附件与公告；本地 `SHA-256` 增量索引去重；纯 TypeScript PDF 1.4 引擎按原始页序并发无损合并图片课件；支持 3 种课程存档导出（`knowledge-base`、`json-only`、`markdown-only`，Schema `0.2.0`）。
- **免 Cookie 本机 MCP & CLI（零标签页后台直连）**：暴露 9 个标准 MCP 工具（7 个查询工具全部标记 `readOnlyHint: true`，列表工具支持 `query` 关键词过滤与 `limit` 分页）；零依赖 RFC 6455 本机回环 WebSocket，校验 `Origin: chrome-extension://`、高熵 Token 与扩展 ID 绑定。

---

## 雨课堂分支兼容性

| 雨课堂分支 | 域名 | 课程与作业 DDL | 课程资源发现 & 免 Cookie MCP |
| :--- | :--- | :--- | :--- |
| 长江雨课堂 | `changjiang.yuketang.cn` | 已实盘验证 | 已实测课程列表、单课资料/作业发现、多页图片课件合 PDF 与知识库 ZIP 导出 |
| 雨课堂主站 | `www.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎反馈） |
| 荷塘雨课堂 | `pro.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎反馈） |
| 黄河雨课堂 | `huanghe.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎反馈） |
| 高校定制分支 | `*.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎提 Issue 附脱敏样本） |

长江雨课堂已实测 `courses-v2-list`、`classroom-detail-v2`、`learn-logs-v2`、`course-progress-c27`、`lesson-summary-v3`、`lesson-presentation-v3` 与 `discussion-announcements-v2`；其余跨分支端点保持 `experimental: true`。详见 [API_RESEARCH.md](docs/API_RESEARCH.md)。

---

## 开发与构建

```bash
npm ci
npm run typecheck   # TypeScript 严格类型检查
npm test            # Vitest 单元、集成与安全测试
npm run build       # 构建浏览器扩展 -> dist/
npm run build:node  # 构建可发布 Node CLI / MCP -> dist-node/
npm run package     # 打包浏览器扩展 -> release/yuketang-ddl-helper-v*.zip
```

## 文档导航

- [Node CLI & 免 Cookie MCP 指南](docs/NODE_CONNECTOR.md)
- [课程资源下载与知识库导出指南](docs/RESOURCE_EXPORT_GUIDE.md)
- [JSON Schema (`0.2.0`) 说明](docs/JSON_SCHEMA.md)
- [架构设计](docs/ARCHITECTURE.md)
- [接口调研报告](docs/API_RESEARCH.md) · [安全与隐私审查](docs/SECURITY_REVIEW.md)
- [变更日志 CHANGELOG](CHANGELOG.md)

---

## 隐私与合规声明

- **100% 本地运行 & 最小权限**：扩展仅申请 `storage`、`clipboardWrite` 与 `https://*.yuketang.cn/*`；免 Cookie 桥接零新增权限，Cookie 永不离开浏览器，绝不上传任何数据至外部服务器。
- **严格只读边界**：仅读取已登录学生本人正常授权可访问的课程与资料，**绝不包含任何自动签到、自动刷课、自动答题、自动提交或绕过 DRM/下载限制的功能**。
- **提示词注入与脱敏防护**：所有导出内容、MCP 返回文本与诊断日志均自动过滤凭据，并明确标注课程文本为不可信外部数据。

## 反馈与共建

遇到问题或希望适配其他高校雨课堂分支，欢迎通过 [**Issues**](https://github.com/Mashiachers/yuketang-ddl-helper/issues/new/choose) 提交反馈（请勿粘贴真实 Cookie、配对码或学号）。

## License

[MIT](./LICENSE)
