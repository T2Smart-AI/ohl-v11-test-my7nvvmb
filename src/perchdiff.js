// PerchDiff — deterministic Perchance-source vs GitHub-repo comparator.
// No LLM: file-list mapping + link/plugin scans + size drift.
// The agent only turns this structured result into prose.
(function () {
  "use strict";

  const GENERATED_OK = new Set([
    ".nojekyll", "404.html", "README.md", "LICENSE", ".gitignore",
    "adapters.js", "perchance-runtime.js", "main.js",
    "docs/ARCHITECTURE.md", ".perchance-source.json",
  ]);

  function base(p) { return String(p).split("/").pop(); }

  function collectPerchFiles(project) {
    const out = [{ path: "main.pjs", text: project.pjs || "" },
                 { path: "index.html", text: project.html || "" }];
    (project.srcFiles || []).forEach((f) => {
      out.push({ path: f.path, text: (!f.binary ? (f.content || "") : ""), binary: !!f.binary, size: f.binary ? (f.data ? f.data.length : 0) : String(f.content || "").length });
    });
    return out;
  }

  function scanLinks(text) {
    const hits = [];
    const t = String(text || "");
    const push = (kind, sample) => { if (sample) hits.push({ kind, sample: String(sample).slice(0, 160) }); };
    let m;
    const reUrl = /(https?:\/\/[^\s"'<>`]+|user\.uploads\.dev\/file\/[^\s"'<>`]+|esm\.sh\/[^\s"'<>`]+|cdn\.jsdelivr[^\s"'<>`]+|unpkg\.com[^\s"'<>`]+)/gi;
    while ((m = reUrl.exec(t))) push(/user\.uploads\.dev/.test(m[1]) ? "uploads-asset" : (/esm\.sh|jsdelivr|unpkg|skypack/.test(m[1]) ? "cdn-esm" : "remote-url"), m[1]);
    const reFetch = /\bfetch\s*\(\s*["'`]([^"'`]+)["'`]/g;
    while ((m = reFetch.exec(t))) push("fetch", m[1]);
    if (/<base\b/i.test(t)) push("base-tag", "<base ...>");
    if (/\{import\s*:/i.test(t)) {
      const ri = /\{import\s*:\s*([a-z0-9-]+)\s*\}/gi;
      let mi;
      while ((mi = ri.exec(t))) push("import", "{import:" + mi[1] + "}");
    }
    return hits;
  }

  function scanPlugins(pjs, html, srcTexts) {
    const all = [(pjs || ""), (html || "")].concat(srcTexts || []).join("\n").toLowerCase();
    const has = (re) => re.test(all);
    const out = [];
    if (has(/ai-text-plugin|generatetext/)) out.push({ name: "ai-text-plugin", expect: "adapters.js (Puter.js primary + Pollinations fallback)" });
    if (has(/text-to-image-plugin|generateimage/)) out.push({ name: "text-to-image-plugin", expect: "Pollinations image URL + local placeholder" });
    if (has(/super-fetch-plugin|superfetch/)) out.push({ name: "super-fetch-plugin", expect: "plain fetch() on Pages" });
    if (has(/kv-plugin|root\.kv/)) out.push({ name: "kv-plugin", expect: "window.store (localStorage/IndexedDB adapter)" });
    if (has(/upload-plugin|uploadplugin/)) out.push({ name: "upload-plugin", expect: "existing uploads vendored to media/, new uploads local-only" });
    if (has(/comments-plugin|commentsplugin/)) out.push({ name: "comments-plugin", expect: "BLOCKER statically — needs giscus/utterances or disabled notice" });
    if (has(/createserversocket|x-server-plugin|server-plugin/)) out.push({ name: "server-plugin", expect: "BLOCKER statically — needs local/BroadcastChannel mode" });
    if (has(/secret-plugin|secretplugin/)) out.push({ name: "secret-plugin", expect: "vendored into vendor/ (client-only)" });
    if (has(/literal-plugin/)) out.push({ name: "literal-plugin", expect: "inlined escape helper" });
    return out;
  }

  function scanRisks(pjs, html, srcTexts) {
    const risks = [];
    const all = [(pjs || "")].concat(srcTexts || []).join("\n");
    if (/\^(\[)/.test(all)) risks.push("dynamic odds ^[...] degrade to static weight in export");
    if (/^\s*\$preprocessor/m.test(pjs || "")) risks.push("$preprocessor is NOT supported statically (engine fallback required)");
    if (/await\s/.test(all)) risks.push("await in pjs must be audited in async adapters");
    if (/createServerSocket|x-server-plugin/i.test((html || "") + (pjs || ""))) risks.push("authoritative server logic cannot run on static Pages");
    return risks;
  }

  // ghTree: [{path,size}] blobs from GH.getTree. ghTexts: optional Map path->text for converted files (subset).
  function diff(project, ghTree) {
    const perch = collectPerchFiles(project);
    const srcTexts = perch.filter((f) => !f.binary && f.text).map((f) => f.text);
    const ghMap = {};
    (ghTree || []).forEach((n) => { ghMap[n.path] = n.size || 0; });
    const ghPaths = new Set(Object.keys(ghMap));
    const ghBase = {};
    Object.keys(ghMap).forEach((p) => { (ghBase[base(p)] = ghBase[base(p)] || []).push(p); });

    const missing = [];   // in Perchance, not in GitHub (not even vendored)
    const mapped = [];    // in Perchance, found under another path (media//vendor/)
    const converted = []; // main.pjs/index.html accounted for by generated files
    perch.forEach((f) => {
      if (f.path === "main.pjs") {
        const ok = ghPaths.has("main.js") || ghPaths.has("perchance-runtime.js") || ghPaths.has("main.pjs");
        (ok ? converted : missing).push({ path: f.path, note: ok ? "covered by " + ["main.js", "perchance-runtime.js", "main.pjs"].filter((p) => ghPaths.has(p)).join(", ") : "no main.js / runtime / main.pjs in repo" });
        return;
      }
      if (f.path === "index.html") {
        (ghPaths.has("index.html") ? converted : missing).push({ path: f.path, note: ghPaths.has("index.html") ? "index.html present" : "index.html ABSENT (Pages will not serve)" });
        return;
      }
      if (ghPaths.has(f.path)) return; // exact match
      const cands = (ghBase[base(f.path)] || []).filter((p) => /^(media|vendor|assets)\//.test(p));
      if (cands.length) mapped.push({ path: f.path, vendoredAs: cands[0] });
      else missing.push({ path: f.path, binary: !!f.binary });
    });

    const perchBases = new Set(perch.map((f) => base(f.path)));
    const extra = Object.keys(ghMap)
      .filter((p) => !perch.some((f) => f.path === p) && !/^(media|vendor|assets)\//.test(p) && !GENERATED_OK.has(p) && !GENERATED_OK.has(base(p)))
      .slice(0, 60)
      .map((p) => ({ path: p, size: ghMap[p], note: "in repo, no Perchance counterpart (added by converter or manual?)" }));

    // link scan over source, then check each remote ref is vendored
    const linkHits = [];
    perch.filter((f) => !f.binary).forEach((f) => {
      scanLinks(f.text).forEach((h) => linkHits.push({ file: f.path, kind: h.kind, sample: h.sample }));
    });
    const unvendored = linkHits.filter((h) => {
      if (h.kind === "uploads-asset") {
        const key = /file\/([^\s"'<>`]+)/.exec(h.sample || "");
        if (!key) return true;
        return !Object.keys(ghMap).some((p) => /^(media|vendor|assets)\//.test(p));
      }
      return false;
    });

    const plugins = scanPlugins(project.pjs, project.html, srcTexts);
    const risks = scanRisks(project.pjs, project.html, srcTexts);

    const counts = {
      perchFiles: perch.length, ghFiles: Object.keys(ghMap).length,
      missing: missing.length, mapped: mapped.length, extra: extra.length,
      linkHits: linkHits.length, plugins: plugins.length,
    };
    return { counts, missing, mapped, converted, extra, linkHits: linkHits.slice(0, 80), unvendored: unvendored.slice(0, 30), plugins, risks };
  }

  function toMarkdown(projectName, repoFull, branch, d) {
    const L = [];
    L.push("# Perchance ↔ GitHub diff: `" + projectName + "` vs `" + repoFull + "@" + branch + "`");
    L.push("");
    L.push("- Perchance files: **" + d.counts.perchFiles + "** · GitHub blobs: **" + d.counts.ghFiles + "** · missing: **" + d.counts.missing + "** · vendored: " + d.counts.mapped + " · repo-only: " + d.counts.extra);
    L.push("- links found in source: " + d.counts.linkHits + " · plugins: " + (d.plugins.map((p) => p.name).join(", ") || "none"));
    L.push("");
    L.push("## Converted entry points");
    (d.converted.length ? d.converted : [{ path: "(none)", note: "neither main.js nor index.html mapping found" }])
      .forEach((c) => L.push("- `" + c.path + "` — " + c.note));
    L.push("");
    L.push("## Missing in GitHub (" + d.missing.length + ")");
    if (!d.missing.length) L.push("- none 🎉");
    d.missing.slice(0, 40).forEach((m) => L.push("- `" + m.path + "`" + (m.binary ? " (binary)" : "") + (m.note ? " — " + m.note : "")));
    L.push("");
    L.push("## Vendored under media//vendor/ (" + d.mapped.length + ")");
    if (!d.mapped.length) L.push("- none");
    d.mapped.slice(0, 40).forEach((m) => L.push("- `" + m.path + "` → `" + m.vendoredAs + "`"));
    L.push("");
    L.push("## Repo-only files (check if intended) (" + d.extra.length + ")");
    if (!d.extra.length) L.push("- none (repo matches source + known generated files)");
    d.extra.slice(0, 30).forEach((e) => L.push("- `" + e.path + "` (" + e.size + "B) — " + e.note));
    L.push("");
    L.push("## Remote links still referenced in source (" + d.linkHits.length + " shown max 80)");
    if (!d.linkHits.length) L.push("- none detected");
    d.linkHits.forEach((h) => L.push("- `" + h.file + "` [" + h.kind + "] `" + h.sample + "`"));
    if (d.unvendored.length) {
      L.push("");
      L.push("⚠️ uploads-asset references with no media//vendor/ file in repo (" + d.unvendored.length + ") — likely broken images/data on Pages.");
    }
    L.push("");
    L.push("## Plugins → expected adapter");
    if (!d.plugins.length) L.push("- none detected");
    d.plugins.forEach((p) => L.push("- `" + p.name + "` → " + p.expect));
    L.push("");
    L.push("## Converter risks");
    if (!d.risks.length) L.push("- none flagged");
    d.risks.forEach((r) => L.push("- ⚠️ " + r));
    return L.join("\n");
  }

  window.PerchDiff = { diff, toMarkdown, GENERATED_OK };
})();
