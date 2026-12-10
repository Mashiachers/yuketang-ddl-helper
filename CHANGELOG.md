# Changelog

All notable changes to **Yuketang DDL Helper** are documented in this file.

## [0.5.1] — 2026-12-10

### Added
- **Automated Release & npm Publish Workflow (`.github/workflows/release.yml`)**: Pushing a `v*` tag automatically verifies tag/version parity, runs `typecheck`, all 258 tests, extension `.zip` & connector `.tgz` packaging, MCP stdio smoke test, publishes the GitHub Release with attached artifacts, and publishes `yuketang-connector` to npm (`--access public --provenance`) when `NPM_TOKEN` is configured.
- **Direct `npx -y yuketang-connector` Entrypoint**: Added the package-name `bin` alias (`yuketang-connector: ./mcp.mjs`) and `publishConfig: { access: "public" }` in `scripts/build-node.mjs` so users can run `npx -y yuketang-connector --login` without `-p`.

## [0.5.0] — 2026-12-10

### Added
- **Standalone WeChat QR Login (`yuketang-mcp --login` / `yuketang login`)**: Zero-browser, zero-extension, zero-developer-mode local login using Node 22 native `WebSocket` + local `127.0.0.1` Claude-styled QR page + `/pc/web_login` exchange, persisted atomically to `~/.yuketang-connector/session.<profile>.json` (`0600`) and auto-loaded by MCP & CLI (`--logout` / `logout` supported).
- **Zero-Tab MV3 Service Worker Direct Bridge**: Extension bridge automatically falls back to Service Worker `credentials: 'include'` direct fetch when all Yuketang tabs are closed, keeping zero new permissions.
- **GitHub Actions CI**: Added `.github/workflows/ci.yml` running on `push` (`main`) and `pull_request` on Node.js 22 (`npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm run build:node`, and `node scripts/smoke-mcp.mjs`).

### Changed & Slimmed
- **Sharper 3-Pillar Product Focus (DDL Agenda + `.ics`, Courseware & Lossless Slide PDF, Zero-Tab Cookie-Free MCP)**:
  - Removed gimmicky AI Prompt generation (`src/core/prompt/formatter.ts`, `PromptPanel.tsx`, `AiWorkflowPanel.tsx`, `MarkdownPreview.tsx`, and popup/drawer AI prompt buttons).
  - Simplified the drawer to 3 clean tabs: **待办看板** / **课程资源** / **设置**.
  - Streamlined course exports across the extension, Node CLI, and MCP server to 3 clean modes: `knowledge-base`, `json-only`, and `markdown-only` (removed `notebooklm` and `ai-context` modes and `study_prompt.md`).
- **Modular Architecture Decomposition**:
  - Split `src/core/resources/adapter.ts` into focused modules (`sanitize.ts`, `http.ts`, `parsers.ts`, and `adapter.ts`) while preserving all security invariants and public re-exports.
  - Split `src/ui/styles/drawer.css` into `tokens.css`, `layout.css`, and `views.css` (imported cleanly by `drawer.css`) and extracted pure state helpers from `useResourceCenter.ts` into `resourceHelpers.ts`.
- **Cleaner Open-Source Docs & Repo Hygiene**:
  - Promoted `ARCHITECTURE.md`, `API_RESEARCH.md`, and `SECURITY_REVIEW.md` directly into `docs/` with updated links, and removed internal `docs/agent-workflow/` process reports as well as root `AGENTS.md` / `GEMINI.md` files.
  - Bumped extension, Node connector, and MCP server versions to `0.5.0` while keeping MV3 permissions strictly minimal (`storage`, `clipboardWrite`, `https://*.yuketang.cn/*`).

## [0.4.0] — 2026-12-10

### Performance
- **Pipelined Slide Download & PDF Assembly**: Parallelized slide page fetching and image conversion (`SLIDE_PAGE_CONCURRENCY = 6`), upgraded `pdf.ts` to single-allocation `Uint8Array` writing with O(1) JPEG EOI fast-path, and upgraded `zip.ts` CRC32 to slicing-by-4 lookup tables.
- **Concurrent MCP Reads & Singleflight Deduplication**: Replaced the global serial queue in `src/node/application.ts` with lock-free concurrent reads, ref-counted singleflight sync coalescing, and an mtime/size-validated in-memory hot index cache (`indexStorage.ts`).
- **Faster Course Discovery & Bridge Transport**: Parallelized per-course chapter/announcement discovery and slide hydration (`adapter.ts`), added 32-bit word XOR WebSocket unmasking (`bridgeServer.ts`), native `Uint8Array.prototype.toBase64` with chunked fallback (`bridgeTab.ts`), and zero-allocation UTF-8 frame limit checks (`bridgeClient.ts`).

### Changed & Polished
- **Authentic Anthropic / Claude Editorial UI**: Aligned light (`#faf9f5` / `#f5f4ed` / `#f0eee6`) and dark (`#141413` / `#1a1918` / `#262624`) tokens, adopted warm-charcoal primary CTAs with restrained Clay (`#d97757` / `#c6613f`) accents, removed heavy glassmorphism/drop shadows, unified `preview.css`, and fixed drawer right-edge clipping on narrow/vertical-tab Chrome viewports.
- **Sharper MCP UX & Reliability**:
  - Set `annotations.readOnlyHint: true` on all 7 query tools (`list_*` / `get_*`) to eliminate unnecessary approval prompts in MCP clients.
  - Added optional `query` and `limit` parameters to `list_courses`, `list_assignments`, and `list_course_materials`.
  - Organized downloads and exports into sanitized course-named subdirectories with collision suffixes (`-2.pdf`) while keeping `0o700`/`0o600`, `flag: 'wx'`, and active-extension neutralization.
  - Added PID + timestamp stale-lock auto-recovery to `bridge.json.lock` and surfaced safe, actionable public error codes (`port-in-use`, `sharp-missing`, `permission-denied`, `index-locked`).
- **Multi-Branch CDN Unification & Repo Hygiene**: Unified strict HTTPS URL validation (`parseSafeHttpsUrl`) and multi-branch Yuketang CDN allowlisting (`isAllowedSlideCdnOrigin`) into `src/core/platform/detector.ts`; cleaned duplicate issue templates and stale workflow handoffs; made `dist-node/package.json` publish-ready for npm/`npx`.

### Verification
- Passed 253 automated unit, integration, and security tests across 10 suites (`npm run typecheck`, `npm test`, `npm run build`, `npm run build:node`, `scripts/smoke-mcp.mjs`).
- Live-verified on `changjiang.yuketang.cn` (72 courses): course listing in ~160–220 ms, single-course full discovery (65 materials + 13 exams) sped up from 5.9 s to 2.4 s (2.4x), hot-cached concurrent reads in 2.4–3.7 ms, and 6.15 MB multi-page slide PDF merge in ~1–2 s.

## [0.3.1-beta] — 2026-12-07

### Changed
- **Date-Grouped Agenda Board**: Redesigned the deadline board into a calm date-grouped agenda (`今天` / `明天` / `本周` / `稍后` / `截止待定` / `已逾期` / `已完成`) with direct clickable assignment titles, right-aligned tabular deadlines, and an explicit `批量操作` toggle that keeps checkboxes hidden during everyday reading.
- **Claude Editorial Design Language (Light & Dark)**: Unified the drawer, agenda board, course resource center, AI workflow, settings, floating dock, and browser popup under a warm parchment (`#FAF9F5` / `#F5F4ED`) + warm charcoal (`#262624` / `#1F1E1D`) + matte terracotta (`#C96442` / `#D97757`) palette with editorial serif-sans typography and subtle 1px borders; removed legacy cold-blue gradients.
- **Slimmed Course Resource Center**: Replaced the heavy 4-card top stats grid with a compact editorial summary strip and hid zero-count material type filters so actual courseware rows and download buttons appear above the fold.
- **Community Onboarding**: Added sanitized GitHub Issue templates for bug reports and university Yuketang branch adaptation feedback, and refreshed README demo screenshots.

## [0.3.0-beta] — 2026-12-01

### Added
- **Cookie-Free Local Browser Bridge (`127.0.0.1` WebSocket)**:
  - Zero-dependency RFC 6455 loopback WebSocket bridge between the Chrome/Edge MV3 extension and the local Node MCP server (`YUKETANG_BRIDGE=1`, default port `24680`).
  - One-time pairing flow (`node dist-node/mcp.mjs --pair` / `--reset-pair`) with `ykt1:<port>:<token>` pairing code, `0600` local pairing storage, `Origin: chrome-extension://<id>` validation, constant-time token verification, and first-pair extension ID binding.
  - Strictly read-only whitelisted bridge actions (`list_courses`, `discover_resources` with per-course lazy hydration, `fetch_material_bytes` for same-origin HTTPS files capped at 20 MiB); approved slide CDN downloads remain anonymous from Node.
  - Popup UI pairing status card (`本机 AI 桥接（免 Cookie）`) with live status badges, tab count indicator, reconnect backoff, and zero raw token display.
  - **Zero new extension permissions**: `public/manifest.json` remains minimal (`storage`, `clipboardWrite`, `https://*.yuketang.cn/*`), and cookies never leave the browser.
- **Standalone Node.js CLI & stdio MCP Server (`dist-node/`)**:
  - Nine shared MCP tools / CLI commands (`list_courses`, `get_course`, `list_assignments`, `get_upcoming_deadlines`, `list_course_materials`, `download_material`, `export_course`, `get_sync_status`, `get_changes_since`).
  - Atomic profile- and origin-partitioned local resource index, optional `sharp` PNG/WebP slide conversion, and offline demo mode (`YUKETANG_DEMO=1` / `--demo`).

### Verification
- Passed 247 automated unit, integration, and security tests across 10 test suites (`node-bridge`: 24 tests, `extension-bridge`: 82 tests).
- Verified live on `changjiang.yuketang.cn` via the cookie-free browser bridge: course listing, single-course material & assignment discovery, 42-page slide PDF merging, and knowledge-base ZIP export. Other Yuketang branches and experimental endpoints remain marked `experimental: true`.

## [0.2.0-beta] — 2026-11-24

### Changjiang live calibration (2026-11-25)

- The authenticated audit verified five endpoints on `changjiang.yuketang.cn`: `classroom-detail-v2`, `course-progress-c27`, `lesson-summary-v3`, `lesson-presentation-v3`, and `discussion-announcements-v2`. Together with the previously verified `courses-v2-list` and `learn-logs-v2`, this brings the total to seven. The slide CDN `yangtse-pri-ups.yuketang.cn` served JPEGs over CORS with HTTP 200, and the audit merged a 104-page deck into a PDF.
- Six endpoint specs remain experimental: `courses-mooc-user`, `course-chapter-mooc`, `courseware-pub-news`, `leaf-info-mooc`, `cards-detlist-v2`, and `course-homework-v2`. The MOOC chapter request returned HTTP 400 on Changjiang. Probes on other hosts carry experimental diagnostics.
- Merge classroom lesson leaves (`leaf_type: 8`) with their learn-log lesson and use the cleaned presentation title when slides are available. The course selector now has a full-width row.
- Add a confirmed reset for the current site's local resource index and download history in Settings.

### Added
- **Unified Course Resource Data Model (`schemaVersion: "0.2.0"`)**: Added API-decoupled domain entities (`Course`, `CourseMaterial`, `Assignment`, `Exam`, `Announcement`, `CourseResourceIndex`, `DownloadRecord`, `ExportManifest`, `CourseProvider`) ready for future MCP Servers and CLIs.
- **Course Resource Discovery Adapter (`src/core/resources/adapter.ts`, `endpoints.ts`)**:
  - Added paginated learn-log scanning with duplicate-page cycle detection, per-attempt timeout, bounded transient retries, rate-limited concurrency, and `AbortSignal` cancellation.
  - Added chapter/courseware, slide page, attachment, and announcement extractors with pure-TS HTML stripping, strict URL validation, and explicit `experimental: true` flags for endpoints not yet verified against a live account.
  - Added sanitized endpoint diagnostics (never echoes cookies, tokens, student IDs, or unrecognized server error text).
- **Zero-Dependency Download & Packaging Engine (`src/core/resources/`)**:
  - Cross-platform safe filename/path sanitizer (Chinese-friendly, path traversal protection, Windows reserved device name guard, collision deduplication, active/executable extension neutralization).
  - Pure-TS UTF-8 STORE ZIP archive builder with IEEE CRC32.
  - Pure-TS PDF 1.4 slide image merger preserving original JPEG clarity (magic-byte sniffing + canvas conversion fallback for PNG/WebP) and page order.
  - Local SHA-256 incremental index (`CourseResourceIndex`) with new/updated detection, duplicate content tracking, and failed download persistence.
- **AI-Ready Course Knowledge Base Exports (`exportService.ts`)**:
  - **Knowledge Base (`.zip`)**: Structured `Yuketang/{term}/{course}/` directory with `manifest.json`, `README.md`, `course.json`, `materials.json`, `assignments.json`, `assignments.md`, `deadlines.ics`, and non-empty resource folders.
  - **NotebookLM Pack (`.zip`)**: Flattened per-course PDFs & Markdown docs with chapter prefixes and zero duplicate files.
  - **AI Context Pack (`.zip`)**: Lightweight text/JSON context (`course_overview.md`, `upcoming_deadlines.md`, `material_index.md`, `context.json`, `study_prompt.md` with prompt-injection & academic-integrity guardrails).
  - **Structured JSON (`.json`)** and **Course Index Markdown (`.md`)** single-file exports.
- **UI Upgrade (Shadow DOM isolated, Light/Dark)**:
  - Upgraded drawer to 4 tabs: **待办看板** / **课程资源** / **AI 工作流** / **设置**.
  - Added **Course Resource Center** (course selector, type filters, search, new/download status badges, single/batch download, live progress, cancel, retry failed, and announcements view).
  - Added **AI Workflow Center** (3-step export flow + embedded v0.1 Prompt Panel).
  - Expanded Settings diagnostics with resource index status and `experimental` endpoint badges.
  - Upgraded offline Demo Mode to support end-to-end resource browsing, PDF merging, and all 5 export modes without login.
- **Testing & Multi-Agent Engineering Docs**:
  - Added 97 unit, adapter, export, and adversarial QA/security tests (119 total tests after calibration).
  - Added `AGENTS.md`, `GEMINI.md`, architecture/contracts/ADR docs, `API_RESEARCH.md`, `TEST_PLAN.md`, `SECURITY_REVIEW.md`, `FINAL_REVIEW.md`, `docs/JSON_SCHEMA.md`, and `docs/RESOURCE_EXPORT_GUIDE.md`.

### Security & Privacy
- Maintained minimal MV3 permissions (`storage`, `clipboardWrite`, `https://*.yuketang.cn/*`) with zero new runtime dependencies.
- Redacted credentials, signed query parameters (AWS/OSS/COS), and labeled student identifiers across JSON, Markdown, ICS, and diagnostics.
- Neutralized active/executable file extensions (`.exe`, `.bat`, `.cmd`, `.html`, `.svg`, etc.) across direct downloads, batch ZIPs, and exports.

## [0.1.0-beta] — 2026-11-24

### Added
- Initial Chrome / Edge MV3 extension with Shadow DOM DDL drawer & draggable floating dock.
- Changjiang Yuketang (`changjiang.yuketang.cn`) live verification for course & task aggregation (`type: 4/5`, `status: 0/1/2/3`).
- No-deadline (`截止待定`) support with personal target DDL & teacher-added DDL change detection.
- Configurable stale overdue / TBD age filtering (default 100 days).
- RFC 5545 `.ics` export with 3-stage `VALARM` reminders and stable deduplication UIDs.
- Structured AI Prompt presets, custom placeholder templates, and sanitized status sample export.
