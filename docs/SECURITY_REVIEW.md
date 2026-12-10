# Security and Privacy Review

> **Status Note**: This document preserves the baseline security and privacy audit conducted during `v0.2.0-beta` development. All four P1 findings (`P1-01`–`P1-04`) and persisted-index / redirect hardening items (`P2-01`, `P2-02`) were remediated prior to release and remain guarded by automated regression tests in `tests/qa-security.test.ts`, `tests/node-bridge.test.ts`, and `tests/extension-bridge.test.ts`. In `v0.5.0`, `adapter.ts` was further split into `sanitize.ts`, `http.ts`, `parsers.ts`, and `adapter.ts` while preserving every security invariant below.

**Audited Baseline**: `e749b55cc6adf22acf16eba84ad9df3217dc0971` (`develop/v0.2-resource-export`)

The review covers the extension manifest, the DDL and resource UI entry points, the adapter and its read-only requests, index storage, and export modes. Tests use synthetic values, inert file bodies, and local mocks.

## Prioritized findings (Historical Audit & Remediation)

P0 denotes demonstrated critical compromise. P1 blocks release. P2 calls for targeted remediation and validation. P3 tracks lower-impact hardening or distribution follow-up.

| ID | Risk and evidence | Remediation |
| --- | --- | --- |
| P1-01 | **High, diagnostic data exposure.** Unknown business codes were interpolated in `adapter.ts` and surfaced in [SettingsPanel.tsx](../src/ui/components/SettingsPanel.tsx). The QA mock returned unknown code `QA_UNKNOWN_CODE_472`, which appeared verbatim in diagnostic notes. | **Resolved**: Fixed diagnostic note codes for all branches; preserve only explicitly recognized business codes and structural counts across API helpers and UI output. |
| P1-02 | **High, student identifier leakage in generated files.** [exportService.ts](../src/core/resources/exportService.ts) dropped structured keys while free-text titles containing labeled synthetic student IDs survived in `assignments.json`, `assignments.md`, and `deadlines.ics`. | **Resolved**: Redact labeled student identifiers and covered credential forms before rendering every export or persisting user-visible paths, using explicit output field projection. |
| P1-03 | **High, accidental execution when opening saved files.** [downloadService.ts](../src/core/resources/downloadService.ts) preserved supplied active extensions (`.exe`, `.bat`, `.cmd`, `.html`, `.svg`) in anchor downloads and archive members. | **Resolved**: Centralized download and archive-member policy in [naming.ts](../src/core/resources/naming.ts) and [downloadService.ts](../src/core/resources/downloadService.ts) to neutralize active/executable extensions with `.download` across single download, batch ZIP, and course exports. |
| P1-04 | **Release artifact identity.** [package.json](../package.json) and [manifest.json](../public/manifest.json) version mismatch with [package.mjs](../scripts/package.mjs) archive tag. | **Resolved**: Coordinated package version, manifest `version` / `version_name`, and release archive tag. |
| P2-01 | **Medium, persisted index accepts invalid records.** [indexStore.ts](../src/core/resources/indexStore.ts) checked outer schema only and allowed invalid/prototype-shaped own records. | **Resolved**: Parse stored data as `unknown`, validate and project index fields and each record, and reject reserved dictionary keys (`__proto__`, `constructor`, `prototype`). |
| P2-02 | **Medium, external download request and redirect policy.** External HTTPS file downloads and redirect validation. | **Resolved**: Unified strict HTTPS URL validation (`parseSafeHttpsUrl`) and multi-branch Yuketang CDN allowlisting (`isAllowedSlideCdnOrigin`) in [detector.ts](../src/core/platform/detector.ts), with omitted credentials for external CDN fetches. |
| P2-03 | **Medium, incomplete load and peak-memory limits.** Discovery/download concurrency and ZIP/PDF memory budgets. | Tracked with bounded concurrency, per-request timeouts, 150 MiB aggregate byte budgets, and single-allocation PDF assembly (`pdf.ts`). |
| P2-04 | **Medium, index write races and late cancellation.** Concurrent tabs and overlapping sync/download updates. | Node connector uses atomic temp-file replacement with PID + timestamp stale-lock recovery (`indexStorage.ts`); browser backend rechecks `AbortSignal` before delivery. |
| P2-05 | **Development supply chain.** Dev-only `npm audit` findings on test runner tooling (production runtime audit had zero findings). | Restrict test tooling to trusted inputs and CI runners. |
| P3-01 | **Account lifecycle.** Browser profiles used by successive live accounts share origin-scoped local index unless reset. | Added confirmed local resource-index reset in Settings; Node connector partitions by `YUKETANG_PROFILE` and origin. |
| P3-02 | **Distribution notices.** Standalone `LICENSE` inclusion in packaged artifacts. | `dist-node/` bundles `LICENSE` alongside `README.md`; repository ships MIT `LICENSE`. |

## Audit coverage and trust boundaries

| Area | Result and evidence |
| --- | --- |
| Chrome MV3 permissions | [manifest.json](../public/manifest.json) requests only `storage`, `clipboardWrite`, and `https://*.yuketang.cn/*`. Cookie-free local MCP bridge adds zero permissions. |
| Cookie, token, session and student data | [resourceBackend.ts](../src/ui/adapters/resourceBackend.ts) reads `document.cookie` only for the matching origin. [detector.ts](../src/core/platform/detector.ts) derives selected headers. Same-origin GET semantics use `credentials: 'include'` and `redirect: 'manual'`. Cookies never leave the browser in bridge mode. |
| Filenames and ZIP traversal | [naming.ts](../src/core/resources/naming.ts) and [zip.ts](../src/core/resources/zip.ts) reject path traversal, absolute roots, drive letters, slash/backslash variants, Windows reserved device names, control characters, bidi overrides/isolates, and malformed Unicode. |
| XSS | Pure-TS HTML stripping (`stripHtmlToText`) uses string operations with zero DOM `innerHTML` or `dangerouslySetInnerHTML`. React renders text via JSX; Markdown generator escapes markup. |
| Untrusted JSON and prototype keys | Adapter JSON parsing feeds explicit field projections, metadata allowlisting, and `Map` collections. Persisted index validation rejects prototype-shaped keys. |
| Unsafe URLs and CORS | URL guards reject `javascript:`, `data:`, `file:`, and embedded credentials before binary requests. External links render with `noopener noreferrer`. CORS-blocked third-party CDNs are honestly classified as `cors-blocked`. |
| Local MCP Bridge (`127.0.0.1`) | Zero-dependency RFC 6455 loopback WebSocket bound strictly to `127.0.0.1`; validates `Origin: chrome-extension://<id>`, constant-time high-entropy token, and first-pair extension ID binding; rejects plain HTTP without CORS headers; enforces read-only action allowlist and 20 MiB cap. |
| Prompt injection | All MCP tool responses and exported Markdown/JSON files mark course titles, descriptions, and announcements as untrusted external data. |
