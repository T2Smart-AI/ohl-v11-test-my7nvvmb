# OpenHands Lite — GitHub Agent Blueprint

**Target generator:** `open-hands-agent-github` (`https://perchance.org/open-hands-agent-github`)
**Document type:** Engineering blueprint — architecture, platform analysis, capability specification, constraints and limits register
**Version:** 1.1.0 (implements the attached Upgrade Plan, Waves 0–3)
**Date:** 2026-12-27
**Status:** Active (describes the implemented system as of this revision; supersedes v1.0.0)
**Audience:** Maintainers, contributors, integrators, and anyone evaluating portability or feasibility of additional features
**Companion documents:** `src/README.md` (quick start and module index), `src/SPEC.md` (if present, user-facing requirements), `scratch/CURRENT_TASK.md` (session-local working notes, non-shipping)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Scope, Definitions, and Design Thesis](#2-scope-definitions-and-design-thesis)
3. [Platform Analysis: Perchance](#3-platform-analysis-perchance)
4. [Platform Analysis: GitHub](#4-platform-analysis-github)
5. [Platform Analysis: OpenHands Agent Server and Agent Canvas](#5-platform-analysis-openhands-agent-server-and-agent-canvas)
6. [System Architecture](#6-system-architecture)
7. [State Model and Persistence](#7-state-model-and-persistence)
8. [Feature Specification](#8-feature-specification)
9. [Tool Catalog and Executor Semantics](#9-tool-catalog-and-executor-semantics)
10. [Model Layer and Prompt Architecture](#10-model-layer-and-prompt-architecture)
11. [Security, Privacy, and Threat Model](#11-security-privacy-and-threat-model)
12. [Constraints and Limits Register](#12-constraints-and-limits-register)
13. [Known Gaps and Failure Modes](#13-known-gaps-and-failure-modes)
14. [Roadmap and Design Alternatives](#14-roadmap-and-design-alternatives)
15. [Verification, Operations, and Runbooks](#15-verification-operations-and-runbooks)
16. [Appendix A: Constants Index](#appendix-a-constants-index)
17. [Appendix B: Deep Links, Storage Keys, and Error Catalogue](#appendix-b-deep-links-storage-keys-and-error-catalogue)
18. [Appendix C: References](#appendix-c-references)

---

## 1. Executive Summary

`open-hands-agent-github` (branded **OpenHands Lite — GitHub Maintainer Console**) is a browser-native, single-page maintainer console built inside a Perchance generator. It reproduces the *maintainer workflow* of an OpenHands-style coding agent — browse repository code, triage issues, review pull requests, plan fixes, produce verifiable patches, commit files, open PRs, watch CI, and audit repository health — without a backend, container runtime, or server-side secret storage.

The full [OpenHands Agent Server](https://github.com/OpenHands/software-agent-sdk) (Python + Docker + sandboxed shell/editor/browser tools) **cannot execute inside a Perchance generator**. A Perchance generator is an isolated HTML/JS document inside a cross-origin iframe on a static hosting platform; it has no Node.js, Python, `uv`, Docker daemon, filesystem, subprocess, or long-lived process. This blueprint therefore documents two things with equal rigor:

- **What is built:** a concrete, module-by-module specification of the Perchance-native implementation and every numeric or behavioral limit it enforces.
- **What the platforms allow:** a layered analysis of Perchance, GitHub, and OpenHands capabilities, constraints, and hard limits, with an explicit feasibility mapping between them.

### Capability snapshot

| Domain | Implemented | Verification / safety |
| --- | --- | --- |
| GitHub read | Repos, branches, recursive tree, file content, issues, comments, PRs, PR files, unified diffs, check runs, commits, contributors, gitignore templates | Public read-only without a token |
| GitHub write | One atomic commit + PR via Git Data API (blobs → tree → commit → ref → pull), issue create/comment, `.gitignore` PR, explicit advanced direct commit | Token scopes, SHA-bound read leases, exact-diff approval, secret scan, stale-SHA refusal, dry-run default, idempotency markers |
| Agent | Streaming Q&A, 10-tool ReAct loop, SHA-keyed RepoIndex retrieval, tool-call parser, loop guards, opt-in fallback, chat persistence | Prefix-cache-friendly prompt, `getMetaObject()` token budget, token never in prompt |
| Playbooks & reliability | Tier-1 structured JSON triage batch, PR review, repo sweep; concurrency queue with backoff; quota meter; ETag cache; durable runs; 14 fixtures + CI workflow | One local JSON repair, per-item validation, privacy-safe counters, no writes from playbooks |
| Repository analysis | repomix-style Repo Pack (md/xml/plain), health report (activity, bus factor, staleness, hygiene, large files), npm dependency drift | Secret-name/content scanning, file/char caps, quota-free raw fetches |
| Perchance ↔ GitHub | Live Perchance source export, `src/` manifest download, deterministic mirror diff, plugin/adapter and converter-risk scan, deep links, issue posting | `quickHash` staleness check via `.perchance-source.json`, LLM optional |
| Attachments | Text files to context; PNG/JPEG/WebP to ai-text-plugin vision | 10 max, 200 KB/file, 15k chars/file, 1 image/call |

### Feasibility verdict

| OpenHands capability | Perchance equivalent | Fidelity |
| --- | --- | --- |
| Docker/VM sandboxed shell, real `git`, test/build execution | Not available; GitHub Actions check runs are the verifier | **None (architectural)** |
| Agent-Computer Interface (`str_replace_editor`, terminal, browser) | 7 in-page REST tools + strict SEARCH/REPLACE patch format | **Partial (workflow-equivalent)** |
| Plan → approve → execute → verify | `Plan fix` → `Generate patch` → `Parse + preview` → `Open PR` (dry-run default) + `Watch CI` | **High** |
| Scheduled/webhook automations | On-demand UI batches (`Triage first 5`, `Run health`) | **Low** |
| BYO model / ACP agents | `ai-text-plugin` primary; anonymous Kilo gateway fallback | **Partial** |
| Persistent server state / team collaboration | Per-browser `localStorage` + `kv-plugin` (IndexedDB) | **None (local only)** |

---

## 2. Scope, Definitions, and Design Thesis

### 2.1 Definitions

| Term | Meaning in this document |
| --- | --- |
| **Generator** | The Perchance project `open-hands-agent-github` — `main.pjs`, `index.html`, and `src/`. |
| **Host / page** | The browser document serving the generator, inside an iframe at `https://<generatorPublicId>.perchance.org/<generatorName>`, embedded in the top-level `https://perchance.org/<generatorName>` page. |
| **Token** | A GitHub fine-grained personal access token (PAT) entered by the visitor and kept in that visitor's `localStorage` (`ohl_token`). |
| **Agent** | Either the non-agentic `Agent` prompt builder or the `AgentLoop` ReAct executor; both call `root.generateText`. |
| **Tool** | A named, structured operation in `AgentTools.DEFS` executed inside the page against GitHub or Perchance's public API. |
| **Resolver** | The deterministic SEARCH/REPLACE patch parser, applier, and branch/commit/PR publisher (`src/resolver.js`). |
| **Pack** | A single AI-friendly text rendering of a GitHub repository (`src/pack.js`), modeled on repomix. |
| **PerchDiff** | Deterministic comparison between a live Perchance project and a GitHub mirror (`src/perchdiff.js`). |
| **Read lease** | A session-only `readKeys` entry proving the agent read a given `owner/repo@branch:path` before writing it. |

### 2.2 Design thesis

1. **Keep the secret in the user's browser.** No generator server code, no OAuth client secret, no third-party token broker. The model proposes tool names and arguments; only page JavaScript attaches the `Authorization: Bearer` header.
2. **Determinism before probability.** File selection, patch application, secret scanning, mirror diffing, and JS syntax checks are pure local computation. The LLM is used for judgment and prose, never as the sole arbiter of whether text matches a file.
3. **Fail safe on writes.** Dry-run is on by default; every write needs a valid token and (unless explicitly opted out) an Allow/Deny card; every path written must first have been read; every SEARCH must match exactly once; `confirm()` guards new-file creation.
4. **Respect rate limits and context budgets.** Use `raw.githubusercontent.com` (quota-free) for file bodies, cap every payload sent to the model, and use `superFetch` only as a CORS fallback.
5. **Honest verification.** Because no local test runner exists, every fix workflow requires a VERIFY note and hands final verification to GitHub Actions check runs. This is stated plainly in the UI.

### 2.3 Out of scope

Running Docker/Python agent servers, hosting a GitHub webhook receiver, storing visitor tokens server-side, performing atomic multi-file commits through the Contents API, executing untrusted repository code in the browser, and providing CI-equivalent local test execution.

---

## 3. Platform Analysis: Perchance

### 3.1 Execution environment

A Perchance generator is not a normal standalone site; it is a DSL-driven document compiled and injected by the platform.

| Property | Behavior | Relevance here |
| --- | --- | --- |
| **Origin** | Iframe at `https://<32-hex generatorPublicId>.perchance.org/<generatorName>`; visitor URL is `https://perchance.org/<generatorName>` | `localStorage`, IndexedDB, and service-worker caches are partitioned per generator origin. Renaming/forking changes the origin or storage scope. |
| **File roles** | `main.pjs` loaded first, top-level names become globals on `root`; `index.html` is `<body>` contents only; `src/` files served relatively and ship publicly | All application logic lives in `src/*.js` as classic scripts; `main.pjs` holds only imports and `$meta`. |
| **Script order** | Perchance injects HTML, runs `<script>` tags in order, then evaluates square blocks in HTML text nodes and non-event attributes | `index.html` loads 18 `src/` scripts in dependency order (`github`, `gh-queue`, `validators`, `playbooks`, `change-set`, `repo-index`, `context-budget`, `runs`, `perchance`, `perchdiff`, `agent-tools`, `agent-loop`, `agent`, `pack`, `health`, `resolver`, `selftest`, `app`); `init()` runs on `DOMContentLoaded` or immediately if `readyState !== "loading"`. |
| **`root` proxy** | `root` is the tree of top-level names from `main.pjs`, including imported plugins. Bare names resolve via a scope proxy only inside inline classic scripts, not in modules or `src/` | All plugin calls in `src/` use `window.root.generateText`, `window.root.kv`, `window.root.superFetch`. |
| **Globals** | `window.generatorName`, `window.generatorPublicId`, `window.generatorLastEditTime`, `window.generatorIsInEditMode` | Deep links are built against `https://perchance.org/${window.generatorName}` rather than the subdomain. |
| **Routing** | Query strings and hashes work; `history.pushState`/`replaceState` work within the same pathname; changing `pathname` throws | `?perchance=…&repo=…&branch=…` deep links are parsed in `applyDeepLink()`. |
| **Styling** | Platform default is `body { text-align:center; }` | `index.html` explicitly sets `text-align:left` and a dark theme with CSS custom properties. |
| **`hidden` attribute** | Always wins over inline `display` in the Perchance engine | Tabs, toast, and file input use the `hidden` attribute, not `display:none`. |
| **Engine errors** | Surfaced in the editor's error indicator; `window.ignorePerchanceErrors(cb)` and `window.clearPerchanceErrors()` exist | Not relied upon: this generator uses plain JS plus three official plugins, with no square-block DSL in `index.html`. |
| **Randomness** | `Math.random()` backs all DSL selection | Not used for security-sensitive values in this generator. |

### 3.2 Possibilities leveraged

- **Official plugins** (`main.pjs`):
  - `generateText = {import:ai-text-plugin}` — LLM text and vision, streaming, prefix caching.
  - `kv = {import:kv-plugin}` — IndexedDB-backed chat log persistence.
  - `superFetch = {import:super-fetch-plugin}` — CORS-free fallback for GitHub and Perchance API requests.
- **Browser APIs:** `fetch`, `TextEncoder`/`TextDecoder`, `atob`/`btoa`, `Blob`, `URL.createObjectURL`, `navigator.clipboard`, `localStorage`, `<input type="file">`, `confirm()`, `requestAnimationFrame`, DOM streaming via `onChunk`.
- **Public Perchance HTTP APIs** (`src/perchance.js`):
  - `perchance.org/api/downloadGenerator?generatorName=<name>&format=html` — single-file HTML export containing `<script id="preloaded-generator-data">` (`modelText`, `outputTemplate`, `srcManifest`) and `<script id="imported-generators">`.
  - `https://user.uploads.dev/file/<32-hex>.<ext>` — `src/` file blobs from `srcManifest`.
  - `perchance.org/api/getGeneratorsAndDependencies?generatorNames=a,b` — transitive import resolution (up to 20 names per call here).
- **`$meta`** (title, description, tags) for listings and SEO.
- **Optional platform features not used:** `$meta.image`, `$meta.icon`, `$meta.shortTitle`, `$meta.dynamic`, `$meta.header.mode = minimal`, PWA install events, `upload-plugin`, `comments-plugin`, `secret-plugin`, `createServerSocket`, and `$preprocess`.

### 3.3 Hard constraints and platform limits

| # | Constraint / limit | Value or behavior | Enforced / handled by |
| --- | --- | --- | --- |
| P1 | No server-side runtime | No Node.js, Python, Docker, shell, `git`, filesystem, or subprocess in the generator page | Architecture: all logic is browser JS; CI on GitHub is the verifier |
| P2 | No background execution | No cron or webhook listener while the tab is closed; the page runs only while open | On-demand UI actions only |
| P3 | `src/` storage quota | 2 GB total, 100 MB per file, 10,000 files (public, ships with generator) | Project layout: 18 small JS files, <250 KB total |
| P4 | `localStorage` quota | Browser-typical ~5–10 MB, synchronous, string-only | Only two small keys: `ohl_token`, `ohl_pinned` |
| P5 | `kv-plugin` storage | IndexedDB-backed, hundreds of MB, asynchronous, structured-cloneable; per-generator | `kv.chats` stores only the last 30 messages per repo |
| P6 | Un-saved `src/` preview | Requires a service worker; in-app browsers without one need the generator saved before `fetch("src/x")` succeeds | All logic in `src/`; documented caveat for mobile in-app browsers |
| P7 | `ai-text-plugin` image input | **1 image per call**, `png`/`jpeg`/`webp` only (GIF throws); client re-encodes to ≤768 px, PNG-first, ≤200 KB target, **>250 KB throws**; ~570 tokens per image; place image late to preserve prefix cache | `handleFiles()` filters MIME; `ask()` sends only `imgs[0]`; `perchVisionReport()` chains one call per screenshot |
| P8 | `ai-text-plugin` throughput | Generation can take up to ~1 minute; only a few concurrent server requests per user (extras queue); ad shown to non-logged-in visitors | Animated streaming indicator, single-flight `S.generating` guard, `stop()` handling |
| P9 | `ai-text-plugin` context budget | `getMetaObject().idealMaxContextTokens` ~6000 as published (recommendation, not hard cap); `countTokens()` is approximate | Fixed preamble + truncation budgets in `Agent` / `AgentLoop`; no `getMetaObject` budget check currently wired |
| P10 | `superFetch` nature | CORS bypass via Perchance proxy; still a `fetch`-compatible request, no guarantee of custom auth to arbitrary third parties, subject to proxy availability | Used only as fallback; direct `fetch` tried first everywhere |
| P11 | Origin/storage fragmentation | Rename or fork can invalidate `localStorage`/IndexedDB/OPFS and plugin galleries keyed by generator name | Deep links use `window.generatorName` dynamically; no cross-generator storage assumptions |
| P12 | `?$csp` viewer mode | Appending `?$csp` restricts allowed hosts (`perchance.org`, `user.uploads.dev`, `esm.sh`, etc.) and may break calls to `api.github.com`, `raw.githubusercontent.com`, `registry.npmjs.org`, `api.kilo.ai` | Documented as user-side setting, not handled in code |
| P13 | HTML-panel square blocks | Cannot contain raw `<html>`; parse order is HTML → scripts → square blocks | No square blocks in `index.html`; all DOM built in JS |
| P14 | Execution order | Square blocks evaluate before inline `<script>` tags execute, regardless of document order | Avoided by not mixing DSL templating with scripts |
| P15 | `pathname` mutation | `history.replaceState` throwing on path change; only search/hash are mutable | Deep links use query parameters only |
| P16 | Platform plugin stability | Official plugins guaranteed available; community plugins carry no such guarantee | Only 3 official plugins imported |
| P17 | Server-plugin option | Available for realtime/shared state, but requires `<script type="text/x-server-plugin">` and public server code; durable state is limited (50 MiB `Uint8Array`); unsaved preview uses a one-tab emulator | Intentionally not used: would introduce server-side token/privacy surface and break the "token stays in your browser" guarantee |

### 3.4 Static-export constraints (PerchDiff findings)

`src/perchdiff.js` encodes the constraints that arise when a Perchance generator is mirrored to static GitHub Pages. These are platform constraints of the Perchance runtime that have no static equivalent:

| Perchance feature | Static Pages constraint |
| --- | --- |
| `{import:ai-text-plugin}` / `generateText` | Needs an adapter (`adapters.js`, e.g. Puter.js primary + Pollinations fallback) |
| `{import:text-to-image-plugin}` / `generateImage` | Needs image URL + local placeholder |
| `{import:super-fetch-plugin}` / `superFetch` | Plain `fetch()` suffices on Pages (subject to target CORS) |
| `{import:kv-plugin}` / `root.kv` | Needs `window.store` localStorage/IndexedDB adapter |
| `{import:upload-plugin}` / `uploadPlugin` | Existing uploads can be vendored to `media/`; new uploads local-only |
| `{import:comments-plugin}` | **Blocker statically** — requires giscus/utterances or disabled notice |
| `{import:createServerSocket}` / `x-server-plugin` | **Blocker statically** — authoritative server logic cannot run; needs local/BroadcastChannel mode |
| `{import:secret-plugin}`, `{import:literal-plugin}` | Client-only: vendor into `vendor/` or inline escape helper |
| `$preprocessor` | Not supported by static transpilers; engine fallback required |
| Dynamic odds `^[...]` | Degrades to static weight on export |
| `await` in `main.pjs` | Must be audited in async adapters |
| `user.uploads.dev/file/...` assets | Must be vendored into `media/`, `vendor/`, or `assets/` or the live site breaks |

---

## 4. Platform Analysis: GitHub

### 4.1 Capabilities used

`src/github.js` wraps `https://api.github.com` with `X-GitHub-Api-Version: 2022-11-28`, attempting direct `fetch` first and falling back to `root.superFetch` on network/CORS failure. `GH.api(method, path, body)` is a generic escape hatch used for git refs, pulls, check runs, templates, PATCH, and PUT.

| Area | Endpoints / sources | Used for |
| --- | --- | --- |
| Identity | `GET /user` | Validate token, display `@login` |
| Repositories | `GET /user/repos`, `GET /repos/{o}/{r}`, `GET /repos/{o}/{r}/branches` | Repo discovery, default branch, branch selector |
| Git tree | `GET /repos/{o}/{r}/git/trees/{branch}?recursive=1` | File browser, Pack, Health, PerchDiff, `gh_tree` |
| Contents | `GET/PUT /repos/{o}/{r}/contents/{path}` | File preview/read, SHA, single-file commit, `.gitignore` |
| Raw content | `https://raw.githubusercontent.com/{o}/{r}/{ref}/{path}` | Quota-free file bodies in Pack; `GH.rawFile()` fallback path |
| Issues | `GET/POST /repos/{o}/{r}/issues`, `GET /issues/{n}`, `GET/POST /issues/{n}/comments`, `PATCH /issues/{n}` | Triage, replies, issue creation, labeling diffs |
| Pull requests | `GET /pulls`, `GET /pulls/{n}`, `GET /pulls/{n}/files`, `GET /pulls/{n}` with `Accept: application/vnd.github.diff`, `POST /pulls` | Review, diff preview, CI watch, PR creation |
| Git data | `GET /git/ref/heads/{base}`, `POST /git/refs` | Branch creation for resolver PRs |
| Checks | `GET /commits/{sha}/check-runs` | CI status display |
| Activity | `GET /commits`, `GET /contributors` | Health activity and bus factor |
| Templates | `GET /gitignore/templates`, `GET /gitignore/templates/{name}` | `.gitignore` creation |
| Ecosystem | `https://registry.npmjs.org/{name}/latest` | npm dependency drift |

### 4.2 Authentication and scopes

Fine-grained PAT recommended in the UI, created at `https://github.com/settings/tokens/new`:

| Permission | Access | Required by |
| --- | --- | --- |
| Metadata | Read-only | All authenticated endpoints (implicit) |
| Contents | Read + write | `gh_file`, `gh_updateFile`, `gh_openPR`, commit editor, `.gitignore`, PR branch creation |
| Issues | Read + write | Issue comments, `gh_createIssue`, `gh_comment`, PR issue label, resolver PR notification |
| Pull requests | Read + write | PR listing/detail/diff and PR creation (fine-grained "Pull requests: read/write") |

Without a token, the console is **public read-only** (60 requests/hour per IP). A token raises the REST primary limit to **5,000 requests/hour per authenticated user**.

### 4.3 GitHub platform possibilities not yet used

| Capability | Potential use | Why not implemented now |
| --- | --- | --- |
| Git Data API (`blobs` → `trees` → `commit` → `update ref`) | One atomic multi-file commit instead of N Contents API commits | Higher complexity; Contents API suffices for current PR flow |
| GraphQL API (`/graphql`) | Single-request rich issue/PR/review/thread fetching; fewer REST calls | Different auth/query surface; REST covers current UI |
| Webhooks + GitHub App | Event-driven auto-triage on issue open, PR check completion | Requires a public HTTPS receiver and app private key — incompatible with browser-only secret safety |
| OAuth App device / PKCE flow | Friendlier login than PAT | Requires registered client secret or carefully audited PKCE + callback origin |
| GitHub Actions workflow dispatch / artifacts | Trigger CI directly, download logs/test reports | Needs `Actions: write` and careful scope expansion |
| Repository dispatch / environments / deployments | Release automation | Out of scope for maintainer console |
| Code search API | Semantic/symbol search across large repos | Requires auth and is separate from tree browsing |
| Review comments / suggested changes API | Inline PR review suggestions | Current review flow is chat-based, not inline diff UI |

### 4.4 Hard constraints and platform limits

| # | GitHub limit | Value / behavior | Impact and mitigation in this generator |
| --- | --- | --- | --- |
| G1 | REST primary rate limit | 60 req/hr unauthenticated; 5,000 req/hr authenticated (per user, GitHub Free/Pro/Team org user) | Tree/issue/PR/commit calls share the budget; raw.githubusercontent avoids API calls for file bodies |
| G2 | Secondary rate limits | Undisclosed dynamic limits on concurrent requests, short bursts of writes, and expensive endpoints (e.g. `POST /git/refs`, massive commits); 403/429 with `Retry-After` | No automatic retry/backoff on 403/429 today; errors are surfaced to the user |
| G3 | Pagination | Max 100 items/page (`per_page=100`) | `/user/repos` reads at most **2 pages (200 repos)**; commits read at most **2×100 = 200 in 90 days**; issues/PRs 50; comments and PR files 100 |
| G4 | Git tree API truncation | `truncated: true` when the tree is too large (~100k entries / ~7 MB response) | `Pack.build()` throws `"Tree is truncated — repo too large to pack fully."`; `loadTree()` displays first 4,000 blobs; `gh_tree` caps 6,000; PerchDiff caps 6,000 |
| G5 | Contents API file size | Base64 `content` returned for files up to **1 MiB**; larger files require the Git Data blobs API or raw URL | `GH.getFile()` rejects `size > 400000` bytes (`tooBig`); `gh_updateFile` rejects >100,000 chars; Pack skips >200,000 bytes |
| G6 | Single commit per Contents PUT | Every `PUT /contents/{path}` produces a separate commit and requires the current `sha` for updates | Resolver PRs produce one commit per changed file; `sha` is re-fetched immediately before write; atomic multi-file commit is a roadmap item |
| G7 | Optimistic concurrency | Stale `sha` → 409 conflict | Files are re-fetched fresh before each write; races with concurrent humans still fail loudly |
| G8 | PR / branch protection | Protected branches, required status checks, required reviews, restrictions, signed-commit rules | Agent can create the branch and PR, but cannot bypass protection; CI/watch reports status; human merges |
| G9 | `Fixes #N` semantics | Auto-closes an issue only when the PR is **merged into the default branch** | Resolver PR body includes `Fixes #N` and posts a notification comment; closing is GitHub's job on merge |
| G10 | Large diffs | Very large PRs are truncated or not renderable by GitHub's diff endpoints | `getPRDiff` falls back to concatenating `getPRFiles` patches; UI displays first 20,000 chars; `Agent` truncates diff to 14,000 |
| G11 | Secret exposure | Anything committed is permanent in git history (rewrite does not guarantee revocation) | Pack skips secret-like filenames/content; prompt tells the model never to ask for or echo tokens; no automatic secret commit guard for manual commit box |
| G12 | Fine-grained PAT granularity | Token applies only to selected repositories and declared permissions; expiration is user-chosen | UI documents scopes; token lives in `localStorage` and is never sent to the LLM |
| G13 | CORS | `api.github.com` and `raw.githubusercontent.com` are CORS-enabled; `registry.npmjs.org` is CORS-enabled | Direct `fetch` first; `root.superFetch` fallback for restrictive networks |
| G14 | Upload/write payloads | Contents PUT body is base64 JSON (33% inflation); GitHub caps request/object sizes | 100,000-char write cap ≈133 KB base64, well within limits |

---

## 5. Platform Analysis: OpenHands Agent Server and Agent Canvas

### 5.1 What the upstream platform provides

Per the upstream `OpenHands/OpenHands` README (Agent Canvas, v1.27.1 line) and its repository boundaries:

| Repository | Responsibility |
| --- | --- |
| `OpenHands/OpenHands` | Agent Canvas frontend, control center, backend selection, local-stack orchestration |
| `OpenHands/software-agent-sdk` | Python SDK, Agent Server, agents, tools, conversations, workspaces, events, canonical REST API |
| `OpenHands/typescript-client` | Browser-compatible TypeScript client for Agent Server API |
| `OpenHands/automation` | Automation definitions, scheduling, webhooks, run history, dispatching |

**Launch modes:** Node.js 24 + `uv` local install (`npm i -g @openhands/agent-canvas`), Docker sandbox (`ghcr.io/openhands/agent-canvas:1.27.1`), multiple per-conversation Docker containers (`OH_CONVERSATION_RUNTIME=docker`), or from source. Connects to local, remote, VM, OpenHands Cloud, or Enterprise backends, and to ACP-compatible agents (OpenHands, Claude Code, Codex, Gemini CLI, Pi, OpenCode). Listeners bind `127.0.0.1` by default for local mode; LAN/public installs require explicit key handling and security hardening.

**Upstream tools and environment:** sandboxed shell and filesystem access, `str_replace_editor` (migrated from the archived `openhands-aci` package into `openhands/tools/str_replace_editor`), tree-sitter linting, git CLI, browser automation, BYO LLM profiles, event-sourced conversation streams, scheduled/webhook automations.

**Evaluation discipline:** Harbor (Terminal-Bench harness) runs agents in Docker or cloud sandboxes in parallel for reproducible evaluation; Open SWE uses an explicit plan-approval gate and cloud sandboxes with human-in-the-loop messaging; `openhands-resolver` drives issue → patch → PR.

### 5.2 Feasibility mapping

| Upstream primitive | Perchance-feasible? | Reason | Implemented substitute |
| --- | --- | --- | --- |
| Python Agent Server | **No** | No Python, no persistent server, no container runtime | In-page `AgentLoop` ReAct state machine |
| Docker/VM sandbox + shell | **No** | Browser sandbox prohibits subprocesses and OS isolation | GitHub Actions check runs (`watchCI`) as external verifier |
| Local workspace + `git` CLI | **No** | No writable persistent filesystem or git binary | GitHub REST/Contents/Git Data APIs as the "workspace" |
| `str_replace_editor` | **Partial** | Files must be fetched and committed over HTTP | Strict `@@FILE / <<<<<<< SEARCH / ======= / >>>>>>> END` blocks + exact-once matching + `new Function` JS syntax check |
| Tree-sitter linting | **Partial** | Full tree-sitter WASM possible but not shipped | `new Function(text)` syntax gate for `.js/.jsx/.mjs/.cjs` only |
| ACP / third-party CLI agents | **No** | No local binaries; arbitrary remote API keys would have to be held in browser storage | Builtin `ai-text-plugin` with anonymous Kilo gateway fallback |
| Automation server (cron/webhooks) | **No** | Requires always-on receiver and secrets | Manual batch buttons (`Triage first 5`, `Run health`) |
| Event-stream conversations | **Partial** | No server event log | `S.log` in memory + `kv.chats` (last 30 turns) + streamed `onChunk` |
| Plan approval gate | **Yes** | Pure UI/state | `Plan fix` → `Generate patch` → `Parse + preview` → dry-run → `Open PR` |
| Repo context packing | **Yes** | Pure client HTTP + text | `Pack` (repomix-style) |
| Issue/PR lifecycle | **Yes** | GitHub REST is CORS-open | Issues, PRs, resolver, CI watch |

**Conclusion:** The generator is an honest *workflow port*, not an OpenHands server port. It preserves the human-in-the-loop maintainer loop (context → plan → patch → preview → PR → CI) while replacing the execution sandbox with GitHub itself.

---

## 6. System Architecture

### 6.1 High-level data flow

```mermaid
flowchart LR
  U[Visitor] --> UI[index.html + src/app.js<br/>state S]
  UI --> GH[src/github.js<br/>GH REST wrapper]
  UI --> AG[src/agent.js<br/>prompt builder]
  UI --> AL[src/agent-loop.js<br/>ReAct engine]
  UI --> PK[src/pack.js]
  UI --> HL[src/health.js]
  UI --> RS[src/resolver.js]
  UI --> PC[src/perchance.js]
  UI --> PD[src/perchdiff.js]
  AL --> AT[src/agent-tools.js<br/>7 tools + leases]
  AT --> GH
  AT --> PC
  AT --> RS
  GH --> GHA[api.github.com<br/>raw.githubusercontent.com]
  AG --> AI[ai-text-plugin<br/>generateText / vision]
  AL --> AI
  AL --> KILO[api.kilo.ai<br/>anonymous fallback]
  PK --> RAW[raw.githubusercontent.com]
  HL --> NPM[registry.npmjs.org]
  PC --> POA[perchance.org/api/*<br/>user.uploads.dev]
  UI --> KV[kv-plugin<br/>IndexedDB chat log]
  UI --> LS[localStorage<br/>ohl_token, ohl_pinned]
```

### 6.2 Module catalog

Scripts are loaded in `index.html` in the exact order below. Each attaches one global to `window`.

| File | Global | Responsibility | Public surface |
| --- | --- | --- | --- |
| `main.pjs` | `root.*`, `$meta` | Import 3 official plugins; generator metadata | `generateText`, `kv`, `superFetch` |
| `src/github.js` | `GH` | Authenticated GitHub REST + raw file + base64 codec + pluggable transport + quota observation | `api`, `apiFull`, `rawFetch`, `setTransport`, `setRawTransport`, `observeResponse`, `stats`, `getCommitSha`, `getTreeBySha`, `rawFile`, `hasToken`, `getToken`, `validateToken`, `listMyRepos`, `getRepo`, `listBranches`, `getTree`, `getFile`, `listIssues`, `getIssue`, `listComments`, `postIssueComment`, `createIssue`, `listPRs`, `getPR`, `getPRFiles`, `getPRDiff`, `updateFile` |
| `src/gh-queue.js` | `GHQueue` | Request queue (4 reads / 1 write), 403/429/5xx backoff + jitter, quota meter, ETag cache, `paged()` | `transport`, `paged`, `status`, `describeQuota`, `invalidateCache`, `identity` |
| `src/validators.js` | `Validators` | Shared path, secret, syntax, risk, diff, safe-JSON, verify-command checks | `validatePath`, `scanSecrets`, `checkSyntax`, `riskFlags`, `validateOperation`, `diffText`, `safeJsonParse`, `detectVerifyCommands` |
| `src/playbooks.js` | `Playbooks` | Tier-1 structured JSON playbooks (triage batch, PR review, repo sweep) | `structuredJson`, `triageOne`, `triageBatch`, `reviewPR`, `sweep`, `formatTriage` |
| `src/change-set.js` | `ChangeSet` | Single write gateway: validate, scan, apply, atomic PR via Git Data API, idempotency, undo, direct commit | `create`, `validate`, `applyLocally`, `publish`, `directCommit`, `findExisting`, `inverse`, `branchName`, `marker` |
| `src/repo-index.js` | `RepoIndex` | SHA-keyed chunk index, lexical ranking, `kv` cache, retrieval tools | `ensure`, `search`, `read`, `outline`, `status`, `clear` |
| `src/context-budget.js` | `ContextBudget` | `getMetaObject()`/`countTokens()` budget, whole-block dropping, history compaction, citations | `getMeta`, `tokens`, `budget`, `enforce`, `buildLoopPrompt`, `status` |
| `src/runs.js` | `Runs` | Durable run records, stage machine, privacy-safe counters, JSON export | `create`, `update`, `count`, `setStage`, `recent`, `get`, `exportJson`, `clear` |
| `src/perchance.js` | `Perch` | Live Perchance export download, `srcManifest` blob fetch, import discovery, binary sniff, `quickHash` | `escName`, `suggestName`, `parseSingleFile`, `downloadExport`, `downloadSrcFiles`, `resolveImports`, `listImportNames`, `looksBinary`, `quickHash`, `sbText`, `sbBytes` |
| `src/perchdiff.js` | `PerchDiff` | Pure deterministic source-vs-mirror diff, link/plugin/risk scanners, markdown report | `diff`, `toMarkdown`, `GENERATED_OK` |
| `src/agent-tools.js` | `AgentTools` | 10 tool definitions, SHA-bound read leases, validation, execution, `PerchCache` | `DEFS`, `WRITE_TOOLS`, `execute`, `specText`, `PerchCache`, `leases` |
| `src/agent-loop.js` | `AgentLoop` | ReAct round loop, fenced JSON tool parser, repeat guard, selective fence stripping, opt-in fallback, cancellation | `run`, `stop`, `parseCalls`, `stripCalls` |
| `src/agent.js` | `Agent` | Non-agentic prefix-cache-friendly prompt builder and `generateText` runner | `buildPrompt`, `run`, `truncate` |
| `src/pack.js` | `Pack` | Whole-repo pack builder with excludes, secret scan, concurrency limiter, renderers | `build`, `estTokens`, `download`, `copy`, `DEFAULT_DESC` |
| `src/health.js` | `Health` | 90-day activity/bus factor, stale issues, hygiene checklist, npm drift | `report`, `depDrift`, `toMarkdown`, `STALE_DAYS` |
| `src/resolver.js` | `Resolver` | SEARCH/REPLACE parser, exact-once applier, JS/JSON syntax check, CI check | `PATCH_HELP`, `parsePatch`, `applyBlocks`, `jsSyntaxOk`, `openPR`, `watchCI` |
| `src/selftest.js` | `SelfTest` | 14 in-page pure-module fixtures + 9 mocked GitHub scenarios + diagnostics HTML | `runFixtures`, `runScenarios`, `diagnosticsHtml` |
| `src/tools/fixtures.mjs`, `src/workflows/fixtures.yml` | — | Node/CI mirror of pure-module fixtures (release gates) | `node src/tools/fixtures.mjs` |
| `src/app.js` | — (IIFE) | UI state `S`, status strip, privacy notice, exact-diff approvals, attachments, playbooks, CI polling, tabs | DOM handlers only |

### 6.3 Load and interaction lifecycle

1. Page load: `main.pjs` imports resolve → `index.html` renders static layout → the 18 `src/*.js` scripts register their globals → `init()` calls `loadPinned()`, sets status, auto-connects silently if `ohl_token` exists, populates `/gitignore/templates`, applies URL deep links, shows the `code` tab, starts the 15 s status-strip refresh, and posts the welcome message.
2. `connect()`: strips whitespace, rejects the `"••••••••"` mask, writes `ohl_token`, calls `GET /user`, then `loadMyRepos()` (up to 200 repos).
3. `openRepo(full)`: fetches repo metadata (falls back to `main` branch on error), resets ephemeral state, then in parallel loads branches, tree (plus commit SHA), open issues, and open PRs; `S.repoReady` serializes completion with `restoreLog()` so no chat message can be wiped mid-generation.
4. User action or chat send → `ask()` (single-flight via `S.generating`, snapshots attachments synchronously, awaits `S.repoReady`) → `AgentLoop.run()` (agentic, default ON, no images), or built-in `root.generateText()` (plain Q&A/vision). Each call creates a `Runs` record with usage counters.
5. Results stream into a chat bubble via `onChunk`; final text is rendered with a safe markdown-lite renderer and appended to `S.log`; `persistLog()` writes the last 30 turns to `kv.chats`.

### 6.4 Flow: agentic ReAct loop

```mermaid
sequenceDiagram
  participant U as User
  participant A as app.js ask()
  participant L as AgentLoop
  participant T as AgentTools
  participant G as GitHub / Perch
  participant M as ai-text-plugin / Kilo
  U->>A: task + attachments
  A->>L: run(task, ctxText, approval hooks)
  loop up to 8 rounds (clamp 1..12)
    L->>M: PREAMBLE + <CONTEXT> + <HISTORY> + TASK
    M-->>L: text with 1..4 ```tool fenced JSON calls
    alt no calls
      L-->>A: final prose (DONE)
    else calls
      L->>L: repeat-batch guard
      loop each call
        opt write tool & autoApprove off
          L->>U: Allow / Deny card
          U-->>L: decision
        end
        L->>T: execute(name, args)
        T->>G: REST / Perchance API / Resolver
        G-->>T: data or error
        T-->>L: {ok, result} or error
        L->>L: append TOOL ... RESULT to history
      end
    end
  end
  L-->>A: {text, rounds, calls, via, trace}
```

### 6.5 Flow: issue → PR resolver

```mermaid
flowchart TD
  I[Select issue] --> P[1. Plan fix<br/>plan only, no patches]
  P --> G[2. Generate patch<br/>PATCH_HELP SEARCH/REPLACE]
  G --> F[fillPatchBox:<br/>extract ```patch block]
  F --> V[3. Parse + preview<br/>fetch fresh base files]
  V --> C{Exact-once SEARCH +<br/>JS syntax OK?}
  C -->|no| E[Show errors; edit patch]
  E --> V
  C -->|yes| D{dryRunChk checked?}
  D -->|yes| DR[Print planned branch/PR; no writes]
  D -->|no| CF[confirm dialog]
  CF --> B[Create branch ohl/issue-N-slug-ts]
  B --> CM[PUT each changed file<br/>with fresh sha]
  CM --> PR[POST /pulls with Fixes #N + VERIFY note]
  PR --> IC[POST issue comment]
  IC --> CI[Watch CI via check-runs]
```

### 6.6 Flow: Perchance ↔ GitHub comparison

1. `perchFetch()` → `Perch.escName()` → `downloadExport(name)` → `parseSingleFile()` (reads `preloaded-generator-data` and `imported-generators`) → `downloadSrcFiles(srcManifest)` (6 concurrent, `user.uploads.dev` keys) → binary sniff → `listImportNames()` → optional `resolveImports()` (≤20 names) → `quickHash()`.
2. `perchCompare()` → resolve target `owner/repo@branch` (accepts `owner/repo` or full `github.com` URLs; retries on default branch when 404) → `GH.getTree` (≤6,000 blobs) → `PerchDiff.diff()` → `PerchDiff.toMarkdown()` → read `.perchance-source.json` and compare recorded `quickHash` to live `quickHash` for staleness.
3. Optional `perchVisionReport()` builds a 12,000-char diff brief + screenshot prompt; `perchPostIssue()` posts the markdown diff plus the last agent note and applies the `perchance-diff` label (best-effort).

---

## 7. State Model and Persistence

### 7.1 In-memory state `S` (`src/app.js`)

| Field group | Fields | Lifetime |
| --- | --- | --- |
| Identity | `user`, `repos`, `pinned` | `pinned` mirrored to `localStorage.ohl_pinned`; others session |
| Repository | `repo`, `branch`, `branches`, `tree`, `filePath`, `fileText`, `fileSha` | Session; reset by `openRepo()` |
| Issues / PRs | `issues`, `issue`, `issueComments`, `prs`, `pr`, `prDiff`, `patchResults` | Session; reset by `openRepo()` |
| Conversation | `log` (append-only `"User: …"`, `"Agent: …"`), `generating` (cancellable handle) | `log` persisted (last 30) per repo in `kv.chats` |
| Attachments | `attach` (`{name, kind, text?, blob?, size}`) | Session only; cleared immediately on send |
| Analysis caches | `packFull`, `packStats`, `packSent`, `health`, `healthMD`, `deps` | Session; reset by `openRepo()`; pack not persisted |
| Perchance diff | `perch`, `perchDiff`, `perchDiffMD`, `perchGhTree` | Session |
| Tool leases | `readKeys` (`Set` in `AgentTools`), `PerchCache._m` | Session only; never persisted |

### 7.2 Persistence classes

| Store | Keys | Value | Scope |
| --- | --- | --- | --- |
| `localStorage` | `ohl_token` | Fine-grained PAT, plaintext | This generator origin only; removable via `Forget` |
| `localStorage` | `ohl_pinned` | JSON array of `"owner/repo"` strings | This generator origin only |
| `kv-plugin` (IndexedDB) | `chats/log_<sanitized repo full_name>` or `chats/log_global` | Last 30 chat log strings | This browser + generator; survives reloads |
| In-memory only | `S.attach`, `S.packFull`, `S.perch*`, `readKeys` | Objects, blobs, maps | Lost on reload by design |

**Security note:** `localStorage` is readable by any script on the same origin, so XSS in the generator or a malicious imported plugin could exfiltrate the PAT. The token is **not** included in prompts, logs, `kv`, or URLs.

---

## 8. Feature Specification

### 8.1 Connection and repo discovery

- Input: PAT pasted into `tokenInput`; `Connect` validates via `GET /user`; `Forget` removes `ohl_token` and resets UI.
- Token field displays `"••••••••"` when restored; `connect()` explicitly rejects that mask and reads only the parameter or `localStorage`, never the masked DOM value.
- `loadMyRepos()` reads at most 2×100 repositories sorted by `updated`; `allRepoEntries()` merges pinned entries, sorts alphabetically, and `renderRepoList()` renders at most 300 with a local filter box.
- Any `owner/repo` can be pinned via `quickRepoInput` + `Open`; `Try OpenHands/OpenHands` loads the upstream demo repository.

### 8.2 Code browser

- Branch selector from `listBranches` (≤100).
- Recursive tree filtered client-side to blobs, capped at 4,000 in `S.tree` and 600 rendered rows; filter matches path substring.
- `openFile()` uses `GH.getFile()`: rejects >400,000 bytes, decodes base64 as UTF-8, stores full `S.fileText` and `S.fileSha`, displays at most the first 800 numbered lines.
- Quick actions: `Explain file`, `Draft fix plan`.

### 8.3 Issues and PRs

- Issue list: `state = open|closed|all`, 50 most recently updated, PRs filtered out (`!i.pull_request`).
- Issue detail: title/body/comments (up to 100 comments), safe markdown-lite rendering, comment composer, issue creator.
- PR list/detail: 50 most recently updated, PR body, changed files (≤100), unified diff with fallback to concatenated file patches; preview capped at 20,000 chars.
- Quick actions: `Triage open issue`, `Draft reply`, `Copy last draft → comment`, `AI review open PR`, `Watch CI on open PR`.

### 8.4 Agentic chat

- `agenticChk` (default **on**) selects `AgentLoop`; unchecked selects `Agent` Q&A / vision.
- `autoApproveChk` (default **off**) controls whether write tools show an Allow/Deny card.
- `Stop` cancels the active loop or `generateText` promise and resolves any pending approval card as `false`.
- `clearChatBtn` clears `S.log` and persists the empty array.
- Selected repo, file, issue, and PR appear as chips and are injected into `loopCtx()` or `ctx()`.
- Attachments: `📎` opens the multi-file picker; chips show name/kind/size with `✕` removals; cleared on send; a note (`[attached: …]`) is appended to the visible user bubble and the task.

### 8.5 Resolver (plan → patch → preview → PR)

- `PATCH_HELP` specifies one fenced ```` ```patch ```` block with `@@FILE: path`, `<<<<<<< SEARCH`, exact original text, `=======`, replacement, `>>>>>>> END`, followed by a `VERIFY` section (2–5 lines).
- `parsePatch()` regex handles empty REPLACE (pure deletion) via an optional final newline.
- `applyBlocks()` requires each SEARCH to occur **exactly once** in the freshly fetched file; supports multiple blocks per file; runs `new Function(text)` syntax check on `.js/.jsx/.mjs/.cjs`.
- `previewPatch()` renders per-file applied count, Δ chars, syntax verdict, and errors; `Open PR` is disabled in effect until preview results exist.
- `dryRunChk` (default **on**) prints the intended branch/PR without writes; unchecked triggers `confirm()` and then `Resolver.openPR()`.
- `openPR()` creates `ohl/issue-<N>-<slug>-<base36 timestamp>`, commits each changed file with its fresh SHA, posts a PR with `Fixes #N` and the VERIFY note, then comments on the issue (best-effort).

### 8.6 Repo Pack (Analyze)

- `Pack.build()` fetches the recursive tree, rejects `truncated` trees, filters binary extensions, files >200,000 bytes, default excludes (`node_modules/`, `dist/`, `build/`, `.next/`, `vendor/`, `coverage/`, `*.min.js`, `*.map`, asset binaries), custom includes/excludes, and secret-like filenames.
- Priority sort: docs/config/index/src first, then shallow and small; caps at 300 files and 400,000 chars; 6 concurrent fetches from `raw.githubusercontent.com` with Contents API fallback.
- Skips any file whose **content** matches one of 7 secret regexes; renders Markdown, XML, or Plain; estimates tokens as `ceil(chars / 4)`.
- UI previews first 6,000 chars, reports stats and skip reasons, and supports Copy, Download, and `Send to agent` (which sets `S.packSent = true`; injected as up to 30,000 chars in `Agent.ctx()` only, not in `loopCtx()`).

### 8.7 Health report and npm drift (Analyze)

- `Health.report()` gathers 90-day commits (≤2×100), author distribution, top-author share (bus factor proxy), contributors (≤100), open issues/PRs (≤50 each), stale issues (>60 days since update), top 10 largest files, and a 10-point hygiene checklist (LICENSE, README, CONTRIBUTING, .gitignore, CI workflow, issue templates, description, topics, no tracked `node_modules`, not archived).
- `Health.depDrift()` reads root `package.json`, checks up to 40 dependencies against `registry.npmjs.org/<name>/latest` with 4 workers, classifies MAJOR/minor/patch/current.
- Output can be copied as Markdown or posted as a GitHub issue.

### 8.8 Perchance ↔ GitHub tab

- Accepts a project name or `https://perchance.org/<name>`; accepts `owner/repo` or full GitHub URL for the mirror target; branch defaults to `main` or the open repo's branch.
- Shareable deep links: `https://perchance.org/<generatorName>?perchance=<name>&repo=<owner/repo>&branch=<branch>` (branch omitted when `main`).
- Fetch: 3 attempts per URL, 60 s timeout each, 600 ms × attempt backoff, 6 concurrent `src/` downloads; detects binary via first 8,192 bytes and >10 control characters.
- Diff categories: `missing`, `mapped` (vendored under `media/`, `vendor/`, `assets/`), `converted` (`main.pjs` ↔ `main.js`/`perchance-runtime.js`/`main.pjs`; `index.html`), `extra` (repo-only, ≤60), `linkHits` (≤80), `unvendored` (≤30), plugin→adapter expectations, converter risks.
- `.perchance-source.json` comparison emits a `✅ match` or `⚠️ MISMATCH (repo is stale)` verdict.
- `Open in Exporter ↗` opens `https://perchance.org/push-perchance-to-new-github?project=<name>`.

### 8.9 Maintenance automations (Maintain)

- `Triage first 5 open issues`: sequential `openIssue` + `ask("Triage in 5 lines…")` for the first 5.
- `Generate README`, `Write commit message`, `.gitignore` template (from `/gitignore/templates`, refuses to overwrite existing `.gitignore`).
- Manual commit editor: path, message, content; `Load open file` populates from `S.filePath`/`S.fileText`; resolves existing SHA or prompts `confirm()` for a new file; commits via `GH.updateFile`.

---

## 9. Tool Catalog and Executor Semantics

### 9.1 Tool definitions (`AgentTools.DEFS`)

| Tool | Arguments | Class | Preconditions | Hard limits |
| --- | --- | --- | --- | --- |
| `repo_outline` | `{}` | Read | SHA-keyed index built | 40 dirs, 20 important files, 20 headings |
| `repo_search` | `{query, pathFilter?, limit?}` | Read | Index built | ≤12 terms, ≤12 hits, 1,200 chars/snippet |
| `repo_read` | `{path, startLine?, endLine?}` | Read | Index built | ≤200 lines / 8,000 chars; creates SHA-bound lease |
| `perch_fetch` | `{project}` | Read | Valid name or `perchance.org/<name>` URL | Public Perchance projects only; 3 attempts × 60 s; 6 concurrent `src/` files; cache per session |
| `gh_tree` | `{owner, repo, branch}` | Read | — | 6,000 blobs; `truncated` flag reported; blob SHAs included |
| `gh_file` | `{owner, repo, path, branch}` | Read | Path validation | `GH.getFile` ≤400,000 bytes; text truncated to **15,000 chars** to model; creates SHA-bound lease |
| `gh_updateFile` | `{owner, repo, path, newText, message?, branch?}` | **Write** | Token; prior `gh_file` read of same `owner/repo@branch:path` **with matching SHA**; approval | `newText` ≤**100,000 chars**; secret + syntax scan; published through `ChangeSet` as one atomic PR |
| `gh_openPR` | `{owner, repo, base, issue, title, blocks:[{file, search, replace}], verify}` | **Write** | Token; prior `gh_file` read of **every** block file with matching SHA; approval | All files must exist on `base`; exact-once SEARCH; JS/JSON syntax + secret scan; **one atomic commit + PR** |
| `gh_createIssue` | `{owner, repo, title, body}` | **Write** | Token; approval; secret scan | GitHub issue title/body limits apply |
| `gh_comment` | `{owner, repo, number, body}` | **Write** | Token; approval; secret scan | GitHub comment size limits apply |

Read leases use a session-only `Map` (`owner/repo@branch:path` → `blobSha`, lowercase). A write checks the current blob SHA on GitHub against the lease and refuses stale leases; `ChangeSet.publish()` additionally re-verifies every `expectedBlobSha` against the fresh base tree before creating any ref.

### 9.2 Guard chain for every write

1. `AgentLoop.parseCalls()` filters to known tool names and at most 4 calls per round.
2. Identical batch guard: an unchanged `name|JSON.stringify(args)` signature triggers a SYSTEM steering message on the second occurrence and terminates the run on the third.
3. `WRITE_TOOLS` membership → `needsApproval` → interactive Allow/Deny card (unless `autoApproveChk` is checked). Denial returns a `DENIED by user` tool result instructing the model not to retry unchanged.
4. `AgentTools.execute()` validates required arguments, path safety, token presence, size caps, secret patterns, syntax, and SHA-bound read leases; errors are returned as `{ok:false, error}` (never thrown out of the executor).
5. `ChangeSet.publish()` re-fetches the base commit and tree, refuses stale `expectedBlobSha`, applies exact-once blocks to fresh file contents, and creates one commit via Git Data API; `watchCI` lets the user verify via GitHub Actions.

### 9.3 Tool-call wire format

```tool
{"name":"gh_tree","arguments":{"owner":"octocat","repo":"Hello-World","branch":"master"}}
```

`parseCalls()` accepts fenced `tool`, `tools`, or `json` blocks (or a whole response with no fences), scans for balanced `{…}` objects up to 20,000 chars each, accepts `name`/`tool` and `arguments`/`args` (including JSON-encoded string args), and returns at most 4 calls. `stripCalls()` removes **only** fenced blocks that parse as valid tool calls, preserving explanatory code examples.

---

## 10. Model Layer and Prompt Architecture

### 10.1 Engines and fallback

| Engine | Endpoint | Model | Timeout | Notes |
| --- | --- | --- | --- | --- |
| Builtin (default) | `root.generateText` (`ai-text-plugin`) | Platform default | 180,000 ms | Streaming via `onChunk`; prefix-cached by backend; ad for non-logged-in visitors |
| Fallback | `POST https://api.kilo.ai/api/gateway/chat/completions` via `root.superFetch` | `kilo-auto/free` | 150,000 ms | Keyless `Authorization: Bearer anonymous`, `X-KILOCODE-EDITORNAME: VoidFork`, `X-KILOCODE-FEATURE: voidfork-agent`, `temperature: 0.2`; non-streaming; **sends prompt text to a third-party host** |

`engineChat()` tries `builtin → kilo` **only when `allowFallbackChk` is enabled**. With the checkbox off (default), a built-in failure stops with a clear error card and an error card noting no third-party fallback was used; the assembled prompt is never sent to `api.kilo.ai`. When enabled, an always-visible privacy note beside the chat controls states what is sent and to whom.

### 10.2 Prompt layout (prefix-cache design)

`Agent.buildPrompt()` (`src/agent.js`):

```
PREAMBLE (fixed)
<CONTEXT> (repo, pack, attachments, file, issue, comments, diff, extra)
<MESSAGES> (append-only log)
TASK: <task>
```

`AgentLoop` per round (`src/agent-loop.js`):

```
PREAMBLE() (fixed + tool specs)
CITATION RULE (when RepoIndex has chunks)
<CONTEXT> (loopCtx() + Pack manifest/excerpt, bounded)
<HISTORY> (last 8 "TOOL name RESULT:" entries)
TASK: <task>
```

Append-only history and task-at-end maximize prefix-cache reuse between rounds. `ContextBudget` enforces the budget via `getMetaObject()` (`countTokens`, `idealMaxContextTokens` ≈6,000 as published; effective budget = `ideal × 0.9 × 0.75` ≈4,050 tokens, reserving 25% for output/tool results), dropping whole low-ranked blocks and entire old history entries while keeping `PREAMBLE` and `TASK` intact. When token metadata is unavailable it falls back to `ceil(chars/4)`.

### 10.2.1 Tiered routing

| Tier | Path | Use |
| --- | --- | --- |
| 0 — no model | `Validators`, `ChangeSet`, `Resolver`, `Pack`, `Health`, `PerchDiff`, `RepoIndex`, `detectVerifyCommands()` | All parsing, ranking, diffs, secret scans, test-command detection |
| 1 — one structured call | `Playbooks.structuredJson()` | Triage batch, PR review, repo sweep, plain Q&A, vision; strict JSON, one local repair, per-item validation |
| 2 — agent loop | `AgentLoop.run()` | Open-ended investigation and multi-tool fixes; 8 rounds default, ≤1–4 calls/round, SHA-bound leases, approval gate |

### 10.3 Truncation and payload budget table

| Payload | Cap | Location |
| --- | --- | --- |
| Repo Pack in `Agent.ctx()` | 30,000 chars | `agent.js` |
| Attachments in `Agent.ctx()` | 20,000 chars | `agent.js` |
| Selected file in `Agent.ctx()` | 9,000 chars | `agent.js` |
| Issue body / comments / diff / extra | 6,000 / 5,000 / 14,000 / 8,000 chars | `agent.js` |
| `loopCtx()` file / issue / diff / attach | 6,000 / 3,000 / 8,000 / 8,000 chars | `app.js` |
| `AgentLoop` `<CONTEXT>` | 6,000 chars | `agent-loop.js` |
| `AgentLoop` `<HISTORY>` | last 8 entries, 9,000 chars | `agent-loop.js` |
| Each tool result in history | 2,500 chars | `agent-loop.js` |
| `AgentLoop` final text | 12,000 chars | `agent-loop.js` |
| Word-size attachment | 200,000 bytes input → 15,000 chars stored | `app.js` |
| `gh_file` model-visible text | 15,000 chars | `agent-tools.js` |
| `gh_updateFile` content | 100,000 chars | `agent-tools.js` |
| `perchVisionReport` diff brief | 12,000 chars | `app.js` |
| Persisted chat log | 30 turns; user line 2,000 chars, agent line 6,000 chars | `app.js` |

### 10.4 Vision handling

- `ask()` automatically routes any message with an attached image to the built-in vision path (`instruction = [fullPrompt, imgs[0].blob]`, image last for prefix-cache preservation), **even when `agenticChk` is ON**, and shows a visible `📷 Vision mode` note before sending. Tool-loop execution is skipped for that message.
- `perchVisionReport()` chains one `ask()` per screenshot when multiple images are attached, asking the second and later calls for *only new deltas*.
- Attachments are snapshotted synchronously before `ask()`'s first `await` and cleared after the send, so no race with `openRepo()` / `restoreLog()` can drop them.

---

## 11. Security, Privacy, and Threat Model

### 11.1 Trust boundaries

| Boundary | Crossing | Control |
| --- | --- | --- |
| Visitor → browser storage | PAT and pinned repo names | `localStorage`, same generator origin; `Forget` deletes token |
| Page → `api.github.com` | PAT in `Authorization` header | Direct `fetch`, fallback `root.superFetch`; token never in prompt/URL/log |
| Page → LLM plugins | Repo text, issue bodies, diffs, attached files, optional image | `ai-text-plugin`; preamble forbids asking for or echoing tokens; Pack strips secret-like files/content |
| Page → `api.kilo.ai` (fallback only) | Full assembled prompt (may include repo code) | `superFetch` POST; **third-party destination** — see privacy note below |
| Page → `perchance.org/api/*` & `user.uploads.dev` | Public generator names only | No token sent |
| Page → `registry.npmjs.org` | Package names only | No token sent |
| LLM → tool executor | JSON tool name + arguments | Allow-list of 7 tools, read leases, approval gate, size caps, exact-once SEARCH |
| Repo content → DOM | Issue/PR/file text, tool arguments, agent Markdown | `esc()` on all dynamic HTML; safe markdown-lite renderer (escapes first, then allows fenced code, inline code, `**bold**`, `<br>`) |

### 11.2 Threats and mitigations

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| PAT leakage to LLM or third parties | Token attached only in `GH.headers()`; never concatenated into prompts; never logged | Anonymous Kilo fallback still receives prompt content (no token) |
| PAT stolen via XSS in generator or a malicious plugin | Only official plugins; `esc()` on rendered strings; no `innerHTML` with raw repo data | `localStorage` is accessible to any script on the origin; a compromised plugin is full compromise |
| Prompt injection in issue bodies, file contents, or tool results | Read-before-write lease, explicit Allow/Deny approval, `confirm()` on new file, dry-run default, exact-once patch matching | A user who ticks `auto-approve writes` accepts full agent write authority scoped to the PAT |
| Accidental multi-file damage | `gh_openPR` writes to a new `ohl/...` branch, not the base branch; PR requires human merge | Direct `gh_updateFile` and the Maintain commit box write to the selected branch, including `main` |
| Secret exfiltration via Repo Pack | Name regexes (`.env`, `.pem`, `.key`, `.p12`, `.pfx`, `secret|credential|passwd`) and 7 content regexes (`ghp_`, `github_pat_`, `AKIA`, private key headers, `sk-live-`, Slack tokens, Google API keys) | Heuristic only; novel secret formats may pass; manual commit box has no secret scan |
| Malformed or ambiguous patches | Exact-once SEARCH, `new Function` JS syntax check, preview before publish | Syntax check is JS-only and does not execute code or run tests |
| Infinite tool loops | 8-round default cap (1–12 clamp), ≤4 calls/round, identical-batch repeat guard, Stop button | Model can still make many distinct low-value calls within budget |
| Untrusted code execution | No `eval` of repo files; `new Function(text)` compiles JS for syntax check only, without invoking it | Compiling untrusted JS still parses it; no execution occurs |
| Rate-limit abuse / accidental spam | Single-flight `S.generating`, no parallel issue-posting loops except explicit batch triage | `Triage first 5` fires 5 sequential LLM calls; `postHealthBtn` creates a public issue |

### 11.3 Privacy notices and compliance

Per platform policy, whenever user-supplied content is sent somewhere other than Perchance's own AI plugins, a short always-visible note must sit next to the relevant input or button stating what is sent and to whom. In this generator:

- **Always-visible notice** (`#privacyNoteEl` beside the chat controls): *"Built-in prompts go to Perchance's ai-text-plugin. If you enable anonymous fallback and the built-in model fails, the assembled prompt (including selected repo content) is sent to api.kilo.ai. Writes go to GitHub under your token; attached screenshots use vision on the non-agentic path."*
- **Opt-in gate:** `allowFallbackChk` (default **off**) must be ticked before `AgentLoop` will call `api.kilo.ai`. The status strip shows `+ 3rd-party fallback allowed` when enabled.
- **GitHub:** the token box's "How to get a token?" text states the token stays in the browser and is sent only to `api.github.com`; comments, commits, issues, and PRs are publicly visible if the repository is public.
- **Metrics:** `Runs` records only whitelisted counters and short status strings — no tokens, full prompts, or file bodies; exportable as JSON from Diagnostics.

### 11.4 Token lifecycle runbook

1. Create a fine-grained PAT with minimum scopes and an expiration date; limit it to the specific repositories.
2. Paste → `Connect`; verify status shows `connected as @<login>`.
3. On completion or suspected exposure, click `Forget` (removes `ohl_token` from `localStorage`) **and revoke the PAT at `https://github.com/settings/tokens`**. Deleting local storage alone does not revoke a token.
4. Never paste a classic `ghp_` token with broad `repo` scope into a shared device; `Pack` deliberately flags `ghp_` strings as secrets.

---

## 12. Constraints and Limits Register

This is the authoritative consolidated register. Values reflect the code in this repository and documented platform limits at the time of writing; GitHub and Perchance limits can change and should be re-verified against their official docs when planning large operations.

### 12.1 Perchance platform

| ID | Limit | Value | Enforcement |
| --- | --- | --- | --- |
| P-L1 | Backend runtime | None (no Node/Python/Docker/shell) | Architecture |
| P-L2 | Persistent background daemon | None | Architecture |
| P-L3 | `src/` total / per-file / file count | 2 GB / 100 MB / 10,000 | Platform |
| P-L4 | `localStorage` | ~5–10 MB | Browser |
| P-L5 | `kv-plugin` (IndexedDB) | Hundreds of MB; async | Plugin |
| P-L6 | `ai-text-plugin` images per call | 1; PNG/JPEG/WebP only | Plugin + `handleFiles` + `ask` |
| P-L7 | Image re-encoding | ≤768 px, ≤200 KB target, hard reject >250 KB; ~570 tokens | Plugin |
| P-L8 | `ai-text-plugin` latency / concurrency | Up to ~1 min; few concurrent requests per user | UI spinner + single-flight |
| P-L9 | `ai-text-plugin` recommended context | `idealMaxContextTokens` ~6,000 | Not programmatically enforced |
| P-L10 | `superFetch` | CORS-free proxy, `fetch`-compatible | Fallback only |
| P-L11 | `?$csp` mode | Host allowlist may block GitHub/npm/Kilo | Viewer option |
| P-L12 | Routing | Query/hash only; pathname immutable | Deep links use query params |
| P-L13 | `src/` preview when unsaved | Service worker required | Browser-dependent |

### 12.2 GitHub platform

| ID | Limit | Value | Enforcement |
| --- | --- | --- | --- |
| G-L1 | REST primary rate limit | 60/hr anonymous; 5,000/hr authenticated | No client-side budget meter |
| G-L2 | Secondary rate limits | Dynamic (concurrency, write bursts, expensive endpoints) | No retry/backoff on 403/429 |
| G-L3 | Page size | ≤100 (`per_page`) | Repo list 2×100; commits 2×100; issues/PRs 50; comments/PR files 100 |
| G-L4 | Git tree response | Truncates on very large trees | `Pack` throws; UI caps 4,000 or 6,000 blobs |
| G-L5 | Contents API file size | ~1 MiB base64 content | `GH.getFile` >400,000 B = `tooBig` |
| G-L6 | Commits per Contents PUT | 1 commit per file | Resolver creates N commits for N files |
| G-L7 | Branch protection | Enforced server-side | Cannot be bypassed; human merge required |
| G-L8 | `Fixes #N` | Closes only on default-branch merge | PR body + comment |

### 12.3 Application-enforced limits

| ID | Limit | Value | Location |
| --- | --- | --- | --- |
| A-L1 | Agent loop rounds | 8 default; UI `budget` clamped 1–12 | `agent-loop.js` |
| A-L2 | Tool calls per round | 1–4 | `agent-loop.js` |
| A-L3 | Identical-batch repeats | Steer on 2nd, stop on 3rd | `agent-loop.js` |
| A-L4 | Builtin / fallback timeout | 180 s / 150 s | `agent-loop.js` |
| A-L5 | Engine final output | 12,000 chars | `agent-loop.js` |
| A-L6 | Tool result in history | 2,500 chars | `agent-loop.js` |
| A-L7 | `gh_file` / `gh_updateFile` | 15,000 chars read / 100,000 chars write | `agent-tools.js` |
| A-L8 | `Pack` caps | 200,000 B/file; 300 files; 400,000 chars; 6 workers | `pack.js` |
| A-L9 | `Health` caps | 90-day window; 200 commits; 40 deps; 4 workers; 60-day stale | `health.js` |
| A-L10 | Repo Pack / diff / file preview in UI | 6,000 / 20,000 / 800 lines | `app.js` |
| A-L11 | Tree / repo list / Perch tree rendered | 600 file rows / 300 repos / 500 files | `app.js` |
| A-L12 | Attachments per message | 10; text ≤200,000 B and 15,000 chars; 1 vision image | `app.js` |
| A-L13 | Persisted chat log | 30 turns per repo | `app.js` |
| A-L14 | Toast duration | 3,500 ms | `app.js` |
| A-L15 | Perchance fetch | 3 attempts; 60 s each; 600 ms×attempt backoff; 6 `src/` workers; ≤20 imports resolved | `perchance.js` |
| A-L16 | PerchDiff output slices | 60 repo-only, 80 link hits, 30 unvendored; 20,000 chars rendered | `perchdiff.js`, `app.js` |
| A-L17 | Batch triage | First 5 open issues | `app.js` |
| A-L18 | Resolver slug / titles | 40-char slug; commit msg ≤60 chars; PR title ≤80 chars | `resolver.js` |
| A-L19 | `GHQueue` concurrency / retries | 4 reads, 1 write; ≤2 read retries; `Retry-After` capped 30 s; no blind write retries | `gh-queue.js` |
| A-L20 | ETag cache | `kv.ohl_etag`, keyed by FNV hash of auth identity + URL; GET only; excludes `/user` | `gh-queue.js` |
| A-L21 | `ContextBudget` effective budget | `idealMaxContextTokens × 0.9 × 0.75` (≈4,050 tokens at 6,000); fallback `ceil(chars/4)` | `context-budget.js` |
| A-L22 | `RepoIndex` caps | 250 files, 200,000 B/file, 60 lines or 6,000 chars/chunk, ≤12 search terms, ≤12 hits, 1,200 chars/snippet, 8,000 chars/read | `repo-index.js` |
| A-L23 | `ChangeSet` caps | 100,000 chars/file; 1 commit + 1 branch + 1 PR per publish; stable branch name by content hash; stale base/ref/blocks rejected | `change-set.js` |
| A-L24 | `Playbooks` structured calls | 1 JSON call + max 1 repair per item; triage batch ≤5; PR findings ≤12; sweep actions ≤5 | `playbooks.js` |
| A-L25 | CI polling | 8 polls: 0, 15, 30, 60, 60, 60, 60, 60 s (~5.5 min cap); pauses on `document.hidden` or Stop | `app.js` |
| A-L26 | Durable run metrics | Last 100 runs; whitelisted fields only; JSON export | `runs.js` |

### 12.4 Explicitly infeasible in this architecture

| Capability | Why |
| --- | --- |
| Execute tests, linters, builds, or arbitrary shell commands locally | No subprocess/Docker/filesystem; use GitHub Actions check runs |
| Run the OpenHands Agent Server or ACP CLI agents | Requires Python/Node binaries and a persistent process |
| Receive GitHub webhooks or run scheduled jobs while closed | Browser-only, no public endpoint, no background worker |
| Store an OAuth client secret or third-party API key safely | All generator code and `localStorage` are public/visitor-readable |
| Make atomic multi-file commits via **Contents API** | Contents API commits one path per PUT — solved by using the Git Data API (`ChangeSet.publish`) |
| Guarantee secret-free commits or complete secret detection | Regex scanning is heuristic; git history is permanent |
| Bypass branch protection, required reviews, or signed-commit rules | Enforced authoritatively by GitHub |
| Read private Perchance generators | `downloadGenerator` returns 404 for non-public projects |

---

## 13. Known Gaps and Failure Modes

### 13.1 v1.0.0 gaps closed by the v1.1.0 upgrade

| # | Original gap | Resolution in v1.1.0 |
| --- | --- | --- |
| K1 | Vision blocked in default agentic mode | `ask()` auto-routes image messages to built-in vision, shows a `📷 Vision mode` note, and snapshots attachments before any `await` |
| K2 | Missing third-party prompt notice | Always-visible `#privacyNoteEl` + opt-in `allowFallbackChk` (default off); status strip shows fallback state |
| K3 | Pack ignored in agentic context | `loopCtx()` includes Pack manifest (files/chars/tokens) + first 6,000 chars; `RepoIndex` retrieval tools provide evidence |
| K4 | No rate-limit backoff | `GHQueue` centralizes reads/writes, `Retry-After` + exponential backoff with jitter, visible `x-ratelimit-*` meter, `paged()`, ETag cache |
| K5 | No formal token budget | `ContextBudget` uses `getMetaObject()`/`countTokens()`, whole-block dropping, history compaction, citation rule |
| K6 | N commits per PR | `ChangeSet.publish()` creates **one commit + one branch + one PR** via Git Data API; idempotent stable branch, reconciliation, undo |
| K7 | `stripCalls()` hid all fences | Only fenced blocks containing valid tool JSON are stripped |
| K8 | JS-only syntax validation | `Validators.checkSyntax()` adds JSON; other languages explicitly labelled `syntax not checked`; verify commands detected from repo config |
| K9 | Read leases not SHA-bound | `AgentTools.leases` Map stores `blobSha`; `ChangeSet` re-verifies `expectedBlobSha` against fresh base tree |
| K10 | No secret scan on manual commit | `Validators.scanSecrets` applied on every write path (ChangeSet, tools, commit box, comments, issues) |
| K11 | Minimal markdown renderer | Intentionally retained (escape-first safety); not a functional gap |
| K12 | Exact-once SEARCH strictness | Retained as a safety feature; prompt requests context lines; `RepoIndex` helps locate unique anchors |
| K13 | Session-only attachments/caches | Attachments intentionally session-only; `RepoIndex` + ETag + runs are now cached in `kv` by commit SHA |
| K14 | No CI polling | Bounded 8-poll schedule (15/30/60 s) with Stop and hidden-tab pause |

### 13.2 Residual limitations (by design or platform)

| # | Limitation | Impact | Mitigation |
| --- | --- | --- | --- |
| R1 | No local test/build execution | Patches are unverified until GitHub Actions runs | VERIFY note, detected test commands, `Watch CI`, human merge |
| R2 | Non-JS/JSON syntax unchecked | Python/TS/YAML errors can reach a PR | Labelled `syntax not checked`; explicit VERIFY checklist |
| R3 | Secret scan is heuristic | Novel secret formats may pass | 7 content patterns + 5 filename patterns; human approval card shows exact diff and risk flags |
| R4 | Prompt injection from repo/issue content | Model may attempt unintended tool calls | 7-tool allow-list, SHA-bound leases, secret gate, exact-diff approval, dry-run default |
| R5 | `localStorage` PAT exposure to same-origin XSS | Any script on this origin can read the token | Only official plugins, escape-first rendering, minimal scopes, expiry, `Forget` + revoke |
| R6 | Branch exists without PR (partial earlier publish) | Retry cannot safely reuse the branch | `findExisting` distinguishes branch-only from completed PR; publish refuses with actionable reconciliation error |
| R7 | Runs survive reload but not tab close mid-run | An interrupted run must be restarted | `Runs` records last stage/usage; `Resume last run` shows next step; cached reads are reused |
| R8 | Durable run history capped at 100 | Older metrics pruned | JSON export from Diagnostics |

## 14. Roadmap and Design Alternatives

### 14.1 Status and next priorities

| Wave / Priority | Item | Status |
| --- | --- | --- |
| Wave 0 | Vision path, privacy notice + fallback gate, Pack in agentic context, selective fence stripping, secret scan on all writes, SHA-bound leases, status strip & counters | **Done (v1.1.0)** |
| Wave 1 | `GHQueue` reliability layer, `ChangeSet` atomic PR, idempotency/undo, bounded CI polling | **Done (v1.1.0)** |
| Wave 2 | `RepoIndex` + SHA cache, `ContextBudget`, `Runs` durable records, retrieval tools, structured batch triage | **Done (v1.1.0)** |
| Wave 3 | Tiered routing, structured JSON playbooks, `Validators.detectVerifyCommands`, `SelfTest` diagnostics + Node/CI fixtures, error cards, state visibility | **Done (v1.1.0)** |
| Next P2 | Inline PR review suggestions (`POST /pulls/{n}/comments`) | Planned |
| Next P2 | Vendored WASM parsers for TS/Python/YAML validation | Planned |
| Next P2 | Cache Pack artifacts in `kv` by commit SHA | Planned |
| Next P2 | Measured baseline on 10–20 realistic issues (first-pass apply rate, CI pass rate, median rounds, API calls/PR, p95 time) | Required before further tuning |
| Out of scope | GitHub App / OAuth secret exchange, webhook receiver, local test sandbox, self-hosted Agent Server bridge | Infeasible in browser-only model (see §4.4, §12.4) |

---

### 14.2 Design alternatives considered

| Alternative | Rejected / deferred because |
| --- | --- |
| Run OpenHands in an external iframe | Hostname locks, CORS, secret handling, and no reliable way to bridge the user's GitHub token safely into a third-party page |
| Bundle a browser git implementation (e.g. isomorphic-git + OPFS) | Large payload, still cannot push without credentials in page, Contents/Git Data REST is simpler and authoritative |
| Store the token in `kv-plugin` instead of `localStorage` | Same-origin exposure either way; `localStorage` is synchronous and simpler for per-request headers |
| Use `comments-plugin` for shared triage discussions | Sends user content to a public channel and requires a privacy notice; not needed for a personal maintainer console |
| Add `createServerSocket` for shared sessions | Would put authoritative code in public source and require hosting visitor tokens or per-user credential forwarding; contradicts the core security thesis |

---

## 15. Verification, Operations, and Runbooks

### 15.1 Live verification checklist

Use `page_refresh` after edits, then `page_eval` to exercise the real preview. A minimal smoke test:

```js
return {
  name: window.generatorName,
  plugins: ['generateText','kv','superFetch'].map(k => !!window.root[k]),
  modules: ['GH','GHQueue','Validators','ChangeSet','RepoIndex','ContextBudget','Runs','Playbooks','SelfTest','Perch','PerchDiff','AgentTools','AgentLoop','Agent','Pack','Health','Resolver'].filter(k => !!window[k]),
  tabs: [...document.querySelectorAll('[id^="tabBtn-"]')].map(b => b.id),
  agenticDefault: document.getElementById('agenticChk').checked,
  autoApproveDefault: document.getElementById('autoApproveChk').checked,
  dryRunDefault: document.getElementById('dryRunChk').checked,
  allowFallbackDefault: document.getElementById('allowFallbackChk').checked
};
```

**Functional paths to exercise after non-trivial changes:**

1. Public read path: `Try OpenHands/OpenHands` → tree loads → open a file → `Explain file`.
2. Agentic tools: ask for `gh_tree` on a small repo → verify tool-start/tool-result rows appear.
3. Write gate: without `autoApprove`, request `gh_comment` → Allow/Deny card appears; Deny returns `DENIED by user`.
4. Resolver: select an issue → `1. Plan fix` → `2. Generate patch` → `3. Parse + preview`; keep `dry-run` checked → verify no branch created.
5. Pack/Health: `Build pack` on a small repo → check char/token stats; `Run health check` and `Check npm deps`.
6. Perchance diff: fetch a public generator name → `2. Compare with GitHub` → check `quickHash` line.
7. Attachments: attach a `.js` file and a PNG → verify chips, text context, and (with `agentic` unchecked) vision answer.
8. Responsive layout: `set_viewport_size` to 390×844 and 1920×1080; verify no horizontal overflow and that all three panels remain usable (breakpoints at 1,100 px and 640 px).
9. Console hygiene: confirm zero `perchanceErrors` and zero uncaught errors in `page_refresh` / `page_eval` output.
10. Diagnostics: open the Diagnostics tab → `Run fixtures` → **14 passed, 0 failed** for pure modules and **9 passed, 0 failed** for mocked GitHub scenarios (details below). Mirrored CI command for a GitHub mirror: `node src/tools/fixtures.mjs` (workflow template in `src/workflows/fixtures.yml`).
11. Diagnostics tab: `Run fixtures` → **14 passed, 0 failed** for pure modules and **9 passed, 0 failed** for mocked GitHub scenarios (429 + `Retry-After`, 403 secondary reset stop, 500 retry, 304 ETag cache reuse, `paged()`, 2-file atomic PR = 2 blobs / 1 tree / 1 commit / 1 ref / 1 PR with marker + `Fixes #N`, idempotent retry, stale-SHA stop before any write, secret-blocked commit).

### 15.2 Failure-mode matrix

| Symptom | Likely cause | Recovery |
| --- | --- | --- |
| `"not connected — public read-only"` | No token, expired token, or masked `"••••••••"` submitted | Paste a valid fine-grained PAT or use public repos |
| `HTTP 403` / `rate limit exceeded` | Primary or secondary GitHub limit | Wait for quota reset; authenticate; avoid Pack/Health on huge repos |
| `HTTP 404` on repo/branch/tree | Wrong owner/repo/branch, or token cannot see private repo | Verify spelling, default branch (`main` vs `master`), PAT repository access; PerchCompare auto-retries default branch |
| `File too big … to preview` | `size > 400,000` bytes | Use `raw.githubusercontent.com` URL or Git Data API; attach a ≤200 KB excerpt |
| `Tree is truncated` | Repo exceeds GitHub tree response limit | Narrow with Pack include/exclude globs or use `gh_file` with explicit paths |
| `SEARCH not found` / `matches … more than once` | Model copied stale or non-unique text | Re-run `3. Parse + preview` against fresh base; add surrounding context lines |
| `DENIED (read-before-write)` | `gh_file` was not called for that `owner/repo@branch:path` first | Call `gh_file <path>`, then retry the write |
| `DENIED by user` | Approval card rejected | Adapt or finish read-only; do not resend unchanged |
| `(stopped: same tool batch 3x)` | Repeated identical tool call | Read last tool results and change strategy |
| `GEN_NOT_FOUND` / `IMPORTS_API` / `ASSET` | Private/renamed/deleted Perchance project or CDN failure | Verify public project name and retry; 3 attempts with backoff are built in |
| `kilo HTTP ...` / `all engines failed` | Builtin quota and Kilo gateway unavailable | Wait and retry; reduce context size |
| `token invalid: Bad credentials` | Revoked/expired PAT or whitespace corruption | Revoke and reissue PAT, `Forget`, reconnect |
| Nothing happens on `src/` fetch in a mobile in-app browser | No service worker for unsaved `src/` preview | Save the generator or open in a full browser |

### 15.3 Rate-limit budgeting guidelines

- A single `openRepo()` costs ~4 REST calls (repo, branches, tree, issues, PRs = 5); `openIssue()` adds 2; `openPR()` adds up to 3.
- `Pack.build()` costs **1 REST call** (tree) + N raw fetches (quota-free), with Contents API fallback only when a raw fetch fails.
- `Health.report()` costs ~6–7 REST calls + up to 40 npm registry requests; `depDrift()` alone can cost 1 Contents call + 40 registry calls.
- A `gh_openPR` with F files costs ~2F+3 REST calls (fresh reads + branch + F commits + PR + comment).
- Anonymous 60 req/hr is depleted by opening ~10–12 repos; connecting a PAT is strongly recommended for real maintenance work.

### 15.4 Release / verification discipline (Harbor-inspired)

Because the agent cannot run tests locally, treat every AI-generated fix as unverified until:

1. The patch is parsed and applied deterministically to fresh base files (`3. Parse + preview`).
2. A VERIFY note states the exact CI job or manual steps.
3. The PR is opened on a separate branch with `Fixes #N`.
4. `Watch CI` reports green check runs (or the maintainer runs tests locally).
5. A human reviews the diff and merges; `Fixes #N` closes the issue on default-branch merge.

---

## Appendix A: Constants Index

| File | Constant / parameter | Value |
| --- | --- | --- |
| `src/github.js` | `API` / `X-GitHub-Api-Version` | `https://api.github.com` / `2022-11-28` |
| `src/github.js` | `getFile` preview cap | `400000` bytes |
| `src/github.js` | `listMyRepos` | `2` pages × `100` |
| `src/github.js` | `listIssues` / `listPRs` / `listBranches` / `listComments` / `getPRFiles` | `per_page=50` / `50` / `100` / `100` / `100` |
| `src/gh-queue.js` | `MAX_READ_CONCURRENCY` / `MAX_WRITE_CONCURRENCY` / `MAX_READ_RETRIES` / `MAX_WAIT_MS` | `4` / `1` / `2` / `30000` ms |
| `src/validators.js` | `MAX_FILE_CHARS` / secret patterns / diff lines | `100000` / `7` content + `5` filename regexes / `40` lines |
| `src/change-set.js` | `MARKER_PREFIX` / id | `<!-- ohl-changeset:` / FNV-1a 8-hex hash of repo+base+title+ops |
| `src/repo-index.js` | `MAX_FILES` / `MAX_FILE_BYTES` / `MAX_CHUNK_LINES` / `CHUNK_CHARS` | `250` / `200000` / `60` / `6000` |
| `src/context-budget.js` | `FALLBACK_MAX_TOKENS` / `RESERVE_RATIO` / `SAFETY` | `6000` / `0.25` / `0.9` |
| `src/runs.js` | `KEEP` | `100` runs |
| `src/playbooks.js` | `LABELS` / `PRIORITIES` / repair limit | `8` labels / `P0..P3` / `1` JSON repair |
| `src/perchance.js` | `sbFetch` | `3` attempts, `60000` ms, `600 * attempt` ms backoff |
| `src/perchance.js` | `downloadSrcFiles` concurrency / key regex | `6` / `^[0-9a-f]{32}\.[a-z0-9]{1,20}$` |
| `src/perchance.js` | `resolveImports` cap | `20` |
| `src/perchance.js` | `looksBinary` | first `8192` bytes, `> 10` control chars |
| `src/perchdiff.js` | Report slices | `extra 60`, `linkHits 80`, `unvendored 30`, `toMarkdown` render `20000` chars in `app.js` |
| `src/agent-tools.js` | `WRITE_TOOLS` | `gh_updateFile`, `gh_openPR`, `gh_createIssue`, `gh_comment` |
| `src/agent-tools.js` | `MAX_FILE_CHARS` / `MAX_WRITE_CHARS` | `15000` / `100000` |
| `src/agent-loop.js` | `KILO_URL` / `KILO_MODEL` | `https://api.kilo.ai/api/gateway/chat/completions` / `kilo-auto/free` |
| `src/agent-loop.js` | `MAX_ROUNDS` / budget clamp | `8` / `1..12` |
| `src/agent-loop.js` | Calls per round / JSON scan window | `4` / `20000` chars |
| `src/agent-loop.js` | Timeouts (builtin / Kilo) | `180000` / `150000` ms |
| `src/agent-loop.js` | Context / history / result / output caps | `6000` / last `8` & `9000` / `2500` / `12000` |
| `src/agent.js` | Context truncation | pack `30000`, attach `20000`, file `9000`, issue `6000`, comments `5000`, diff `14000`, extra `8000` |
| `src/pack.js` | Caps / concurrency | `maxFileBytes 200000`, `maxFiles 300`, `maxChars 400000`, `6` workers; tokens `ceil(chars/4)` |
| `src/health.js` | `STALE_DAYS` / deps | `60` / commits `90` days × `2×100`, deps `40`, `4` workers |
| `src/resolver.js` | Branch prefix / slug / titles (legacy `openPR`) | `ohl/issue-<N>-<slug>-<base36 ts>` / `40` chars / commit `60`, PR `80` |
| `src/app.js` | CI polling schedule | `8` polls: `0, 15, 30, 60, 60, 60, 60, 60` s; pause when `document.hidden` |
| `src/app.js` | Status strip refresh | `15000` ms |
| `src/app.js` | Attachments | `10` max, `200000` B, `15000` chars, PNG/JPEG/WebP, `1` image per call |
| `src/app.js` | UI caps | tree `4000` stored/`600` rendered; file `800` lines; PR diff `20000`; pack preview `6000`; repo list `300`; Perch tree `500`; toast `3500` ms; log `30` turns, user `2000` / agent `6000` |

---

## Appendix B: Deep Links, Storage Keys, and Error Catalogue

### B.1 Deep-link schema

```
https://perchance.org/<generatorName>?perchance=<name>&repo=<owner/repo>&branch=<branch>
```

- Built with `window.generatorName` (top-level page URL, never the subdomain).
- `branch` is omitted when `main`.
- Parsed by `applyDeepLink()` on load to pre-fill `perchNameInput`, `perchRepoInput`, `perchBranchInput`.
- `perchExporterBtn` opens `https://perchance.org/push-perchance-to-new-github?project=<name>`.

### B.2 Storage keys

| Key | Store | Content |
| --- | --- | --- |
| `ohl_token` | `localStorage` | GitHub PAT (plaintext) |
| `ohl_pinned` | `localStorage` | JSON array of pinned `owner/repo` strings |
| `chats/log_<repo>` / `chats/log_global` | `kv-plugin` (IndexedDB) | Last 30 `"User: …"` / `"Agent: …"` strings |
| `ohl_runs/_index`, `ohl_runs/<runId>` | `kv-plugin` (IndexedDB) | Last 100 run records with privacy-safe counters |
| `repoIndex/<owner>/<repo>@<sha>` | `kv-plugin` (IndexedDB) | SHA-keyed chunk index (pruned per repo on new SHA) |
| `ohl_etag/<identity>|<url>` | `kv-plugin` (IndexedDB) | ETag + cached GET body, keyed by FNV hash of auth identity |
| `AgentTools.leases` / `PerchCache._m` | In-memory | SHA-bound read leases / Perchance source cache |

### B.3 Error catalogue (selected)

| Message prefix | Source | Meaning |
| --- | --- | --- |
| `DENIED (read-before-write)` | `agent-tools.js` | Call `gh_file <path>` in the same session before writing |
| `DENIED by user` | `agent-loop.js` | Approval card rejected; do not retry unchanged |
| `token invalid: …` | `app.js` | `GET /user` failed with the supplied token |
| `Tree is truncated — repo too large to pack fully.` | `pack.js` | Use include/exclude globs or a smaller repo |
| `File too big (…B) to preview` | `app.js` / `agent-tools.js` | Exceeds 400,000-byte Contents API cap |
| `SEARCH not found in …` / `SEARCH matches … more than once` | `resolver.js` | Patch context is stale or ambiguous |
| `GEN_NOT_FOUND` / `IMPORTS_API` / `ASSET` | `perchance.js` | Public Perchance export, imports API, or `user.uploads.dev` fetch failed |
| `invalid generator name` | `perchance.js` | Name must match `^[a-z0-9-]+$` |
| `stopped by user` | `agent-loop.js` | Stop button cancelled the loop |
| `stopped: same tool batch 3x` | `agent-loop.js` | Identical batch repeated; loop guard terminated |
| `kilo HTTP …` / `all engines failed` | `agent-loop.js` | Both builtin and anonymous fallback failed |

---

## Appendix C: References

**Upstream projects and ideas adapted**

- [OpenHands / Agent Canvas](https://github.com/OpenHands/OpenHands) — multi-backend agent control center; Agent Server architecture and repository boundaries (`OpenHands/OpenHands`, `software-agent-sdk`, `typescript-client`, `automation`).
- [OpenHands ACI](https://github.com/All-Hands-AI/openhands-aci) (archived; migrated into `openhands/tools/str_replace_editor`) — structured file editing interface.
- OpenHands Resolver & Open SWE — issue-to-PR pipeline, explicit plan-approval gate, human-in-the-loop.
- Harbor / Terminal-Bench — verification discipline: deterministic checks, CI as oracle.
- [repomix](https://github.com/yamadocode/repomix) — whole-repository AI context packing.
- GitHub `awesome-git` topic and Open edX `repo-tools` (`repo_checks`) — `.gitignore` templates and repository hygiene checks.
- `push-perchance-to-new-github` — live Perchance extraction strategy (`downloadGenerator`, `srcManifest`, `getGeneratorsAndDependencies`) and static-export adapter expectations.

**Platform documentation**

- [GitHub REST API](https://docs.github.com/en/rest) — rate limits, Contents API, Git Data API, check runs, fine-grained PATs.
- [Perchance platform](https://perchance.org/api) and the official plugin reference (`ai-text-plugin`, `kv-plugin`, `super-fetch-plugin`, `server-plugin`, `perchance-platform` engine semantics).
- [OpenHands documentation](https://docs.openhands.dev/) — self-hosting, backends, ACP agents, automations.
- `open-hands-agent-github-blueprint.md` v1.0.0 → attached `openhands-lite-upgrade-plan.md` (Waves 0–3, implemented in v1.1.0).

---

*End of blueprint. When changing the implementation, update the affected sections, the constants index (Appendix A), and `src/README.md` in the same commit.*
