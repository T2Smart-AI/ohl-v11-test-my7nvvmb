// AgentTools — real tools the chat agent can call (ReAct loop in agent-loop.js).
// Reads run immediately with SHA-bound leases. Writes go through ChangeSet
// (validation, secret scan, stale-SHA check, atomic PR) and require approval.
// The model never sees the token; it proposes name+arguments only.
(function () {
  "use strict";

  const WRITE_TOOLS = ["gh_updateFile", "gh_openPR", "gh_createIssue", "gh_comment"];
  const MAX_FILE_CHARS = 15000;
  const readKeys = new Map(); // "owner/repo@branch:path" -> blobSha

  function key(o, r, b, p) {
    return (o + "/" + r + "@" + (b || "main") + ":" + p).toLowerCase();
  }
  function lease(o, r, b, p, sha) { readKeys.set(key(o, r, b, p), sha || null); }
  function hasLease(o, r, b, p) { return readKeys.has(key(o, r, b, p)); }
  function leaseSha(o, r, b, p) { return readKeys.get(key(o, r, b, p)); }

  const DEFS = [
    { name: "repo_outline", args: "{}", desc: "List directories, important files, and symbol-like headings from the SHA-keyed RepoIndex." },
    { name: "repo_search", args: "{query, pathFilter?, limit?}", desc: "Ranked lexical code search over the indexed repo; returns path:startLine-endLine, contentHash and ranked snippets." },
    { name: "repo_read", args: "{path, startLine?, endLine?}", desc: "Read a bounded line slice from the indexed repo and create a SHA-bound read lease for writes." },
    { name: "perch_fetch", args: "{project}", desc: "Fetch a LIVE Perchance project source (main.pjs, index.html, src/*, imports). {project: name or perchance.org URL}. Returns file list + sizes + quickHash." },
    { name: "gh_tree", args: "{owner, repo, branch}", desc: "List repo file tree (paths+size+blobSha, recursive, cap 6000)." },
    { name: "gh_file", args: "{owner, repo, path, branch}", desc: "Read one repo file (text capped, plus sha+size). Creates a SHA-bound read lease required for later writes." },
    { name: "gh_updateFile", args: "{owner, repo, path, newText, message?, branch?}", desc: "WRITE: propose a full-file replacement as an atomic PR (ChangeSet). Requires a prior gh_file read of the same path+SHA. Needs token Contents:write." },
    { name: "gh_openPR", args: "{owner, repo, base, issue, title, blocks:[{file, search, replace}], verify}", desc: "WRITE: surgical multi-file fix via exact-once SEARCH/REPLACE blocks -> ONE atomic commit + PR 'Fixes #issue'. Each file needs a prior gh_file read. Needs token Contents:write." },
    { name: "gh_createIssue", args: "{owner, repo, title, body}", desc: "WRITE: open an issue (secret-scanned). Needs token Issues:write." },
    { name: "gh_comment", args: "{owner, repo, number, body}", desc: "WRITE: comment on an issue/PR (secret-scanned). Needs token Issues:write." },
  ];

  function specText() {
    return DEFS.map((d) => "- " + d.name + " " + d.args + ": " + d.desc).join("\n");
  }

  function trunc(s, n) {
    s = String(s == null ? "" : s);
    return s.length > n ? s.slice(0, n) + "\n…[truncated " + (s.length - n) + " chars]" : s;
  }

  function secretGate(label, text) {
    const hits = window.Validators.scanSecrets("", text);
    return hits.length ? label + ": blocked by secret scan (" + hits.join(", ") + ")" : null;
  }

  async function execute(name, a) {
    a = a || {};
    try {
      switch (name) {
        case "repo_outline": {
          if (!window.RepoIndex) return { ok: false, error: "repo_outline: index unavailable" };
          return { ok: true, result: await window.RepoIndex.outline(a) };
        }
        case "repo_search": {
          if (!window.RepoIndex) return { ok: false, error: "repo_search: index unavailable" };
          if (!a.query) return { ok: false, error: "repo_search: query required" };
          return { ok: true, result: await window.RepoIndex.search(a) };
        }
        case "repo_read": {
          if (!window.RepoIndex) return { ok: false, error: "repo_read: index unavailable" };
          if (!a.path) return { ok: false, error: "repo_read: path required" };
          const r = await window.RepoIndex.read(a);
          if (r.ok && r.sha) {
            const [o, repo] = String(a.repo || (window.RepoIndex.current && window.RepoIndex.current.repo) || "").split("/");
            if (o && repo) lease(o, repo, a.branch || (window.RepoIndex.current && window.RepoIndex.current.branch), a.path, r.sha);
          }
          return { ok: true, result: r };
        }
        case "perch_fetch": {
          const project = window.Perch.escName(a.project || "");
          if (!project) return { ok: false, error: "perch_fetch: invalid project (use a name or https://perchance.org/name URL)" };
          const html = await window.Perch.downloadExport(project);
          const parsed = window.Perch.parseSingleFile(html);
          if (!parsed) return { ok: false, error: "perch_fetch: unreadable export (private/renamed/deleted?)" };
          const srcRes = await window.Perch.downloadSrcFiles(parsed.srcManifest, () => {});
          const files = [{ path: "main.pjs", chars: (parsed.pjs || "").length }, { path: "index.html", chars: (parsed.html || "").length }];
          const texts = {};
          texts["main.pjs"] = parsed.pjs || "";
          texts["index.html"] = parsed.html || "";
          Object.keys(srcRes.bytes).forEach((full) => {
            const v = srcRes.bytes[full];
            if (v.data) {
              if (window.Perch.looksBinary(v.data)) files.push({ path: full, binary: true, bytes: v.data.length });
              else { const t = new TextDecoder().decode(v.data); files.push({ path: full, chars: t.length }); texts[full] = t; }
            } else files.push({ path: full, empty: true, why: v.reason });
          });
          const srcTexts = Object.keys(texts).filter((k) => k !== "main.pjs" && k !== "index.html").map((k) => texts[k]);
          const imports = window.Perch.listImportNames(parsed.pjs, parsed.html, srcTexts);
          PerchCache.set(parsed.name || project, { pjs: parsed.pjs, html: parsed.html, texts, imports, quickHash: window.Perch.quickHash(parsed) });
          return { ok: true, result: { name: parsed.name || project, files, imports, quickHash: window.Perch.quickHash(parsed), failed: srcRes.failed } };
        }
        case "gh_tree": {
          if (!a.owner || !a.repo) return { ok: false, error: "gh_tree: owner+repo required" };
          const t = await window.GH.getTree(a.owner, a.repo, a.branch || "main");
          const blobs = (t.tree || []).filter((n) => n.type === "blob").slice(0, 6000);
          return { ok: true, result: { sha: t.sha, files: blobs.map((n) => ({ path: n.path, size: n.size || 0, sha: n.sha })), truncated: !!t.truncated } };
        }
        case "gh_file": {
          if (!a.owner || !a.repo || !a.path) return { ok: false, error: "gh_file: owner+repo+path required" };
          const vp = window.Validators.validatePath(a.path);
          if (!vp.ok) return { ok: false, error: "gh_file: " + vp.reason };
          const f = await window.GH.getFile(a.owner, a.repo, vp.path, a.branch || "main");
          if (f.dir) return { ok: false, error: "gh_file: " + vp.path + " is a directory" };
          if (f.tooBig) return { ok: false, error: "gh_file: too big (" + f.size + "B) to preview" };
          lease(a.owner, a.repo, a.branch, vp.path, f.sha);
          return { ok: true, result: { path: vp.path, sha: f.sha, size: f.size, text: trunc(f.text || "", MAX_FILE_CHARS) } };
        }
        case "gh_updateFile": {
          const content = a.newText != null ? a.newText : a.content;
          if (!a.owner || !a.repo || !a.path || content == null || !a.message) return { ok: false, error: "gh_updateFile: owner+repo+path+newText+message required" };
          if (!window.GH.hasToken()) return { ok: false, error: "gh_updateFile: DENIED — no GitHub token connected" };
          const vp = window.Validators.validatePath(a.path);
          if (!vp.ok) return { ok: false, error: "gh_updateFile: " + vp.reason };
          if (!hasLease(a.owner, a.repo, a.branch, vp.path)) return { ok: false, error: "gh_updateFile: DENIED (read-before-write) — gh_file " + vp.path + " first, then retry" };
          const branch = a.branch || "main";
          const fresh = await window.GH.getFile(a.owner, a.repo, vp.path, branch).catch(() => null);
          if (!fresh || !fresh.sha) return { ok: false, error: "gh_updateFile: " + vp.path + " missing on " + branch };
          const expected = leaseSha(a.owner, a.repo, a.branch, vp.path);
          if (expected && expected !== fresh.sha) return { ok: false, error: "gh_updateFile: DENIED (stale lease) — " + vp.path + " changed on " + branch + "; gh_file it again" };
          const cs = window.ChangeSet.create({
            repo: a.owner + "/" + a.repo, baseBranch: branch, title: String(a.message),
            operations: [{ type: "update", path: vp.path, expectedBlobSha: fresh.sha, oldText: fresh.text || "", newText: String(content) }],
          });
          const out = await window.ChangeSet.publish(cs);
          return { ok: true, result: { branch: out.branch, commit: out.commitSha, pr: out.pr.number, url: out.url, reused: !!out.reused } };
        }
        case "gh_openPR": {
          if (!a.owner || !a.repo || !a.issue || !a.title || !Array.isArray(a.blocks) || !a.blocks.length) return { ok: false, error: "gh_openPR: owner+repo+issue+title+blocks[] required" };
          if (!window.GH.hasToken()) return { ok: false, error: "gh_openPR: DENIED — no GitHub token connected" };
          const base = a.base || "main";
          const paths = [...new Set(a.blocks.map((b) => b.file))];
          for (const p of paths) {
            const vp = window.Validators.validatePath(p);
            if (!vp.ok) return { ok: false, error: "gh_openPR: " + vp.reason };
            if (!hasLease(a.owner, a.repo, a.base, p)) return { ok: false, error: "gh_openPR: DENIED (read-before-write) — gh_file these first: " + paths.filter((x) => !hasLease(a.owner, a.repo, a.base, x)).join(", ") };
          }
          const fresh = [];
          for (const p of paths) {
            try {
              const f = await window.GH.getFile(a.owner, a.repo, p, base);
              fresh.push({ path: p, text: f.text || "", sha: f.sha });
            } catch (e) { return { ok: false, error: "gh_openPR: " + p + " not on " + base + " (" + (e.message || e) + ") — only edits supported" }; }
          }
          const parsed = { blocks: a.blocks.map((b) => ({ file: b.file, search: String(b.search || ""), replace: String(b.replace == null ? "" : b.replace) })) };
          const results = window.Resolver.applyBlocks(fresh, parsed.blocks);
          const bad = results.filter((x) => !x.changed);
          if (bad.length) return { ok: false, error: "gh_openPR: blocks failed to apply: " + bad.map((x) => x.path + " (" + x.errors.join("; ") + ")").join(" | ") };
          const cs = window.ChangeSet.create({
            repo: a.owner + "/" + a.repo, baseBranch: base, issue: +a.issue, title: String(a.title), verify: String(a.verify || ""),
            operations: results.map((x) => ({ type: "update", path: x.path, expectedBlobSha: x.sha, oldText: x.before, newText: x.after })),
          });
          const out = await window.ChangeSet.publish(cs);
          return { ok: true, result: { branch: out.branch, pr: out.pr.number, url: out.url, commit: out.commitSha, reused: !!out.reused } };
        }
        case "gh_createIssue": {
          if (!a.owner || !a.repo || !a.title) return { ok: false, error: "gh_createIssue: owner+repo+title required" };
          if (!window.GH.hasToken()) return { ok: false, error: "gh_createIssue: DENIED — no GitHub token connected" };
          const bad = secretGate("gh_createIssue", String(a.title) + "\n" + String(a.body || ""));
          if (bad) return { ok: false, error: bad };
          const c = await window.GH.createIssue(a.owner, a.repo, String(a.title), String(a.body || ""));
          return { ok: true, result: { number: c.number, url: c.html_url } };
        }
        case "gh_comment": {
          if (!a.owner || !a.repo || !a.number || !a.body) return { ok: false, error: "gh_comment: owner+repo+number+body required" };
          if (!window.GH.hasToken()) return { ok: false, error: "gh_comment: DENIED — no GitHub token connected" };
          const bad = secretGate("gh_comment", a.body);
          if (bad) return { ok: false, error: bad };
          await window.GH.postIssueComment(a.owner, a.repo, +a.number, String(a.body));
          return { ok: true, result: { commented: +a.number } };
        }
        default:
          return { ok: false, error: "unknown tool '" + name + "'. Available: " + DEFS.map((d) => d.name).join(", ") };
      }
    } catch (e) {
      return { ok: false, error: name + " ERROR: " + String((e && e.message) || e).slice(0, 300) };
    }
  }

  const PerchCache = {
    _m: {},
    set(k, v) { this._m[String(k).toLowerCase()] = v; },
    get(k) { return this._m[String(k || "").toLowerCase()] || null; },
  };

  window.AgentTools = { DEFS, WRITE_TOOLS, execute, specText, PerchCache, leases: readKeys, lease, hasLease, leaseSha };
})();
