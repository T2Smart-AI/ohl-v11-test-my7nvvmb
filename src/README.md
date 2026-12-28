# OpenHands Lite — GitHub Maintainer Console (v1.1.0)

Perchance-native, OpenHands-inspired maintainer console. The full OpenHands Agent Server (Python + Docker + sandboxed code execution) **cannot run inside a Perchance generator** — so this is the closest equivalent that works here: a client-side console that talks directly to the GitHub REST/Git Data API and uses the Perchance AI plugin as the agent.

See [`open-hands-agent-github-blueprint.md`](open-hands-agent-github-blueprint.md) for the full engineering blueprint (v1.1): architecture, platform possibilities, constraints and numeric limits, security model, and verification gates.

## Use it
1. Create a fine-grained PAT: https://github.com/settings/tokens/new — select repos, grant **Contents read+write**, **Issues read+write**, **Pull requests read+write**, **Metadata read**.
2. Paste it into the token box → Connect. Token lives only in your browser `localStorage`, sent only to `api.github.com`.
3. Open a repo (yours list automatically; any `owner/repo` can be pinned). Browse code, open issues/PRs, use the agent panel on the right.
4. Write path: agent drafts a fix → plan → patch → Parse + preview → exact-diff approval card → **one atomic commit + PR** via the Git Data API. `Undo last PR` opens an inverse PR for the last published change set. Post replies via Issues tab.

## Architecture (load order in the HTML panel)
`main.pjs` holds only the plugin imports (`ai-text-plugin`, `kv-plugin`, `super-fetch-plugin`) and `$meta`. `index.html` loads 18 classic scripts from `src/` in dependency order, ending with `src/app.js`:

- `src/github.js` — `window.GH`: GitHub REST + Git Data transport with pluggable transport hook, base64 codec, quota observation, commit SHA lookup, `apiFull`.
- `src/gh-queue.js` — `window.GHQueue`: concurrency-limited queue (4 reads / 1 write), 403/429/5xx backoff with `Retry-After`, no blind write retries, `x-ratelimit-*` meter, ETag revalidation cache in `kv`, `paged()`, `reset()`.
- `src/validators.js` — `window.Validators`: path traversal check, secret scan, JS/JSON syntax checks, risk flags, line diff summary, safe JSON parse, test-command detection.
- `src/change-set.js` — `window.ChangeSet`: the single write gateway. Validates, scans, applies exact-once edits against fresh base SHAs, and publishes **one commit on a new `ohl/...` branch + PR** via `blobs → tree → commit → ref → pull`. Idempotent retries, reconciliation, undo/inverse ChangeSet, and explicit typed-confirmation direct commit.
- `src/repo-index.js` — `window.RepoIndex`: SHA-keyed deterministic chunk index with lexical ranking, cached in `kv` (`repo_search`, `repo_read`, `repo_outline`, zero file downloads on cache hit).
- `src/context-budget.js` — `window.ContextBudget`: `getMetaObject()` token budget + `countTokens()`, whole-block dropping, history compaction, evidence citation rule.
- `src/runs.js` — `window.Runs`: durable run records, stage machine, privacy-safe counters (last 100 runs, JSON export).
- `src/playbooks.js` — `window.Playbooks`: Tier-1 structured JSON playbooks (triage batch, PR review, repo sweep) with one local repair and per-item validation; never writes to GitHub.
- `src/agent-tools.js` — `window.AgentTools`: 10 real tools (`repo_outline`, `repo_search`, `repo_read`, `perch_fetch`, `gh_tree`, `gh_file`, `gh_updateFile`, `gh_openPR`, `gh_createIssue`, `gh_comment`), SHA-bound read leases, secret gates.
- `src/agent-loop.js` — `window.AgentLoop`: ReAct rounds (fenced ```tool calls, 1–4/round, repeat-batch guard), selective fence stripping, opt-in anonymous third-party fallback, cancellation.
- `src/agent.js` — `window.Agent`: prefix-cache-friendly prompt builder and `generateText` runner.
- `src/pack.js` — `window.Pack`: repomix-style Repo Pack (tree filter, parallel raw fetch, md/xml/plain output, token estimate, secret scan, copy/download).
- `src/health.js` — `window.Health`: health report (90d commits, authors/bus factor, issue/PR age + stale, large files, hygiene checklist, npm dep drift).
- `src/resolver.js` — `window.Resolver`: strict SEARCH/REPLACE patch parse + apply + JS/JSON syntax check, CI check-runs watch, bounded polling in UI.
- `src/perchance.js` — `window.Perch`: live Perchance source fetcher (`api/downloadGenerator`, `preloaded-generator-data` parse, `srcManifest` via `user.uploads.dev`, `getGeneratorsAndDependencies`).
- `src/perchdiff.js` — `window.PerchDiff`: deterministic source-vs-mirror diff (missing/vendored/converted/repo-only, remote-link + plugin→adapter scan, converter risks) + markdown report.
- `src/selftest.js` — `window.SelfTest`: 14 in-page pure-module fixtures + 9 mocked GitHub scenarios + diagnostics HTML.
- `src/tools/fixtures.mjs` + `src/workflows/fixtures.yml` — Node-runnable mirror of the fixtures for GitHub Actions release gates (includes a token-literal scan).
- `src/app.js` — UI state, 7 tabs, status strip, attachments (text → context, PNG/JPEG/WebP → built-in vision), approvals, playbooks, bounded CI polling with Stop, `kv-plugin` chat persistence, diagnostics.

## Verify
```
node src/tools/fixtures.mjs        # 14 fixtures + 9 mocked GitHub scenarios, no network
```
In the app: **Diagnostics** tab → `Run fixtures` → **14 passed, 0 failed** and **9 passed, 0 failed**.

## Privacy & fallbacks
- Built-in prompts go to Perchance's `ai-text-plugin`. Anonymous third-party fallback (`api.kilo.ai`) is **off by default**; enabling it shows an always-visible notice next to chat controls. The token is never included in any prompt, log, metric, or URL.
- Screenshots with agentic mode ON route to a single built-in vision call (tool loop skipped for that message), with a visible indicator before sending.

## Limits (honest)
- No sandbox execution: the agent can read, commit and open PRs, but it can't run tests/builds — CI on GitHub is the verifier. Every fix requires a VERIFY note; test commands are detected from repo config only.
- Multi-file fixes go through one atomic PR (Git Data API); direct branch commits are an advanced action with exact-diff approval and typed `COMMIT` confirmation.
- Secret scanning is heuristic (7 content + 5 filename patterns); git history is permanent. Non-JS/JSON syntax is labelled "syntax not checked".
- Public API rate limit 60 req/hr without token; 5,000/hr with token; secondary limits handled with bounded backoff and a visible quota meter.
- Large files truncated (400KB preview cap, ~9k chars sent to AI per file, ~14k per diff); Repo Pack caps at 300 files / 400k chars; RepoIndex caps at 250 files; model context budget enforced via `getMetaObject()`.
- Runs survive reload but not tab close mid-run; a run must be restarted.
