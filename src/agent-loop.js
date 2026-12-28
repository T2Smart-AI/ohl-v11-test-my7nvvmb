// AgentLoop — ReAct tool loop: model emits fenced tool calls, page executes them.
// Primary engine: builtin ai-text-plugin. Fallback: Kilo anonymous gateway
// (api.kilo.ai, OpenAI-compatible, keyless ~200 req/hr/IP via superFetch proxy)
// — same honest-fallback shape as Void's free-router (builtin → Kilo anon).
// Loop discipline from Forge agent:subagent + Void toolLoop: 1-4 fenced calls per
// round, no-calls = DONE, identical-repeat guard, read-before-write enforced in
// AgentTools, writes gated by the host's approval callback.
(function () {
  "use strict";

  const KILO_URL = "https://api.kilo.ai/api/gateway/chat/completions";
  const KILO_MODEL = "kilo-auto/free";
  const MAX_ROUNDS = 8;

  let current = null;

  function PREAMBLE() {
    return `You are the OpenHands Lite working agent. You have REAL tools — use them instead of describing what to do. Work in rounds: each round emit 1-4 tool calls as fenced blocks, or plain prose when DONE.

TOOLS:
${window.AgentTools.specText()}

PROTOCOL:
- One call per fenced block, language tag must be "tool":
\`\`\`tool
{"name":"gh_tree","arguments":{"owner":"octocat","repo":"Hello-World","branch":"master"}}
\`\`\`
- "arguments" may also be named "args"; tool may also be named "name". Keep arguments byte-exact (file paths case-sensitive).
- Reads first (gh_file before any write to that path — enforced, unwarned retries fail).
- Writes are executed only after the user approves them; if a write is DENIED, adapt or report, don't resend it unchanged.
- Small, verifiable steps. After a write, re-read the file to verify.
- When the goal is met (or blocked with nothing left to try): no tool calls, just the final summary — what changed (file:line), how it was verified, what remains. Terse.`;
  }

  function parseCalls(text) {
    const calls = [];
    const fences = [...String(text || "").matchAll(/```(?:tool|tools|json)?\s*\n?([\s\S]*?)```/g)].map((m) => m[1]);
    const srcs = fences.length ? fences : [String(text || "")];
    for (const src of srcs) {
      let i = 0;
      while (i < src.length && calls.length < 4) {
        const o = src.indexOf("{", i);
        if (o === -1) break;
        let d = 0, inS = false, esc = false, end = -1;
        for (let j = o; j < src.length && j - o < 20000; j++) {
          const c = src[j];
          if (inS) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inS = false; }
          else { if (c === '"') inS = true; else if (c === "{") d++; else if (c === "}") { d--; if (d === 0) { end = j; break; } if (d < 0) break; } }
        }
        if (end === -1) break;
        try {
          const j = JSON.parse(src.slice(o, end + 1));
          const name = j.name || j.tool;
          if (name && (j.arguments || j.args)) {
            let args = j.arguments || j.args;
            if (typeof args === "string") { try { args = JSON.parse(args); } catch (e) { args = null; } }
            if (args && typeof args === "object") calls.push({ name, args });
          }
        } catch (e) {}
        i = end + 1;
      }
      if (calls.length) break;
    }
    return calls.slice(0, 4);
  }

  function stripCalls(text) {
    // Remove ONLY fenced blocks that actually contain a valid tool call, so
    // explanatory code examples in the same reply are preserved.
    return String(text || "")
      .replace(/```(?:tool|tools|json)?\s*\n?([\s\S]*?)```/g, (whole, body) => {
        const calls = parseCalls(whole);
        return calls.length ? "" : whole;
      })
      .replace(/\n{3,}/g, "\n\n").trim();
  }

  function withTimeout(promise, ms, label) {
    let t = null;
    const to = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label + " timed out after " + Math.round(ms / 1000) + "s")), ms); });
    if (promise && typeof promise.catch === "function") promise.catch(() => {});
    return Promise.race([promise, to]).then((v) => { clearTimeout(t); return v; }, (e) => { clearTimeout(t); throw e; });
  }

  async function kiloChat(instruction) {
    const sf = window.root && window.root.superFetch;
    if (!sf) throw new Error("kilo fallback needs superFetch");
    const r = await withTimeout(sf(KILO_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer anonymous", "X-KILOCODE-EDITORNAME": "VoidFork", "X-KILOCODE-FEATURE": "voidfork-agent" },
      body: JSON.stringify({ model: KILO_MODEL, messages: [{ role: "user", content: instruction }], temperature: 0.2 }),
    }), 150000, "kilo");
    if (!r.ok) throw new Error("kilo HTTP " + r.status + ": " + (await r.text()).slice(0, 200));
    const j = await r.json();
    const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    const text = typeof c === "string" ? c : (Array.isArray(c) ? c.map((p) => p.text || "").join("") : "");
    if (!text) throw new Error("kilo: empty reply");
    return { text, via: "kilo-anon" };
  }

  async function builtinChat(instruction, onChunk) {
    const p = window.root.generateText({ instruction, onChunk });
    const res = await withTimeout(p, 180000, "builtin model");
    return { text: String(res && res.text != null ? res.text : res), via: "builtin", promise: p };
  }

  async function engineChat(instruction, onChunk, prefer, allowFallback) {
    // Anonymous third-party fallback is opt-in: without allowFallback, never send
    // assembled prompts (which may include repo content) to api.kilo.ai.
    const order = allowFallback ? (prefer === "kilo" ? ["kilo", "builtin"] : ["builtin", "kilo"]) : ["builtin"];
    let lastErr = null;
    for (const eng of order) {
      try {
        if (eng === "builtin") return await builtinChat(instruction, onChunk);
        const r = await kiloChat(instruction);
        if (onChunk) onChunk({ fullTextSoFar: r.text });
        return r;
      } catch (e) {
        lastErr = e;
        if (/quota|429|402|overloaded|busy/i.test(String((e && e.message) || e))) continue;
        if (eng === order[0]) continue; // first engine failed → try the other once
        throw e;
      }
    }
    throw lastErr || new Error("all engines failed");
  }

  async function run(task, opts) {
    opts = opts || {};
    const budget = Math.max(1, Math.min(12, +opts.budget || MAX_ROUNDS));
    const hist = []; // "TOOL name RESULT:\n..." append-only (prefix-cache friendly)
    const callsMade = [];
    let lastKeys = "", repeatN = 0, rounds = 0, via = "builtin";
    const ctxText = opts.ctxText || "";
    const log = opts.log || null;

    const handle = { cancelled: false, stop() { handle.cancelled = true; } };
    current = handle;

    function checkStop() {
      if (handle.cancelled) throw new Error("stopped by user");
    }

    let finalText = "";
    try {
      for (let round = 1; round <= budget; round++) {
        checkStop();
        rounds = round;
        let instruction;
        if (window.ContextBudget && window.ContextBudget.buildLoopPrompt) {
          instruction = window.ContextBudget.buildLoopPrompt({
            preamble: PREAMBLE(), ctxText, hist: hist.slice(-8), task, round,
          });
        } else {
          const soFar = hist.slice(-8).join("\n\n");
          instruction = PREAMBLE() + "\n\n<CONTEXT>\n" + ctxText.slice(0, 6000) + "\n</CONTEXT>\n\n"
            + (soFar ? "<HISTORY>\n" + soFar.slice(0, 9000) + "\n</HISTORY>\n\n" : "<HISTORY>(no tool calls yet)</HISTORY>\n\n")
            + "TASK: " + task;
        }
        if (opts.onEvent) opts.onEvent({ type: "round", round, budget });
        const res = await engineChat(instruction, opts.onChunk, opts.engine, !!opts.allowFallback);
        via = res.via || via;
        checkStop();
        const batch = parseCalls(res.text).filter((c) => window.AgentTools.DEFS.some((d) => d.name === c.name)).slice(0, 4);
        const visible = stripCalls(res.text);
        if (opts.onEvent) opts.onEvent({ type: "text", text: res.text, visible });
        if (!batch.length) { finalText = visible || "(done)"; break; }
        finalText = visible;
        const keys = batch.map((c) => c.name + "|" + JSON.stringify(c.args)).join(";");
        if (keys === lastKeys) {
          repeatN++;
          if (repeatN >= 2) { finalText += "\n\n(stopped: same tool batch 3x — see last results above)"; break; }
          hist.push("SYSTEM: that exact batch already ran — do NOT repeat it. Read the results above, change strategy, or finish with a summary.");
          if (opts.onEvent) opts.onEvent({ type: "loop-guard" });
          continue;
        }
        lastKeys = keys; repeatN = 0;
        for (const c of batch) {
          checkStop();
          const isWrite = window.AgentTools.WRITE_TOOLS.includes(c.name);
          if (opts.onEvent) opts.onEvent({ type: "tool-start", name: c.name, args: c.args, write: isWrite });
          if (isWrite && opts.needsApproval && opts.needsApproval(c.name)) {
            const ok = opts.requestApproval ? await opts.requestApproval(c.name, c.args) : false;
            if (!ok) {
              const msg = c.name + " DENIED by user — do not retry this write; continue read-only or finish with a summary.";
              hist.push("TOOL " + c.name + " RESULT:\n" + msg);
              callsMade.push({ name: c.name, args: c.args, denied: true });
              if (opts.onEvent) opts.onEvent({ type: "tool-result", name: c.name, denied: true, text: msg });
              continue;
            }
          }
        const out = await window.AgentTools.execute(c.name, c.args);
        const line = out.ok ? JSON.stringify(out.result).slice(0, 2500) : out.error;
        if (window.Runs) window.Runs.count("toolCalls");
        hist.push("TOOL " + c.name + " RESULT:\n" + String(line).slice(0, 2500));
          callsMade.push({ name: c.name, args: c.args, ok: out.ok });
          if (log) log.push("Tool " + c.name + ": " + String(line).slice(0, 300));
          if (opts.onEvent) opts.onEvent({ type: "tool-result", name: c.name, ok: out.ok, text: String(line).slice(0, 2000) });
          if (/^SUBAGENT|stopped/.test(String(line))) break;
        }
        if (log) { /* long tool history stays in hist; log keeps one line per call */ }
      }
    } catch (e) {
      finalText = (finalText ? finalText + "\n\n" : "") + "*(run ended: " + String((e && e.message) || e).slice(0, 200) + ")*";
    } finally {
      if (current === handle) current = null;
    }
    return { text: String(finalText || "(no output)").slice(0, 12000), rounds, calls: callsMade.length, via, trace: callsMade.slice(0, 20) };
  }

  function stop() { if (current) current.stop(); }

  window.AgentLoop = { run, stop, parseCalls, stripCalls };
})();
