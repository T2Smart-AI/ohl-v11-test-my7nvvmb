// Repo Pack (repomix-inspired) — pack a GitHub repo into one AI-friendly text.
// Remote-first: file list via Trees API, bodies via raw.githubusercontent (no API quota),
// API fallback per file. Secret-looking files are excluded, never shipped to the LLM.
(function () {
  const DEFAULT_EXCLUDES = [/^node_modules\//, /^dist\//, /^build\//, /^\.next\//, /^vendor\//,
    /^coverage\//, /\.min\.js$/, /\.map$/, /^(captures|images|assets)\/.*\.(png|jpg|jpeg|gif|webp|ico|mp4|mov|pdf|zip)$/i];
  const V = () => window.Validators;
  const BINARY_EXT = V().BINARY_EXT;
  const SECRET_RES = V().SECRET_RES;
  const SECRET_NAMES = V().SECRET_NAMES;

  function extOf(p) { const m = /\.([^.\/]{1,8})$/.exec(p); return m ? m[1].toLowerCase() : ""; }
  function estTokens(chars) { return Math.ceil(chars / 4); }

  function matchAny(res, s) { return res.some((re) => re.test(s)); }

  async function fetchText(url) {
    const r = await window.GH.rawFetch(url);
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  }

  // concurrency-limited map
  async function pmap(items, n, fn, onTick) {
    const out = new Array(items.length);
    let i = 0, done = 0;
    async function worker() {
      while (i < items.length) {
        const k = i++;
        try { out[k] = { ok: true, v: await fn(items[k], k) }; }
        catch (e) { out[k] = { ok: false, e: String((e && e.message) || e) }; }
        done++; if (onTick) onTick(done, items.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
    return out;
  }

  async function build(owner, repo, branch, opts) {
    opts = opts || {};
    const maxFileBytes = opts.maxFileBytes || 200000;
    const maxFiles = opts.maxFiles || 300;
    const maxChars = opts.maxChars || 400000;
    const format = opts.format || "markdown";
    const extraExcludes = (opts.exclude || "").split(",").map((s) => s.trim()).filter(Boolean).map(globToRegExp);
    const includeRes = (opts.include || "").split(",").map((s) => s.trim()).filter(Boolean).map(globToRegExp);
    const onProgress = opts.onProgress || function () {};

    const tree = await window.GH.getTree(owner, repo, branch);
    if (tree.truncated) throw new Error("Tree is truncated — repo too large to pack fully.");
    let blobs = (tree.tree || []).filter((n) => n.type === "blob");

    const files = [], skipped = [];
    for (const n of blobs) {
      const p = n.path;
      const ex = extOf(p);
      let why = "";
      if (BINARY_EXT.has(ex)) why = "binary";
      else if ((n.size || 0) > maxFileBytes) why = "too big (" + n.size + "B)";
      else if (matchAny(DEFAULT_EXCLUDES, p) || matchAny(extraExcludes, p)) why = "excluded";
      else if (matchAny(SECRET_NAMES, p)) why = "secret-like name";
      else if (includeRes.length && !matchAny(includeRes, p)) why = "not in include filter";
      if (why) skipped.push({ path: p, why });
      else files.push({ path: p, size: n.size || 0 });
    }
    // priority: docs/config first, then shallow+small
    const prio = (p) => (/^(README|CONTRIBUTING|LICENSE|CHANGELOG|package\.json|pyproject|index\.|src\/|js\/)/i.test(p) ? 0 : 1);
    files.sort((a, b) => (prio(a.path) - prio(b.path)) || (a.path.split("/").length - b.path.split("/").length) || (a.size - b.size));
    const picked = files.slice(0, maxFiles);
    const deferred = files.slice(maxFiles);

    let chars = 0;
    const rawBase = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + encodeURIComponent(branch) + "/";
    const results = await pmap(picked, 6, async (f) => {
      let text = "";
      try { text = await fetchText(rawBase + f.path.split("/").map(encodeURIComponent).join("/")); }
      catch (e) {
        // API fallback (counts against rate limit, but rare)
        const g = await window.GH.getFile(owner, repo, f.path, branch);
        text = g.text || "";
      }
      return text;
    }, onProgress);

    const included = [];
    for (let k = 0; k < picked.length; k++) {
      const f = picked[k], r = results[k];
      if (!r.ok) { skipped.push({ path: f.path, why: "fetch failed: " + r.e }); continue; }
      let text = String(r.v);
      const hit = SECRET_RES.find((re) => re.test(text));
      if (hit) { skipped.push({ path: f.path, why: "secret-like content" }); continue; }
      if (chars + text.length > maxChars) { skipped.push({ path: f.path, why: "pack char budget" }); continue; }
      chars += text.length;
      included.push({ path: f.path, text });
    }
    deferred.forEach((f) => skipped.push({ path: f.path, why: "file-count cap" }));

    return { text: render(format, owner, repo, branch, included), included, skipped, stats: { chars, files: included.length, skipped: skipped.length, estTokens: estTokens(chars) } };
  }

  function fenceFor(path) {
    const e = extOf(path);
    if (/^(js|jsx|ts|tsx|mjs|cjs|json|html|css|py|rb|go|rs|java|c|cpp|h|sh|yml|yaml|toml|md|sql|vue|svelte)$/.test(e)) return e;
    return "";
  }

  function escXml(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  function render(format, owner, repo, branch, included) {
    const head = "Repo pack: " + owner + "/" + repo + "@" + branch + " (" + included.length + " files)";
    if (format === "xml") {
      return "<repo name=\"" + escXml(owner + "/" + repo) + "\" branch=\"" + escXml(branch) + "\">\n"
        + included.map((f) => "<file path=\"" + escXml(f.path) + "\"><content>" + escXml(f.text).replace(/\n$/, "") + "</content></file>").join("\n")
        + "\n</repo>";
    }
    if (format === "plain") {
      return head + "\n\n" + included.map((f) => "===== FILE: " + f.path + " =====\n" + f.text.replace(/\n$/, "")).join("\n\n");
    }
    return "# " + head + "\n\n" + included.map((f) => "## File: `" + f.path + "`\n```" + fenceFor(f.path) + "\n" + f.text.replace(/\n$/, "") + "\n```").join("\n\n");
  }

  function globToRegExp(glob) {
    // tiny glob: * matches within segment, ** matches everything
    let re = "^" + glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\x00").replace(/\*/g, "[^/]*").replace(/\x00/g, ".*") + "$";
    return new RegExp(re);
  }

  function download(text, filename) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function copy(text) {
    await navigator.clipboard.writeText(text);
  }

  window.Pack = { build, estTokens, download, copy, DEFAULT_DESC: "node_modules, dist, build, binaries, secrets auto-excluded" };
})();
