// ChangeSet — the single write gateway.
// Validates, scans, diffs, and publishes a set of file edits as ONE atomic commit
// through the Git Data API (blobs -> tree -> commit -> branch -> PR).
// Stale SHAs, secret findings, and syntax errors stop publish before any ref is created.
(function () {
  "use strict";

  const V = () => window.Validators;
  const MARKER_PREFIX = "<!-- ohl-changeset:";
  let lastPublished = null;

  function shortHash(s) {
    let h = 0x811c9dc5;
    const t = String(s == null ? "" : s);
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function slug(s) {
    return String(s || "fix").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "fix";
  }

  function idOf(cs) {
    if (cs.id) return cs.id;
    const sig = [cs.repo, cs.baseBranch, cs.issue || "", cs.title || "",
      (cs.operations || []).map((o) => o.path + ":" + (o.expectedBlobSha || "") + ":" + String(o.newText == null ? "" : o.newText).length).join(",")].join("|");
    return shortHash(sig);
  }

  function branchName(cs) {
    const id = idOf(cs);
    return "ohl/" + (cs.issue ? "issue-" + cs.issue + "-" : "") + slug(cs.title) + "-" + id;
  }

  function create(info) {
    const cs = {
      id: info.id || null,
      repo: String(info.repo || ""),
      baseBranch: info.baseBranch || "main",
      baseCommit: info.baseCommit || null,
      title: String(info.title || "Apply proposed changes"),
      issue: info.issue ? +info.issue : null,
      operations: (info.operations || []).map((o) => ({
        type: o.type || (o.newText == null && o.search == null ? "delete" : "update"),
        path: String(o.path || ""),
        expectedBlobSha: o.expectedBlobSha || null,
        oldText: o.oldText != null ? String(o.oldText) : null,
        newText: o.newText != null ? String(o.newText) : null,
        search: o.search != null ? String(o.search) : null,
        replace: o.replace != null ? String(o.replace) : null,
      })),
      verify: String(info.verify || ""),
    };
    cs.id = idOf(cs);
    return cs;
  }

  // Validate every operation before any mutation. Returns blocking errors + risk summary.
  function validate(cs, opts) {
    opts = opts || {};
    const errors = [];
    const risks = [];
    if (!/^[^/\s]+\/[^/\s]+$/.test(cs.repo)) errors.push("invalid repo (expected owner/repo)");
    if (!Array.isArray(cs.operations) || !cs.operations.length) errors.push("ChangeSet has no operations");
    const seen = new Set();
    (cs.operations || []).forEach((op, i) => {
      const vp = V().validatePath(op.path);
      if (!vp.ok) errors.push("op " + (i + 1) + ": " + vp.reason);
      else {
        if (seen.has(op.path)) errors.push("duplicate operation for " + op.path);
        seen.add(op.path);
        if (op.type === "delete") {
          if (op.newText != null) errors.push("delete op must not carry newText");
        } else {
          const r = V().validateOperation({ path: op.path, newText: op.newText || "" }, { allowSecrets: !!opts.allowSecrets });
          if (!r.ok) r.errors.forEach((e) => errors.push(op.path + ": " + e));
          r.risk.flags.forEach((f) => risks.push(op.path + ": " + f));
          r.risk.secretFindings.forEach((f) => risks.push(op.path + ": " + f));
        }
      }
    });
    return { ok: errors.length === 0, errors, risks, hasSecrets: risks.some((r) => /secret/i.test(r)) };
  }

  // Apply exact-once SEARCH/REPLACE (or full oldText -> newText) to fresh base file texts.
  function applyLocally(cs, filesByPath) {
    return cs.operations.map((op) => {
      const fresh = filesByPath[op.path];
      const errors = [];
      if (op.type === "add") {
        if (fresh != null && fresh.text != null) errors.push("file already exists on base");
        return { path: op.path, type: "add", before: "", after: op.newText || "", sha: null, applied: 1, errors, changed: !errors.length };
      }
      if (op.type === "delete") {
        if (!fresh || fresh.text == null) errors.push("file not found on base");
        return { path: op.path, type: "delete", before: fresh ? fresh.text || "" : "", after: null, sha: fresh ? fresh.sha : null, applied: 1, errors, changed: !errors.length };
      }
      if (!fresh || fresh.text == null) { errors.push("file not found on base"); return { path: op.path, type: "update", before: "", after: "", sha: null, applied: 0, errors, changed: false }; }
      let text = fresh.text;
      let applied = 0;
      if (op.search != null) {
        const first = text.indexOf(op.search);
        if (first === -1) errors.push("SEARCH not found (first 60ch: " + JSON.stringify(String(op.search).slice(0, 60)) + "…)");
        else if (text.indexOf(op.search, first + 1) !== -1) errors.push("SEARCH matches more than once — add context lines");
        else { text = text.slice(0, first) + (op.replace || "") + text.slice(first + op.search.length); applied++; }
      } else if (op.oldText != null) {
        if (op.oldText !== text) errors.push("base content differs from expected oldText");
        else { text = op.newText || ""; applied++; }
      } else {
        text = op.newText || ""; applied++;
      }
      return { path: op.path, type: "update", before: fresh.text, after: text, sha: fresh.sha, applied, errors, changed: applied > 0 && !errors.length };
    });
  }

  function marker(cs) { return MARKER_PREFIX + cs.id + " -->"; }

  async function findExisting(cs) {
    const [o, r] = cs.repo.split("/");
    const branch = branchName(cs);
    let branchSha = null;
    try { branchSha = await GH.getCommitSha(o, r, branch); } catch (e) { branchSha = null; }
    if (!branchSha) return null;
    let pr = null;
    try {
      const list = await GH.api("GET", "/repos/" + o + "/" + r + "/pulls?state=all&head=" + encodeURIComponent(o + ":" + branch) + "&per_page=10");
      const open = (list || []).filter((p) => p.state === "open" || p.merged);
      pr = open.find((p) => p.body && p.body.indexOf(marker(cs)) !== -1) || open[0] || null;
    } catch (e) {}
    return { branch, branchSha, pr };
  }

  function prBody(cs) {
    const ops = cs.operations.map((op) => "`" + op.type + " " + op.path + "`").join(", ");
    return "Proposed by OpenHands Lite (ChangeSet `" + cs.id + "`).\n\n"
      + "Operations: " + ops + "\n\n"
      + (cs.verify ? "How to verify:\n" + cs.verify + "\n\n" : "")
      + (cs.issue ? "Fixes #" + cs.issue + "\n\n" : "")
      + marker(cs);
  }

  // Publish one atomic PR via Git Data API. Refuses stale base SHAs before any ref is created.
  async function publish(cs, opts) {
    opts = opts || {};
    const check = validate(cs, opts);
    if (!check.ok) throw new Error("validation failed: " + check.errors.join("; "));
    if (check.hasSecrets && !opts.allowSecrets) throw new Error("secret scan blocked publish: " + check.risks.filter((x) => /secret/i.test(x)).join(", "));
    const [o, r] = cs.repo.split("/");
    const base = cs.baseBranch || "main";

    // Idempotency check before any write.
    const existing = opts.reconcile === false ? null : await findExisting(cs);
    if (existing && existing.pr) return Object.assign({ reused: true }, existing);

    // Re-fetch base commit + tree; verify every expectedBlobSha.
    const baseSha = await GH.getCommitSha(o, r, base);
    if (cs.baseCommit && cs.baseCommit !== baseSha) throw new Error("stale base commit: expected " + cs.baseCommit.slice(0, 8) + ", now " + baseSha.slice(0, 8));
    const commitObj = await GH.api("GET", "/repos/" + o + "/" + r + "/git/commits/" + baseSha);
    const tree = await GH.getTreeBySha(o, r, baseSha);
    if (tree.truncated) throw new Error("base tree truncated — cannot verify file SHAs");
    const blobByPath = {};
    (tree.tree || []).forEach((n) => { if (n.type === "blob") blobByPath[n.path] = n.sha; });

    const fresh = {};
    const treeEntries = [];
    for (const op of cs.operations) {
      const currentSha = blobByPath[op.path] || null;
      if (op.type === "add") {
        if (currentSha) throw new Error("stale change: " + op.path + " now exists on " + base);
        treeEntries.push({ path: op.path, mode: "100644", type: "blob", content: op.newText || "" });
        fresh[op.path] = { text: null, sha: null };
        continue;
      }
      if (!currentSha) throw new Error("stale change: " + op.path + " no longer exists on " + base);
      if (op.expectedBlobSha && op.expectedBlobSha !== currentSha) {
        throw new Error("stale file SHA for " + op.path + ": expected " + op.expectedBlobSha.slice(0, 8) + ", now " + currentSha.slice(0, 8));
      }
      if (op.type === "delete") {
        treeEntries.push({ path: op.path, mode: "100644", type: "blob", sha: null });
        fresh[op.path] = { text: null, sha: currentSha };
        continue;
      }
      // Fetch fresh file text to apply exact-once patches against the authoritative base.
      const f = await GH.getFile(o, r, op.path, baseSha);
      if (f.tooBig) throw new Error(op.path + " too big to verify (" + f.size + "B)");
      fresh[op.path] = { text: f.text || "", sha: f.sha || currentSha };
    }

    const applied = applyLocally(cs, fresh);
    const bad = applied.filter((x) => !x.changed);
    if (bad.length) throw new Error("patch failed on fresh base: " + bad.map((x) => x.path + " (" + x.errors.join("; ") + ")").join(" | "));

    // Build tree entries with explicit blob SHAs.
    const finalEntries = [];
    for (const a of applied) {
      if (a.type === "delete") { finalEntries.push({ path: a.path, mode: "100644", type: "blob", sha: null }); continue; }
      const blob = await GH.api("POST", "/repos/" + o + "/" + r + "/git/blobs", { content: a.after, encoding: "utf-8" });
      finalEntries.push({ path: a.path, mode: "100644", type: "blob", sha: blob.sha });
    }

    const newTree = await GH.api("POST", "/repos/" + o + "/" + r + "/git/trees", { base_tree: commitObj.tree.sha, tree: finalEntries });
    const message = (cs.issue ? "fix #" + cs.issue + ": " : "") + cs.title.slice(0, 72) + " (" + cs.id + ")";
    const newCommit = await GH.api("POST", "/repos/" + o + "/" + r + "/git/commits", {
      message, tree: newTree.sha, parents: [baseSha],
    });
    const branch = branchName(cs);
    try {
      await GH.api("POST", "/repos/" + o + "/" + r + "/git/refs", { ref: "refs/heads/" + branch, sha: newCommit.sha });
    } catch (e) {
      // A concurrent publish may have created the same stable branch; reconcile instead of duplicating.
      const race = await findExisting(cs);
      if (race && race.pr) return Object.assign({ reused: true, reconciled: true }, race);
      if (race) throw new Error("branch " + branch + " already exists without an open or merged PR (closed PR or partial earlier publish) — delete the branch before retrying: " + e.message);
      throw new Error("branch creation failed (needs Contents:write): " + e.message);
    }
    const pr = await GH.api("POST", "/repos/" + o + "/" + r + "/pulls", {
      title: (cs.issue ? "Fix #" + cs.issue + ": " : "") + cs.title.slice(0, 80),
      head: branch, base, body: prBody(cs),
    });
    if (cs.issue) {
      try {
        await GH.postIssueComment(o, r, cs.issue, "Opened #" + pr.number + " (" + branch + ") with a proposed fix. " + (cs.verify ? "Verify: " + cs.verify.split("\n")[0] : "Please review.") + " " + marker(cs));
      } catch (e) { /* comment permission optional */ }
    }
    GHQueue.invalidateCache(identityKey(o, r));
    lastPublished = { cs, branch, commitSha: newCommit.sha, pr };
    return { branch, commitSha: newCommit.sha, pr, url: pr.html_url, reused: false, applied };
  }

  function identityKey(o, r) { return "|" + GH.API + "/repos/" + o + "/" + r; }

  async function deleteBranch(o, r, branch) {
    // Ref paths contain literal "/" separators; encode each segment only.
    return await GH.api("DELETE", "/repos/" + o + "/" + r + "/git/refs/heads/" + String(branch || "").split("/").map(encodeURIComponent).join("/"));
  }

  // Explicit advanced path: write directly to the target branch (Requires typed confirmation).
  async function directCommit(cs, opts) {
    opts = opts || {};
    if (!opts.direct) throw new Error("directCommit requires opts.direct=true");
    if (opts.confirmTyped !== "COMMIT") throw new Error("directCommit requires typed confirmation COMMIT");
    const check = validate(cs, opts);
    if (!check.ok) throw new Error("validation failed: " + check.errors.join("; "));
    if (check.hasSecrets && !opts.allowSecrets) throw new Error("secret scan blocked commit");
    const [o, r] = cs.repo.split("/");
    const branch = cs.baseBranch || "main";
    for (const op of cs.operations) {
      if (op.type === "delete") throw new Error("delete via directCommit is disabled — use publish()");
      const f = await GH.getFile(o, r, op.path, branch);
      if (op.expectedBlobSha && op.expectedBlobSha !== f.sha) throw new Error("stale file SHA for " + op.path);
      let content = op.newText || "";
      if (op.search != null) {
        const first = (f.text || "").indexOf(op.search);
        if (first === -1 || (f.text || "").indexOf(op.search, first + 1) !== -1) throw new Error("SEARCH not unique in " + op.path);
        content = (f.text || "").slice(0, first) + (op.replace || "") + (f.text || "").slice(first + op.search.length);
      }
      const syn = V().checkSyntax(op.path, content);
      if (!syn.ok) throw new Error(op.path + ": " + syn.error);
      await GH.updateFile(o, r, op.path, content, (cs.title + " [" + cs.id + "]").slice(0, 72), branch, f.sha || null);
    }
    GHQueue.invalidateCache(identityKey(o, r));
    return { branch, ops: cs.operations.length };
  }

  // Undo = inverse ChangeSet on a NEW branch; never rewrites history.
  function inverse(cs, currentTexts) {
    return create({
      repo: cs.repo,
      baseBranch: cs.baseBranch,
      title: "Revert: " + cs.title.slice(0, 60),
      operations: cs.operations.map((op) => {
        if (op.type === "add") return { type: "delete", path: op.path, expectedBlobSha: null };
        const cur = currentTexts && currentTexts[op.path] != null ? currentTexts[op.path] : op.newText;
        return { type: "update", path: op.path, expectedBlobSha: null, oldText: cur, newText: op.oldText != null ? op.oldText : (op.before || "") };
      }),
      verify: "Revert " + cs.id + "; confirm the earlier PR is merged first.",
    });
  }

  function status() { return lastPublished; }

  window.ChangeSet = { create, validate, applyLocally, publish, directCommit, deleteBranch, findExisting, inverse, branchName, marker, status, MARKER_PREFIX };
})();
