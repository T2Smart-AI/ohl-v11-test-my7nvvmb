// RepoIndex — deterministic SHA-keyed repository index and lexical retrieval.
// Cached in kv-plugin by repo@commitSha so re-asking after reload costs zero file downloads.
(function () {
  "use strict";

  const MAX_FILES = 250;
  const MAX_FILE_BYTES = 200000;
  const MAX_CHUNK_LINES = 60;
  const CHUNK_CHARS = 6000;
  const V = () => window.Validators;
  const current = { repo: "", branch: "", commitSha: "", chunks: [], files: {}, tags: {}, builtAt: 0 };

  function fnv(s) {
    let h = 0x811c9dc5;
    const t = String(s == null ? "" : s);
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function tagsFor(path) {
    const p = String(path || "").toLowerCase();
    const tags = ["source"];
    if (/(^|\/)(test|tests|spec|__tests__|\.test\.|\.spec\.|_test\.py|test_)/.test(p)) tags.push("test");
    if (/(^|\/)(readme|docs\/|documentation|contributing|changelog)/.test(p) || /\.md$/i.test(p)) tags.push("docs");
    if (/\.github\/workflows\/|ci\.yml|travis|circleci/i.test(p)) tags.push("ci");
    if (/(package\.json|pyproject\.toml|requirements|tsconfig|vite\.config|webpack|\.env\.example|dockerfile|composer\.json|cargo\.toml)/i.test(p)) tags.push("config");
    return tags;
  }

  function priority(path) {
    const p = String(path || "").toLowerCase();
    if (/^readme|^package\.json|^src\/|^index\.|^main\./.test(p)) return 0;
    if (/\.test\.|\.spec\.|^tests?\//.test(p)) return 1;
    if (/^docs\/|\.md$|\.github\/workflows\//.test(p)) return 2;
    return 3;
  }

  function chunkText(path, text, sha) {
    const lines = String(text || "").split("\n");
    const tags = tagsFor(path);
    const out = [];
    let start = 0;
    for (let i = 0; i <= lines.length; i++) {
      const boundary = i === lines.length || (i > start && (lines[i] === "" || /^(#{1,4}\s|(export\s)?(async\s)?(function|class|def|const|interface|type)\s)/.test(lines[i])));
      if (boundary && (i - start >= MAX_CHUNK_LINES || (i - start >= 8 && lines.slice(start, i).join("\n").length >= CHUNK_CHARS) || i === lines.length)) {
        const body = lines.slice(start, i).join("\n").trimEnd();
        if (body.length) out.push({
          path, startLine: start + 1, endLine: i, text: body.slice(0, CHUNK_CHARS + 500),
          contentHash: fnv(body), tags, sha,
        });
        start = i;
      }
    }
    return out;
  }

  async function cacheKey(owner, repo, sha) { return owner + "/" + repo + "@" + sha; }

  async function loadCache(key) {
    try { if (window.root && window.root.kv && window.root.kv.repoIndex) return await window.root.kv.repoIndex.get(key); } catch (e) {}
    return null;
  }
  async function saveCache(key, data) {
    try {
      if (window.root && window.root.kv && window.root.kv.repoIndex) {
        await window.root.kv.repoIndex.set(key, data);
        const keys = await window.root.kv.repoIndex.keys();
        const repo = key.split("@")[0];
        const stale = keys.filter((k) => k.startsWith(repo + "@") && k !== key);
        for (const k of stale) await window.root.kv.repoIndex.delete(k);
      }
    } catch (e) {}
  }

  async function ensure(owner, repo, branch, opts) {
    opts = opts || {};
    const sha = opts.commitSha || await window.GH.getCommitSha(owner, repo, branch || "main");
    if (!opts.force && current.repo === owner + "/" + repo && current.branch === branch && current.commitSha === sha && current.chunks.length) return current;
    const key = await cacheKey(owner, repo, sha);
    const cached = opts.force ? null : await loadCache(key);
    if (cached && Array.isArray(cached.chunks) && cached.chunks.length) {
      Object.assign(current, cached, { repo: owner + "/" + repo, branch, commitSha: sha, builtAt: Date.now() });
      return current;
    }
    const tree = await window.GH.getTreeBySha(owner, repo, sha);
    if (tree.truncated) throw new Error("Repo tree truncated — cannot index fully");
    const blobs = (tree.tree || []).filter((n) => n.type === "blob" && (n.size || 0) <= MAX_FILE_BYTES && !V().BINARY_EXT.has(V().extOf(n.path)));
    blobs.sort((a, b) => priority(a.path) - priority(b.path) || (a.path.split("/").length - b.path.split("/").length) || (a.size - b.size));
    const picked = blobs.filter((n) => !/^(node_modules|dist|build|\.next|vendor|coverage)\//.test(n.path) && !/\.min\.js$|\.map$/.test(n.path)).slice(0, opts.maxFiles || MAX_FILES);

    const files = {};
    const chunks = [];
    let idx = 0;
    async function worker() {
      while (idx < picked.length) {
        const f = picked[idx++];
        let text = "";
        try { text = await window.GH.rawFile(owner, repo, f.path, sha); } catch (e) { continue; }
        if (V().scanSecrets(f.path, text).length) continue;
        files[f.path] = { sha: f.sha, size: f.size || text.length, tags: tagsFor(f.path) };
        chunks.push.apply(chunks, chunkText(f.path, text, f.sha));
      }
    }
    await Promise.all(Array.from({ length: Math.min(6, picked.length) }, worker));
    Object.assign(current, { repo: owner + "/" + repo, branch, commitSha: sha, chunks, files, tags: tagsFor, builtAt: Date.now() });
    await saveCache(key, { chunks, files, commitSha: sha });
    return current;
  }

  function terms(q) {
    return String(q || "").toLowerCase().split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 2).slice(0, 12);
  }

  function search(opts) {
    opts = opts || {};
    const ts = terms(opts.query);
    const limit = Math.min(12, Math.max(1, +(opts.limit || 6)));
    if (!ts.length || !current.chunks.length) return { hits: [], indexedFiles: Object.keys(current.files).length, commitSha: current.commitSha, note: !ts.length ? "no terms" : "index empty" };
    const pf = String(opts.pathFilter || "").toLowerCase();
    const q = String(opts.query || "").toLowerCase();
    const hits = [];
    for (const c of current.chunks) {
      if (pf && !c.path.toLowerCase().includes(pf)) continue;
      const lp = c.path.toLowerCase(), lt = c.text.toLowerCase();
      let score = 0;
      for (const t of ts) {
        if (lp.includes(t)) score += 4;
        if (lt.includes(t)) score += 2;
        if (new RegExp("\\b" + t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(lt)) score += 1;
      }
      if (q.length >= 4 && lt.includes(q)) score += 5;
      if (c.tags.includes("test")) score += 0.5;
      if (score > 0) hits.push({ path: c.path, startLine: c.startLine, endLine: c.endLine, contentHash: c.contentHash, score: +score.toFixed(1), tags: c.tags, text: c.text.slice(0, 1200) });
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return { hits: hits.slice(0, limit), totalMatches: hits.length, indexedFiles: Object.keys(current.files).length, commitSha: current.commitSha };
  }

  function read(opts) {
    const path = String(opts && opts.path || "");
    const vp = V().validatePath(path);
    if (!vp.ok) return { ok: false, error: vp.reason };
    const c = current.chunks.filter((x) => x.path === vp.path);
    if (!c.length) return { ok: false, error: "path not in index (run repo_outline/repo_search first, or gh_file)" };
    const start = Math.max(1, +(opts.startLine || c[0].startLine));
    const end = Math.min(c[c.length - 1].endLine, +(opts.endLine || Math.min(start + 199, c[c.length - 1].endLine)));
    const allLines = [];
    c.forEach((chunk) => {
      const offset = chunk.startLine - 1;
      chunk.text.split("\n").forEach((ln, i) => { allLines[offset + i] = ln; });
    });
    const picked = allLines.slice(start - 1, end).join("\n").slice(0, 8000);
    const f = current.files[vp.path] || {};
    return {
      ok: true, path: vp.path, startLine: start, endLine: start + picked.split("\n").length - 1,
      sha: f.sha || null, contentHash: fnv(picked), text: picked,
      citation: vp.path + ":" + start + "-" + (start + picked.split("\n").length - 1),
    };
  }

  function outline() {
    const files = Object.keys(current.files);
    const dirs = [...new Set(files.map((p) => p.split("/")[0]))].slice(0, 40);
    const important = files.filter((p) => /^(readme|package\.json|pyproject\.toml|index\.|main\.|\.github\/workflows\/)/i.test(p)).slice(0, 20);
    const heads = current.chunks.filter((c) => /^(#{1,4}\s|(export\s)?(async\s)?(function|class|def)\s)/m.test(c.text))
      .slice(0, 20).map((c) => c.path + ":" + c.startLine + " " + (c.text.match(/^(#{1,4}\s|(export\s)?(async\s)?(function|class|def)\s.*)/m) || [""])[0].slice(0, 80));
    return { repo: current.repo, branch: current.branch, commitSha: current.commitSha, indexedFiles: files.length, chunks: current.chunks.length, dirs, important, heads };
  }

  function status() {
    return { repo: current.repo, branch: current.branch, commitSha: current.commitSha, files: Object.keys(current.files).length, chunks: current.chunks.length };
  }

  function clear() {
    Object.assign(current, { repo: "", branch: "", commitSha: "", chunks: [], files: {}, builtAt: 0 });
  }

  window.RepoIndex = { ensure, search, read, outline, status, clear, chunkText, tagsFor, fnv, MAX_FILES };
})();
