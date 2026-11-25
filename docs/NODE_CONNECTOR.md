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

## MCP stdio

让 MCP 客户端启动本地 Node 进程。下例使用离线演示，替换 `args` 中的路径：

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

- `YUKETANG_DEMO=1` 启用离线演示。
- `YUKETANG_ORIGIN` 指定当前登录的 HTTPS 雨课堂源站，默认为长江雨课堂。用源站地址，省略页面路径。
- `YUKETANG_COOKIE` 在本地进程环境中提供用户自己的有效会话。正式模式请关闭演示。通过可信的本地环境注入凭据，避免将值放入命令行、MCP 配置文件或仓库。
- `YUKETANG_STATE_DIR` 默认为用户目录下的 `.yuketang-connector`。切换账号时设置不同的 `YUKETANG_PROFILE`，或使用独立状态目录。索引按 profile 和源站分区。若强制杀进程后索引持续报锁定，先关闭该分区的全部写入进程，再移除对应的 `index-*.json.lock` 残留文件。
- `YUKETANG_OUTPUT_DIR` 默认为用户目录下的 `Yuketang-exports`。CLI 可用 `--output-dir` 覆盖。

Node 入口只执行已授权的只读 GET。凭据只发送到选定的雨课堂源站。二进制下载允许该源站和长江课件 CDN，跨源 CDN 请求不带凭据。登录跳转会报告 `unauthorized`。可选依赖 `sharp` 用于合并 PNG/WebP 课件，JPEG 课件沿用核心 PDF 合并逻辑。

v0.2 的长江雨课堂实测范围仍以项目交接记录为准。v0.3 的 Node 请求策略通过受控响应测试验证，其他实验接口的标记保持原状。
