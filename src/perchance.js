// Perch — live Perchance.org project fetcher (client-side, no key).
// Mirrors the extraction strategy of push-perchance-to-new-github (PX):
//   downloadExport via api/downloadGenerator?format=html,
//   parse <script id="preloaded-generator-data"> + <script id="imported-generators">,
//   src files via user.uploads.dev/file/<key> from srcManifest,
//   imports via api/getGeneratorsAndDependencies.
// Uses direct fetch first, superFetch fallback (CORS-free proxy).
(function () {
  "use strict";

  function escName(input) {
    if (!input) return "";
    const s = String(input).trim();
    let m = /perchance\.org\/(?:[^/]*\/)?([a-z0-9-]+)/i.exec(s);
    if (m) return m[1].toLowerCase();
    m = /^([a-z0-9-]+)$/i.exec(s);
    if (m) return m[1].toLowerCase();
    return "";
  }

  function suggestName(input) {
    let s = String(input == null ? "" : input).trim().toLowerCase();
    const m = /perchance\.org\/(?:[^/]*\/)?([a-z0-9-]+)/i.exec(s);
    if (m) return m[1].toLowerCase();
    s = s.replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
    return s.slice(0, 60);
  }

  function readTag(htmlText, id) {
    const re = new RegExp('<script\\b[^>]*\\bid\\s*=\\s*["\']' + id + '["\'][^>]*>([\\s\\S]*?)<\\/script>', "i");
    const m = re.exec(htmlText);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) {}
    try { return JSON.parse(decodeURI(m[1])); } catch (e) {}
    return null;
  }

  function parseSingleFile(htmlText) {
    const gen = readTag(htmlText, "preloaded-generator-data");
    if (!gen || typeof gen !== "object") return null;
    const deps = readTag(htmlText, "imported-generators");
    return {
      name: gen.name || "project",
      pjs: gen.modelText || "",
      html: gen.outputTemplate || gen.html || "",
      srcManifest: (gen.srcManifest && typeof gen.srcManifest === "object") ? gen.srcManifest : {},
      imports: Array.isArray(deps) ? deps : [],
      raw: htmlText,
    };
  }

  function looksBinary(buf) {
    if (!buf || buf.length < 8) return false;
    let bad = 0;
    const lim = Math.min(buf.length, 8192);
    for (let i = 0; i < lim; i++) {
      const c = buf[i];
      if (c === 0 || (c < 32 && c !== 9 && c !== 10 && c !== 13)) {
        if (++bad > 10) return true;
      }
    }
    return false;
  }

  async function raceTimeout(promise, ms) {
    let timer = null;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error("timeout " + ms + "ms")), ms);
    });
    if (promise && typeof promise.catch === "function") promise.catch(() => {});
    try {
      const res = await Promise.race([promise, timeout]);
      clearTimeout(timer);
      return res;
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
  }

  async function sbFetch(url, opts, wantBytes) {
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        let res = null;
        const o = (opts == null) ? undefined : opts;
        try {
          res = await raceTimeout(fetch(url, o), 60000);
          if (res && res.ok === false && res.status >= 500) throw new Error("HTTP " + res.status);
        } catch (e) {
          if (window.root && window.root.superFetch) {
            res = await raceTimeout(
              o === undefined ? window.root.superFetch(url) : window.root.superFetch(url, o), 60000);
          } else throw e;
        }
        if (!res) throw new Error("empty response");
        if (res.ok === false) throw new Error("HTTP " + (res.status || "?") + " " + url);
        if (wantBytes) return new Uint8Array(await res.arrayBuffer());
        return await res.text();
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    const msg = (lastErr && lastErr.message) || String(lastErr);
    let kind = "";
    if (/downloadGenerator/i.test(url)) kind = "GEN_NOT_FOUND ";
    else if (/getGeneratorsAndDependencies/i.test(url)) kind = "IMPORTS_API ";
    else if (/user\.uploads\.dev/i.test(url)) kind = "ASSET ";
    const err = new Error(kind + msg + " [" + url.slice(0, 120) + "]");
    err.cause = lastErr;
    throw err;
  }

  async function downloadExport(name) {
    if (!name || !/^[a-z0-9-]+$/.test(String(name))) {
      const be = new Error("invalid generator name: " + String(name));
      be.code = "BAD_NAME";
      throw be;
    }
    const url = "https://perchance.org/api/downloadGenerator?generatorName=" + encodeURIComponent(name) + "&format=html";
    return await sbFetch(url, null, false);
  }

  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let idx = 0;
    async function worker() {
      while (true) {
        const i = idx++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    }
    const n = Math.min(limit, items.length);
    const workers = [];
    for (let k = 0; k < n; k++) workers.push(worker());
    await Promise.all(workers);
    return out;
  }

  async function downloadSrcFiles(manifest, onProgress) {
    const paths = Object.keys(manifest || {});
    const bytes = {};
    const failed = [];
    await mapLimit(paths, 6, async (p) => {
      const entry = manifest[p];
      const key = entry && (typeof entry === "string" ? entry : entry.key);
      const full = p.indexOf("src/") === 0 ? p : "src/" + p;
      if (!key || !/^[0-9a-f]{32}\.[a-z0-9]{1,20}$/i.test(key)) {
        bytes[full] = { empty: true, reason: "no public URL in manifest" };
        return;
      }
      const cdn = "https://user.uploads.dev/file/" + key;
      try {
        const b = await sbFetch(cdn, null, true);
        bytes[full] = { data: b, url: cdn };
      } catch (e) {
        bytes[full] = { empty: true, reason: String((e && e.message) || e) };
        failed.push(full);
      }
      if (onProgress) onProgress(full);
    });
    return { bytes, failed, paths };
  }

  function listImportNames(pjs, html, srcTexts) {
    const found = {};
    const re = /\{import\s*:\s*([a-z0-9-]+)\s*\}/gi;
    [pjs || "", html || ""].concat(srcTexts || []).forEach((t) => {
      let m;
      while ((m = re.exec(t))) found[m[1].toLowerCase()] = true;
    });
    return Object.keys(found);
  }

  async function resolveImports(names) {
    const uniq = Array.from(new Set((names || []).filter(Boolean))).slice(0, 20);
    if (!uniq.length) return {};
    const url = "https://perchance.org/api/getGeneratorsAndDependencies?generatorNames=" + uniq.map(encodeURIComponent).join(",");
    try {
      const txt = await sbFetch(url, null, false);
      const obj = JSON.parse(txt);
      return (obj && obj.generators) || {};
    } catch (e) {
      return { _error: String((e && e.message) || e) };
    }
  }

  function fnv(str) {
    let h = 0x811c9dc5;
    const s = String(str == null ? "" : str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 0x01000193) >>> 0;
    }
    return ("0000000" + h.toString(16)).slice(-8);
  }

  function quickHash(parsed) {
    if (!parsed) return "0";
    const man = parsed.srcManifest || {};
    const keys = Object.keys(man).sort().join(",");
    const sig = (parsed.pjs || "").length + ":" + fnv((parsed.pjs || "").slice(0, 6000) + "|" + (parsed.pjs || "").slice(-2000)) +
      "|" + (parsed.html || "").length + ":" + fnv((parsed.html || "").slice(0, 4000)) +
      "|man:" + keys.length + ":" + fnv(keys);
    return fnv(sig) + "-" + sig.length;
  }

  window.Perch = {
    escName, suggestName, parseSingleFile, downloadExport, downloadSrcFiles,
    resolveImports, listImportNames, looksBinary, quickHash,
    sbText: (u) => sbFetch(u, null, false),
    sbBytes: (u) => sbFetch(u, null, true),
  };
})();
