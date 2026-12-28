// Agent prompt builder — prefix-cache-friendly: fixed preamble + append-only log + TASK at end.
(function () {
  const PREAMBLE = `You are OpenHands Lite, an expert senior software maintainer running inside a Perchance generator. You help the user maintain their GitHub repositories: triage issues, review PR diffs, explain code, propose minimal patches, write commit messages and replies.

Rules:
- Be concrete and terse. No fluff, no sycophancy.
- When proposing code, output the FULL replacement file content in a fenced block when asked for a fix, plus a 3-8 bullet summary of what changed and why.
- Never invent repo files you have not seen. If context is missing, say what file you need.
- Security: never ask for secrets, never echo the user's GitHub token, never include tokens in output.
- Markdown is rendered in the chat panel, so use fenced code blocks with language tags.
`;

  function truncate(s, n) {
    s = String(s == null ? "" : s);
    return s.length > n ? s.slice(0, n) + "\n…[truncated " + (s.length - n) + " chars]" : s;
  }

  function contextBlock(ctx) {
    const parts = [];
    if (ctx.repo) parts.push("REPO: " + ctx.repo + (ctx.branch ? " @ " + ctx.branch : ""));
    if (ctx.pack) parts.push("REPO PACK (whole-repo context, may be truncated):\n" + truncate(ctx.pack, 30000));
    if (ctx.attach) parts.push("USER-ATTACHED FILES:\n" + truncate(ctx.attach, 20000));
    if (ctx.filePath) parts.push("FILE: " + ctx.filePath + "\n```\n" + truncate(ctx.fileText || "", 9000) + "\n```");
    if (ctx.issue) parts.push("ISSUE #" + ctx.issue.number + " " + (ctx.issue.title || "") + " (" + (ctx.issue.state || "") + ")\n" + truncate(ctx.issue.body || "(no body)", 6000));
    if (ctx.issueComments) parts.push("ISSUE COMMENTS:\n" + truncate(ctx.issueComments, 5000));
    if (ctx.diff) parts.push("DIFF:\n```diff\n" + truncate(ctx.diff, 14000) + "\n```");
    if (ctx.extra) parts.push(truncate(ctx.extra, 8000));
    return parts.length ? "<CONTEXT>\n" + parts.join("\n\n") + "\n</CONTEXT>" : "<CONTEXT>(none selected — general question)</CONTEXT>";
  }

  function buildPrompt(log, ctx, task) {
    // log: array of "User: ..." / "Agent: ..." strings, append-only
    const base = PREAMBLE + "\n" + contextBlock(ctx) + "\n\n<MESSAGES>\n" + (log.length ? log.join("\n\n") : "(no prior messages)") + "\n</MESSAGES>\nTASK: " + task;
    return window.ContextBudget ? window.ContextBudget.enforce(base, { task, log }) : base;
  }

  async function run(task, opts) {
    opts = opts || {};
    const streamEl = opts.streamEl || null;
    if (streamEl) streamEl.textContent = "";
    const instruction = buildPrompt(opts.log || [], opts.ctx || {}, task);
    const p = window.root.generateText({
      instruction,
      onChunk: (d) => { if (streamEl) streamEl.textContent = d.fullTextSoFar; },
    });
    if (streamEl) {
      // also render into element via innerHTML streaming? we do manual text then markdown at end.
    }
    const result = await p;
    return String(result && result.text != null ? result.text : result);
  }

  window.Agent = { buildPrompt, run, truncate };
})();
