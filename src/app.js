// OpenHands Lite — main UI logic (classic script, uses window.GH + window.Agent + window.root plugins)
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const S = {
    user: null,
    repos: [], pinned: [], repo: null, branch: null, branches: [],
    tree: [], filePath: null, fileText: "", fileSha: null,
    commitSha: "",
    issues: [], issue: null, issueComments: "",
    prs: [], pr: null, prDiff: "",
    log: [], // "User: ..." / "Agent: ..." append-only
    generating: null,
    ciTimer: null, ciPolls: 0,
    attach: [], // session-only: {name, kind:'text'|'image', text?, blob?, size}
    packFull: "", packStats: null, packSent: false,
    health: null, healthMD: "", deps: null,
    patchResults: null,
    perch: null, perchDiff: null, perchDiffMD: "", perchGhTree: [],
    run: null,
  };

  function loadPinned() {
    try { S.pinned = JSON.parse(localStorage.getItem("ohl_pinned") || "[]"); } catch (e) { S.pinned = []; }
  }
  function savePinned() { try { localStorage.setItem("ohl_pinned", JSON.stringify(S.pinned)); } catch (e) {} }

  function setStatus(msg, kind) {
    const el = $("connStatusEl");
    el.textContent = msg;
    el.dataset.kind = kind || "";
  }

  function toast(msg) {
    const t = $("toastEl");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.hidden = true; }, 3500);
  }

  // Error card: cause, what was NOT changed, and the direct next action.
  function errorCard(title, cause, notChanged, nextAction) {
    const box = addMsg("agent", "");
    box.classList.add("errcard");
    box.querySelector(".body").innerHTML =
      "<b>" + esc(title || "Action blocked") + "</b><div>" + esc(cause || "Unknown error") + "</div>"
      + (notChanged ? "<div class='muted small'>Not changed: " + esc(notChanged) + "</div>" : "")
      + (nextAction ? "<div class='small'>Next: " + esc(nextAction) + "</div>" : "");
    $("chatLogEl").scrollTop = $("chatLogEl").scrollHeight;
    return box;
  }

  function statusStrip() {
    const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    set("statConnEl", S.user ? "@" + S.user.login : "anon / read-only");
    set("statRepoEl", S.repo ? S.repo.full_name + (S.commitSha ? "@" + S.commitSha.slice(0, 7) : "@" + S.branch) : "no sha");
    const q = window.GHQueue && GHQueue.status();
    set("statQuotaEl", q && q.quotaLabel ? q.quotaLabel : "quota —");
    const imgs = S.attach.filter((a) => a.kind === "image").length;
    set("statModelEl", imgs ? "vision · builtin" : (($("agenticChk") && $("agenticChk").checked) ? "builtin · tier 2" : "builtin · tier 1")
      + (($("allowFallbackChk") && $("allowFallbackChk").checked) ? " + 3rd-party fallback allowed" : ""));
    set("statRunEl", S.run ? S.run.status + " / " + S.run.stage : (S.ciTimer ? "CI polling" : "idle"));
  }

  function stopCiWatch(reason) {
    if (S.ciTimer) { clearTimeout(S.ciTimer); S.ciTimer = null; }
    S.ciPolls = 0;
    const btn = $("watchCIStopBtn");
    if (btn) btn.disabled = true;
    statusStrip();
    if (reason) addMsg("agent", reason);
  }

  // ---------- markdown-lite renderer (safe: escape then allow code/fences/bold/inline-code/links) ----------
  function renderMD(src) {
    const text = String(src || "");
    const parts = text.split(/```(\w*)\n?([\s\S]*?)(?:```|$)/g);
    let html = "";
    for (let i = 0; i < parts.length; i += 3) {
      html += mdInline(esc(parts[i] || ""));
      const lang = parts[i + 1], code = parts[i + 2];
      if (code !== undefined) html += '<pre class="code"><code>' + esc(code.replace(/\n$/, "")) + "</code></pre>";
    }
    return html;
  }
  function mdInline(t) {
    // paragraphs
    let h = t.replace(/\n{2,}/g, "<br><br>").replace(/\n/g, "<br>");
    h = h.replace(/`([^`<]+?)`/g, "<code>$1</code>");
    h = h.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
    return h;
  }

  function addMsg(role, text) {
    const wrap = $("chatLogEl");
    const div = document.createElement("div");
    div.className = "msg " + role;
    div.innerHTML = '<div class="who">' + esc(role === "user" ? "you" : "agent") + "</div><div class=\"body\"></div>";
    div.querySelector(".body").innerHTML = role === "user" ? esc(text).replace(/\n/g, "<br>") : renderMD(text);
    wrap.appendChild(div);
    wrap.scrollTop = wrap.scrollHeight;
    return div;
  }

  function addStreamingMsg() {
    const wrap = $("chatLogEl");
    const div = document.createElement("div");
    div.className = "msg agent streaming";
    div.innerHTML = '<div class="who">agent <span class="dots"><i></i><i></i><i></i></span></div><div class="body"><span class="stream"></span></div>';
    wrap.appendChild(div);
    wrap.scrollTop = wrap.scrollHeight;
    return { box: div, stream: div.querySelector(".stream") };
  }

  function ctx() {
    return {
      repo: S.repo ? S.repo.full_name : "",
      branch: S.branch || "",
      pack: S.packSent ? S.packFull : "",
      attach: S.attach.filter((a) => a.kind === "text")
        .map((a) => "ATTACHMENT " + a.name + ":\n```\n" + a.text + "\n```").join("\n\n"),
      filePath: S.filePath || "",
      fileText: S.fileText || "",
      issue: S.issue || null,
      issueComments: S.issueComments || "",
      diff: S.prDiff || "",
    };
  }

  function lastAgentText() {
    for (let i = S.log.length - 1; i >= 0; i--) {
      if (S.log[i].startsWith("Agent: ")) return S.log[i].slice(7);
    }
    return "";
  }

  // ---------- agentic tool loop (tools execute here, in the page, with YOUR token) ----------
  let pendingApproval = null;

  function loopCtx() {
    const c = ctx();
    const L = [];
    if (c.repo) L.push("REPO: " + c.repo + (c.branch ? "@" + c.branch : "") + (S.commitSha ? " commit " + S.commitSha.slice(0, 12) : ""));
    const idx = window.RepoIndex && window.RepoIndex.status();
    if (idx && idx.chunks) L.push("INDEX: " + (idx.repo || "none") + " @ " + (idx.commitSha || "—") + " · " + idx.files + " files / " + idx.chunks + " chunks. Use repo_outline / repo_search / repo_read for evidence; cite path:start-end.");
    if (S.packSent && S.packStats) {
      const paths = [];
      L.push("PACK MANIFEST: " + S.packStats.files + " files · " + S.packStats.chars + " chars · ~" + S.packStats.estTokens + " tokens (full pack available in Q&A mode; first 6,000 chars below)\n"
        + Agent.truncate(S.packFull || "", 6000));
    }
    if (S.perch) L.push("PERCHANCE: " + S.perch.name + " quickHash=" + S.perch.quickHash + " files=" + (2 + S.perch.srcFiles.length) + " imports=" + S.perch.importNames.join(","));
    if (S.perchDiff) L.push("DIFF: missing=" + S.perchDiff.counts.missing + " mapped=" + S.perchDiff.counts.mapped + " extra=" + S.perchDiff.counts.extra + " links=" + S.perchDiff.counts.linkHits + " plugins=" + S.perchDiff.plugins.map((p) => p.name).join(","));
    if (c.filePath) L.push("OPEN FILE: " + c.filePath + "\n```\n" + Agent.truncate(c.fileText || "", 6000) + "\n```");
    if (c.issue) L.push("ISSUE #" + c.issue.number + " " + (c.issue.title || "") + " (" + (c.issue.state || "") + ")\n" + Agent.truncate(c.issue.body || "(no body)", 3000));
    if (c.diff) L.push("PR DIFF:\n```diff\n" + Agent.truncate(c.diff, 8000) + "\n```");
    if (c.attach) L.push("USER-ATTACHED:\n" + Agent.truncate(c.attach, 8000));
    return L.join("\n\n") || "(no repo/file/issue selected)";
  }

  function loopEventRow(html) {
    const wrap = $("chatLogEl");
    const div = document.createElement("div");
    div.className = "msg small";
    div.style.borderStyle = "dashed";
    div.innerHTML = html;
    wrap.appendChild(div);
    wrap.scrollTop = wrap.scrollHeight;
    return div;
  }

  function requestApproval(name, args) {
    return new Promise((resolve) => {
      const short = JSON.stringify(args).slice(0, 400);
      const write = window.AgentTools.WRITE_TOOLS.includes(name);
      const row = loopEventRow('<div class="who">approval needed' + (write ? ' · writes to GitHub' : '') + '</div><div>🔧 <b>' + esc(name) + '</b> <code>' + esc(short) + '</code></div>'
        + (write ? '<div class="small muted">Writes are validated, secret-scanned, and (for file changes) published as one atomic PR on a new branch. Nothing changes until you click Allow.</div>' : ''));
      const bar = document.createElement("div");
      bar.className = "row";
      bar.style.marginTop = "6px";
      const ok = document.createElement("button");
      ok.textContent = "Allow";
      const no = document.createElement("button");
      no.textContent = "Deny";
      bar.appendChild(ok); bar.appendChild(no);
      row.appendChild(bar);
      pendingApproval = { resolve, row };
      ok.onclick = () => { pendingApproval = null; row.remove(); resolve(true); };
      no.onclick = () => { pendingApproval = null; row.remove(); resolve(false); };
    });
  }

  // Exact-diff approval card for a ChangeSet (file count, branch target, risk flags).
  function approveChangeset(cs, check) {
    return new Promise((resolve) => {
      const vp = check || ChangeSet.validate(cs);
      const rows = cs.operations.map((op) => {
        const before = op.oldText || "";
        const d = Validators.diffText(before, op.newText || "");
        return "<div class='comment'><b>" + esc(op.type + " " + op.path) + "</b> <span class='muted small'>+" + d.added + " / -" + d.removed + "</span>"
          + "<pre class='code small'>" + esc(d.lines.join("\n").slice(0, 1600)) + "</pre></div>";
      }).join("");
      const risks = vp.risks.length ? "<div class='err small'>Risk flags: " + esc(vp.risks.join("; ")) + "</div>" : "";
      const row = loopEventRow('<div class="who">ChangeSet approval · ' + cs.operations.length + ' file(s) · target branch ' + esc(cs.baseBranch) + ' → new ohl/… branch</div>'
        + '<div class="small muted">' + esc(cs.title) + '</div>' + risks + rows);
      const bar = document.createElement("div");
      bar.className = "row"; bar.style.marginTop = "6px";
      const ok = document.createElement("button"); ok.textContent = "Allow & publish PR";
      const no = document.createElement("button"); no.textContent = "Deny";
      bar.appendChild(ok); bar.appendChild(no); row.appendChild(bar);
      pendingApproval = { resolve, row };
      ok.onclick = () => { pendingApproval = null; row.remove(); resolve(true); };
      no.onclick = () => { pendingApproval = null; row.remove(); resolve(false); };
    });
  }

  async function ask(task, userVisible, opts) {
    if (S.generating) { toast("Agent is busy — stop it first."); return null; }
    const attach = opts && opts.attach ? opts.attach.slice() : S.attach.slice(); // snapshot before any await
    if (S.repoReady) await S.repoReady; // never race openRepo()'s restoreLog()
    if (S.generating) { toast("Agent is busy — stop it first."); return null; }
    S.attach = attach;
    const view = addStreamingMsg();
    $("stopBtn").disabled = false;
    const userLine = "User: " + (userVisible || task).slice(0, 2000);
    S.log.push(userLine);
    const imgs = attach.filter((a) => a.kind === "image");
    const allowFallback = !!($("allowFallbackChk") && $("allowFallbackChk").checked);
    const agentic = !!($("agenticChk") && $("agenticChk").checked && window.AgentLoop && !imgs.length);
    S.run = await Runs.create({ kind: agentic ? "agent-loop" : (imgs.length ? "vision" : "chat"), repo: S.repo ? S.repo.full_name : "", baseSha: S.commitSha, branch: S.branch, tier: imgs.length ? 1 : (agentic ? 2 : 1) });
    Runs.count("modelCalls");
    await Runs.setStage(S.run.id, agentic ? "tool-loop" : "model-call", "running");
    statusStrip();
    if (imgs.length) loopEventRow('<span class="muted">📷 Vision mode: built-in model with the first attached image (tool loop skipped for this message).</span>');
    try {
      // Agentic path: the model drives real tools (repo_*, perch_fetch, gh_*). Writes
      // go through ChangeSet and pop an Allow/Deny card unless auto-approve is on.
      if (agentic) {
        const stopper = { stop() { window.AgentLoop.stop(); if (pendingApproval) { const p = pendingApproval; pendingApproval = null; p.row.remove(); p.resolve(false); } } };
        S.generating = stopper;
        const out = await window.AgentLoop.run(task, {
          log: S.log,
          ctxText: loopCtx() + (S.attach.length ? "\n\nNote: user attached " + S.attach.map((a) => a.name).join(", ") + " (text already in context above)." : ""),
          allowFallback,
          needsApproval: (name) => window.AgentTools.WRITE_TOOLS.includes(name) && !($("autoApproveChk") && $("autoApproveChk").checked),
          requestApproval,
          onChunk: (d) => { view.stream.textContent = d.fullTextSoFar; },
          onEvent: (e) => {
            if (e.type === "round" && S.run) { Runs.count("rounds"); Runs.setStage(S.run.id, "round-" + e.round, "running"); }
            if (e.type === "tool-start") loopEventRow('<span class="muted">🔧 ' + esc(e.name) + (e.write ? " (write — " + (($("autoApproveChk") && $("autoApproveChk").checked) ? "auto-approved" : "awaiting approval") + ")" : "") + ' <code>' + esc(JSON.stringify(e.args).slice(0, 220)) + '</code></span>');
            else if (e.type === "tool-result" && e.denied) loopEventRow('<span class="err">⛔ ' + esc(e.name) + ' denied.</span>');
            else if (e.type === "loop-guard") loopEventRow('<span class="muted">↩️ loop guard: repeat batch blocked, model was told to change strategy.</span>');
          },
        });
        S.log.push("Agent: " + out.text.slice(0, 6000));
        view.box.classList.remove("streaming");
        view.box.querySelector(".body").innerHTML = renderMD(out.text)
          + '<div class="muted small">agentic run: ' + out.rounds + ' rounds · ' + out.calls + ' tool calls · engine ' + esc(out.via) + ' · ' + esc(S.run ? S.run.id : "") + '</div>';
        await Runs.setStage(S.run.id, "done", "done");
        persistLog();
        return out.text;
      }
      const prompt = window.Agent.buildPrompt(S.log, ctx(), task);
      // Vision: at most ONE image per call (plugin limit). Extra images are noted, not sent.
      const fullPrompt = imgs.length > 1
        ? prompt + "\n[Note: the user attached " + imgs.length + " images; only the first (" + imgs[0].name + ") is shown — model limit is 1 image per message.]"
        : prompt;
      const instruction = imgs.length ? [fullPrompt, imgs[0].blob] : fullPrompt;
      if (imgs.length && !allowFallback) {
        // Explicitly keep vision on the built-in model so screenshots never silently go to a third party.
      }
      const p = window.root.generateText({
        instruction,
        onChunk: (d) => { view.stream.textContent = d.fullTextSoFar; },
      });
      S.generating = p;
      const res = await p;
      const text = String(res && res.text != null ? res.text : res);
      S.log.push("Agent: " + text.slice(0, 6000));
      view.box.classList.remove("streaming");
      view.box.querySelector(".body").innerHTML = renderMD(text);
      await Runs.setStage(S.run.id, "done", "done");
      persistLog();
      return text;
    } catch (e) {
      view.box.classList.remove("streaming");
      view.box.querySelector(".body").innerHTML = "<i>Error: " + esc(e && e.message ? e.message : e) + "</i>";
      errorCard("Run stopped or failed", e && e.message ? e.message : String(e), "No GitHub changes were made by this run.", "Check API budget, permissions, or fallback setting, then retry.");
      await Runs.setStage(S.run.id, "error", "blocked", { error: String((e && e.message) || e).slice(0, 300) });
      return null;
    } finally {
      S.generating = null;
      if (opts && opts.attach) { S.attach = []; renderAttach(); }
      statusStrip();
      $("stopBtn").disabled = true;
      $("chatLogEl").scrollTop = $("chatLogEl").scrollHeight;
    }
  }

  async function persistLog() {
    logChain = logChain.then(async () => {
      try {
        if (window.root && window.root.kv) {
          const key = "log_" + (S.repo ? S.repo.full_name.replace(/[^a-z0-9_-]+/gi, "_") : "global");
          await window.root.kv.chats.set(key, S.log.slice(-30));
        }
      } catch (e) {}
    });
    return logChain;
  }
  async function restoreLog() {
    if (S.generating) return; // never wipe an in-flight reply
    await logChain;
    try {
      if (window.root && window.root.kv) {
        const key = "log_" + (S.repo ? S.repo.full_name.replace(/[^a-z0-9_-]+/gi, "_") : "global");
        const v = await window.root.kv.chats.get(key);
        if (Array.isArray(v) && v.length) {
          S.log = v;
          $("chatLogEl").innerHTML = "";
          v.forEach((line) => {
            if (line.startsWith("User: ")) addMsg("user", line.slice(6));
            else if (line.startsWith("Agent: ")) addMsg("agent", line.slice(7));
          });
        }
      }
    } catch (e) {}
  }
  let logChain = Promise.resolve();

  // ---------- connection ----------
  async function connect(silent, token) {
    // NOTE: never trust the visible input here — it may hold the "••••••••"
    // mask. The real token comes from the explicit param or localStorage only.
    const tok = String(token != null ? token : (window.GH.getToken() || "")).trim().replace(/\s+/g, "");
    if (!tok || /^•+$/.test(tok)) {
      if (!silent) toast("Paste a GitHub token first (or use public repos below).");
      setStatus("not connected — public read-only", "warn");
      return;
    }
    localStorage.setItem("ohl_token", tok);
    $("tokenInput").value = "••••••••";
    setStatus("checking token…", "");
    try {
      const u = await window.GH.validateToken();
      S.user = u;
      setStatus("connected as @" + u.login, "ok");
      $("userEl").textContent = "@" + u.login;
      await loadMyRepos();
      if (!silent) toast("Connected as @" + u.login);
      statusStrip();
    } catch (e) {
      setStatus("token invalid: " + e.message, "err");
      if (!silent) toast("Token failed: " + e.message);
    }
  }

  function disconnect() {
    localStorage.removeItem("ohl_token");
    $("tokenInput").value = "";
    S.user = null;
    $("userEl").textContent = "";
    setStatus("not connected — public read-only", "warn");
    GHQueue.invalidateCache();
    statusStrip();
    toast("Token removed from this browser.");
  }

  async function loadMyRepos() {
    try {
      $("repoListEl").innerHTML = "<div class='muted'>Loading repos…</div>";
      S.repos = await window.GH.listMyRepos();
      renderRepoList();
    } catch (e) {
      $("repoListEl").innerHTML = "<div class='err'>Failed: " + esc(e.message) + "</div>";
    }
  }

  function allRepoEntries() {
    const map = {};
    S.pinned.forEach((p) => { map[p.toLowerCase()] = { full_name: p, pinned: true }; });
    S.repos.forEach((r) => { map[r.full_name.toLowerCase()] = r; });
    return Object.values(map).sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
  }

  function renderRepoList() {
    const q = ($("repoFilterInput").value || "").toLowerCase();
    const list = allRepoEntries().filter((r) => !q || r.full_name.toLowerCase().includes(q));
    const el = $("repoListEl");
    if (!list.length) { el.innerHTML = "<div class='muted'>No repos. Add owner/repo below.</div>"; return; }
    el.innerHTML = "";
    list.slice(0, 300).forEach((r) => {
      const b = document.createElement("button");
      b.className = "repo" + (S.repo && S.repo.full_name === r.full_name ? " active" : "");
      b.innerHTML = "<span class='rn'>" + esc(r.full_name) + "</span>" + (r.private ? " <span class='priv'>private</span>" : "") + (r.pinned ? " <span class='pin'>★</span>" : "");
      b.onclick = () => openRepo(r.full_name);
      el.appendChild(b);
    });
  }

  // ---------- repo ----------
  async function openRepo(full) {
    const parts = full.split("/");
    if (parts.length !== 2) { toast("Use owner/repo format."); return; }
    try {
      $("mainEl").classList.add("loading");
      const meta = await window.GH.getRepo(parts[0], parts[1]).catch(() => ({ full_name: full, default_branch: "main" }));
      S.repo = { full_name: meta.full_name || full, default_branch: meta.default_branch || "main", meta };
      S.branch = S.repo.default_branch;
      S.commitSha = "";
      S.filePath = null; S.fileText = ""; S.issue = null; S.pr = null; S.prDiff = "";
      stopCiWatch();
      if ($("ciWatchEl")) $("ciWatchEl").innerHTML = "";
      S.packFull = ""; S.packStats = null; S.packSent = false; S.health = null; S.healthMD = ""; S.deps = null; S.patchResults = null;
      $("packViewEl").textContent = "No pack yet — open a repo, then Build pack.";
      $("packStatusEl").textContent = "";
      $("healthViewEl").innerHTML = "<div class='muted'>No report yet.</div>";
      $("depsViewEl").innerHTML = "";
      $("patchPreviewEl").innerHTML = "<div class='muted small'>No patch parsed yet.</div>";
      $("patchBox").value = "";
      $("repoTitleEl").textContent = S.repo.full_name;
      $("fileViewEl").innerHTML = "<div class='muted'>Select a file…</div>";
      S.repoReady = Promise.all([loadBranches(), loadTree(), loadIssues("open"), loadPRs("open")]).then(() => restoreLog());
      await S.repoReady;
      updateChips();
      statusStrip();
    } catch (e) {
      toast("Open repo failed: " + e.message);
    } finally {
      $("mainEl").classList.remove("loading");
      renderRepoList();
    }
  }

  async function loadBranches() {
    try {
      S.branches = await window.GH.listBranches(S.repo.full_name.split("/")[0], S.repo.full_name.split("/")[1]);
      const sel = $("branchSel");
      sel.innerHTML = "";
      const names = S.branches.map((b) => b.name);
      if (!names.includes(S.branch)) names.unshift(S.branch);
      if (!names.length) names.push(S.branch);
      names.forEach((n) => {
        const o = document.createElement("option");
        o.value = n; o.textContent = n;
        if (n === S.branch) o.selected = true;
        sel.appendChild(o);
      });
    } catch (e) { /* public rate limit etc. */ }
  }

  async function loadTree() {
    const [o, r] = S.repo.full_name.split("/");
    $("treeEl").innerHTML = "<div class='muted'>Loading tree…</div>";
    try {
      const t = await window.GH.getTree(o, r, S.branch);
      S.commitSha = await window.GH.getCommitSha(o, r, S.branch).catch(() => "") || "";
      S.tree = (t.tree || []).filter((n) => n.type === "blob").slice(0, 4000);
      renderTree("");
      statusStrip();
    } catch (e) {
      $("treeEl").innerHTML = "<div class='err'>Tree failed: " + esc(e.message) + "</div>";
    }
  }

  function renderTree(filter) {
    const el = $("treeEl");
    const q = (filter || "").toLowerCase();
    const items = S.tree.filter((n) => !q || n.path.toLowerCase().includes(q)).slice(0, 600);
    el.innerHTML = "";
    const info = document.createElement("div");
    info.className = "muted small";
    info.textContent = S.tree.length + " files" + (q ? " — showing " + items.length : "");
    el.appendChild(info);
    items.forEach((n) => {
      const b = document.createElement("button");
      b.className = "file" + (S.filePath === n.path ? " active" : "");
      b.textContent = n.path;
      b.title = n.path;
      b.onclick = () => openFile(n.path);
      el.appendChild(b);
    });
  }

  async function openFile(path) {
    const [o, r] = S.repo.full_name.split("/");
    S.filePath = path;
    $("fileViewEl").innerHTML = "<div class='muted'>Loading " + esc(path) + "…</div>";
    renderTree($("treeFilterInput").value);
    try {
      const f = await window.GH.getFile(o, r, path, S.branch);
      if (f.dir) { $("fileViewEl").innerHTML = "<div class='muted'>Directory.</div>"; return; }
      if (f.tooBig) { $("fileViewEl").innerHTML = "<div class='err'>File too big (" + f.size + " bytes) to preview.</div>"; S.fileText = ""; S.fileSha = f.sha; return; }
      S.fileText = f.text || "";
      S.fileSha = f.sha;
      const lines = S.fileText.split("\n");
      const shown = lines.slice(0, 800);
      $("fileViewEl").innerHTML =
        "<div class='fhead'><b>" + esc(path) + "</b><span class='muted'> · " + S.fileText.length + " chars · " + lines.length + " lines</span></div>" +
        "<pre class='code'>" + shown.map((ln, i) => "<span class='ln'>" + (i + 1) + "</span> " + esc(ln)).join("\n") + "</pre>" +
        (lines.length > 800 ? "<div class='muted small'>…truncated, first 800 lines shown</div>" : "");
      updateChips();
    } catch (e) {
      $("fileViewEl").innerHTML = "<div class='err'>Load failed: " + esc(e.message) + "</div>";
    }
  }

  // ---------- issues ----------
  async function loadIssues(state) {
    if (!S.repo) return;
    const [o, r] = S.repo.full_name.split("/");
    $("issueListEl").innerHTML = "<div class='muted'>Loading issues…</div>";
    try {
      const all = await window.GH.listIssues(o, r, state || "open");
      S.issues = all.filter((i) => !i.pull_request);
      renderIssues();
    } catch (e) {
      $("issueListEl").innerHTML = "<div class='err'>Issues failed: " + esc(e.message) + "</div>";
    }
  }

  function renderIssues() {
    const el = $("issueListEl");
    el.innerHTML = "";
    if (!S.issues.length) { el.innerHTML = "<div class='muted'>No issues.</div>"; return; }
    S.issues.forEach((i) => {
      const b = document.createElement("button");
      b.className = "issue" + (S.issue && S.issue.number === i.number ? " active" : "");
      b.innerHTML = "<span class='num'>#" + i.number + "</span> " + esc(i.title) + " <span class='muted small'>" + esc(i.user ? i.user.login : "") + " · " + esc(i.comments + " comments") + "</span>";
      b.onclick = () => openIssue(i.number);
      el.appendChild(b);
    });
  }

  async function openIssue(num) {
    const [o, r] = S.repo.full_name.split("/");
    try {
      S.issue = await window.GH.getIssue(o, r, num);
      const comments = await window.GH.listComments(o, r, num);
      S.issueComments = comments.map((c) => "@" + (c.user ? c.user.login : "?") + ": " + c.body).join("\n\n---\n\n");
      renderIssues();
      const el = $("issueDetailEl");
      el.innerHTML =
        "<h3>#" + S.issue.number + " " + esc(S.issue.title) + "</h3>" +
        "<div class='muted small'>" + esc(S.issue.state) + " · by " + esc(S.issue.user ? S.issue.user.login : "?") + "</div>" +
        "<div class='md'>" + renderMD(S.issue.body || "(no body)") + "</div>" +
        (comments.length ? "<h4>Comments (" + comments.length + ")</h4>" + comments.map((c) => "<div class='comment'><b>" + esc(c.user ? c.user.login : "?") + "</b><div class='md'>" + renderMD(c.body) + "</div></div>").join("") : "<div class='muted small'>No comments.</div>");
      updateChips();
    } catch (e) { toast("Issue load failed: " + e.message); }
  }

  // ---------- PRs ----------
  async function loadPRs(state) {
    if (!S.repo) return;
    const [o, r] = S.repo.full_name.split("/");
    $("prListEl").innerHTML = "<div class='muted'>Loading PRs…</div>";
    try {
      S.prs = await window.GH.listPRs(o, r, state || "open");
      renderPRs();
    } catch (e) { $("prListEl").innerHTML = "<div class='err'>PRs failed: " + esc(e.message) + "</div>"; }
  }

  function renderPRs() {
    const el = $("prListEl");
    el.innerHTML = "";
    if (!S.prs.length) { el.innerHTML = "<div class='muted'>No PRs.</div>"; return; }
    S.prs.forEach((p) => {
      const b = document.createElement("button");
      b.className = "issue" + (S.pr && S.pr.number === p.number ? " active" : "");
      b.innerHTML = "<span class='num'>#" + p.number + "</span> " + esc(p.title) + " <span class='muted small'>" + esc(p.user ? p.user.login : "") + "</span>";
      b.onclick = () => openPR(p.number);
      el.appendChild(b);
    });
  }

  async function openPR(num) {
    const [o, r] = S.repo.full_name.split("/");
    try {
      S.pr = await window.GH.getPR(o, r, num);
      renderPRs();
      let files = [];
      try { files = await window.GH.getPRFiles(o, r, num); } catch (e) {}
      try { S.prDiff = await window.GH.getPRDiff(o, r, num); } catch (e) { S.prDiff = ""; }
      if (!S.prDiff && files.length) S.prDiff = files.map((f) => "FILE: " + f.filename + " (+" + f.additions + "/-" + f.deletions + ")\n" + (f.patch || "(binary/no patch)")).join("\n\n");
      const el = $("prDetailEl");
      el.innerHTML =
        "<h3>#" + S.pr.number + " " + esc(S.pr.title) + "</h3>" +
        "<div class='muted small'>" + esc(S.pr.state) + " · " + esc(S.pr.user ? S.pr.user.login : "?") + " · " + esc(S.pr.head ? S.pr.head.ref : "") + " → " + esc(S.pr.base ? S.pr.base.ref : "") + "</div>" +
        "<div class='md'>" + renderMD(S.pr.body || "(no body)") + "</div>" +
        "<h4>Changed files (" + files.length + ")</h4>" +
        "<div class='muted small'>" + files.map((f) => esc(f.filename)).join(", ").slice(0, 2000) + "</div>" +
        "<h4>Diff</h4><pre class='code diff'>" + esc((S.prDiff || "(no diff)").slice(0, 20000)) + "</pre>";
      updateChips();
    } catch (e) { toast("PR load failed: " + e.message); }
  }

  function updateChips() {
    $("chipRepoEl").textContent = S.repo ? S.repo.full_name + "@" + S.branch : "no repo";
    $("chipFileEl").textContent = S.filePath || "no file";
    $("chipIssueEl").textContent = S.issue ? "#" + S.issue.number : "no issue";
    $("chipPREl").textContent = S.pr ? "#" + S.pr.number : "no PR";
    $("commitPathInput").value = S.filePath || $("commitPathInput").value;
  }

  // ---------- attachments (session-only; cleared on send / reload) ----------
  function fmtKB(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB"; }

  function renderAttach() {
    const bar = $("attachBarEl");
    bar.innerHTML = "";
    S.attach.forEach((a, i) => {
      const chip = document.createElement("span");
      chip.style.cssText = "background:#0d1117;border:1px solid var(--acc);border-radius:20px;padding:2px 6px 2px 10px;font-size:12px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      chip.title = a.name + " (" + a.kind + ", " + fmtKB(a.size) + ")";
      chip.textContent = (a.kind === "image" ? "🖼 " : "📄 ") + a.name + " " + fmtKB(a.size) + " ";
      const x = document.createElement("button");
      x.textContent = "✕";
      x.style.cssText = "border:none;background:none;padding:0 4px;cursor:pointer";
      x.onclick = () => { S.attach.splice(i, 1); renderAttach(); };
      chip.appendChild(x);
      bar.appendChild(chip);
    });
    if (S.attach.length) {
      const hint = document.createElement("span");
      hint.className = "muted small";
      hint.textContent = "text → context · first image → built-in vision (tool loop skipped)";
      bar.appendChild(hint);
    }
    statusStrip();
  }

  async function handleFiles(list) {
    for (const f of list) {
      if (S.attach.length >= 10) { toast("Max 10 attachments per message."); break; }
      if (/^image\/(png|jpeg|webp)$/.test(f.type)) {
        S.attach.push({ name: f.name, kind: "image", blob: f, size: f.size });
      } else if (/^image\//.test(f.type || "")) {
        toast(f.name + ": only PNG/JPEG/WebP images (GIF/BMP unsupported by vision).");
      } else {
        if (f.size > 200000) { toast(f.name + " too big (>200KB)."); continue; }
        // eslint-disable-next-line no-await-in-loop
        const text = await f.text();
        if (/\0/.test(text.slice(0, 2000))) { toast(f.name + ": binary file, not readable as text."); continue; }
        S.attach.push({ name: f.name, kind: "text", text: text.slice(0, 15000) + (text.length > 15000 ? "\n…[truncated to 15k chars]" : ""), size: f.size });
      }
    }
    renderAttach();
  }

  function attachNote() {
    return S.attach.length ? "\n[attached: " + S.attach.map((a) => a.name).join(", ") + "]" : "";
  }

  // ---------- tab switching ----------
  function showTab(name) {
    ["code", "issues", "prs", "perch", "analyze", "auto", "diag"].forEach((t) => {
      $("tab-" + t).hidden = t !== name;
      $("tabBtn-" + t).classList.toggle("active", t === name);
    });
    if (name === "diag") renderRunsList();
  }

  // ---------- Analyze: pack + health ----------
  async function buildPack() {
    if (!S.repo) return toast("Open a repo first.");
    const [o, r] = S.repo.full_name.split("/");
    $("buildPackBtn").disabled = true;
    $("packStatusEl").textContent = "packing…";
    try {
      const res = await window.Pack.build(o, r, S.branch, {
        format: $("packFormatSel").value,
        include: $("packIncludeInput").value,
        exclude: $("packExcludeInput").value,
        onProgress: (d, n) => { $("packProgressEl").textContent = "fetched " + d + "/" + n + " files…"; },
      });
      S.packFull = res.text;
      S.packStats = res.stats;
      S.packSent = false;
      $("packViewEl").textContent = res.text.slice(0, 6000) + (res.text.length > 6000 ? "\n…[preview truncated]" : "");
      const sk = res.skipped.slice(0, 12).map((s) => s.path + " (" + s.why + ")").join("; ");
      $("packStatusEl").textContent = res.stats.files + " files · " + res.stats.chars + " chars · ~" + res.stats.estTokens + " tokens · skipped " + res.stats.skipped + (sk ? " — e.g. " + sk : "");
      $("packProgressEl").textContent = "";
      toast("Pack built — Send to agent, Copy, or Download.");
    } catch (e) { toast("Pack failed: " + e.message); $("packStatusEl").textContent = ""; }
    finally { $("buildPackBtn").disabled = false; }
  }

  async function runHealth() {
    if (!S.repo) return toast("Open a repo first.");
    const [o, r] = S.repo.full_name.split("/");
    $("runHealthBtn").disabled = true;
    $("healthStatusEl").textContent = "collecting…";
    try {
      const h = await window.Health.report(o, r, S.branch, (s) => { $("healthStatusEl").textContent = s; });
      S.health = h;
      S.healthMD = window.Health.toMarkdown(h);
      const hy = h.hygiene.map((x) => "<div>" + (x.pass ? "✅" : "❌") + " " + esc(x.item) + (x.detail ? " <span class='muted small'>" + esc(x.detail) + "</span>" : "") + "</div>").join("");
      $("healthViewEl").innerHTML =
        "<div class='panel'><b>" + esc(h.meta.full) + "</b> <span class='muted small'>" + esc(h.meta.lang || "?") + " · " + h.meta.sizeKB + " KB · ★" + h.meta.stars + " · updated " + esc(String(h.meta.updated).slice(0, 10)) + "</span>"
        + "<div class='row' style='margin-top:6px'><span>Commits/90d: <b>" + h.activity.commits90d + "</b></span><span>Contributors: <b>" + h.activity.contributors + "</b></span><span>Top-author share: <b>" + h.activity.busTopPct + "%</b></span></div>"
        + "<div class='muted small'>Authors: " + esc(h.activity.authors.map((a) => a[0] + "×" + a[1]).join(", ") || "—") + "</div>"
        + "<div style='margin-top:6px'>Open issues: <b>" + h.issues.open + "</b> (avg age " + h.issues.avgAgeDays + "d) · Stale: <b>" + h.issues.stale.length + "</b> · Open PRs: <b>" + h.prs.open + "</b></div>"
        + (h.issues.stale.length ? "<div class='muted small'>Stale: " + h.issues.stale.slice(0, 8).map((s) => "#" + s.n + " (" + s.updDays + "d)").join(", ") + "</div>" : "")
        + "<h4>Hygiene</h4>" + hy
        + "<h4>Largest files</h4><div class='muted small'>" + (h.tree.topLarge.slice(0, 5).map((f) => esc(f.path) + " (" + Math.round(f.size / 1024) + "KB)").join(", ") || "—") + "</div></div>";
      $("healthStatusEl").textContent = "done";
    } catch (e) { toast("Health failed: " + e.message); $("healthStatusEl").textContent = ""; }
    finally { $("runHealthBtn").disabled = false; }
  }

  async function runDeps() {
    if (!S.repo) return toast("Open a repo first.");
    const [o, r] = S.repo.full_name.split("/");
    $("depsViewEl").innerHTML = "<div class='muted'>Checking npm registry…</div>";
    try {
      const d = await window.Health.depDrift(o, r, S.branch, () => {});
      S.deps = d;
      if (!d.found) { $("depsViewEl").innerHTML = "<div class='muted'>No package.json at repo root.</div>"; return; }
      $("depsViewEl").innerHTML = "<h4>npm drift (" + d.count + " deps)</h4><table style='font-size:12px;border-collapse:collapse'>"
        + d.rows.map((x) => "<tr><td style='padding:2px 8px'>" + esc(x.name) + "</td><td style='padding:2px 8px'>" + esc(x.current) + "</td><td style='padding:2px 8px'>" + esc(x.latest) + "</td><td style='padding:2px 8px'><b>" + esc(x.behind) + "</b></td></tr>").join("") + "</table>";
    } catch (e) { $("depsViewEl").innerHTML = "<div class='err'>Deps check failed: " + esc(e.message) + "</div>"; }
  }

  // ---------- Resolver flow ----------
  function fillPatchBox(agentText) {
    const m = /```patch\n([\s\S]*?)```/.exec(agentText || "");
    $("patchBox").value = m ? m[1].trim() : ((agentText || "").includes("@@FILE:") ? agentText.trim().slice(0, 12000) : "");
    if ($("patchBox").value) toast("Patch blocks loaded below — review, edit, then Parse + preview.");
    else toast("No patch blocks found in the agent output.");
  }

  async function previewPatch() {
    if (!S.repo) return toast("Open a repo first.");
    const raw = $("patchBox").value.trim();
    if (!raw) return toast("Patch box is empty — generate a patch first.");
    const parsed = window.Resolver.parsePatch(raw.includes("@@FILE:") ? raw : "```patch\n" + raw + "\n```");
    const [o, r] = S.repo.full_name.split("/");
    if (parsed.errors.length && !parsed.blocks.length) {
      $("patchPreviewEl").innerHTML = "<div class='err'>" + esc(parsed.errors.join("; ")) + "</div>";
      return;
    }
    $("patchPreviewEl").innerHTML = "<div class='muted'>Fetching fresh file contents…</div>";
    const files = [];
    for (const p of [...new Set(parsed.blocks.map((b) => b.file))]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const f = await window.GH.getFile(o, r, p, S.branch);
        files.push({ path: p, text: f.text || "", sha: f.sha });
      } catch (e) { files.push({ path: p, text: null, sha: null, missing: String(e.message) }); }
    }
    const results = window.Resolver.applyBlocks(files.filter((f) => f.text != null), parsed.blocks);
    files.filter((f) => f.text == null).forEach((f) => results.push({ path: f.path, sha: null, before: "", after: "", applied: 0, errors: ["file not on branch " + S.branch + " (" + f.missing + ") — only edits supported"], syntax: { ok: true }, changed: false }));
    S.patchResults = results;
    $("patchPreviewEl").innerHTML = results.map((x) =>
      "<div class='comment'><b>" + esc(x.path) + "</b> — applied " + x.applied
      + (x.syntax && !x.syntax.ok ? " · <span class='err'>JS syntax: " + esc(x.syntax.error) + "</span>" : (x.syntax && !x.syntax.skipped ? " · <span style='color:var(--ok)'>JS parses OK</span>" : ""))
      + (x.errors.length ? "<div class='err'>" + esc(x.errors.join("; ")) + "</div>" : "")
      + (x.changed ? "<div class='muted small'>Δ " + (x.after.length - x.before.length) + " chars</div>" : "")
      + "</div>").join("")
      + (parsed.errors.length ? "<div class='err small'>" + esc(parsed.errors.join("; ")) + "</div>" : "");
    // Tier 0: propose only test commands that actually exist in the repo.
    const cfg = {};
    await Promise.all(["package.json", "pyproject.toml", ".github/workflows/ci.yml"].map(async (p) => {
      try { cfg[p] = (await window.GH.getFile(o, r, p, S.branch)).text || ""; } catch (e) {}
    }));
    const cmds = Validators.detectVerifyCommands(cfg);
    if (cmds.length) $("patchPreviewEl").innerHTML += "<div class='small muted' style='margin-top:6px'>Detected verify commands (from repo config): " + esc(cmds.join(" · ")) + "</div>";
  }

  function verifyNoteFrom(text) {
    const m = /VERIFY([\s\S]{0,800})/i.exec(text || "");
    return m ? m[1].replace(/^[:\s]+/, "").trim().slice(0, 600) : "";
  }

  async function openResolvedPR() {
    if (!S.repo || !S.issue) return toast("Open a repo + issue first.");
    if (!S.patchResults || !S.patchResults.length) return toast("Parse + preview a patch first.");
    const changed = S.patchResults.filter((x) => x.changed);
    if (!changed.length) return toast("No patch blocks applied cleanly.");
    const cs = ChangeSet.create({
      repo: S.repo.full_name, baseBranch: S.branch, issue: S.issue.number,
      title: "Fix #" + S.issue.number + ": " + S.issue.title.slice(0, 60),
      verify: verifyNoteFrom(lastAgentText()),
      operations: changed.map((x) => ({ type: "update", path: x.path, expectedBlobSha: x.sha, oldText: x.before, newText: x.after })),
    });
    const check = ChangeSet.validate(cs);
    if ($("dryRunChk").checked) {
      const previews = changed.map((x) => {
        const d = Validators.diffText(x.before, x.after);
        return "`" + x.path + "` (+" + d.added + " / -" + d.removed + ")";
      }).join(", ");
      addMsg("agent", "**Dry-run:** would create branch `" + ChangeSet.branchName(cs) + "` from `" + S.branch + "` (" + (S.commitSha || "HEAD").slice(0, 8) + ") with **one commit** and open PR **Fix #" + S.issue.number + "** for " + previews
        + (check.risks.length ? "\nRisk flags: " + check.risks.join("; ") : "") + ". Uncheck dry-run to publish.");
      return;
    }
    if (!window.GH.hasToken()) return toast("Need a token to open PRs.");
    if (!check.ok) return errorCard("ChangeSet validation failed", check.errors.join("; "), "No branch, commit, or PR created.", "Fix the patch blocks and run Parse + preview again.");
    if (!await approveChangeset(cs, check)) { loopEventRow('<span class="err">⛔ ChangeSet denied.</span>'); return; }
    try {
      toast("Creating branch + PR…");
      const res = await ChangeSet.publish(cs);
      addMsg("agent", (res.reused ? "Already published: " : "Opened ") + "**#" + res.pr.number + "** (" + res.url + ") on branch `" + res.branch + "` with one commit `" + String(res.commitSha || "").slice(0, 8) + "`. Review the diff, check CI, merge when green.");
      loadPRs($("prStateSel").value);
    } catch (e) { errorCard("PR publish blocked", e.message, "No new branch, commit, or PR was created (or an existing one was reused).", "Refresh files (stale SHA?), fix the patch, or check token scopes."); }
  }

  // ---------- Perchance live source ↔ GitHub diff ----------
  // Accept owner/repo, full https://github.com/owner/repo URLs, "owner/repo + extra path",
  // trailing .git / slashes — same tolerance as the exporter's Sync tab.
  function perchBareRepo(s) {
    s = String(s == null ? "" : s).trim();
    if (!s) return "";
    const m = /github\.com\/[^/]+\/([^/?#\s]+)/i.exec(s);
    if (m) s = m[1];
    else if (s.indexOf("/") !== -1) s = (s.split("/").filter(Boolean).pop() || "");
    return String(s).trim().replace(/\.git$/i, "");
  }
  function perchBareOwner(s) {
    s = String(s == null ? "" : s).trim();
    if (!s) return "";
    const m = /github\.com\/([^/?#\s]+)/i.exec(s);
    if (m) s = m[1];
    else if (s.indexOf("/") !== -1) s = (s.split("/").filter(Boolean)[0] || "");
    return String(s).trim();
  }
  function perchParseRepoTarget() {
    const manual = ($("perchRepoInput").value || "").trim();
    if (manual) {
      const o = perchBareOwner(manual), r = perchBareRepo(manual);
      if (o && r) return { owner: o, repo: r, full: o + "/" + r };
    }
    if (S.repo && S.repo.full_name && S.repo.full_name.includes("/")) {
      const [o, r] = S.repo.full_name.split("/");
      return { owner: o, repo: r, full: o + "/" + r };
    }
    return null;
  }
  function perchRepoTarget() {
    const p = perchParseRepoTarget();
    return p ? p.full : "";
  }
  function perchBranchTarget() {
    return ($("perchBranchInput").value || "").trim() || (S.branch || "main");
  }
  function perchDeepLink() {
    const name = window.Perch.escName($("perchNameInput").value || "");
    const repo = perchRepoTarget();
    const br = perchBranchTarget();
    if (!name) return "";
    const base = "https://perchance.org/" + (window.generatorName || "").trim();
    return base + "?perchance=" + encodeURIComponent(name) +
      (repo ? "&repo=" + encodeURIComponent(repo) : "") + (br && br !== "main" ? "&branch=" + encodeURIComponent(br) : "");
  }
  function refreshPerchLink() {
    const dl = perchDeepLink();
    $("perchDeepLinkEl").textContent = dl || "(fill a project name to get a shareable link)";
    const repo = perchRepoTarget();
    $("perchLinkEl").textContent = repo ? ("GitHub side: " + repo + "@" + perchBranchTarget()) : "GitHub side: open a repo or type owner/repo";
  }

  async function perchFetch() {
    const raw = ($("perchNameInput").value || "").trim();
    const name = window.Perch.escName(raw);
    if (!name) {
      const sug = window.Perch.suggestName(raw) || window.Perch.suggestName(raw);
      toast("Invalid Perchance name. Use letters/digits/hyphens or a full https://perchance.org/name URL." + (sug ? " Suggestion: " + sug : ""));
      if (sug) $("perchNameInput").value = sug;
      return;
    }
    $("perchFetchBtn").disabled = true;
    $("perchStatusEl").textContent = "fetching live Perchance project " + name + "…";
    try {
      const html = await window.Perch.downloadExport(name);
      const parsed = window.Perch.parseSingleFile(html);
      if (!parsed) throw new Error("unreadable export (no preloaded-generator-data — private/renamed/deleted?)");
      const srcRes = await window.Perch.downloadSrcFiles(parsed.srcManifest, (p) => {
        $("perchStatusEl").textContent = "src: " + p;
      });
      const srcFiles = [];
      Object.keys(srcRes.bytes).forEach((full) => {
        const v = srcRes.bytes[full];
        if (v.data) {
          if (window.Perch.looksBinary(v.data)) srcFiles.push({ path: full, binary: true, data: v.data, url: v.url });
          else srcFiles.push({ path: full, content: new TextDecoder().decode(v.data) });
        } else srcFiles.push({ path: full, content: "", note: v.reason });
      });
      const srcTexts = srcFiles.filter((f) => !f.binary && f.content).map((f) => f.content);
      let importNames = window.Perch.listImportNames(parsed.pjs, parsed.html, srcTexts);
      (parsed.imports || []).forEach((d) => { if (d && d.name) importNames.push(String(d.name).toLowerCase()); });
      importNames = Array.from(new Set(importNames));
      let depInfo = {};
      if (importNames.length) {
        $("perchStatusEl").textContent = "resolving " + importNames.length + " imports…";
        depInfo = await window.Perch.resolveImports(importNames);
      }
      S.perch = { name: parsed.name || name, pjs: parsed.pjs, html: parsed.html, srcFiles, importNames, depInfo, quickHash: window.Perch.quickHash(parsed) };
      S.perchDiff = null; S.perchDiffMD = "";
      renderPerchTree();
      $("perchFileViewEl").textContent = "### " + S.perch.name + " — main.pjs (" + S.perch.pjs.length + " ch) + index.html (" + S.perch.html.length + " ch) + " + srcFiles.length + " src + " + importNames.length + " imports · quickHash " + S.perch.quickHash + (srcRes.failed.length ? "\n⚠️ src failures (kept empty): " + srcRes.failed.join(", ") : "");
      $("perchStatusEl").textContent = "fetched " + S.perch.name + " · " + (2 + srcFiles.length) + " files · " + importNames.length + " imports (" + importNames.join(", ").slice(0, 200) + ")";
      refreshPerchLink();
      toast("Perchance source loaded: " + S.perch.name);
    } catch (e) {
      $("perchStatusEl").textContent = "";
      toast("Perchance fetch failed: " + (e && e.message ? e.message : e));
    } finally {
      $("perchFetchBtn").disabled = false;
    }
  }

  function renderPerchTree() {
    const el = $("perchTreeEl");
    el.innerHTML = "";
    if (!S.perch) { el.innerHTML = "<div class='muted'>Fetch a Perchance project first.</div>"; $("perchCountEl").textContent = "0"; return; }
    const files = [{ path: "main.pjs" }, { path: "index.html" }].concat(S.perch.srcFiles.map((f) => ({ path: f.path, binary: f.binary })));
    $("perchCountEl").textContent = String(files.length);
    const info = document.createElement("div");
    info.className = "muted small";
    info.textContent = S.perch.name + " · quickHash " + S.perch.quickHash + " · imports: " + (S.perch.importNames.join(", ") || "none");
    el.appendChild(info);
    files.slice(0, 500).forEach((f) => {
      const b = document.createElement("button");
      b.className = "file";
      b.textContent = f.path + (f.binary ? " (bin)" : "");
      b.title = f.path;
      b.onclick = () => perchPreview(f.path);
      el.appendChild(b);
    });
  }

  function perchPreview(path) {
    if (!S.perch) return;
    let content = "";
    if (path === "main.pjs") content = S.perch.pjs;
    else if (path === "index.html") content = S.perch.html;
    else {
      const f = S.perch.srcFiles.find((x) => x.path === path);
      if (!f) return;
      content = f.binary ? ("Binary " + (f.data ? f.data.length : 0) + " bytes — see live project or fetch URL: " + (f.url || "")) : ((f.content || "").slice(0, 20000) || ("(empty — " + (f.note || "no content") + ")"));
    }
    $("perchFileViewEl").textContent = "### " + path + "\n\n" + content + (content.length >= 20000 ? "\n…[truncated]" : "");
  }

  async function perchCompare() {
    if (!S.perch) return toast("Fetch a Perchance project first.");
    const target = perchParseRepoTarget();
    if (!target) return toast("Open a GitHub repo (Code tab) or type owner/repo — a full github.com URL works too.");
    let { owner: o, repo: r } = target;
    let branch = perchBranchTarget();
    const repoFull = o + "/" + r;
    // Normalize the input in place so the failure can't repeat (URL → owner/repo).
    if ($("perchRepoInput").value !== repoFull) $("perchRepoInput").value = repoFull;
    $("perchDiffBtn").disabled = true;
    $("perchStatusEl").textContent = "loading GitHub tree " + repoFull + "@" + branch + "…";
    try {
      let t = null;
      try {
        t = await window.GH.getTree(o, r, branch);
      } catch (e) {
        // Branch may be wrong (main vs master) while the repo itself is fine:
        // look up the real default branch once, then retry on it.
        if (e && (e.status === 404 || /not found|no commit|empty/i.test(e.message || ""))) {
          let meta = null;
          try { meta = await window.GH.getRepo(o, r); } catch (e2) { meta = null; }
          if (meta && meta.default_branch && meta.default_branch !== branch) {
            branch = meta.default_branch;
            $("perchBranchInput").value = branch;
            $("perchStatusEl").textContent = "branch " + perchBranchTarget() + " not found — retrying on default branch " + branch + "…";
            t = await window.GH.getTree(o, r, branch);
          } else throw e;
        } else throw e;
      }
      S.perchGhTree = (t.tree || []).filter((n) => n.type === "blob").slice(0, 6000);
      const d = window.PerchDiff.diff(S.perch, S.perchGhTree);
      S.perchDiff = d;
      S.perchDiffMD = window.PerchDiff.toMarkdown(S.perch.name, repoFull, branch, d);
      // .perchance-source.json check: does the repo record which Perchance revision it was built from?
      let srcRec = "";
      try {
        const rec = await window.GH.getFile(o, r, ".perchance-source.json", branch);
        const obj = JSON.parse(rec.text || "{}");
        srcRec = "\n\n> `.perchance-source.json` in repo: project `" + (obj.project || "?") + "` quickHash `" + (obj.quickHash || "?") + "` exported `" + (obj.exportedAt || "?") + "` — live quickHash `" + S.perch.quickHash + "` " + (obj.quickHash === S.perch.quickHash ? "✅ match (diff is current)" : "⚠️ MISMATCH (repo is stale — re-export, then re-compare)");
      } catch (e) { srcRec = "\n\n> no `.perchance-source.json` in repo — cannot tell if the mirror is stale. (Exporter should write one on publish.)"; }
      S.perchDiffMD += srcRec;
      $("perchDiffEl").innerHTML = "<pre class='code diff'>" + esc(S.perchDiffMD.slice(0, 20000)) + "</pre>";
      $("perchStatusEl").textContent = "compared: " + d.counts.missing + " missing · " + d.counts.mapped + " vendored · " + d.counts.extra + " repo-only · " + d.counts.linkHits + " links";
      refreshPerchLink();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const hint = /not found|404/i.test(msg)
        ? " — check owner/repo spelling (" + repoFull + "), branch (" + branch + "), and that a private repo is visible to this token (token user @" + (S.user ? S.user.login : "?") + " needs access). The repo field now accepts a full github.com URL too."
        : "";
      toast("Compare failed: " + msg + hint);
      $("perchDiffEl").innerHTML = "<div class='err'>Compare failed: " + esc(msg + hint) + "</div>";
    } finally {
      $("perchDiffBtn").disabled = false;
    }
  }

  async function perchVisionReport() {
    if (!S.perchDiffMD) return toast("Run Compare first.");
    const imgs = S.attach.filter((a) => a.kind === "image");
    const note = imgs.length
      ? "\n\nScreenshots attached (" + imgs.map((a) => a.name).join(", ") + "): compare the live Perchance rendering vs the GitHub Pages rendering. Call out layout/behavior deltas visible in pixels, then map each to the deterministic diff above."
      : "\n\nNo screenshots attached. Report from the deterministic diff only; list which suspected bugs NEED screenshots (Perchance live vs Pages live) to confirm.";
    const task = "You are debugging a static GitHub mirror of a Perchance generator.\n\n" + S.perchDiffMD.slice(0, 12000) + note +
      "\n\nOutput: 1) top bugs most likely to be user-visible on the Pages site, 2) for each: evidence (which missing file/link/plugin from the diff), expected fix (vendor file, adapter, giscus, engine-fallback…), 3) what to check live to confirm. Terse, file paths in backticks. End with a 3-line VERIFY checklist.";
    // Multi-image loop: the model takes 1 image/call, so chain one call per screenshot.
    if (imgs.length <= 1) {
      await ask(task, "Perchance↔GitHub bug report");
    } else {
      await ask(task + "\n[image 1 of " + imgs.length + ": " + imgs[0].name + " shown now; others follow]", "Perchance↔GitHub bug report (" + imgs.length + " screenshots)");
      for (let i = 1; i < imgs.length; i++) {
        S.attach = [imgs[i]];
        renderAttach();
        // eslint-disable-next-line no-await-in-loop
        await ask("Continuing visual comparison — this is screenshot " + (i + 1) + " of " + imgs.length + " (" + imgs[i].name + "). Describe only NEW deltas vs your previous report, terse bullets.", "Screenshot " + (i + 1) + "/" + imgs.length);
      }
    }
    S.attach = [];
    renderAttach();
  }

  async function perchPostIssue() {
    if (!S.perchDiffMD) return toast("Run Compare first.");
    const target = perchParseRepoTarget();
    if (!target) return toast("Need owner/repo.");
    if (!window.GH.hasToken()) return toast("Need a token to post.");
    const { owner: o, repo: r } = target;
    const last = lastAgentText();
    const body = S.perchDiffMD + (last ? "\n\n---\n\n## Agent notes\n\n" + last.slice(0, 4000) : "") + "\n\n---\n_compared with OpenHands Lite Perchance↔GitHub tab · live quickHash " + (S.perch ? S.perch.quickHash : "?") + "_";
    const hits = Validators.scanSecrets("", body);
    if (hits.length) return errorCard("Issue blocked by secret scan", hits.join(", "), "No issue was created.", "Review the diff output for secrets before posting.");
    try {
      const created = await window.GH.createIssue(o, r, "[perchance-diff] " + (S.perch ? S.perch.name : "mirror") + " vs live source", body);
      try { await window.GH.api("PATCH", "/repos/" + o + "/" + r + "/issues/" + created.number, { labels: ["perchance-diff"] }); } catch (e) {}
      toast("Posted as #" + created.number);
    } catch (e) { toast("Post failed: " + e.message); }
  }

  function applyDeepLink() {
    try {
      const q = new URLSearchParams(location.search);
      const p = (q.get("perchance") || "").trim();
      const repo = (q.get("repo") || "").trim();
      const branch = (q.get("branch") || "").trim();
      if (p && $("perchNameInput") && !$("perchNameInput").value) $("perchNameInput").value = p;
      if (repo && $("perchRepoInput") && !$("perchRepoInput").value) $("perchRepoInput").value = repo;
      if (branch && $("perchBranchInput")) $("perchBranchInput").value = branch;
      if ((p || repo) && $("perchRepoInput") && !$("perchRepoInput").value && S.repo) $("perchRepoInput").value = S.repo.full_name;
      if (p || repo) refreshPerchLink();
    } catch (e) {}
  }

  async function renderRunsList() {
    const el = $("runsListEl");
    if (!el) return;
    try {
      const runs = await Runs.recent(15);
      if (!runs.length) { el.textContent = "No runs recorded yet."; return; }
      el.innerHTML = runs.map((r) => "<div>" + esc(r.id) + " · " + esc(r.kind) + " · " + esc(r.status) + "/" + esc(r.stage)
        + " · rounds " + (r.usage ? r.usage.rounds : 0) + " · tools " + (r.usage ? r.usage.toolCalls : 0)
        + " · gh " + (r.usage ? r.usage.ghCalls : 0) + (r.error ? " <span class='err'>" + esc(r.error.slice(0, 100)) + "</span>" : "") + "</div>").join("");
    } catch (e) { el.textContent = "Runs unavailable."; }
  }

  // ---------- wire up ----------
  function init() {
    loadPinned();
    setStatus("not connected — public read-only", "warn");
    if (window.GH.getToken() && !/^•+$/.test(window.GH.getToken())) { connect(true); }

    $("connectBtn").onclick = () => {
      const v = $("tokenInput").value;
      if (v === "••••••••") { connect(true); return; }
      if (!v.trim()) { toast("Paste a token first."); return; }
      connect(true, v);
    };
    $("logoutBtn").onclick = disconnect;
    $("refreshReposBtn").onclick = loadMyRepos;
    $("repoFilterInput").oninput = renderRepoList;
    $("treeFilterInput").oninput = (e) => renderTree(e.target.value);
    $("branchSel").onchange = (e) => { S.branch = e.target.value; loadTree(); updateChips(); };
    $("addRepoBtn").onclick = () => {
      const v = $("quickRepoInput").value.trim();
      if (!v || !v.includes("/")) { toast("Use owner/repo."); return; }
      if (!S.pinned.map((x) => x.toLowerCase()).includes(v.toLowerCase())) { S.pinned.push(v); savePinned(); }
      renderRepoList();
      openRepo(v);
    };
    ["code", "issues", "prs", "perch", "analyze", "auto", "diag"].forEach((t) => { $("tabBtn-" + t).onclick = () => showTab(t); });
    if ($("perchFetchBtn")) $("perchFetchBtn").onclick = perchFetch;
    if ($("perchDiffBtn")) $("perchDiffBtn").onclick = perchCompare;
    if ($("perchVisionBtn")) $("perchVisionBtn").onclick = perchVisionReport;
    if ($("perchPostIssueBtn")) $("perchPostIssueBtn").onclick = perchPostIssue;
    if ($("perchExporterBtn")) $("perchExporterBtn").onclick = () => {
      const name = window.Perch.escName($("perchNameInput").value || "") || (S.perch ? S.perch.name : "");
      if (!name) return toast("Fetch a Perchance project first.");
      window.open("https://perchance.org/push-perchance-to-new-github?project=" + encodeURIComponent(name), "_blank", "noopener");
    };
    if ($("perchNameInput")) $("perchNameInput").oninput = refreshPerchLink;
    if ($("perchRepoInput")) $("perchRepoInput").oninput = refreshPerchLink;
    if ($("perchBranchInput")) $("perchBranchInput").oninput = refreshPerchLink;

    $("issueStateSel").onchange = (e) => loadIssues(e.target.value);
    $("prStateSel").onchange = (e) => loadPRs(e.target.value);

    // quick-action buttons
    $("askFileBtn").onclick = () => {
      if (!S.filePath) return toast("Open a file first.");
      ask("Explain what this FILE does, its key functions, and any obvious bugs or risks. Be terse.", "Explain " + S.filePath);
    };
    $("fixPlanBtn").onclick = () => {
      if (!S.issue && !S.filePath) return toast("Open an issue or file first.");
      ask("Using the CONTEXT (issue + file), write a minimal fix plan: 1) root cause hypothesis, 2) exact files/functions to change, 3) full replacement code in fenced blocks, 4) how to verify. If the issue and file seem unrelated, say so and ask which file the bug is in.", "Draft fix plan");
    };
    $("triageBtn").onclick = () => {
      if (!S.issue) return toast("Open an issue first.");
      ask("Triage this issue: output 1) one-line summary, 2) suggested labels (from: bug, enhancement, docs, question, good-first-issue, help-wanted, wontfix, duplicate), 3) priority P0-P3 with reason, 4) missing info to ask the reporter, 5) draft reply text in a fenced block.", "Triage issue");
    };
    $("draftReplyBtn").onclick = () => {
      if (!S.issue) return toast("Open an issue first.");
      ask("Draft a maintainer reply to this issue: friendly, terse, asks for the single most useful missing detail, proposes next step. Output ONLY the reply text in a fenced block plus 2 alt shorter variants.", "Draft reply");
    };
    $("reviewBtn").onclick = () => {
      if (!S.pr) return toast("Open a PR first.");
      ask("Review this PR diff like a strict senior: 1) what it does in 2 sentences, 2) bugs/edge cases (with file:line), 3) nits, 4) verdict APPROVE / REQUEST CHANGES / COMMENT with reason. Terse bullets.", "Review PR");
    };
    $("readmeBtn").onclick = () => {
      if (!S.repo) return toast("Open a repo first.");
      ask("Draft a README.md for this repo based on the CONTEXT (repo name, visible file list implied by FILE if any). Include: what it does, quickstart, config, contributing. Fenced markdown block.", "Generate README");
    };
    $("commitMsgBtn").onclick = () => {
      const d = $("commitDescInput").value.trim() || "changes";
      ask("Write a conventional-commit message for: " + d + ". Output subject line (<72ch) + body bullets in a fenced block. No fluff.", "Commit message");
    };
    $("triageAllBtn").onclick = async () => {
      if (!S.repo || !S.issues.length) return toast("Open a repo with issues first.");
      const [o, r] = S.repo.full_name.split("/");
      const view = addStreamingMsg();
      view.box.querySelector(".who").textContent = "agent · Tier 1 structured triage (read-only)";
      view.stream.textContent = "Running bounded structured triage (1 JSON call per issue, max one repair)…";
      const res = await Playbooks.triageBatch(S.issues.slice(0, 5), { owner: o, repo: r, branch: S.branch });
      view.box.classList.remove("streaming");
      view.box.querySelector(".body").innerHTML = renderMD(Playbooks.formatTriage(res)) + '<div class="muted small">run ' + esc(res.runId) + ' · no writes</div>';
      persistLog();
    };
    $("postCommentBtn").onclick = async () => {
      const body = $("commentBox").value.trim();
      if (!S.repo || !S.issue || !body) return toast("Open an issue and write a comment first.");
      if (!window.GH.hasToken()) return toast("Need a token to post.");
      const hits = Validators.scanSecrets("", body);
      if (hits.length) return errorCard("Comment blocked by secret scan", hits.join(", "), "No comment was posted.", "Remove the secret-like text and retry.");
      try {
        const [o, r] = S.repo.full_name.split("/");
        await window.GH.postIssueComment(o, r, S.issue.number, body);
        $("commentBox").value = "";
        toast("Comment posted.");
        openIssue(S.issue.number);
      } catch (e) { toast("Post failed: " + e.message); }
    };
    $("useDraftBtn").onclick = () => {
      const last = [...S.log].reverse().find((l) => l.startsWith("Agent: "));
      if (!last) return toast("No agent output yet.");
      // extract first fenced block
      const m = last.match(/```[\w]*\n([\s\S]*?)```/);
      $("commentBox").value = m ? m[1].trim() : last.slice(7, 2000);
      toast("Draft copied into comment box — edit then Post.");
    };
    $("commitFileBtn").onclick = async () => {
      const path = $("commitPathInput").value.trim();
      const msg = $("commitMsgInput").value.trim();
      const content = $("commitContentBox").value;
      if (!S.repo || !path || !msg) return toast("Need repo + path + message.");
      if (!window.GH.hasToken()) return toast("Need a token to commit.");
      try {
        const [o, r] = S.repo.full_name.split("/");
        let sha = S.fileSha && S.filePath === path ? S.fileSha : null;
        if (!sha) {
          try { const f = await window.GH.getFile(o, r, path, S.branch); sha = f.sha; } catch (e) { sha = null; }
        }
        const cs = ChangeSet.create({
          repo: S.repo.full_name, baseBranch: S.branch, title: msg,
          operations: [{ type: sha ? "update" : "add", path, expectedBlobSha: sha, oldText: sha ? (S.filePath === path ? S.fileText : null) : null, newText: content }],
        });
        const check = ChangeSet.validate(cs);
        if (!check.ok) return errorCard("Commit blocked by validation", check.errors.join("; "), "Nothing was committed to " + S.branch + ".", "Fix path, syntax, or secret findings and retry.");
        if (!await approveChangeset(cs, check)) return toast("Direct commit denied.");
        const typed = prompt("Advanced direct commit to " + S.branch + " (bypasses PR review). Type COMMIT to confirm:");
        if (typed !== "COMMIT") return toast("Direct commit cancelled.");
        const out = await ChangeSet.directCommit(cs, { direct: true, confirmTyped: typed, allowSecrets: false });
        toast("Committed to " + S.branch + " (" + out.ops + " file).");
        loadTree();
      } catch (e) { errorCard("Direct commit failed", e.message, "The file on " + S.branch + " was not updated.", "Check stale SHA, token Contents:write scope, or retry."); }
    };
    $("fillFromFileBtn").onclick = () => {
      $("commitPathInput").value = S.filePath || "";
      $("commitContentBox").value = S.fileText || "";
    };
    $("newIssueBtn").onclick = async () => {
      const t = $("newIssueTitleInput").value.trim();
      const b = $("newIssueBodyInput").value.trim();
      if (!S.repo || !t) return toast("Need repo + title.");
      if (!window.GH.hasToken()) return toast("Need a token.");
      const hits = Validators.scanSecrets("", t + "\n" + b);
      if (hits.length) return errorCard("Issue blocked by secret scan", hits.join(", "), "No issue was created.", "Remove secret-like text and retry.");
      try {
        const [o, r] = S.repo.full_name.split("/");
        const created = await window.GH.createIssue(o, r, t, b);
        toast("Created #" + created.number);
        loadIssues($("issueStateSel").value);
      } catch (e) { toast("Create failed: " + e.message); }
    };

    // chat
    $("attachBtn").onclick = () => $("fileInput").click();
    $("fileInput").onchange = (e) => { handleFiles([...e.target.files]); e.target.value = ""; };
    $("sendBtn").onclick = () => {
      const v = $("chatInput").value.trim();
      if (!v && !S.attach.length) return;
      $("chatInput").value = "";
      // Snapshot attachments into the message BEFORE ask() reads them (ask clears after).
      const note = attachNote();
      const sent = S.attach.slice();
      addMsg("user", (v || "(attachments only)") + note);
      ask((v || "I attached files for context.") + note, (v || "I attached files for context.") + note, { attach: sent });
      // Prompt already built synchronously inside ask(); safe to clear now.
      S.attach = [];
      renderAttach();
    };
    $("chatInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("sendBtn").click(); }
    });
    $("stopBtn").onclick = () => {
      if (S.generating && S.generating.stop) S.generating.stop();
      S.generating = null;
      if (S.ciTimer) { clearTimeout(S.ciTimer); S.ciTimer = null; }
      $("stopBtn").disabled = true;
      toast("Stopped.");
    };
    $("clearChatBtn").onclick = async () => { S.log = []; $("chatLogEl").innerHTML = ""; await persistLog(); };
    $("demoRepoBtn").onclick = () => { $("quickRepoInput").value = "OpenHands/OpenHands"; $("addRepoBtn").click(); };

    // Analyze: pack + health + deps
    $("buildPackBtn").onclick = buildPack;
    $("sendPackBtn").onclick = () => {
      if (!S.packFull) return toast("Build a pack first.");
      S.packSent = true;
      toast("Pack manifest (" + S.packStats.files + " files, ~" + S.packStats.estTokens + " tokens) + first 6,000 chars are now in agentic context; Q&A mode gets up to 30,000 chars. Rebuild after reload.");
    };
    $("copyPackBtn").onclick = async () => {
      if (!S.packFull) return toast("Build a pack first.");
      try { await window.Pack.copy(S.packFull); toast("Pack copied."); } catch (e) { toast("Copy failed: " + e.message); }
    };
    $("dlPackBtn").onclick = () => {
      if (!S.packFull || !S.repo) return toast("Build a pack first.");
      window.Pack.download(S.packFull, S.repo.full_name.replace("/", "-") + "-" + S.branch + ".txt");
    };
    $("runHealthBtn").onclick = runHealth;
    $("copyHealthBtn").onclick = async () => {
      if (!S.healthMD) return toast("Run health first.");
      try { await navigator.clipboard.writeText(S.healthMD); toast("Health markdown copied."); } catch (e) { toast("Copy failed."); }
    };
    $("postHealthBtn").onclick = async () => {
      if (!S.repo || !S.healthMD) return toast("Run health first.");
      if (!window.GH.hasToken()) return toast("Need a token.");
      const hits = Validators.scanSecrets("", S.healthMD);
      if (hits.length) return errorCard("Health issue blocked by secret scan", hits.join(", "), "No issue was created.", "Review the report before posting.");
      try {
        const [o, r] = S.repo.full_name.split("/");
        const c = await window.GH.createIssue(o, r, "Health report " + new Date().toISOString().slice(0, 10), S.healthMD);
        toast("Posted as #" + c.number);
      } catch (e) { toast("Post failed: " + e.message); }
    };
    $("runDepsBtn").onclick = runDeps;

    // Resolver: plan → patch → preview → PR
    $("planFixBtn").onclick = () => {
      if (!S.issue) return toast("Open an issue first.");
      ask("Produce a fix PLAN for this issue (do NOT output code patches yet): 1) root cause hypothesis, 2) exact files/functions to change and why, 3) edge cases, 4) how to verify (CI job or manual steps). Numbered, terse. I will approve the plan before you write the patch.", "Plan fix for #" + S.issue.number);
    };
    $("genPatchBtn").onclick = async () => {
      if (!S.issue) return toast("Open an issue first.");
      const t = await ask("Fix this issue now. Follow the agreed plan in our history if there is one.\n\n" + window.Resolver.PATCH_HELP, "Generate patch for #" + S.issue.number);
      if (t) fillPatchBox(t);
    };
    $("previewPatchBtn").onclick = previewPatch;
    $("openPRBtn").onclick = openResolvedPR;
    $("watchCIBtn").onclick = async () => {
      if (!S.repo || !S.pr) return toast("Open a PR first.");
      const [o, r] = S.repo.full_name.split("/");
      const sha = S.pr.head.sha;
      const delays = [0, 15000, 30000, 60000, 60000, 60000, 60000, 60000];
      stopCiWatch();
      S.ciPolls = 0;
      const btn = $("watchCIStopBtn");
      if (btn) btn.disabled = false;
      statusStrip();
      async function poll() {
        if (S.ciPolls >= delays.length) { stopCiWatch(); return toast("CI watch budget reached (8 polls)."); }
        if (document.hidden) { S.ciTimer = setTimeout(poll, 60000); return; }
        await window.Resolver.watchCI(o, r, sha).then((w) => {
          const line = "CI (" + (S.ciPolls + 1) + "/" + delays.length + "): " + w.total + " runs — " + w.passed + " passed, " + w.failed + " failed, " + w.pending + " pending.";
          const el = $("ciWatchEl");
          if (el) el.innerHTML = esc(line) + (w.runs.length
            ? "<br>" + w.runs.map((x) => esc(x.name) + ": " + esc(x.status) + (x.conclusion ? "/" + esc(x.conclusion) : "")
              + (x.url ? ' <a href="' + esc(x.url) + '" target="_blank" rel="noopener">log</a>' : "")).join("<br>")
            : "<br>(no check runs — repo may have no CI)");
          if (w.pending === 0 || (w.total > 0 && w.failed > 0)) { stopCiWatch(); return; }
          S.ciPolls++;
          S.ciTimer = setTimeout(poll, delays[S.ciPolls] || 60000);
          statusStrip();
        }).catch((e) => { stopCiWatch(); errorCard("CI watch failed", e.message, "Nothing was written.", "Check the PR checks on GitHub or retry."); });
      }
      poll();
    };
    if ($("watchCIStopBtn")) $("watchCIStopBtn").onclick = () => stopCiWatch("CI watch stopped by user.");

    // .gitignore templates (awesome-git idea, GitHub template library)
    (async () => {
      try {
        const names = await window.GH.api("GET", "/gitignore/templates");
        const sel = $("gitignoreSel");
        sel.innerHTML = "";
        ["Node", "Python", "Unity", "Java", "Go", "Rust", "Hugo", "Jekyll"].concat(names.filter((n) => !["Node", "Python", "Unity", "Java", "Go", "Rust", "Hugo", "Jekyll"].includes(n))).forEach((n) => {
          const op = document.createElement("option");
          op.value = n; op.textContent = n;
          sel.appendChild(op);
        });
      } catch (e) { $("gitignoreSel").innerHTML = "<option value=''>offline</option>"; }
    })();
    $("createGitignoreBtn").onclick = async () => {
      if (!S.repo) return toast("Open a repo first.");
      const name = $("gitignoreSel").value;
      if (!name) return;
      if (!window.GH.hasToken()) return toast("Need a token.");
      const [o, r] = S.repo.full_name.split("/");
      try {
        await window.GH.getFile(o, r, ".gitignore", S.branch);
        toast(".gitignore already exists on " + S.branch + ".");
        return;
      } catch (e) { /* missing — create it */ }
      try {
        const tpl = await window.GH.api("GET", "/gitignore/templates/" + encodeURIComponent(name));
        const cs = ChangeSet.create({ repo: S.repo.full_name, baseBranch: S.branch, title: "chore: add " + name + " .gitignore", operations: [{ type: "add", path: ".gitignore", newText: tpl.source }] });
        const check = ChangeSet.validate(cs);
        if (!check.ok) return errorCard(".gitignore blocked", check.errors.join("; "), "No branch or PR created.", "Choose a different template.");
        if (!await approveChangeset(cs, check)) return toast(".gitignore PR denied.");
        const out = await ChangeSet.publish(cs);
        toast(".gitignore (" + name + ") proposed in #" + out.pr.number + ".");
      } catch (e) { errorCard(".gitignore create failed", e.message, "No branch or PR created.", "Check permissions and retry."); }
    };

    // Tier-1 structured playbooks (read-only drafts/rankings; never write to GitHub)
    $("sweepBtn").onclick = async () => {
      if (!S.repo) return toast("Open a repo first.");
      const [o, r] = S.repo.full_name.split("/");
      const view = addStreamingMsg();
      view.box.querySelector(".who").textContent = "agent · Repo sweep (read-only)";
      view.stream.textContent = "Collecting deterministic health facts…";
      try {
        const res = await Playbooks.sweep(o, r, S.branch);
        view.box.classList.remove("streaming");
        view.box.querySelector(".body").innerHTML = renderMD("**Repo sweep** (run `" + res.runId + "`)\n\n"
          + (res.ranked && res.ranked.items ? res.ranked.items.map((x, i) => (i + 1) + ". " + x.action + " — " + x.why).join("\n") : "Ranking failed: " + (res.error || "unknown"))
          + "\n\n" + res.actions.map((a) => "- [" + a.kind + "] `" + a.ref + "`: " + a.text).join("\n"));
      } catch (e) { errorCard("Repo sweep failed", e.message, "No GitHub changes were made.", "Check API budget and retry."); }
    };
    $("structuredReviewBtn").onclick = async () => {
      if (!S.repo || !S.pr) return toast("Open a PR first.");
      const [o, r] = S.repo.full_name.split("/");
      const view = addStreamingMsg();
      view.box.querySelector(".who").textContent = "agent · Structured PR review (read-only)";
      view.stream.textContent = "Fetching PR diff and check runs…";
      try {
        const res = await Playbooks.reviewPR(o, r, S.pr.number);
        view.box.classList.remove("streaming");
        view.box.querySelector(".body").innerHTML = res.ok
          ? renderMD("**Verdict: " + res.value.verdict + "**\n\n" + res.value.summary + "\n\n" + res.value.findings.map((f) => "- `" + f.file + (f.line ? ":" + f.line : "") + "` [" + f.severity + "] " + f.text).join("\n") + "\n\n_run " + res.runId + " · read-only_")
          : "<i>Structured review failed: " + esc(res.error) + "</i>";
      } catch (e) { errorCard("Structured review failed", e.message, "No comment was posted.", "Check API budget and retry."); }
    };
    $("resumeRunBtn").onclick = async () => {
      const runs = await Runs.recent(5);
      if (!runs.length) return toast("No runs recorded yet.");
      const last = runs[0];
      addMsg("agent", "**Last run** `" + last.id + "` · " + last.kind + " · " + last.status + "/" + last.stage
        + "\nUsage: " + JSON.stringify(last.usage)
        + (last.error ? "\nError: " + last.error : "")
        + "\nNext: " + (last.status === "blocked" ? "resolve the error above, then retry the action."
          : last.status === "running" ? "the tab was reloaded mid-run; re-run the action (cached reads are reused)."
          : "completed; inspect Recent runs in Diagnostics."));
      showTab("diag");
      renderRunsList();
    };
    $("undoPrBtn").onclick = async () => {
      const last = ChangeSet.status();
      if (!last || !last.cs) return toast("No published change set in this session.");
      if (!GH.hasToken()) return toast("Need a token.");
      const [o, r] = last.cs.repo.split("/");
      try {
        const pr = last.pr && last.pr.number ? await GH.getPR(o, r, last.pr.number).catch(() => null) : null;
        if (pr && pr.state === "open" && !pr.merged) {
          if (!confirm('Close PR #' + pr.number + ' and delete branch "' + last.branch + '"?')) return;
          await GH.api("PATCH", "/repos/" + o + "/" + r + "/pulls/" + pr.number, { state: "close" });
          await window.ChangeSet.deleteBranch(o, r, last.branch);
          GHQueue.invalidateCache("|" + GH.API + "/repos/" + o + "/" + r);
          addMsg("agent", "Closed PR **#" + pr.number + "** and deleted branch `" + last.branch + "` — nothing was merged into `" + last.cs.baseBranch + "`.");
          loadPRs($("prStateSel").value);
          return;
        }
        if (!confirm('Open a revert PR for "' + last.cs.title + '"?')) return;
        const currentTexts = {};
        for (const op of last.cs.operations) {
          if (op.type === "add") continue;
          try { const f = await GH.getFile(o, r, op.path, last.cs.baseBranch); currentTexts[op.path] = f.text || ""; } catch (e) {}
        }
        const inv = ChangeSet.inverse(last.cs, currentTexts);
        const check = ChangeSet.validate(inv);
        if (!check.ok) return errorCard("Undo blocked by validation", check.errors.join("; "), "No revert PR was created.", "Revert the merged PR on GitHub instead.");
        if (!await approveChangeset(inv, check)) return toast("Undo cancelled.");
        const out = await ChangeSet.publish(inv);
        addMsg("agent", "Revert PR **#" + out.pr.number + "** (" + out.url + ") opened on `" + out.branch + "`.");
        loadPRs($("prStateSel").value);
      } catch (e) {
        errorCard("Undo failed", e.message, "Nothing was written.", "The original branch may already be merged or deleted; revert on GitHub instead.");
      }
    };

    showTab("code");
    try { applyDeepLink(); } catch (e) {}
    setInterval(statusStrip, 15000);
    $("allowFallbackChk").onchange = statusStrip;
    $("agenticChk").onchange = statusStrip;
    $("runSelftestBtn").onclick = async () => {
      $("selftestEl").textContent = "Running fixtures…";
      const f = await SelfTest.runFixtures();
      const s = await SelfTest.runScenarios ? await SelfTest.runScenarios() : { passed: 0, failed: 0, scenarios: [] };
      $("selftestEl").innerHTML = SelfTest.diagnosticsHtml(f, s);
      renderRunsList();
    };
    $("exportMetricsBtn").onclick = async () => Pack.download(await Runs.exportJson(), "openhands-lite-metrics.json");
    $("resetCacheBtn").onclick = async () => {
      GHQueue.invalidateCache();
      RepoIndex.clear();
      try {
        const f = root && root.kv && root.kv.repoIndex;
        if (f) for (const k of await f.keys()) await f.delete(k);
      } catch (e) {}
      toast("Caches cleared.");
    };
    $("resetTokenBtn").onclick = disconnect;
    $("resetAllBtn").onclick = async () => {
      if (!confirm("Clear token, pinned repos, caches, chat logs, and run metrics from this browser?")) return;
      disconnect();
      localStorage.removeItem("ohl_pinned");
      GHQueue.invalidateCache();
      RepoIndex.clear();
      try {
        const kv = root && root.kv;
        if (kv) for (const folder of ["chats", "ohl_runs", "repoIndex", "ohl_etag"]) {
          if (kv[folder]) for (const k of await kv[folder].keys()) await kv[folder].delete(k);
        }
      } catch (e) {}
      await Runs.clear();
      S.log = []; $("chatLogEl").innerHTML = "";
      toast("All local data cleared.");
    };
    statusStrip();
    addMsg("agent", "Welcome to **OpenHands Lite**. Paste a GitHub token above to connect your repos (token stays in your browser, sent only to api.github.com), or try the demo repo. **Agentic mode is ON**: real tools run with SHA-bound read leases; file writes go through one ChangeSet that becomes **one atomic PR** after an exact-diff approval card. Screenshots use built-in vision (tool loop skipped). Anonymous third-party fallback is off by default — enable it explicitly next to the chat if you want it.");
  }

  if (document.readyState !== "loading") init();
  else document.addEventListener("DOMContentLoaded", init);
})();
