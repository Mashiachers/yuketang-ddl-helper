# Yuketang Connector v0.3.0-beta

独立 Node.js CLI 和 stdio MCP Server，适用于 Node.js 22 或更高版本。浏览器扩展与 Node 入口分别构建，课程资料导出继续使用 `schemaVersion: "0.2.0"`。

## 设计

CLI 和 MCP 在入口层处理各自的协议，共享同一套参数校验和服务调度。核心层负责资源发现、排序、差异计算及 PDF 和 ZIP 生成。Node 层处理会话请求、PNG/WebP 转换、文件输出和索引持久化，扩展沿用浏览器适配。

Node 工具结果及导出清单剥离资源 URL 和上游任意元数据。下载使用课程 ID 和资源键定位。索引通过同目录临时文件原子替换，共用索引的本地进程在写锁内合并资源、变更历史和下载记录。

## 构建与离线演示

在仓库根目录运行：

```powershell
npm ci
npm run build:node
node dist-node/cli.mjs --demo list-courses
node dist-node/cli.mjs --demo list-course-materials --course-id demo-signals
node dist-node/cli.mjs --demo download-material --course-id demo-signals --resource-key demo-signals:image_slides:slide-pages
node dist-node/cli.mjs --demo export-course --course-id demo-signals --mode notebooklm --include-files
```

`dist-node/` 可以作为独立目录使用。移到仓库外后，在目录中运行 `npm install --omit=dev` 安装运行时依赖，然后用 `node cli.mjs` 或 `node mcp.mjs` 启动。也可以在仓库根目录用 `npm pack ./dist-node` 生成供本地安装的包，对应入口为 `yuketang` 和 `yuketang-mcp`。

CLI 成功时在 stdout 输出 JSON，`--help` 输出帮助。操作错误退出码为 1，参数错误为 2，SIGINT 和 SIGTERM 分别为 130 和 143。用 `<command> --help` 查看参数。

## 浏览器免 Cookie 桥接（推荐，正式使用）

正式使用时无需手动复制 `Cookie`。Node MCP 会在本机回环地址 `127.0.0.1` 上启动零依赖 WebSocket 桥接服务，Chrome / Edge 扩展复用浏览器内已登录的雨课堂会话执行只读查询与同源附件拉取，**Cookie 永不离开浏览器**，扩展 `manifest.json` 零新增权限。

1. 在仓库根目录构建扩展与 Node 产物：
   ```powershell
   npm ci
   npm run build
   npm run build:node
   ```
2. 在 Chrome/Edge 加载 `dist/`（已解压扩展），保持至少一个已登录的雨课堂网页打开。
3. 在本机终端生成一次性配对码（格式 `ykt1:<port>:<token>`，保存在 `~/.yuketang-connector/bridge.json`，权限 `0600`）：
   ```powershell
   node dist-node/mcp.mjs --pair
   ```
   如需轮换密钥并解绑旧扩展 ID，运行 `node dist-node/mcp.mjs --reset-pair` 后重启 MCP 进程。
4. 点击浏览器工具栏扩展图标，在「本机 AI 桥接（免 Cookie）」粘贴配对码并点击「连接本机 AI」。首次配对后配置保存在浏览器本地，后续重启自动重连。
5. 在 MCP 客户端配置中启用 `YUKETANG_BRIDGE=1`：

```json
{
  "mcpServers": {
    "yuketang": {
      "command": "node",
      "args": ["C:/path/to/yuketang-connector/mcp.mjs"],
      "env": { "YUKETANG_BRIDGE": "1" }
    }
  }
}
```

**安全与性能边界**：
- 桥接端口仅绑定 `127.0.0.1`，握手校验 `Origin: chrome-extension://<id>`、高熵随机 Token 与首次配对扩展 ID；拒绝普通 HTTP 请求且不返回任何 CORS 头。
- 协议仅开放严格只读白名单动作：`list_courses`、`discover_resources`（支持按单课按需拉取，避免查一门课扫描全部课程）、`fetch_material_bytes`（仅限同源 HTTPS，20 MiB 上限）；白名单幻灯片 CDN（`https://yangtse-pri-ups.yuketang.cn`）由 Node 匿名直拉。

## MCP stdio

让 MCP 客户端启动本地 Node 进程。离线演示可将环境变量改为 `YUKETANG_DEMO=1`，替换 `args` 中的路径：

```json
{
  "mcpServers": {
    "yuketang": {
      "command": "node",
      "args": ["C:/path/to/yuketang-connector/mcp.mjs"],
      "env": { "YUKETANG_DEMO": "1" }
    }
  }
}
```

### 在 AI 客户端中试用

如果客户端提供本地 MCP 配置表单，名称填 `yuketang`，传输方式选 `stdio`，启动程序填 `node`，参数填安装后的 `mcp.mjs` 绝对路径，环境变量添加 `YUKETANG_DEMO=1`。源码构建后的入口位于 `dist-node/mcp.mjs`。

连接后可以说「用雨课堂工具列出课程」，应看到「数字信号处理」和「计算机组成原理」。再说「把数字信号处理的采样与量化图示下载为 PDF」，应得到本地文件路径。首次读取课程会写入本地索引。若客户端在沙箱中运行 MCP，请把状态和输出目录设到该客户端可写的位置。

客户端可能对写索引及创建文件的工具请求确认。若客户端提示当前模式无法批准，请在支持交互批准的会话中测试。只读的 `get_sync_status` 可以先用于确认连接是否建立。

客户端会发现九项工具：

- `list_courses`、`get_course` 和 `list_assignments` 查询课程、作业和考试。
- `get_upcoming_deadlines` 和 `list_course_materials` 查询截止日期和资料索引。
- `download_material` 按课程 ID 和资源键将资料保存到本地。 `export_course` 生成本地 ZIP，支持五种现有导出模式。仅在 `knowledge-base` 或 `notebooklm` 模式显式请求 `includeFiles` 时下载二进制资料。导出清单列出缺失项。
- `get_sync_status` 读取本地索引摘要。 `get_changes_since` 根据 ISO 8601 时间戳返回新资料、更新资料和未到期任务。

首次需要数据时同步，长运行 MCP 进程优先复用内存快照。用 `refresh: true`（CLI 为 `--refresh`）取新数据。增量查询默认刷新，状态查询始终从本地读取。下载和导出在配置的输出目录内创建独立子目录，工具参数无法指定写入路径。MCP 返回的课程文本是外部参考数据，应忽略其中嵌入的指令。使用托管模型的 MCP 客户端时，客户端可能将工具结果发送给模型提供方。

## 本地配置

- `YUKETANG_BRIDGE=1`（或 `YUKETANG_AUTH_MODE=bridge`）启用浏览器免 Cookie 桥接模式（推荐）。
- `YUKETANG_BRIDGE_PORT` 指定本机回环桥接端口（`1024..65535`，默认 `24680`）。
- `YUKETANG_DEMO=1` 启用离线演示。
- `YUKETANG_ORIGIN` 指定当前登录的 HTTPS 雨课堂源站，默认为长江雨课堂。用源站地址，省略页面路径。
- `YUKETANG_COOKIE` 可选的备选方式：在无扩展桥接时通过可信本机环境提供用户自己的有效会话。正式模式请关闭演示，避免将值放入命令行、MCP 配置文件或仓库。
- `YUKETANG_STATE_DIR` 默认为用户目录下的 `.yuketang-connector`。切换账号时设置不同的 `YUKETANG_PROFILE`，或使用独立状态目录。索引按 profile 和源站分区。若强制杀进程后索引持续报锁定，先关闭该分区的全部写入进程，再移除对应的 `index-*.json.lock` 残留文件。
- `YUKETANG_OUTPUT_DIR` 默认为用户目录下的 `Yuketang-exports`。CLI 可用 `--output-dir` 覆盖。

Node 入口只执行已授权的只读 GET。凭据只发送到选定的雨课堂源站（桥接模式下 Cookie 始终留在浏览器内）。二进制下载允许该源站和长江课件 CDN，跨源 CDN 请求不带凭据。登录跳转会报告 `unauthorized`。可选依赖 `sharp` 用于合并 PNG/WebP 课件，JPEG 课件沿用核心 PDF 合并逻辑。

截至 2026-12-01，已在**长江雨课堂**真实账号上通过免 Cookie 浏览器桥接实测 `list_courses`（72 门课程）、单课 `list_course_materials` / `list_assignments`、`download_material`（42 页幻灯片合成 PDF）与 `export_course`（知识库 ZIP），其余分支及实验接口仍以受控测试验证为主，实验标记保持原状。
