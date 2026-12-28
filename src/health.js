// Repo health (github-repo-analyzer topic + openedx repo_checks inspired).
// Read-only: commits/authors, issue & PR age, stale detection, large files,
// hygiene checklist, npm dependency drift (public registry, CORS-open).
(function () {
  const STALE_DAYS = 60;

  async function gapi(path) {
    return await window.GH.api("GET", path);
  }

  function daysAgo(iso) { return Math.floor((Date.now() - new Date(iso).getTime()) / 86400000); }

  function semver(v) {
    const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(v || "").trim().replace(/^[v^~>=<\s]+/, ""));
    return m ? [+m[1], +(m[2] || 0), +(m[3] || 0)] : null;
  }
  function cmpVer(a, b) {
    for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
    return 0;
  }

  async function npmLatest(name) {
    const r = await window.GH.rawFetch("https://registry.npmjs.org/" + encodeURIComponent(name) + "/latest");
    if (!r.ok) throw new Error("npm " + r.status);
    const d = await r.json();
    return d.version;
  }

  async function depDrift(owner, repo, branch, onTick) {
    let pkg = null;
    try {
      const f = await window.GH.getFile(owner, repo, "package.json", branch);
      pkg = JSON.parse(f.text || "{}");
    } catch (e) { return { found: false }; }
    const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
    const names = Object.keys(deps).slice(0, 40);
    const rows = [];
    let done = 0;
    const workers = [];
    async function worker(batch) {
      for (const n of batch) {
        let latest = "?", note = "";
        try { latest = await npmLatest(n); } catch (e) { note = "lookup failed"; }
        const cur = semver(deps[n]), lat = semver(latest);
        let behind = "?";
        if (cur && lat) {
          const c = cmpVer(cur, lat);
          behind = c >= 0 ? "current" : (lat[0] > cur[0] ? "MAJOR" : (lat[1] > cur[1] ? "minor" : "patch"));
        }
        rows.push({ name: n, current: String(deps[n]), latest, behind, note });
        done++; if (onTick) onTick(done, names.length);
      }
    }
    const chunks = [[], [], [], []];
    names.forEach((n, i) => chunks[i % 4].push(n));
    await Promise.all(chunks.map(worker));
    rows.sort((a, b) => ({ MAJOR: 0, minor: 1, patch: 2, current: 3, "?": 4 }[a.behind] - { "?": 4 }[b.behind]));
    return { found: true, count: names.length, rows };
  }

  async function report(owner, repo, branch, onTick) {
    const tick = onTick || function () {};
    tick("repo…");
    const meta = await window.GH.getRepo(owner, repo);
    tick("commits…");
    const since = new Date(Date.now() - 90 * 86400000).toISOString();
    let commits = [];
    try {
      const p1 = await gapi("/repos/" + owner + "/" + repo + "/commits?since=" + since + "&per_page=100&sha=" + encodeURIComponent(branch));
      commits = p1;
      if (p1.length === 100) {
        const p2 = await gapi("/repos/" + owner + "/" + repo + "/commits?since=" + since + "&per_page=100&page=2&sha=" + encodeURIComponent(branch));
        commits = commits.concat(p2);
      }
    } catch (e) { commits = []; }
    const authors = {};
    commits.forEach((c) => {
      const who = (c.author && c.author.login) || ((c.commit.author || {}).name || "unknown");
      authors[who] = (authors[who] || 0) + 1;
    });
    const ranked = Object.entries(authors).sort((a, b) => b[1] - a[1]);
    const busFactor = commits.length ? Math.round((ranked[0][1] / commits.length) * 100) : 0;

    tick("issues…");
    const issues = (await window.GH.listIssues(owner, repo, "open")).filter((i) => !i.pull_request);
    tick("prs…");
    const prs = await window.GH.listPRs(owner, repo, "open");
    tick("tree…");
    const tree = await window.GH.getTree(owner, repo, branch).catch(() => ({ tree: [] }));
    const blobs = (tree.tree || []).filter((n) => n.type === "blob");
    const topLarge = blobs.map((n) => ({ path: n.path, size: n.size || 0 })).sort((a, b) => b.size - a.size).slice(0, 10);
    const has = (re) => blobs.some((n) => re.test(n.path));
    const paths = new Set(blobs.map((n) => n.path));

    const hygiene = [
      { item: "LICENSE file", pass: has(/^LICENSE|^LICENCE|^COPYING/i), detail: "unlicensed public code defaults to all-rights-reserved" },
      { item: "README", pass: has(/^README(\.|$)/i), detail: "" },
      { item: "CONTRIBUTING", pass: has(/^CONTRIBUTING/i), detail: "" },
      { item: ".gitignore", pass: paths.has(".gitignore"), detail: "" },
      { item: "CI workflow", pass: has(/^\.github\/workflows\//), detail: "" },
      { item: "Issue templates", pass: has(/^\.github\/ISSUE_TEMPLATE/), detail: "" },
      { item: "Repo description", pass: !!(meta.description && meta.description.trim()), detail: "" },
      { item: "Topics", pass: (meta.topics || []).length > 0, detail: (meta.topics || []).join(", ") },
      { item: "node_modules not tracked", pass: !blobs.some((n) => n.path === "node_modules" || n.path.startsWith("node_modules/")), detail: "" },
      { item: "No archived", pass: !meta.archived, detail: "" },
    ];

    const stale = issues.filter((i) => daysAgo(i.updated_at) > STALE_DAYS)
      .map((i) => ({ n: i.number, t: i.title, by: i.user.login, updDays: daysAgo(i.updated_at), comments: i.comments }));
    const ages = issues.map((i) => daysAgo(i.created_at));
    const avgIssueAge = ages.length ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length) : 0;
    const prAges = prs.map((p) => ({ n: p.number, t: p.title, days: daysAgo(p.created_at) }));

    let contributors = ranked.length;
    try {
      const c = await gapi("/repos/" + owner + "/" + repo + "/contributors?per_page=100&anon=1");
      if (Array.isArray(c) && c.length) contributors = c.length;
    } catch (e) { /* keep author count */ }

    tick("done");
    return {
      meta: { full: meta.full_name, lang: meta.language, sizeKB: meta.size, stars: meta.stargazers_count, forks: meta.forks_count, updated: meta.updated_at, defBranch: meta.default_branch },
      activity: { commits90d: commits.length, authors: ranked.slice(0, 8), busTopPct: busFactor, contributors },
      issues: { open: issues.length, avgAgeDays: avgIssueAge, stale, staleDays: STALE_DAYS },
      prs: { open: prs.length, ages: prAges },
      tree: { files: blobs.length, truncated: !!tree.truncated, topLarge },
      hygiene,
    };
  }

  function toMarkdown(r) {
    const L = [];
    L.push("# Health: " + r.meta.full);
    L.push("");
    L.push("- Language: " + (r.meta.lang || "?") + " · Size: " + r.meta.sizeKB + " KB · Stars: " + r.meta.stars + " · Forks: " + r.meta.forks + " · Updated: " + String(r.meta.updated).slice(0, 10));
    L.push("- Commits (90d): " + r.activity.commits90d + " · Contributors: " + r.activity.contributors + " · Top author share: " + r.activity.busTopPct + "%");
    L.push("- Open issues: " + r.issues.open + " (avg age " + r.issues.avgAgeDays + "d) · Stale (>" + r.issues.staleDays + "d): " + r.issues.stale.length + " · Open PRs: " + r.prs.open);
    L.push("");
    L.push("## Hygiene");
    r.hygiene.forEach((h) => L.push("- [" + (h.pass ? "x" : " ") + "] " + h.item + (h.detail ? " — " + h.detail : "")));
    if (r.issues.stale.length) {
      L.push("");
      L.push("## Stale issues");
      r.issues.stale.forEach((s) => L.push("- #" + s.n + " " + s.t + " (@" + s.by + ", idle " + s.updDays + "d, " + s.comments + " comments)"));
    }
    if (r.tree.topLarge.length) {
      L.push("");
      L.push("## Largest files");
      r.tree.topLarge.slice(0, 5).forEach((f) => L.push("- " + f.path + " (" + Math.round(f.size / 1024) + " KB)"));
    }
    return L.join("\n");
  }

  window.Health = { report, depDrift, toMarkdown, STALE_DAYS };
})();
