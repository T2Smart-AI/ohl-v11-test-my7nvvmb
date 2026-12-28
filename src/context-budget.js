// ContextBudget — single token budget gate for the agent's prompts.
// Uses ai-text-plugin's getMetaObject() when available (countTokens + idealMaxContextTokens),
// with a conservative fallback. Drops whole low-ranked context blocks, never cuts a code block silently.
(function () {
  "use strict";

  let meta = null;
  const FALLBACK_MAX_TOKENS = 6000;
  const RESERVE_RATIO = 0.25; // room for instructions, tool output, and answer
  const SAFETY = 0.9;

  function getMeta() {
    if (meta) return meta;
    try {
      if (window.root && window.root.generateText) {
        const m = window.root.generateText({ getMetaObject: true });
        if (m && typeof m.countTokens === "function") {
          meta = {
            countTokens: m.countTokens,
            idealMaxContextTokens: m.idealMaxContextTokens || FALLBACK_MAX_TOKENS,
            real: true,
          };
          return meta;
        }
      }
    } catch (e) {}
    meta = { countTokens: (s) => Math.ceil(String(s || "").length / 4), idealMaxContextTokens: FALLBACK_MAX_TOKENS, real: false };
    return meta;
  }

  function tokens(s) {
    try { return Math.max(0, Math.ceil(getMeta().countTokens(String(s || "")))); }
    catch (e) { return Math.ceil(String(s || "").length / 4); }
  }

  function budget() {
    const m = getMeta();
    return Math.max(1000, Math.floor(m.idealMaxContextTokens * SAFETY * (1 - RESERVE_RATIO)));
  }

  // Split a prompt into indivisible blocks so we can drop whole blocks when over budget.
  function blocksOf(prompt) {
    const parts = String(prompt || "").split(/(?=<CONTEXT>|<MESSAGES>|<HISTORY>|TASK: )/g).filter(Boolean);
    return parts.length ? parts : [String(prompt || "")];
  }

  function enforce(prompt, opts) {
    opts = opts || {};
    const limit = budget();
    const blocks = blocksOf(prompt);
    // Keep preamble (first), TASK (last), and as many middle blocks as fit, dropping
    // from the lowest-priority middle blocks first (context/history over preamble/task).
    const head = blocks[0], tail = blocks[blocks.length - 1], middle = blocks.slice(1, -1);
    let chosen = middle.slice();
    let full = head + chosen.join("") + tail;
    const omitted = [];
    while (tokens(full) > limit && chosen.length) {
      // Drop the largest middle block first (usually the bulk context dump).
      let worst = 0;
      for (let i = 1; i < chosen.length; i++) if (tokens(chosen[i]) > tokens(chosen[worst])) worst = i;
      omitted.push(chosen.splice(worst, 1)[0].slice(0, 80).replace(/\s+/g, " "));
      full = head + chosen.join("") + tail;
    }
    const note = omitted.length ? "\n[context omitted to fit budget: " + omitted.length + " block(s)]\n" : "";
    // Only append note before TASK so TASK remains last for prefix caching.
    if (note) full = head + chosen.join("") + note + tail;
    if (window.Runs) window.Runs.count("charsSent", full.length);
    return full;
  }

  function buildLoopPrompt(info) {
    const ctx = "[CONTEXT]\n" + String(info.ctxText || "").slice(0, 12000) + "\n</CONTEXT>\n\n";
    const cite = window.RepoIndex && window.RepoIndex.status().chunks
      ? "CITATION RULE: for any code claim, cite `path:startLine-endLine` from indexed evidence.\n" : "";
    const task = "TASK: " + info.task;
    let hist = Array.isArray(info.hist) ? info.hist.slice() : [];
    limitLoop(ctx, hist, info.preamble, cite, task);
    const prompt = enforce(info.preamble + cite + "\n\n" + ctx + (hist.length ? "<HISTORY>\n" + hist.join("\n\n") + "\n</HISTORY>\n\n" : "<HISTORY>(no tool calls yet)</HISTORY>\n\n") + task);
    return prompt;
  }

  function limitLoop(ctx, hist, preamble, cite, task) {
    const limit = budget();
    while (hist.length > 1 && tokens(preamble + cite + ctx + hist.join("\n\n") + task) > limit) {
      const dropped = hist.shift();
      hist.unshift("SYSTEM: earlier tool history omitted to fit context budget (" + String(dropped).slice(0, 60).replace(/\s+/g, " ") + "…). Do not assume those results.");
      if (hist.length <= 2) break;
    }
  }

  function status() {
    const m = getMeta();
    return { real: m.real, idealMaxContextTokens: m.idealMaxContextTokens, effectiveBudget: budget(), sampleTokens: tokens("hello world") };
  }

  window.ContextBudget = { getMeta, tokens, budget, enforce, buildLoopPrompt, status };
})();
