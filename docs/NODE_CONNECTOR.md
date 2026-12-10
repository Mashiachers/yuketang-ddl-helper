# Yuketang Connector（Node CLI & Zero-Tab Cookie-Free MCP Server）

独立 Node.js CLI 与 stdio MCP Server（需要 **Node.js >= 22**），与浏览器扩展共享纯 TypeScript 核心层，导出格式统一使用 `schemaVersion: "0.2.0"`。

## 架构与性能特点

- **免 Cookie 回环桥接（无需保持雨课堂标签页打开）**：在 `127.0.0.1` 启动零依赖 RFC 6455 WebSocket 服务，复用 Chrome / Edge 已登录雨课堂会话执行严格只读查询；有雨课堂标签页时优先复用页面，**即使关闭所有雨课堂标签页，扩展 Service Worker 也会在后台自动带凭据直连只读查询**。**Cookie 永不离开浏览器**，扩展 `manifest.json` 零新增权限。
- **按需同步与并发加速**：
  - `list_courses` 秒级返回课程列表，单课资料/作业按需拉取，不扫描历史学期全部课程；
  - 并发读查询与 Singleflight 课程同步去重，搭配基于 `mtime` 失效的内存热索引缓存，避免重复读盘与反序列化；
  - 写索引采用同目录临时文件原子替换与写锁串行化（支持 PID + 超时自动清理陈旧锁）；
  - 图片幻灯片采用受控并发流水线拉取与转码，单次分配无损合并 PDF。
- **隐私与注入防护**：工具返回与导出清单剥离原始资源 URL 与上游任意元数据；下载/导出自动归档至配置输出目录下的课程子目录（禁止工具参数指定任意路径）；所有课程文本均标记为不可信外部数据。

---

## 安装与运行方式

### 1. 通过 npm / `npx`（推荐）

发布到 npm 或本地通过 `npm pack ./dist-node` 生成 `.tgz` 后，可直接运行：

```powershell
# 生成一次性配对码
npx -y -p yuketang-connector yuketang-mcp --pair

# 离线演示 CLI
npx -y -p yuketang-connector yuketang --demo list-courses
```

也可本地安装后直接使用 `yuketang` 与 `yuketang-mcp` 命令：

```powershell
npm install ./yuketang-connector-0.5.0.tgz
npx yuketang --demo list-courses
npx yuketang-mcp --pair
```

### 2. 从源码构建

```powershell
npm ci
npm run build        # 构建浏览器扩展 -> dist/
npm run build:node   # 构建独立 Node 包 -> dist-node/
```

离线演示 CLI：

```powershell
node dist-node/cli.mjs --demo list-courses
node dist-node/cli.mjs --demo list-course-materials --course-id demo-signals --limit 10
node dist-node/cli.mjs --demo download-material --course-id demo-signals --resource-key demo-signals:image_slides:slide-pages
node dist-node/cli.mjs --demo export-course --course-id demo-signals --mode knowledge-base --include-files
```

> `dist-node/` 是独立的 publish-ready 目录（含 `package.json`、`cli.mjs`、`mcp.mjs`、`README.md`、`LICENSE`）。移出仓库后在目录内运行 `npm install --omit=dev` 即可独立运行。CLI 成功时向 stdout 输出 JSON；退出码：`1` 操作错误、`2` 参数错误、`130` SIGINT、`143` SIGTERM。

---

## 3 步接入免 Cookie MCP

1. **加载扩展并生成配对码**：在 Chrome/Edge 加载 `dist/`，在浏览器里登录一次雨课堂（配对后即使关掉网页也可继续使用），在终端执行：
   ```powershell
   node dist-node/mcp.mjs --pair
   ```
   终端会输出一次性配对码 `ykt1:<port>:<token>`（保存于 `~/.yuketang-connector/bridge.json`，权限 `0600`）。如需轮换密钥并解绑旧扩展，执行 `node dist-node/mcp.mjs --reset-pair` 后重启 MCP。
2. **在扩展弹窗配对**：点击工具栏扩展图标，在底部「本机 MCP 桥接」粘贴配对码并点击「配对」。首次配对后自动持久化，后续自动重连。
3. **配置 MCP 客户端（stdio）**：

```json
{
  "mcpServers": {
    "yuketang": {
      "command": "node",
      "args": ["C:/path/to/yuketang-ddl-helper/dist-node/mcp.mjs"],
      "env": { "YUKETANG_BRIDGE": "1" }
    }
  }
}
```

> 如已全局或通过 npm 使用 `yuketang-connector`，可改为 `"command": "npx", "args": ["-y", "-p", "yuketang-connector", "yuketang-mcp"]`。想用离线假数据试跑，将 `env` 改为 `{ "YUKETANG_DEMO": "1" }`。

**安全边界**：
- 桥接端口仅绑定 `127.0.0.1`，握手校验 `Origin: chrome-extension://<id>`、高熵 Token 与首次配对的扩展 ID；拒绝普通 HTTP 请求且不返回 CORS 头。
- 仅开放严格只读白名单动作：`list_courses`、`discover_resources`（支持单课按需拉取）、`fetch_material_bytes`（仅同源 HTTPS，20 MiB 上限）；白名单雨课堂幻灯片 CDN 由 Node 匿名直拉，不附带凭据。

---

## MCP 工具一览（9 项）

| 工具名 | 只读标注 | 说明 |
| :--- | :---: | :--- |
| `list_courses` | `readOnlyHint: true` | 列出课程，支持 `query`（关键词过滤）、`limit`、`refresh` |
| `get_course` | `readOnlyHint: true` | 获取单门课程详情，支持 `refresh` |
| `list_assignments` | `readOnlyHint: true` | 列出作业与考试，支持 `courseId`、`query`、`limit`、`refresh` |
| `get_upcoming_deadlines` | `readOnlyHint: true` | 查询近期即将到期的 DDL |
| `list_course_materials` | `readOnlyHint: true` | 列出单课课件与资料（按需同步该课），支持 `query`、`limit`、`refresh` |
| `get_sync_status` | `readOnlyHint: true` | 读取本地索引摘要（不触发网络请求，可用于探活） |
| `get_changes_since` | `readOnlyHint: true` | 按 ISO 8601 时间戳返回新增/更新资料与未到期任务 |
| `download_material` | `readOnlyHint: false` | 按 `courseId` + `resourceKey` 下载资料或合并图片课件为 PDF |
| `export_course` | `readOnlyHint: false` | 生成课程导出包（3 种模式：`knowledge-base` / `json-only` / `markdown-only`；仅 `knowledge-base` 且 `includeFiles: true` 时下载附件） |

---

## 环境变量配置

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `YUKETANG_BRIDGE` | — | 设为 `1`（或 `YUKETANG_AUTH_MODE=bridge`）启用免 Cookie 浏览器桥接（推荐） |
| `YUKETANG_BRIDGE_PORT` | `24680` | 本机回环桥接端口（`1024..65535`） |
| `YUKETANG_DEMO` | — | 设为 `1` 启用离线演示数据 |
| `YUKETANG_ORIGIN` | `https://changjiang.yuketang.cn` | 雨课堂 HTTPS 源站（仅协议与域名，省略路径） |
| `YUKETANG_STATE_DIR` | `~/.yuketang-connector` | 本地索引与配对状态目录（沙箱客户端可改为可写路径） |
| `YUKETANG_PROFILE` | `default` | 多账号隔离标识（索引按 profile 与源站分区） |
| `YUKETANG_OUTPUT_DIR` | `~/Yuketang-exports` | 下载与导出根目录（按课程名称建立子目录，CLI 可用 `--output-dir` 覆盖） |
| `YUKETANG_COOKIE` | — | 备选无扩展模式：仅在可信本机环境传入有效会话，切勿写入配置文件或命令行历史 |

## 公共错误码

- `bridge-offline`：扩展尚未连上本机 MCP 桥接服务。
- `yuketang-tab-not-open`：请求未指定站点 `origin` 且浏览器未打开已登录雨课堂页面；打开任意雨课堂页面或配置 `YUKETANG_ORIGIN` 即可自动后台直连。
- `bridge-auth-failed`：配对码失效或扩展 ID 不匹配，重新 `--pair` 即可。
- `unauthorized`：雨课堂会话过期（或收到登录跳转），在浏览器重新登录。
- `port-in-use`：桥接端口被占用，可通过 `YUKETANG_BRIDGE_PORT` 更换端口。
- `sharp-missing`：合并 PNG/WebP 幻灯片缺少可选依赖 `sharp`（JPEG 课件沿用内置纯 TS PDF 引擎）。
- `permission-denied`：状态目录或输出目录无写入权限，请调整 `YUKETANG_STATE_DIR` / `YUKETANG_OUTPUT_DIR`。

---

## 实测状态

已在**长江雨课堂**（`changjiang.yuketang.cn`）真实账号上通过免 Cookie 浏览器桥接验证 `list_courses`（72 门课程）、单课 `list_course_materials` / `list_assignments`、`download_material`（多页图片幻灯片合成 PDF）与 `export_course`（知识库 ZIP）。其余分支及跨分支回退端点保持 `experimental: true`。
