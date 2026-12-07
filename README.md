# 雨课堂 DDL 助手（Yuketang DDL Helper）

**An open-source, local-first, AI-ready connector for Yuketang.**

一款开源、纯本地、零外部服务器依赖的 **Chrome / Edge Manifest V3 浏览器插件 + 本机免 Cookie MCP / CLI 连接器**。帮助你一站式聚合雨课堂全课程待办作业与课程资料，支持 **RFC 5545 多级提醒日历（`.ics`）**、**图片课件无损合并 PDF**、**知识库 / NotebookLM 导出**，以及 **让 AI 客户端（T3 Code / Claude Desktop / Cursor / Codex 等）直接用中文查课、查作业、下课件**。

> **当前版本**：`v0.3.1-beta`（Claude 暖纸出版物 UI 重塑 + 日期手账待办看板 + 免 Cookie 浏览器桥接 MCP / CLI）。截至 2026-12-07，已在**长江雨课堂**实测免 Cookie 浏览器桥接全链路（课程列表、单课课件/作业发现、多页图片课件合并 PDF 与知识库 ZIP 导出），全程 **Cookie 永不离开浏览器**，扩展保持**零新增权限**。

---

## 界面预览（离线演示数据）

| 待办手账（浅色暖纸） | 待办手账（深色暖炭） | 课程资源中心（首屏直出课件） |
| :---: | :---: | :---: |
| <img src="docs/images/claude-board-light.png" width="265" alt="雨课堂待办手账浅色演示截图" /> | <img src="docs/images/claude-board-dark.png" width="265" alt="雨课堂待办手账深色演示截图" /> | <img src="docs/images/claude-resources-light.png" width="265" alt="雨课堂课程资源中心演示截图" /> |

---

## 快速上手：按你的需求二选一

### 方式一：只用浏览器扩展（零命令行，无需安装 Node.js）

适合日常查看全课程 DDL、导出日历 `.ics`、在网页里下载课件合并 PDF 或导出 NotebookLM 资料包：

1. 前往本仓库右侧 [**Releases**](https://github.com/Mashiachers/yuketang-ddl-helper/releases) 下载 `yuketang-ddl-helper-v0.3.1-beta.zip`，**解压到一个不会被误删的固定文件夹**（例如 `D:\yuketang-ddl-helper\`）。
2. 在浏览器地址栏输入 `chrome://extensions/`（Edge 浏览器输入 `edge://extensions/`），打开右上角的 **开发者模式（Developer mode）**。

<img width="766" height="136" alt="开启浏览器扩展开发者模式" src="https://github.com/user-attachments/assets/1d4e79ba-af2b-4ef3-bcda-534c526225ea" />

3. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择第 1 步解压出来的文件夹（确保该文件夹内直接能看到 `manifest.json`）。

<img width="998" height="581" alt="加载已解压的扩展程序" src="https://github.com/user-attachments/assets/078bc596-9a6c-4c61-b7ad-61b2101396e6" />

4. 打开并登录你的雨课堂网页（如长江雨课堂 / 雨课堂主站 / 荷塘雨课堂），页面右下角会自动出现悬浮入口；点开即可使用 **待办看板**、**课程资源** 与 **AI 工作流**。
   - *未登录也能体验*：点开悬浮看板的「设置」开启 **演示模式**，即可体验全部界面与导出功能。

---

### 方式二：接入 AI 客户端（免 Cookie 本机 MCP，支持自然语言查课与下课件）

适合希望在 **T3 Code / Claude Desktop / Cursor / Codex** 等支持 MCP（Model Context Protocol）的 AI 工具里，直接说中文查课程、查截止日期、把课件下载成 PDF 或导出知识库。

> **工作原理一句话说明**：你只需保持浏览器里已登录雨课堂，Node MCP 会在你电脑本地 `127.0.0.1` 上开一条加密配对的内部通道，由浏览器扩展帮它只读查课——**不需要手动 F12 复制 Cookie，Cookie 永远不会离开浏览器**。

#### 前置要求
- 已完成上面「方式一」的浏览器扩展安装；
- 电脑已安装 **Node.js 22 或更高版本**（命令行输入 `node -v` 查看）。

#### 4 步完成接入（只需配对一次，以后自动重连）

**第 1 步：准备本机 MCP 程序**
- **直接用 Release 包（推荐）**：从 Releases 下载 `yuketang-connector-0.3.1-beta.tgz`，在任意空目录解压或全局/局部安装：
  ```powershell
  npm install ./yuketang-connector-0.3.1-beta.tgz
  ```
- **或从源码构建**：
  ```powershell
  git clone https://github.com/Mashiachers/yuketang-ddl-helper.git
  cd yuketang-ddl-helper
  npm ci
  npm run build
  npm run build:node
  ```
  构建后的 MCP 入口文件位于 `dist-node/mcp.mjs`。

**第 2 步：在本机终端生成一次性配对码**
在电脑终端运行下面命令（源码目录用 `dist-node/mcp.mjs`，npm 包安装后可直接用 `npx yuketang-mcp --pair`）：
```powershell
node dist-node/mcp.mjs --pair
```
终端会打印一行类似 `ykt1:24680:xxxxxx...` 的一次性配对码（密钥仅保存在你电脑本地 `~/.yuketang-connector/bridge.json`，**请勿发到公开聊天或截图泄露**）。

**第 3 步：在浏览器扩展弹窗完成配对**
1. 保持至少一个**已登录的雨课堂网页**处于打开状态；
2. 点击浏览器右上角工具栏的「雨课堂 DDL 助手」图标；
3. 在底部 **「本机 AI 桥接（免 Cookie）」** 输入框粘贴刚才的 `ykt1:...` 配对码，点击 **「连接本机 AI」**。

<img src="docs/images/v0.3-bridge-pairing.png" width="760" alt="浏览器扩展与本机 MCP 免 Cookie 配对两步示意图" />

**第 4 步：在 AI 客户端添加雨课堂 MCP 配置**
在支持 stdio MCP 的客户端配置文件中加入（将 `args` 替换为你电脑上 `mcp.mjs` 的实际绝对路径）：

```json
{
  "mcpServers": {
    "yuketang": {
      "command": "node",
      "args": ["C:/path/to/yuketang-ddl-helper/dist-node/mcp.mjs"],
      "env": {
        "YUKETANG_BRIDGE": "1"
      }
    }
  }
}
```

- 如果想先用**离线假数据试跑**（无需登录雨课堂），把环境变量改为 `"YUKETANG_DEMO": "1"` 即可。
- 配置生效后，扩展弹窗会显示绿色 **「已连接本机 MCP」**，此时你可以直接对 AI 说：
  - 「列出我的雨课堂课程」
  - 「看看《数字信号处理》有哪些课件和未交作业」
  - 「把《数字信号处理》的某章幻灯片下载成 PDF」
  - 「帮我导出《数字信号处理》的课程知识库 ZIP」
  - 默认下载与导出目录为你的用户目录下 `Yuketang-exports/`（可用 `YUKETANG_OUTPUT_DIR` 自定义）。

#### 常见提示速查
| 提示信息 | 原因与解决方法 |
| :--- | :--- |
| 弹窗显示「等待本机 MCP」 / AI 报 `bridge-offline` | AI 客户端尚未启动 `yuketang` MCP 进程；在客户端里发起一次雨课堂对话或重启客户端即可自动连上。 |
| AI 报 `yuketang-tab-not-open` | 浏览器里没有打开对应雨课堂站点的网页；打开并登录雨课堂网页后重试即可。 |
| 弹窗提示「配对码失效或已重置」 / `bridge-auth-failed` | 运行过 `--reset-pair` 或更换了状态目录；在终端重新运行 `node dist-node/mcp.mjs --pair` 获取最新配对码，在弹窗点「重新配对」即可。 |
| AI 报 `unauthorized` | 浏览器里的雨课堂登录已过期；在浏览器里按正常方式重新扫码/登录雨课堂并刷新页面即可。 |

更多高级配置（自定义端口 `YUKETANG_BRIDGE_PORT`、切换源站 `YUKETANG_ORIGIN`、CLI 命令行用法、环境变量 Cookie 备选模式等）请见 [Node 连接器与 MCP 完整指南](docs/NODE_CONNECTOR.md)。

---

## 核心功能一览

### 1. 全课程 DDL 聚合看板（v0.1）
- **多分支探测 & Shadow DOM 样式隔离**：自动复用同源登录态，页面右下角可拖拽悬浮胶囊显示 24h 高危预警数与最近 DDL 倒计时。
- **截止待定 & 个人目标 DDL**：保留老师暂未设截止时间的作业/考试，支持设置个人目标 DDL；老师补设时自动切换并提醒。
- **RFC 5545 多级提醒日历（`.ics`）**：默认三级闹钟（`-P3D` / `-P1D` / `-PT3H`），稳定 `UID` 去重，重复导入 Google / Apple 日历自动更新不重复。

### 2. 课程资源中心 & AI 工作流（v0.2）
- **统一资源发现与增量索引**：分页扫描学习日志并发现章节、课件（PDF / PPT / 图片幻灯片）、文档、附件与公告；通过本地 `SHA-256` 索引标记新增/更新并跳过已下载。
- **图片课件无损合并 PDF**：纯 TypeScript PDF 1.4 引擎，按原始页序嵌入原图（Node 端额外支持通过 `sharp` 转换 PNG/WebP 幻灯片）。
- **5 种 AI-Ready 导出模式**：完整课程知识库（`.zip`）、NotebookLM 资料包（`.zip`）、AI Context Pack（`.zip`）、结构化 JSON 与课程索引 Markdown（Schema `0.2.0`）。

### 3. 本机免 Cookie MCP Server & CLI（v0.3 新增）
- **9 个标准 MCP 工具**：`list_courses`、`get_course`、`list_assignments`、`get_upcoming_deadlines`、`list_course_materials`、`download_material`、`export_course`、`get_sync_status`、`get_changes_since`。
- **单课按需拉取**：列课程秒级返回，查单门课资料时仅按需同步该课程，不会每次都全量扫描历史学期课程。
- **独立安全通道**：零依赖 RFC 6455 本机回环 WebSocket 服务，校验 `Origin: chrome-extension://`、高熵配对 Token 与扩展 ID 绑定；仅响应严格白名单只读指令。

---

## 雨课堂分支兼容性状态

| 雨课堂分支 | 域名 | 课程与作业 DDL | 课程资源发现 & 免 Cookie MCP |
| :--- | :--- | :--- | :--- |
| 长江雨课堂 | `changjiang.yuketang.cn` | 已实盘验证 | 已实测课程列表、单课资料/作业发现、42 页及 104 页图片课件合 PDF 与知识库 ZIP 导出 |
| 雨课堂主站 | `www.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎内测反馈） |
| 荷塘雨课堂 | `pro.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎内测反馈） |
| 黄河雨课堂 | `huanghe.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎内测反馈） |
| 其他高校定制分支 | `*.yuketang.cn` | 兼容探测（待实测） | `experimental`（欢迎提 Issue 附脱敏样本） |

长江雨课堂已实测 `courses-v2-list`、`classroom-detail-v2`、`learn-logs-v2`、`course-progress-c27`、`lesson-summary-v3`、`lesson-presentation-v3` 与 `discussion-announcements-v2`；其余端点仍标记为 `experimental: true`。详见 [API_RESEARCH.md](docs/agent-workflow/reports/API_RESEARCH.md)。

---

## 开发者构建命令

```bash
npm ci
npm run typecheck
npm test            # 247 项自动化单元、集成与安全测试
npm run build       # 构建浏览器扩展 -> dist/
npm run build:node  # 构建 Node CLI / MCP -> dist-node/
npm run package     # 打包浏览器扩展安装包 -> release/yuketang-ddl-helper-v0.3.1-beta.zip
```

## 文档导航

- [Node CLI & 免 Cookie MCP 接入指南](docs/NODE_CONNECTOR.md)
- [课程资源导出与 AI 工作流使用指南](docs/RESOURCE_EXPORT_GUIDE.md)
- [JSON Schema (`0.2.0`) 说明](docs/JSON_SCHEMA.md)
- [架构设计文档](docs/agent-workflow/ARCHITECTURE.md) & [架构决策记录（ADRs）](docs/agent-workflow/DECISIONS.md)
- [雨课堂接口调研报告](docs/agent-workflow/reports/API_RESEARCH.md)
- [测试计划](docs/agent-workflow/reports/TEST_PLAN.md) & [安全与隐私审查报告](docs/agent-workflow/reports/SECURITY_REVIEW.md)
- [变更日志 CHANGELOG](CHANGELOG.md)

---

## 隐私与合规声明

- **100% 纯本地运行 & 权限最小化**：仅申请 `storage`、`clipboardWrite` 与 `https://*.yuketang.cn/*` 权限；v0.3 免 Cookie 桥接**零新增权限**，Cookie 永远留在浏览器内，绝不上传至任何开发者或第三方服务器。
- **严格只读边界**：仅读取当前已登录学生本人正常授权可访问的课程与资料元数据，**绝不包含任何自动签到、自动刷课、自动答题、自动提交或绕过 DRM/下载限制的功能**。
- **提示词注入与脱敏防护**：所有导出 JSON / Markdown / ICS、MCP 返回文本与接口诊断均自动过滤凭据与敏感参数，并明确标注课程文本为不可信外部数据。

## 反馈与适配共建

如果你使用的是其他高校的雨课堂分支（如 `www.yuketang.cn`、`pro.yuketang.cn`、`huanghe.yuketang.cn` 或定制域名），或使用中遇到任何问题，欢迎通过 [**Issues**](https://github.com/Mashiachers/yuketang-ddl-helper/issues/new/choose) 使用对应模板反馈（提交前请勿粘贴 Cookie、配对码或学号）。如果觉得有帮助，也欢迎点一颗 **Star** 支持！

## License

[MIT](./LICENSE)
