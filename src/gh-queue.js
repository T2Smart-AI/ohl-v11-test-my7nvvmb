// GHQueue — single reliability layer for GitHub API + raw fetches.
// Concurrency-limited queue, read retries with backoff/jitter, quota meter,
// ETag revalidation cache (kv, keyed by auth identity), and Link paging helper.
// Writes are NEVER blindly retried: callers reconcile with GitHub first.
(function () {
  "use strict";

  const MAX_READ_CONCURRENCY = 4;
  const MAX_WRITE_CONCURRENCY = 1;
  const MAX_READ_RETRIES = 2;
  const MAX_WAIT_MS = 30000;
  const CACHE_FOLDER = "ohl_etag";

  const state = {
    activeReads: 0, activeWrites: 0, waiting: 0,
    retries: 0, cacheHits: 0, lastError: null,
    etags: new Map(), cacheReady: null,
  };

  function fnv(s) {
    let h = 0x811c9dc5;
    const t = String(s == null ? "" : s);
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function identity() {
    // Hash only — never store or expose the token itself.
    return GH.hasToken() ? "u:" + fnv(GH.getToken()) : "anon";
  }

  function ensureCache() {
    if (state.cacheReady) return state.cacheReady;
    state.cacheReady = (async () => {
      try {
        if (window.root && window.root.kv && window.root.kv[CACHE_FOLDER]) {
          const entries = await window.root.kv[CACHE_FOLDER].entries();
          for (const [k, v] of entries) if (v && v.etag) state.etags.set(k, v);
        }
      } catch (e) { /* cache is best-effort */ }
    })();
    return state.cacheReady;
  }

  async function persistCache(key, value) {
    try {
      if (window.root && window.root.kv && window.root.kv[CACHE_FOLDER]) {
        await window.root.kv[CACHE_FOLDER].set(key, value);
      }
    } catch (e) { /* ignore quota errors */ }
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function jitter(base) { return Math.round(base * (0.75 + Math.random() * 0.5)); }

  function isWrite(opts) {
    return !!(opts && opts.method && !/^(GET|HEAD|OPTIONS)$/i.test(opts.method));
  }

  async function slot(write) {
    const key = write ? "activeWrites" : "activeReads";
    const max = write ? MAX_WRITE_CONCURRENCY : MAX_READ_CONCURRENCY;
    while (state[key] >= max) { state.waiting++; await sleep(40); state.waiting--; }
    state[key]++;
  }

  function release(write) {
    if (write) state.activeWrites = Math.max(0, state.activeWrites - 1);
    else state.activeReads = Math.max(0, state.activeReads - 1);
  }

  function quotaError(res, data) {
    const err = new Error((data && data.message) || ("HTTP " + res.status));
    err.status = res.status;
    err.data = data;
    err.quota = GH.observeResponse(res);
    err.path = res.url || "";
    return err;
  }

  function describeQuota(q) {
    if (!q || q.remaining == null) return "";
    const mins = q.reset ? Math.max(0, Math.ceil((q.reset - Date.now()) / 60000)) : null;
    return "API budget: " + q.remaining + (q.limit != null ? "/" + q.limit : "") + " left"
      + (mins != null ? "; resets in " + mins + " min" : "");
  }

  function waitMsFor(res, attempt) {
    const h = res.headers;
    const q = GH.observeResponse(res);
    if (q && q.retryAfter != null && q.retryAfter > 0) return Math.min(MAX_WAIT_MS, q.retryAfter * 1000);
    const ra = h && h.get ? h.get("retry-after") : null;
    if (ra && /^\d+$/.test(ra)) return Math.min(MAX_WAIT_MS, +ra * 1000);
    if (q && q.remaining === 0 && q.reset) {
      const d = q.reset - Date.now();
      if (d > 0 && d <= 10000) return d + 250;
      return -1; // long reset: fail fast with actionable message
    }
    return jitter(500 * Math.pow(3, attempt));
  }

  async function transport(url, opts) {
    opts = opts || {};
    const write = isWrite(opts);
    const apiCall = String(url).indexOf(GH.API + "/") === 0;
    const method = (opts.method || "GET").toUpperCase();
    const cacheable = apiCall && method === "GET" && !/\/user(?:[/?]|$)/.test(String(url)) && !opts.noCache;
    const key = cacheable ? identity() + "|" + url : null;

    await ensureCache();
    await slot(write);
    try {
      // Check known-exhausted primary quota before spending a request (reads only).
      const q = state.lastQuota || GH.stats.lastQuota;
      if (!write && q && q.remaining === 0 && q.reset && q.reset - Date.now() > 10000) {
        const e = new Error("GitHub API rate limit exhausted. " + describeQuota(q));
        e.status = 403; e.rateLimited = true; e.quota = q;
        state.lastError = e;
        throw e;
      }

      const headers = Object.assign({}, opts.headers || {});
      if (key && state.etags.has(key)) headers["If-None-Match"] = state.etags.get(key).etag;

      let netFails = 0;
      for (let attempt = 0; ; attempt++) {
        let res;
        try {
          res = await GH.rawFetchDirect(url, Object.assign({}, opts, { headers }));
        } catch (netErr) {
          if (write || netFails >= MAX_READ_RETRIES || /abort|cancel/i.test(String(netErr && netErr.message))) throw netErr;
          netFails++; state.retries++;
          await sleep(jitter(600 * netFails));
          continue;
        }
        GH.observeResponse(res);
        state.lastQuota = GH.stats.lastQuota;

        if (res.status === 304 && key && state.etags.has(key)) {
          state.cacheHits++;
          const body = state.etags.get(key).body;
          return new Response(body, { status: 200, statusText: "OK (ETag)", headers: res.headers });
        }
        if (res.ok) {
          if (key && res.headers && res.headers.get && res.headers.get("etag")) {
            const etag = res.headers.get("etag");
            const body = await res.clone().text();
            const rec = { etag, body, at: Date.now() };
            state.etags.set(key, rec);
            persistCache(key, rec);
          }
          return res;
        }
        // Never blind-retry writes or auth-check failures.
        if (write || res.status === 401 || res.status === 404 || res.status === 422) {
          let data = null;
          try { data = await res.clone().json(); } catch (e) {}
          state.lastError = quotaError(res, data);
          throw state.lastError;
        }
        const retryable = res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504
          || (res.status === 403 && (/secondary rate limit|abuse detection|rate limit/i.test((await res.clone().text()).slice(0, 400)) || (GH.stats.lastQuota && GH.stats.lastQuota.remaining === 0)));
        if (!retryable || attempt >= MAX_READ_RETRIES) {
          let data = null;
          try { data = await res.clone().json(); } catch (e) {}
          const err = quotaError(res, data);
          if (err.quota && err.quota.remaining === 0) err.rateLimited = true;
          state.lastError = err;
          throw err;
        }
        const wait = waitMsFor(res, attempt);
        if (wait < 0) {
          let data = null;
          try { data = await res.clone().json(); } catch (e) {}
          const err = quotaError(res, data);
          err.rateLimited = true;
          err.message += " (" + describeQuota(err.quota) + ")";
          state.lastError = err;
          throw err;
        }
        state.retries++;
        await sleep(wait);
      }
    } finally {
      release(write);
    }
  }

  // Fetch a paginated GitHub list endpoint by Link: <...>; rel="next".
  async function paged(path, opts) {
    opts = opts || {};
    const maxPages = opts.maxPages || 5;
    let next = path, pages = 0, items = [];
    while (next && pages < maxPages) {
      const r = await GH.apiFull("GET", next);
      const batch = Array.isArray(r.data) ? r.data : [];
      items = items.concat(batch);
      pages++;
      const link = r.headers && r.headers.get ? r.headers.get("link") : null;
      const m = link && /<([^>]+)>;\s*rel="next"/.exec(link);
      next = m ? m[1].replace(/^https:\/\/api\.github\.com/, "") : null;
      if (batch.length === 0) break;
    }
    return { items, pages, truncated: !!next };
  }

  function invalidateCache(match) {
    for (const k of state.etags.keys()) if (!match || k.indexOf(match) !== -1) state.etags.delete(k);
    try {
      const folder = window.root && window.root.kv && window.root.kv[CACHE_FOLDER];
      if (folder) {
        Promise.resolve(folder.keys()).then((keys) => {
          for (const k of keys || []) if (!match || k.indexOf(match) !== -1) folder.delete(k).catch(() => {});
        }).catch(() => {});
      }
    } catch (e) { /* best-effort */ }
  }

  function reset() {
    invalidateCache();
    state.activeReads = 0; state.activeWrites = 0; state.waiting = 0;
    state.retries = 0; state.cacheHits = 0; state.lastError = null;
    state.lastQuota = null;
    GH.stats.lastQuota = null;
  }

  function status() {
    return {
      activeReads: state.activeReads, activeWrites: state.activeWrites, waiting: state.waiting,
      retries: state.retries, cacheHits: state.cacheHits,
      quota: state.lastQuota || GH.stats.lastQuota,
      quotaLabel: describeQuota(state.lastQuota || GH.stats.lastQuota),
    };
  }

  window.GHQueue = {
    transport, paged, status, describeQuota, invalidateCache, reset, identity,
    MAX_READ_CONCURRENCY, MAX_WRITE_CONCURRENCY, MAX_READ_RETRIES,
  };

  GH.setTransport(transport);
  GH.setRawTransport(async (url, opts) => {
    // Non-API raw fetches share concurrency + retry/backoff, without ETag caching.
    return await transport(url, Object.assign({}, opts, { noCache: true }));
  });
})();
