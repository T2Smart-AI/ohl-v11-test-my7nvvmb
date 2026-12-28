// Playbooks — deterministic stage machines with bounded Tier-1 structured model calls.
// Tier 0 = pure checks; Tier 1 = one strict JSON call (max one local repair);
// Tier 2 = AgentLoop (reserved for open-ended investigation).
// Playbooks never write to GitHub: they produce drafts/rankings for human approval.
(function () {
  "use strict";

  const LABELS = new Set(["bug", "enhancement", "docs", "question", "good-first-issue", "help-wanted", "wontfix", "duplicate"]);
  const PRIORITIES = new Set(["P0", "P1", "P2", "P3"]);
  let activeRun = null;

  async function structuredJson(instruction, validate, opts) {
    opts = opts || {};
    const sys = "Respond with ONE valid JSON object only (no prose, no markdown fences). "
      + "Keep strings under 1200 chars. " + (opts.hint || "");
    const call = async (extra) => {
      if (window.Runs) Runs.count("modelCalls");
      const res = await window.root.generateText({ instruction: sys + "\n" + instruction + (extra ? "\n" + extra : "") });
      const text = String(res && res.text != null ? res.text : res);
      const parsed = window.Validators.safeJsonParse(text, 20000);
      return parsed.ok ? validate(parsed.value) : { ok: false, error: "JSON parse: " + parsed.error };
    };
    let out = await call("");
    if (!out.ok && opts.repair !== false) {
      if (window.Runs) Runs.count("parseFailures");
      out = await call("Your previous response was invalid. Return only the corrected JSON object; no prose.");
    }
    return out;
  }

  function validateTriage(v) {
    if (!v || typeof v !== "object") return { ok: false, error: "expected object" };
    const labels = Array.isArray(v.labels) ? v.labels.filter((x) => LABELS.has(String(x))) : [];
    const priority = PRIORITIES.has(v.priority) ? v.priority : "P2";
    const summary = String(v.summary || "").slice(0, 400);
    const missingInfo = String(v.missingInfo || "").slice(0, 600);
    const reply = String(v.reply || "").slice(0, 2000);
    if (!summary) return { ok: false, error: "missing summary" };
    return { ok: true, value: { summary, labels, priority, missingInfo, reply } };
  }

  async function triageOne(owner, repo, num, opts) {
    opts = opts || {};
    const issue = await GH.getIssue(owner, repo, num);
    const comments = await GH.listComments(owner, repo, num);
    const body = [
      "Classify this GitHub issue. Allowed labels: " + [...LABELS].join(", ") + ". Priority P0=crash/security, P1=major, P2=normal, P3=minor.",
      "Return JSON keys: summary, labels (array), priority, missingInfo, reply (short maintainer reply draft).",
      "ISSUE #" + issue.number + " " + issue.title + "\n" + String(issue.body || "").slice(0, 4000),
      "COMMENTS:\n" + comments.slice(0, 10).map((c) => "@" + (c.user ? c.user.login : "?") + ": " + String(c.body || "").slice(0, 600)).join("\n---\n").slice(0, 3000),
    ].join("\n\n");
    const out = await structuredJson(body, validateTriage, opts);
    return { number: num, title: issue.title, ok: out.ok, data: out.ok ? out.value : null, error: out.ok ? null : out.error };
  }

  async function triageBatch(issues, opts) {
    opts = opts || {};
    const list = (issues || []).slice(0, opts.limit || 5);
    const run = await Runs.create({ kind: "triage-batch", repo: opts.repo || "", branch: opts.branch || "", tier: 1, stage: "fetch" });
    activeRun = run;
    const results = [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      await Runs.setStage(run.id, "item-" + (i + 1) + "/" + list.length, "running");
      let r;
      try { r = await triageOne(opts.owner, opts.repo, it.number, opts); }
      catch (e) { r = { number: it.number, title: it.title, ok: false, error: String((e && e.message) || e).slice(0, 240) }; }
      results.push(r); // one bad item never discards the batch
    }
    await Runs.update(run.id, { stage: "done", status: "done", artifacts: { triage: results } });
    activeRun = null;
    return { runId: run.id, results };
  }

  function validateReview(v) {
    if (!v || typeof v !== "object") return { ok: false, error: "expected object" };
    const findings = Array.isArray(v.findings) ? v.findings.slice(0, 12).map((f) => ({
      file: String(f.file || "").slice(0, 200),
      line: f.line ? +f.line : null,
      severity: ["bug", "nit", "risk"].includes(f.severity) ? f.severity : "nit",
      text: String(f.text || "").slice(0, 600),
    })) : [];
    const verdict = ["APPROVE", "REQUEST CHANGES", "COMMENT"].includes(v.verdict) ? v.verdict : "COMMENT";
    return { ok: true, value: { summary: String(v.summary || "").slice(0, 500), findings, verdict } };
  }

  async function reviewPR(owner, repo, num, opts) {
    const pr = await GH.getPR(owner, repo, num);
    const diff = await GH.getPRDiff(owner, repo, num).catch(() => "");
    let checks = [];
    try { checks = (await GH.api("GET", "/repos/" + owner + "/" + repo + "/commits/" + pr.head.sha + "/check-runs")).check_runs || []; } catch (e) {}
    const run = await Runs.create({ kind: "pr-review", repo: owner + "/" + repo, baseSha: pr.base.sha, tier: 1, stage: "fetch" });
    const instruction = [
      "Review this PR diff like a strict senior. Cite file:line for every finding. Allowed verdicts: APPROVE, REQUEST CHANGES, COMMENT.",
      "Return JSON keys: summary, findings (array of {file,line,severity,text}), verdict.",
      "PR #" + num + " " + pr.title + "\n" + String(pr.body || "").slice(0, 2000),
      "CHECKS: " + checks.map((c) => c.name + ":" + (c.conclusion || c.status)).join(", ").slice(0, 600),
      "DIFF:\n" + diff.slice(0, 12000),
    ].join("\n\n");
    await Runs.setStage(run.id, "classify", "running");
    const out = await structuredJson(instruction, validateReview, opts);
    await Runs.update(run.id, { stage: "done", status: out.ok ? "done" : "blocked", error: out.ok ? null : out.error, artifacts: { review: out.ok ? out.value : null } });
    return Object.assign({ runId: run.id, pr: num }, out);
  }

  async function sweep(owner, repo, branch, opts) {
    const run = await Runs.create({ kind: "repo-sweep", repo: owner + "/" + repo, branch, tier: 1, stage: "deterministic" });
    const health = await Health.report(owner, repo, branch);
    const actions = [];
    health.issues.stale.slice(0, 5).forEach((s) => actions.push({ kind: "stale-issue", ref: "#" + s.n, text: "Idle " + s.updDays + "d: " + s.t }));
    health.hygiene.filter((h) => !h.pass).forEach((h) => actions.push({ kind: "hygiene", ref: h.item, text: h.detail || "missing" }));
    health.tree.topLarge.slice(0, 3).forEach((f) => actions.push({ kind: "large-file", ref: f.path, text: Math.round(f.size / 1024) + " KB" }));
    await Runs.setStage(run.id, "rank", "running");
    const out = await structuredJson("Rank the top 5 maintainer actions by impact/effort. Return JSON: {items:[{rank,action,why}]}. Candidate actions:\n"
      + actions.map((a, i) => (i + 1) + ". [" + a.kind + "] " + a.ref + " — " + a.text).join("\n").slice(0, 6000),
      (v) => {
        const items = Array.isArray(v && v.items) ? v.items.slice(0, 5).map((x) => ({ rank: +x.rank || 0, action: String(x.action || "").slice(0, 300), why: String(x.why || "").slice(0, 300) })) : [];
        return { ok: items.length > 0, value: { items }, error: items.length ? null : "no ranked items" };
      }, opts);
    await Runs.update(run.id, { stage: "done", status: out.ok ? "done" : "blocked", artifacts: { actions, ranked: out.ok ? out.value : null } });
    return { runId: run.id, actions, ranked: out.ok ? out.value : null, error: out.ok ? null : out.error };
  }

  function formatTriage(res) {
    const lines = res.results.map((r) => r.ok
      ? "**#" + r.number + " " + String(r.title).replace(/[*_`]/g, "") + "** — " + r.data.priority + " · " + (r.data.labels.join(", ") || "no labels")
        + "\n" + r.data.summary
        + (r.data.missingInfo ? "\nMissing: " + r.data.missingInfo : "")
        + (r.data.reply ? "\nDraft reply:\n```\n" + r.data.reply + "\n```" : "")
      : "**#" + r.number + "** — failed: " + r.error);
    return "**Structured triage (" + res.results.filter((x) => x.ok).length + "/" + res.results.length + " OK)**\n\n" + lines.join("\n\n---\n\n");
  }

  function status() { return activeRun ? { id: activeRun.id, stage: activeRun.stage } : null; }

  window.Playbooks = { structuredJson, triageOne, triageBatch, reviewPR, sweep, formatTriage, status, LABELS, PRIORITIES };
})();
