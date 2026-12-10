# Architecture — Yuketang DDL Helper (`v0.5.0`)

## 1. Layered Architecture

```text
┌────────────────────────────────────────────────────────────────────┐
│ UI Layer (src/ui/, src/popup/) — React 19 + Shadow DOM Isolation   │
│  DdlDrawer (3 tabs)                                                │
│   ├── Tab 1: 待办看板 (Date-grouped Agenda + RFC 5545 .ics export) │
│   ├── Tab 2: 课程资源 (ResourceCenterPanel + useResourceCenter)     │
│   └── Tab 3: 设置 (SettingsPanel + Resource endpoint diagnostics)  │
│  Popup (Quick .ics export + Cookie-Free Local MCP Bridge pairing)  │
└───────────────────────────────┬────────────────────────────────────┘
                                │ (pure domain calls, AbortSignal, callbacks)
┌───────────────────────────────▼────────────────────────────────────┐
│ Background Bridge Layer (src/background/) — MV3 Service Worker     │
│  ├── Loopback WebSocket Client (127.0.0.1, Origin + Token bound)   │
│  ├── Tab-First + Zero-Tab Direct Credentialed Read-Only Fallback   │
│  └── Strict Action Whitelist (list_courses / discover / fetch)     │
└───────────────────────────────┬────────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────────┐
│ Domain Services Layer (src/core/resources/ — UI-free, MCP-ready)   │
│  ├── ResourceService (CourseProvider impl, discovery, sync status) │
│  ├── DownloadService (pipelined fetch, retry, PDF merge, SHA-256)  │
│  ├── ExportService (Knowledge Base ZIP, JSON, Markdown, .ics)      │
│  └── IndexStore (CourseResourceIndex, DownloadRecord, dedup)       │
└───────────────────────────────┬────────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────────┐
│ Platform & Adapter Layer (src/core/platform/, src/core/resources/) │
│  ├── detector.ts (strict https://*.yuketang.cn & CDN allowlist)    │
│  ├── endpoints.ts (verified vs experimental tags, pagination)      │
│  ├── sanitize.ts (HTML strip, safe URL check, metadata redaction)  │
│  ├── http.ts (bounded timeout, transient retry, diagnostics)       │
│  ├── parsers.ts (courses, chapters, slides, assignments, notices)  │
│  ├── adapter.ts (high-level course resource discovery orchestration)│
│  └── Packaging Primitives (naming.ts, zip.ts, pdf.ts)              │
└───────────────────────────────┬────────────────────────────────────┘
                                │ (shared pure TS core)
┌───────────────────────────────▼────────────────────────────────────┐
│ Standalone Node.js Connector (src/node/ -> dist-node/)             │
│  ├── RFC 6455 Loopback Bridge Server (zero external WS deps)       │
│  ├── Concurrent Read / Singleflight Sync Application Layer         │
│  ├── Hot mtime-Validated Index Cache + Atomic Write Lock           │
│  └── CLI Runner (yuketang) & stdio MCP Server (yuketang-mcp)       │
└────────────────────────────────────────────────────────────────────┘
```

## 2. Navigation Design (3 Focused Tabs)

`DdlDrawer` focuses on three crisp, low-friction tabs:
1. **待办看板** (`board`) — Date-grouped DDL agenda (`今天` / `明天` / `本周` / `稍后` / `截止待定` / `已逾期` / `已完成`) with personal target deadlines, teacher-added deadline detection, batch status controls, and one-click RFC 5545 `.ics` calendar export.
2. **课程资源** (`resources`) — Course Resource Center: course selector, non-empty type filters, search, `新增` / download status badges, single & batch download with lossless slide-to-PDF merging, live progress, cancel/retry, announcements view, and course archive export (`knowledge-base` / `json-only` / `markdown-only`).
3. **设置** (`settings`) — Site detection, theme & stale-item filter preferences, offline demo mode, local index reset, and sanitized resource endpoint diagnostics.

## 3. Export Formats (`schemaVersion: "0.2.0"`)

### 3.1 Knowledge Base Export (`mode: 'knowledge-base'`)
```text
Yuketang/
├── manifest.json
├── README.md
└── {term_or_current}/
    └── {safe_course_name}/
        ├── README.md
        ├── course.json
        ├── materials.json
        ├── assignments.json
        ├── assignments.md
        ├── deadlines.ics           (only when at least 1 assignment/exam has a deadline)
        ├── 01_课件/                (only created when downloaded slides/ppt/pdf files exist)
        ├── 02_课程资料/            (only created when downloaded docs/attachments exist)
        ├── 03_作业与习题/          (only created when assignment attachments exist)
        └── 04_课程公告/            (only created when announcements exist -> announcements.md + attachments)
```
**Rule**: Never generate empty placeholder directories or fake files with no real content.

### 3.2 Structured JSON (`mode: 'json-only'`) & Course Index Markdown (`mode: 'markdown-only'`)
- `json-only`: Single machine-readable JSON snapshot (`schemaVersion: "0.2.0"`) with credentials and sensitive fields redacted.
- `markdown-only`: Single readable Markdown overview of courses, deadlines, materials, and announcements.

## 4. MCP Server Alignment

`src/core/resources/` exports pure TypeScript domain services accepting injected `fetchImpl`, `storage`, and `origin` without touching `window`/`document`, directly backing all 9 MCP tools in `src/node/mcpServer.ts`:
- `list_courses` → `resourceService.listCourses()`
- `get_course` → `resourceService.getCourse(courseId)`
- `list_assignments` → `resourceService.listAssignments(courseId)`
- `get_upcoming_deadlines` → `resourceService.getUpcomingDeadlines(withinHours)`
- `list_course_materials` → `resourceService.listMaterials(courseId, filter)`
- `download_material` → `downloadService.downloadMaterial(material, options)`
- `export_course` → `exportService.buildExportFiles(input)` / `exportAsZip(input)`
- `get_sync_status` → `resourceService.getSyncStatus()`
- `get_changes_since` → `resourceService.getChangesSince(isoTimestamp)`
