// GitHub REST wrapper — direct fetch (api.github.com supports CORS), superFetch fallback.
// Transport is pluggable so src/gh-queue.js can add a queue, retries, and quota tracking
// without changing any endpoint wrapper.
(function () {
  "use strict";
  const API = "https://api.github.com";

  const stats = { calls: 0, byMethod: {}, lastQuota: null, errors: 0 };

  function getToken() {
    return (localStorage.getItem("ohl_token") || "").trim().replace(/\s+/g, "");
  }

  function headers(extra, accept) {
    const h = Object.assign(
      { "Accept": accept || "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      extra || {}
    );
    const t = getToken();
    if (t) h["Authorization"] = "Bearer " + t;
    return h;
  }

  async function rawFetch(url, opts) {
    // Try direct fetch first (fast, full status codes). Fall back to superFetch on network/CORS failure.
    try {
      return await fetch(url, opts);
    } catch (e) {
      if (!window.root || !window.root.superFetch) throw e;
      return await window.root.superFetch(url, opts);
    }
  }

  let transport = rawFetch;
  let rawTransport = rawFetch;

  function observeResponse(res) {
    if (!res || !res.headers) return null;
    const h = res.headers;
    const limit = h.get ? h.get("x-ratelimit-limit") : null;
    const remaining = h.get ? h.get("x-ratelimit-remaining") : null;
    const reset = h.get ? h.get("x-ratelimit-reset") : null;
    const retryAfter = h.get ? h.get("retry-after") : null;
    if (limit != null || remaining != null || retryAfter != null) {
      stats.lastQuota = {
        limit: limit != null ? +limit : null,
        remaining: remaining != null ? +remaining : null,
        reset: reset != null ? +reset * 1000 : null,
        retryAfter: retryAfter != null ? +retryAfter : null,
        at: Date.now(),
      };
    }
    return stats.lastQuota;
  }

  async function request(path, opts) {
    opts = opts || {};
    const method = (opts.method || "GET").toUpperCase();
    stats.calls++;
    stats.byMethod[method] = (stats.byMethod[method] || 0) + 1;
    const res = await transport(API + path, {
      method,
      headers: headers(opts.headers, opts.accept),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    observeResponse(res);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { _raw: text }; }
    if (!res.ok) {
      stats.errors++;
      const msg = (data && data.message) ? data.message : ("HTTP " + res.status);
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      err.quota = stats.lastQuota;
      err.path = path;
      throw err;
    }
    return { data, headers: res.headers, text, status: res.status };
  }

  function gh(path, opts) { return request(path, opts); }

  async function ghText(path, accept) {
    const r = await request(path, { accept });
    return r.text;
  }

  function b64decode(b64) {
    // content API returns base64 with newlines
    const bin = atob(b64.replace(/\n/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function b64encode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function encodeRef(branch) {
    // Git ref paths contain literal "/" separators; encode each segment only.
    return String(branch || "main").split("/").map(encodeURIComponent).join("/");
  }

  function resetStats() {
    stats.calls = 0; stats.byMethod = {}; stats.errors = 0;
  }

  window.GH = {
    API,
    getToken,
    hasToken() { return !!getToken(); },
    stats,
    resetStats,
    observeResponse,
    setTransport(fn) { transport = fn || rawFetch; },
    setRawTransport(fn) { rawTransport = fn || rawFetch; },
    rawFetch(url, opts) { return rawTransport(url, opts); },
    rawFetchDirect: rawFetch,
    headers,
    // generic authed REST call (for refs, pulls, check-runs, templates, PATCH, DELETE…)
    async api(method, path, body) {
      const r = await request(path, { method, body });
      return r.data;
    },
    async apiFull(method, path, body) {
      return await request(path, { method, body });
    },
    // quota-free file body via raw.githubusercontent, API fallback
    async rawFile(owner, repo, path, ref) {
      const url = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + encodeURIComponent(ref) + "/" + path.split("/").map(encodeURIComponent).join("/");
      try {
        const r = await rawTransport(url, {});
        if (!r.ok) throw new Error("HTTP " + r.status);
        return await r.text();
      } catch (e) {
        const f = await window.GH.getFile(owner, repo, path, ref);
        return f.text || "";
      }
    },
    async validateToken() {
      const r = await gh("/user");
      return r.data;
    },
    async listMyRepos() {
      let out = [];
      for (let p = 1; p <= 2; p++) {
        const r = await gh("/user/repos?per_page=100&page=" + p + "&sort=updated");
        if (!r.data.length) break;
        out = out.concat(r.data);
        if (r.data.length < 100) break;
      }
      return out;
    },
    async getRepo(owner, repo) {
      return (await gh("/repos/" + owner + "/" + repo)).data;
    },
    async getCommitSha(owner, repo, branch) {
      const r = await gh("/repos/" + owner + "/" + repo + "/git/ref/heads/" + encodeRef(branch));
      return r.data && r.data.object ? r.data.object.sha : null;
    },
    async listBranches(owner, repo) {
      return (await gh("/repos/" + owner + "/" + repo + "/branches?per_page=100")).data;
    },
    async getTree(owner, repo, branch) {
      return (await gh("/repos/" + owner + "/" + repo + "/git/trees/" + encodeRef(branch) + "?recursive=1")).data;
    },
    async getTreeBySha(owner, repo, sha) {
      return (await gh("/repos/" + owner + "/" + repo + "/git/trees/" + encodeURIComponent(sha) + "?recursive=1")).data;
    },
    async getFile(owner, repo, path, ref) {
      const q = ref ? "?ref=" + encodeURIComponent(ref) : "";
      const d = (await gh("/repos/" + owner + "/" + repo + "/contents/" + path.split("/").map(encodeURIComponent).join("/") + q)).data;
      if (d.type === "dir") return { dir: true, entries: d };
      if (d.encoding === "base64" && d.content) {
        if (d.size > 400000) return { tooBig: true, sha: d.sha, size: d.size, path };
        return { sha: d.sha, size: d.size, path, text: b64decode(d.content) };
      }
      return { sha: d.sha, size: d.size || 0, path, text: "" };
    },
    async listIssues(owner, repo, state) {
      state = state || "open";
      return (await gh("/repos/" + owner + "/" + repo + "/issues?state=" + state + "&per_page=50&sort=updated")).data;
    },
    async getIssue(owner, repo, num) {
      return (await gh("/repos/" + owner + "/" + repo + "/issues/" + num)).data;
    },
    async listComments(owner, repo, num) {
      return (await gh("/repos/" + owner + "/" + repo + "/issues/" + num + "/comments?per_page=100")).data;
    },
    async postIssueComment(owner, repo, num, body) {
      return (await gh("/repos/" + owner + "/" + repo + "/issues/" + num + "/comments", { method: "POST", body: { body } })).data;
    },
    async createIssue(owner, repo, title, body) {
      return (await gh("/repos/" + owner + "/" + repo + "/issues", { method: "POST", body: { title, body } })).data;
    },
    async listPRs(owner, repo, state) {
      state = state || "open";
      return (await gh("/repos/" + owner + "/" + repo + "/pulls?state=" + state + "&per_page=50&sort=updated")).data;
    },
    async getPR(owner, repo, num) {
      return (await gh("/repos/" + owner + "/" + repo + "/pulls/" + num)).data;
    },
    async getPRFiles(owner, repo, num) {
      return (await gh("/repos/" + owner + "/" + repo + "/pulls/" + num + "/files?per_page=100")).data;
    },
    async getPRDiff(owner, repo, num) {
      return await ghText("/repos/" + owner + "/" + repo + "/pulls/" + num, "application/vnd.github.diff");
    },
    async updateFile(owner, repo, path, content, message, branch, sha) {
      return (await gh("/repos/" + owner + "/" + repo + "/contents/" + path.split("/").map(encodeURIComponent).join("/"), {
        method: "PUT",
        body: { message, content: b64encode(content), branch, sha },
      })).data;
    },
  };
})();
