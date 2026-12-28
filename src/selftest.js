// SelfTest — 14 pure-module fixtures + 9 mocked GitHub scenarios + diagnostics.
// Runs in-page from the Diagnostics view; mirrored in Node/CI by src/tools/fixtures.mjs.
// No real network calls.
(function () {
  "use strict";

  function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

  async function runFixtures() {
    const V = window.Validators, CS = window.ChangeSet, AL = window.AgentLoop, CB = window.ContextBudget;
    const results = [];
    async function test(name, fn) {
      try { await fn(); results.push({ name, ok: true }); }
      catch (e) { results.push({ name, ok: false, detail: String((e && e.message) || e) }); }
    }

    await test("path validation", () => {
      ["/etc/passwd", "../x", "a/../b", "C:\\x", "a\\b", "a\0b", ""].forEach((p) => assert(!V.validatePath(p).ok, "accepted bad path " + p));
      assert(V.validatePath("src/app.js").ok, "rejected good path");
    });
    await test("secret scan", () => {
      assert(V.scanSecrets("src/a.js", "const x=1;").length === 0, "false positive");
      assert(V.scanSecrets("src/a.js", "token = 'ghp_" + "A".repeat(25) + "'").length > 0, "missed token pattern");
      assert(V.scanSecrets(".env.local", "FOO=bar").length > 0, "missed secret filename");
    });
    await test("syntax validators", () => {
      assert(V.checkSyntax("a.js", "const a = 1;").ok, "valid JS rejected");
      assert(!V.checkSyntax("a.js", "const = ;").ok, "invalid JS accepted");
      assert(V.checkSyntax("a.json", '{"a":1}').ok, "valid JSON rejected");
      assert(!V.checkSyntax("a.json", "{bad").ok, "invalid JSON accepted");
      assert(V.checkSyntax("a.py", "def f(:").status === "not_checked", "claimed Python check");
      assert(V.checkSyntax("src/calc.js", "export function add(a, b) { return a + b; }\n").ok, "valid ES module rejected");
      assert(!V.checkSyntax("src/calc.js", "export function add(a, b) { return a + ; }\n").ok, "broken ES module accepted");
    });
    await test("ChangeSet validation blocks secrets and bad paths", () => {
      const cs = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", newText: "k = 'ghp_" + "A".repeat(25) + "'" }] });
      assert(!CS.validate(cs).ok, "secret passed validation");
      const cs2 = CS.create({ repo: "o/r", title: "t", operations: [{ path: "../a.js", newText: "ok" }] });
      assert(!CS.validate(cs2).ok, "traversal passed validation");
    });
    await test("exact-once SEARCH/REPLACE + empty replacement", () => {
      const cs = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", expectedBlobSha: "s1", search: "foo()", replace: "bar()" }, { path: "a.js", expectedBlobSha: "s1", search: "drop()", replace: "" }] });
      const one = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", expectedBlobSha: "s1", search: "foo()", replace: "bar()" }] });
      const r = CS.applyLocally(one, { "a.js": { text: "foo()\n", sha: "s1" } });
      assert(r[0].changed && r[0].after === "bar()\n", "replace failed");
      const del = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", expectedBlobSha: "s1", search: "drop()", replace: "" }] });
      const r2 = CS.applyLocally(del, { "a.js": { text: "A\ndrop()\nB\n", sha: "s1" } });
      assert(r2[0].changed && r2[0].after === "A\n\nB\n", "pure deletion failed");
      const amb = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", expectedBlobSha: "s1", search: "x", replace: "y" }] });
      assert(!CS.applyLocally(amb, { "a.js": { text: "xx", sha: "s1" } })[0].changed, "ambiguous SEARCH accepted");
      assert(cs.operations.length === 2, "fixture setup");
    });
    await test("ChangeSet idempotency marker + stable branch", () => {
      const cs = CS.create({ repo: "o/r", baseBranch: "main", issue: 5, title: "Fix empty config", operations: [{ path: "a.js", expectedBlobSha: "s1", oldText: "a", newText: "b" }] });
      assert(CS.branchName(cs) === CS.branchName(CS.create({ repo: "o/r", baseBranch: "main", issue: 5, title: "Fix empty config", operations: [{ path: "a.js", expectedBlobSha: "s1", oldText: "a", newText: "b" }] })), "unstable branch name");
      assert(CS.marker(cs).indexOf(cs.id) !== -1, "marker missing id");
    });
    await test("atomic PR: one commit for two files, stale SHA stops", async () => {
      const saved = {};
      ["getCommitSha", "api", "getTreeBySha", "getFile", "postIssueComment"].forEach((k) => { saved[k] = GH[k]; });
      const posts = [];
      try {
        GH.getCommitSha = async () => "base1";
        GH.getTreeBySha = async () => ({ tree: [{ path: "a.js", type: "blob", sha: "sa" }, { path: "b.js", type: "blob", sha: "sb" }], sha: "tree1" });
        GH.getFile = async (o, r, p) => ({ sha: p === "a.js" ? "sa" : "sb", text: "old_" + p, size: 10 });
        GH.postIssueComment = async () => ({});
        GH.api = async (method, path, body) => {
          if (method !== "GET") posts.push(method + " " + path);
          if (/^\/repos\/o\/r\/git\/commits\/base1$/.test(path)) return { sha: "base1", tree: { sha: "tree1" } };
          if (/\/git\/blobs$/.test(path)) return { sha: "blob_" + body.content.length };
          if (/\/git\/trees$/.test(path)) return { sha: "tree2" };
          if (/\/git\/commits$/.test(path)) return { sha: "commit2" };
          if (/\/git\/refs$/.test(path)) return { ref: body.ref };
          if (/\/pulls$/.test(path)) return { number: 9, html_url: "https://github.com/o/r/pull/9" };
          if (/\/pulls\?/.test(path)) return [];
          throw new Error("unexpected " + method + " " + path);
        };
        const good = CS.create({ repo: "o/r", baseBranch: "main", issue: 3, title: "Two files", baseCommit: "base1", operations: [
          { path: "a.js", expectedBlobSha: "sa", oldText: "old_a.js", newText: "new_a.js" },
          { path: "b.js", expectedBlobSha: "sb", oldText: "old_b.js", newText: "new_b.js" },
        ] });
        const out = await CS.publish(good, { reconcile: false });
        assert(posts.filter((x) => /\/git\/commits$/.test(x)).length === 1, "expected exactly one commit");
        assert(posts.filter((x) => /\/git\/refs$/.test(x)).length === 1, "expected exactly one branch");
        assert(out.pr.number === 9, "missing PR");
        posts.length = 0;
        const stale = CS.create({ repo: "o/r", baseBranch: "main", title: "Stale", operations: [{ path: "a.js", expectedBlobSha: "WRONG", oldText: "old_a.js", newText: "x" }] });
        let blocked = false;
        try { await CS.publish(stale, { reconcile: false }); } catch (e) { blocked = /stale/i.test(e.message); }
        assert(blocked, "stale SHA was not blocked");
        assert(posts.length === 0, "stale SHA created a mutation: " + posts.join(", "));
      } finally { Object.assign(GH, saved); }
    });
    await test("tool-call parse + selective fence stripping", () => {
      const txt = "Here is an example:\n```js\nconst x = 1;\n```\n\n```tool\n{\"name\":\"gh_tree\",\"arguments\":{\"owner\":\"o\",\"repo\":\"r\"}}\n```";
      const calls = AL.parseCalls(txt);
      assert(calls.length === 1 && calls[0].name === "gh_tree", "tool call not parsed");
      const visible = AL.stripCalls(txt);
      assert(visible.indexOf("const x = 1;") !== -1, "explanatory code fence was removed");
      assert(visible.indexOf("gh_tree") === -1, "tool call left in visible text");
    });
    await test("context budget enforcement", () => {
      const big = "PREAMBLE\n<CONTEXT>" + ("x".repeat(30000)) + "\n</CONTEXT>\n<MESSAGES>hi</MESSAGES>\nTASK: do it";
      const out = CB.enforce(big);
      assert(CB.tokens(out) <= CB.budget() + 40, "over budget: " + CB.tokens(out) + " > " + CB.budget());
      assert(out.indexOf("TASK: do it") !== -1, "TASK dropped");
    });
    await test("line diff summary", () => {
      const d = V.diffText("a\nb\nc", "a\nB\nc\nd");
      assert(d.added === 2 && d.removed === 1, "wrong diff counts");
    });
    await test("PerchDiff deterministic categories", () => {
      const d = window.PerchDiff.diff({ pjs: "hello", html: "<div>hi</div>", srcFiles: [{ path: "src/a.js", text: "a" }, { path: "src/b.bin", binary: true, data: new Uint8Array(10) }] },
        [{ path: "main.js", size: 5 }, { path: "index.html", size: 12 }, { path: "media/a.js", size: 1 }, { path: "extra.txt", size: 2 }]);
      assert(d.counts.missing === 1 && d.counts.mapped === 1 && d.counts.extra === 1, "unexpected diff counts: " + JSON.stringify(d.counts));
    });
    await test("RepoIndex chunking", () => {
      const cs = window.RepoIndex.chunkText("src/a.js", "function a(){}\n\nfunction b(){}\n", "sa");
      assert(cs.length >= 1 && cs[0].contentHash && cs[0].startLine === 1, "chunking failed");
    });
    await test("GHQueue 429 retry with Retry-After", async () => {
      const orig = GH.rawFetchDirect;
      let n = 0;
      try {
        GH.rawFetchDirect = async () => {
          n++;
          return n === 1
            ? new Response(JSON.stringify({ message: "secondary rate limit" }), { status: 429, headers: { "retry-after": "0.1", "content-type": "application/json" } })
            : new Response("ok", { status: 200 });
        };
        const r = await GHQueue.transport("https://api.github.com/repos/o/r", { noCache: true });
        assert(r.status === 200 && n === 2, "429 retry failed (calls=" + n + ")");
      } finally { GH.rawFetchDirect = orig; }
    });
    await test("no token in prompts or PR bodies", () => {
      const prompt = window.Agent.buildPrompt([], { repo: "o/r" }, "Explain");
      const cs = CS.create({ repo: "o/r", title: "t", operations: [{ path: "a.js", newText: "x" }] });
      assert(!/ghp_|github_pat_/.test(prompt + CS.marker(cs)), "credential-like string in prompt");
    });
    return { passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }

  // Nine mocked GitHub scenarios against the shipped queue + change-set APIs.
  async function runScenarios() {
    const out = [];
    const saveGH = {};
    const keys = ["rawFetchDirect", "apiFull", "api", "getCommitSha", "getTreeBySha", "getFile", "postIssueComment", "hasToken"];
    keys.forEach((k) => { saveGH[k] = GH[k]; });
    const tick = (name, fn) => (async () => {
      try { await fn(); out.push({ name, ok: true }); }
      catch (e) { out.push({ name, ok: false, detail: String((e && e.message) || e) }); }
    })();
    const json = (v, status, headers) => new Response(JSON.stringify(v), { status, headers: Object.assign({ "content-type": "application/json" }, headers || {}) });

    try {
      GH.hasToken = () => false;
      GHQueue.reset();

      await tick("queue: 429 with Retry-After succeeds", async () => {
        let n = 0;
        GH.rawFetchDirect = async () => ++n === 1
          ? json({ message: "secondary rate limit" }, 429, { "retry-after": "0.1" })
          : json({ ok: 1 }, 200);
        const r = await GHQueue.transport(GH.API + "/scenario/retry-" + Date.now(), { noCache: true });
        assert(r.ok && (await r.json()).ok === 1 && n === 2, "expected retry then success (attempts " + n + ")");
      });

      await tick("queue: 403 secondary stops with reset time", async () => {
        let n = 0;
        const reset = Math.floor(Date.now() / 1000) + 3600;
        GH.rawFetchDirect = async () => {
          n++;
          return json({ message: "You have exceeded a secondary rate limit" }, 403,
            { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) });
        };
        let err = null;
        try { await GHQueue.transport(GH.API + "/scenario/secondary-" + Date.now(), { noCache: true }); } catch (e) { err = e; }
        assert(err && err.status === 403 && err.rateLimited, "no 403 rate-limit error thrown");
        assert(/resets in/.test(err.message), "reset time missing: " + err.message);
        assert(n === 1, "retry storm: " + n + " attempts");
        GHQueue.reset();
      });

      await tick("queue: 500 then success (read retry)", async () => {
        let n = 0;
        GH.rawFetchDirect = async () => ++n === 1
          ? json({ message: "boom" }, 500)
          : json({ ok: 3 }, 200);
        const r = await GHQueue.transport(GH.API + "/scenario/500-" + Date.now(), { noCache: true });
        assert(r.ok && (await r.json()).ok === 3 && n === 2, "500 retry failed (attempts " + n + ")");
      });

      await tick("queue: 304 reuses ETag cache", async () => {
        let n = 0, sawIfNoneMatch = false, saw304 = false;
        const url = GH.API + "/repos/o/r/scenario/etag-" + Date.now();
        const before = GHQueue.status().cacheHits;
        GH.rawFetchDirect = async (u, opts) => {
          n++;
          const h = (opts && opts.headers) || {};
          if (h["If-None-Match"] === '"etag-1"') sawIfNoneMatch = true;
          if (n === 1) return json({ v: "cached-body" }, 200, { etag: '"etag-1"' });
          saw304 = true;
          return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
        };
        const a = await GHQueue.transport(url);
        const b = await GHQueue.transport(url);
        assert((await a.json()).v === "cached-body" && (await b.json()).v === "cached-body", "cache body missing");
        assert(sawIfNoneMatch && saw304, "If-None-Match/304 not exercised");
        assert(GHQueue.status().cacheHits > before, "cache hit not counted");
      });

      await tick("queue: paged() collects pages", async () => {
        GH.apiFull = async (method, path) => {
          const m = /[?&]page=(\d+)/.exec(path);
          const pg = m ? +m[1] : 1;
          const page = [{ id: 1 }, { id: 2 }, { id: 3 }].slice((pg - 1) * 2, pg * 2);
          const link = pg < 2 ? '<https://api.github.com/scenario/paged?page=2>; rel="next"' : "";
          return { ok: true, status: 200, data: page, headers: new Headers(link ? { link } : {}), text: JSON.stringify(page) };
        };
        const r = await GHQueue.paged("/scenario/paged", { perPage: 2, maxPages: 5 });
        assert(r.items.length === 3 && r.pages === 2 && r.truncated === false, "paged wrong: " + JSON.stringify(r));
      });

      // ---- Atomic ChangeSet scenarios against a mocked GitHub ----
      const state = {
        baseSha: "base0000000000000000000000000000000000000",
        files: { "a.txt": { sha: "shaA", text: "one\n" }, "b.txt": { sha: "shaB", text: "two\n" } },
        refs: {}, prs: [], blobs: 0, trees: 0, commits: 0, refsCreated: 0, pulls: 0, posts: [],
      };
      GH.hasToken = () => true;
      GH.getCommitSha = async (o, r, branch) => {
        if (branch === "main") return state.baseSha;
        if (state.refs[branch]) return state.refs[branch];
        const e = new Error("not found"); e.status = 404; throw e;
      };
      GH.getTreeBySha = async () => ({
        sha: "basetree",
        tree: Object.keys(state.files).map((path) => ({ path, type: "blob", sha: state.files[path].sha })),
      });
      GH.getFile = async (o, r, path) => {
        const f = state.files[path];
        if (!f) { const e = new Error("not found"); e.status = 404; throw e; }
        return { path, sha: f.sha, size: f.text.length, text: f.text };
      };
      GH.postIssueComment = async () => ({ ok: true });
      GH.api = async (method, path, body) => {
        if (method !== "GET") state.posts.push(method + " " + path);
        if (method === "GET" && /\/git\/commits\//.test(path)) return { sha: state.baseSha, tree: { sha: "basetree" } };
        if (method === "POST" && /\/git\/blobs$/.test(path)) return { sha: "blob" + (++state.blobs) };
        if (method === "POST" && /\/git\/trees$/.test(path)) return { sha: "tree" + (++state.trees) };
        if (method === "POST" && /\/git\/commits$/.test(path)) return { sha: "commit" + (++state.commits) };
        if (method === "POST" && /\/git\/refs$/.test(path)) {
          const name = String(body.ref || "").replace(/^refs\/heads\//, "");
          state.refs[name] = body.sha;
          state.refsCreated++;
          return { ref: body.ref, object: { sha: body.sha } };
        }
        if (method === "GET" && /\/pulls\?/.test(path)) return state.prs.slice();
        if (method === "POST" && /\/pulls$/.test(path)) {
          const pr = {
            number: 42 + state.pulls++,
            html_url: "https://github.com/o/r/pull/" + (42 + state.pulls - 1),
            title: body.title, body: body.body, state: "open", merged: false,
            head: { ref: body.head, sha: state.refs[body.head] }, base: { ref: body.base },
          };
          state.prs.push(pr);
          return pr;
        }
        throw new Error("unexpected mock call: " + method + " " + path);
      };

      let csOk = null;
      await tick("changeset: 2-file publish = 1 commit + 1 branch + 1 PR", async () => {
        csOk = window.ChangeSet.create({
          repo: "o/r", baseBranch: "main", title: "Fix both files", issue: 5,
          operations: [
            { type: "update", path: "a.txt", expectedBlobSha: "shaA", oldText: "one\n", newText: "ONE\n" },
            { type: "update", path: "b.txt", expectedBlobSha: "shaB", oldText: "two\n", newText: "TWO\n" },
          ],
        });
        const res = await window.ChangeSet.publish(csOk);
        assert(res.pr.number === 42 && state.blobs === 2 && state.trees === 1 && state.commits === 1 && state.refsCreated === 1 && state.pulls === 1,
          "expected 2 blobs / 1 tree / 1 commit / 1 ref / 1 PR, got " + JSON.stringify({ b: state.blobs, t: state.trees, c: state.commits, r: state.refsCreated, p: state.pulls }));
        assert(res.pr.body.indexOf(window.ChangeSet.marker(csOk)) !== -1, "marker missing from PR body");
        assert(/Fixes #5/.test(res.pr.body), "Fixes #5 missing");
      });

      await tick("changeset: retry is idempotent (no second PR/commit)", async () => {
        assert(csOk, "previous scenario did not run");
        const before = JSON.stringify([state.blobs, state.trees, state.commits, state.refsCreated, state.pulls]);
        const res = await window.ChangeSet.publish(csOk);
        const after = JSON.stringify([state.blobs, state.trees, state.commits, state.refsCreated, state.pulls]);
        assert(res.reused === true && res.pr.number === 42, "retry did not reuse PR");
        assert(before === after, "retry made new writes: " + before + " -> " + after);
      });

      await tick("changeset: stale SHA stops before any write", async () => {
        const before = state.posts.length;
        const cs = window.ChangeSet.create({ repo: "o/r", title: "Stale edit test", operations: [{ type: "update", path: "a.txt", expectedBlobSha: "WRONG", oldText: "one\n", newText: "x" }] });
        let err = null;
        try { await window.ChangeSet.publish(cs); } catch (e) { err = e; }
        assert(err && /stale/i.test(err.message), "expected stale-SHA error, got " + (err && err.message));
        assert(state.posts.length === before, "a write happened despite stale SHA");
      });

      await tick("changeset: secret-bearing commit blocked", async () => {
        const before = state.posts.length;
        const cs = window.ChangeSet.create({ repo: "o/r", title: "Leak", operations: [{ type: "add", path: "leak.txt", newText: "key=" + "ghp_" + "B".repeat(24) }] });
        const v = window.ChangeSet.validate(cs);
        assert(!v.ok && v.hasSecrets, "secret not blocked by validate");
        let err = null;
        try { await window.ChangeSet.publish(cs); } catch (e) { err = e; }
        assert(err && /secret/i.test(err.message), "publish did not block secret");
        assert(state.posts.length === before, "a write happened despite secret");
      });

      await tick("changeset: inverse with fresh base texts makes one revert commit", async () => {
        const original = window.ChangeSet.create({ repo: "o/r", baseBranch: "main", title: "Update a",
          operations: [{ type: "update", path: "a.txt", expectedBlobSha: "shaA", oldText: "one\n", newText: "ONE\n" }] });
        const savedGetFile = GH.getFile;
        GH.getFile = async (o, r, path) => ({ path, sha: "shaA2", size: 4, text: path === "a.txt" ? "ONE\n" : "two\n" });
        const postsBefore = state.posts.length;
        try {
          const inv = window.ChangeSet.inverse(original, { "a.txt": "ONE\n" });
          const res = await window.ChangeSet.publish(inv);
          assert(res.pr.title === "Revert: Update a", "revert PR title wrong");
          assert(state.posts.slice(postsBefore).filter((x) => x.startsWith("POST") && /\/git\/commits$/.test(x)).length === 1, "revert created != 1 commit");
        } finally { GH.getFile = savedGetFile; }
      });

      await tick("changeset: closed PR is not reused; deleteBranch encodes ref path", async () => {
        const savedApi = GH.api;
        let deleted = "";
        GH.api = async (method, path, body) => {
          if (method === "DELETE") { deleted = path; return {}; }
          if (method === "GET" && /\/pulls\?/.test(path)) {
            return [{ state: "closed", merged: false, body: window.ChangeSet.marker(csOk), number: 42 }];
          }
          return savedApi(method, path, body);
        };
        try {
          const found = await window.ChangeSet.findExisting(csOk);
          assert(found && !found.pr, "closed PR was treated as published");
          await window.ChangeSet.deleteBranch("o", "r", "ohl/issue-5-fix-x-1234abcd");
          assert(deleted === "/repos/o/r/git/refs/heads/ohl/issue-5-fix-x-1234abcd", "bad ref path: " + deleted);
        } finally { GH.api = savedApi; }
      });
    } finally {
      Object.assign(GH, saveGH);
      GHQueue.reset();
    }
    return { total: out.length, passed: out.filter((r) => r.ok).length, failed: out.filter((r) => !r.ok).length, scenarios: out };
  }

  function diagnosticsHtml(fixtures, scenarios) {
    const f = fixtures || { passed: 0, failed: 0, results: [] };
    const s = scenarios || { passed: 0, failed: 0, scenarios: [] };
    const row = (r) => "<div>" + (r.ok ? "✅" : "❌") + " " + String(r.name || "").replace(/</g, "&lt;")
      + (r.ok ? "" : " <span class='err small'>" + String(r.detail || r.error || "").replace(/</g, "&lt;") + "</span>") + "</div>";
    const q = GHQueue.status();
    const cb = ContextBudget.status();
    const idx = RepoIndex.status();
    return "<div class='panel'><b>Pure-module fixtures: " + f.passed + " passed, " + f.failed + " failed</b><div style='margin-top:6px'>"
      + (f.results || []).map(row).join("") + "</div></div>"
      + "<div class='panel' style='margin-top:8px'><b>Mocked GitHub scenarios: " + s.passed + " passed, " + s.failed + " failed</b><div style='margin-top:6px'>"
      + (s.scenarios || []).map(row).join("") + "</div></div>"
      + "<hr><b>Runtime status</b><div class='small muted' style='margin-top:6px'>"
      + "API: " + (q.quotaLabel || "no quota headers yet") + " · calls " + GH.stats.calls + " · retries " + q.retries + " · ETag hits " + q.cacheHits + "<br>"
      + "Context budget: " + cb.idealMaxContextTokens + " recommended (" + cb.effectiveBudget + " effective, " + (cb.real ? "plugin meta" : "fallback") + ")<br>"
      + "Index: " + (idx.repo || "none") + " @ " + (idx.commitSha || "—") + " · " + idx.files + " files / " + idx.chunks + " chunks"
      + "</div>";
  }

  window.SelfTest = { runFixtures, runScenarios, diagnosticsHtml };
})();
