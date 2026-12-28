// Runs — durable run records, stage machine, resume hints, and privacy-safe metrics.
// Only whitelisted fields are persisted: no tokens, full prompts, or file bodies.
(function () {
  "use strict";

  const FOLDER = "ohl_runs";
  const KEEP = 100;
  const FIELDS = ["id", "kind", "repo", "baseSha", "branch", "status", "stage", "artifacts", "pendingApproval", "error", "usage", "createdAt", "updatedAt", "tier"];
  let currentId = null;
  let cache = null;

  function folder() {
    return (window.root && window.root.kv && window.root.kv[FOLDER]) || null;
  }

  async function all() {
    if (cache) return cache;
    try {
      const f = folder();
      cache = f && Array.isArray(await f.get("_index")) ? await f.get("_index") : [];
    } catch (e) { cache = []; }
    return cache;
  }

  async function saveIndex() {
    try { const f = folder(); if (f) await f.set("_index", cache.slice(-KEEP)); } catch (e) {}
  }

  async function create(info) {
    const now = Date.now();
    const rec = {
      id: "run-" + now.toString(36) + "-" + Math.floor(Math.random() * 1e6).toString(36),
      kind: info.kind || "chat", repo: info.repo || "", baseSha: info.baseSha || "", branch: info.branch || "",
      status: "ready", stage: info.stage || "start", artifacts: {}, pendingApproval: null, error: null,
      usage: { rounds: 0, toolCalls: 0, modelCalls: 0, ghCalls: 0, charsSent: 0, retries: 0, parseFailures: 0 },
      tier: info.tier || 2, createdAt: now, updatedAt: now,
    };
    await update(rec.id, rec);
    currentId = rec.id;
    return rec;
  }

  async function update(id, patch) {
    if (!id) return null;
    const idx = await all();
    let rec = idx.find((r) => r.id === id);
    if (!rec) { rec = { id, usage: { rounds: 0, toolCalls: 0, modelCalls: 0, ghCalls: 0, charsSent: 0, retries: 0, parseFailures: 0 }, artifacts: {}, createdAt: Date.now() }; idx.push(rec); }
    for (const k of FIELDS) if (patch[k] !== undefined) rec[k] = patch[k];
    if (patch.usage && typeof patch.usage === "object") Object.assign(rec.usage, patch.usage);
    rec.updatedAt = Date.now();
    while (idx.length > KEEP) idx.shift();
    try { const f = folder(); if (f) await f.set(id, rec); } catch (e) {}
    await saveIndex();
    return rec;
  }

  function count(field, n) {
    const id = currentId;
    if (!id || !cache) return;
    const rec = cache.find((r) => r.id === id);
    if (!rec) return;
    if (rec.usage[field] == null) rec.usage[field] = 0;
    rec.usage[field] += n == null ? 1 : n;
    if (GH && GH.stats) rec.usage.ghCalls = GH.stats.calls;
    if (GHQueue && GHQueue.status()) rec.usage.retries = GHQueue.status().retries;
  }

  async function setStage(id, stage, status, extra) {
    return await update(id, Object.assign({ stage, status: status || "running" }, extra || {}));
  }

  async function recent(limit) {
    const idx = await all();
    return idx.slice(-(limit || 20)).reverse();
  }

  async function get(id) {
    const idx = await all();
    return idx.find((r) => r.id === id) || null;
  }

  async function exportJson() { return JSON.stringify(await all(), null, 2); }

  async function clear() {
    cache = []; currentId = null;
    try { const f = folder(); if (f) await f.delete("_index"); } catch (e) {}
  }

  window.Runs = { create, update, count, setStage, recent, get, exportJson, clear, get currentId() { return currentId; }, set currentId(v) { currentId = v; } };
})();
