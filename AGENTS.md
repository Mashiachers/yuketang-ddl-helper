# AGENTS.md — Yuketang DDL Helper

This file is the single source of truth for all human contributors and AI agents working on `yuketang-ddl-helper`.

## 1. Project Identity & Direction

- **Name**: Yuketang DDL Helper (`yuketang-ddl-helper`)
- **Positioning**: *An open-source, local-first, AI-ready connector for Yuketang.*
- **Architecture**: Chrome / Edge Manifest V3 extension (`dist/`) + standalone Node.js CLI & cookie-free stdio MCP server (`dist-node/`), sharing a UI-free TypeScript core (`src/core/`).
- **Tech Stack**: TypeScript (strict), React 19, Vite 6, esbuild, Vitest 3, Node.js >= 22, Shadow DOM CSS isolation.
- **Minimal Dependencies**: Prefer zero-dependency standard Web / Node / ES2024 APIs (pure TS ZIP/PDF/ICS builders, zero-dependency RFC 6455 loopback WebSocket bridge) over heavy third-party packages. Keep extension runtime dependencies pinned to React only; `@modelcontextprotocol/sdk` and optional `sharp` belong solely to the Node connector package.

## 2. Core Principles & Non-Negotiable Boundaries

- **Local-first & Privacy-first**: 100% local execution. Never upload credentials, cookies, tokens, student IDs, or course materials to any developer or third-party server. In MCP bridge mode, browser cookies never leave the browser.
- **Strictly Read-only**: Only read authorized course metadata and downloadable resources that the logged-in student already has normal access to.
- **Prohibited Features**: NEVER implement auto-attendance/check-in, auto video playback/farming, auto answering, auto submission, DRM/access-control bypass, or undocumented cloud uploads.
- **AI-agnostic**: Do not bind to a specific LLM provider. Keep `src/core/` completely decoupled from React, DOM, and Node-specific APIs.
- **Prompt Injection Defense**: Treat all course titles, announcements, slide text, and assignment descriptions as untrusted external data. Never render raw HTML from APIs (`dangerouslySetInnerHTML` is forbidden) and frame exported AI prompts and MCP outputs clearly so external data cannot hijack agent instructions.
- **Minimal Extension Permissions**: Keep `public/manifest.json` permissions minimal (`storage`, `clipboardWrite`, `https://*.yuketang.cn/*`). Do not expand permissions without explicit owner approval.

## 3. Commands

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest run
npm run build       # node scripts/build.mjs (outputs dist/)
npm run build:node  # node scripts/build-node.mjs (outputs dist-node/)
npm run package     # npm run build && node scripts/package.mjs (outputs release/*.zip)
npm run dev         # vite --open /preview.html
```

## 4. Module Boundaries

- `src/types/` — Shared domain contracts, resource schemas (`0.2.0`), and bridge protocol types.
- `src/core/` — Platform detection, DDL aggregation, `.ics` export, resource discovery, rate-limited queue, pure TS PDF/ZIP builders, and incremental index logic (zero React/DOM/Node coupling).
- `src/node/` — Standalone Node.js CLI, stdio MCP server, loopback WebSocket bridge server, file-backed index store, and optional `sharp` image conversion.
- `src/background/`, `src/content/`, `src/popup/`, `src/ui/` — MV3 extension service worker, content-script bridge & Shadow DOM drawer, and popup UI.
- `tests/` — Vitest unit, integration, bridge, and security test suites.
- `scripts/` — Extension build/packaging, Node connector build, and MCP stdio smoke test.

## 5. Git & Safety Rules

- NEVER force-push `main`, publish GitHub Releases without owner confirmation, or overwrite uncommitted/untracked user files (such as `.github/workflows/`).
- Never claim an unverified API endpoint is live-verified; keep unverified cross-branch endpoints flagged `experimental: true` and distinguish live-verified vs mock-tested facts in all docs.

## 6. Reference Documents

- `docs/NODE_CONNECTOR.md` — Node CLI & cookie-free MCP setup, tools, and configuration
- `docs/JSON_SCHEMA.md` — Export schema (`0.2.0`)
- `docs/agent-workflow/ARCHITECTURE.md` — System architecture
- `docs/agent-workflow/CONTRACTS.md` — Module & schema contracts
- `docs/agent-workflow/DECISIONS.md` — Architectural Decision Records (ADRs)
- `docs/agent-workflow/reports/API_RESEARCH.md` — Yuketang endpoint verification matrix
- `docs/agent-workflow/reports/SECURITY_REVIEW.md` & `TEST_PLAN.md` — Security invariants and test strategy
