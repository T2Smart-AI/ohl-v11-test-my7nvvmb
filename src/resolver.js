// Issue Resolver (openhands-resolver + open-swe plan-gate + ACI str_replace inspired).
// Agent outputs strict SEARCH/REPLACE blocks; we parse, preview, and only then
// create a branch, commit, and open a PR ("Fixes #N"). Harbor-inspired rule:
// every fix must state how to verify; CI can be watched after the PR opens.
(function () {
  const PATCH_HELP =
"Output the fix ONLY as SEARCH/REPLACE blocks, one per change, in a single fenced ```patch block:\n"
+ "@@FILE: path/to/file.js\n"
+ "<<<<<<< SEARCH\n<exact original text, copied verbatim>\n=======\n<replacement text>\n>>>>>>> END\n"
+ "Rules: SEARCH must match the file EXACTLY once (include enough context lines). "
+ "Multiple blocks per file allowed. End your message with the single fenced block "
+ "(a sentence or two of prose before it is fine). "
+ "After the block, add a VERIFY section (2-5 lines: how to confirm the fix, e.g. which CI job or manual steps).";

  function parsePatch(text) {
    const blocks = [], errors = [];
    // NOTE: the final (?:\n)? keeps pure-deletion blocks (empty REPLACE) parseable.
    const re = /@@FILE:\s*([^\n]+)\n<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)(?:\n)?>>>>>>> END/g;
    let m, n = 0;
    while ((m = re.exec(text)) !== null) {
      n++;
      const file = m[1].trim(), search = m[2], replace = m[3];
      if (!file) errors.push("block " + n + ": missing file path");
      else if (!search.length) errors.push("block " + n + " (" + file + "): empty SEARCH");
      else blocks.push({ file, search, replace });
    }
    if (!n) errors.push("no valid @@FILE/SEARCH blocks found — ask the agent to re-emit in the required format");
    return { blocks, errors };
  }

  function jsSyntaxOk(path, text) {
    const r = window.Validators ? window.Validators.checkSyntax(path, text) : null;
    if (!r || r.status === "not_checked") return { ok: true, skipped: true };
    return { ok: r.ok, error: r.error || null, label: r.label };
  }

  // files: [{path, text, sha}] fresh from base branch. Returns per-file results.
  function applyBlocks(files, blocks) {
    if (window.Validators) {
      for (const b of blocks) {
        const vp = window.Validators.validatePath(b.file);
        if (!vp.ok) return files.map((f) => ({ path: f.path, sha: f.sha, before: f.text, after: f.text, applied: 0, errors: [vp.reason], syntax: { ok: true, skipped: true }, changed: false }));
      }
    }
    const byFile = {};
    blocks.forEach((b) => { (byFile[b.file] = byFile[b.file] || []).push(b); });
    return files.map((f) => {
      const list = byFile[f.path] || [];
      let text = f.text, applied = 0;
      const errors = [];
      for (const b of list) {
        const first = text.indexOf(b.search);
        if (first === -1) { errors.push("SEARCH not found in " + f.path + " (first 60ch: " + JSON.stringify(b.search.slice(0, 60)) + "…)"); continue; }
        if (text.indexOf(b.search, first + 1) !== -1) { errors.push("SEARCH matches " + f.path + " more than once — add context lines"); continue; }
        text = text.slice(0, first) + b.replace + text.slice(first + b.search.length);
        applied++;
      }
      const syn = applied && !errors.length ? jsSyntaxOk(f.path, text) : { ok: true, skipped: true };
      return { path: f.path, sha: f.sha, before: f.text, after: text, applied, errors, syntax: syn, changed: applied > 0 && !errors.length };
    });
  }

  function slug(s) {
    return String(s || "fix").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "fix";
  }

  async function openPR(owner, repo, base, issueNum, issueTitle, results, verifyNote) {
    const changed = results.filter((r) => r.changed);
    if (!changed.length) throw new Error("nothing to commit — no blocks applied cleanly");
    const baseRef = await window.GH.api("GET", "/repos/" + owner + "/" + repo + "/git/ref/heads/" + base);
    const baseSha = baseRef.object.sha;
    const branch = "ohl/issue-" + issueNum + "-" + slug(issueTitle) + "-" + Date.now().toString(36);
    try {
      await window.GH.api("POST", "/repos/" + owner + "/" + repo + "/git/refs", { ref: "refs/heads/" + branch, sha: baseSha });
    } catch (e) {
      throw new Error("branch creation failed (needs Contents:write): " + e.message);
    }
    for (const r of changed) {
      // eslint-disable-next-line no-await-in-loop
      await window.GH.updateFile(owner, repo, r.path, r.after, "fix #" + issueNum + ": " + issueTitle.slice(0, 60) + " (" + r.applied + " edit" + (r.applied > 1 ? "s" : "") + ")", branch, r.sha);
    }
    const body = "Auto-generated fix for #" + issueNum + " via OpenHands Lite.\n\n"
      + "Changes: " + changed.map((r) => "`" + r.path + "` (" + r.applied + " edit" + (r.applied > 1 ? "s" : "") + ")").join(", ") + "\n\n"
      + (verifyNote ? "How to verify:\n" + verifyNote + "\n\n" : "")
      + "Fixes #" + issueNum;
    const pr = await window.GH.api("POST", "/repos/" + owner + "/" + repo + "/pulls",
      { title: "Fix #" + issueNum + ": " + issueTitle.slice(0, 80), head: branch, base, body });
    try {
      await window.GH.postIssueComment(owner, repo, issueNum, "Opened #" + pr.number + " with a proposed fix (" + branch + "). " + (verifyNote ? "Verify: " + verifyNote.split("\n")[0] : "Please review."));
    } catch (e) { /* commenting needs Issues:write; PR is the main artifact */ }
    return { branch, pr };
  }

  async function watchCI(owner, repo, sha) {
    const d = await window.GH.api("GET", "/repos/" + owner + "/" + repo + "/commits/" + sha + "/check-runs");
    const runs = (d.check_runs || []).map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url }));
    const done = runs.filter((r) => r.status === "completed");
    return {
      total: runs.length,
      passed: done.filter((r) => r.conclusion === "success" || r.conclusion === "neutral" || r.conclusion === "skipped").length,
      failed: done.filter((r) => !["success", "neutral", "skipped"].includes(r.conclusion)).length,
      pending: runs.length - done.length,
      runs,
    };
  }

  window.Resolver = { PATCH_HELP, parsePatch, applyBlocks, jsSyntaxOk, openPR, watchCI };
})();
