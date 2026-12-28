// Validators — shared pure checks for every read/preview/publish path.
// No DOM, no network, no secrets. Used by agent-tools, change-set, resolver, pack, app.
(function () {
  "use strict";

  const BINARY_EXT = new Set(("png,jpg,jpeg,gif,webp,ico,bmp,tif,tiff,mp3,wav,ogg,mp4,mov,avi,"
    + "pdf,zip,tar,gz,7z,rar,exe,dll,so,dylib,woff,woff2,ttf,otf,eot,sqlite,db,lockb").split(","));

  const SECRET_RES = [
    /ghp_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY-----/,
    /sk-live-[A-Za-z0-9]+/,
    /xox[bpas]-[A-Za-z0-9-]+/,
    /AIza[0-9A-Za-z_-]{30}/,
  ];
  const SECRET_NAMES = [/(^|\/)\.env(\.|$)/, /\.pem$/, /\.key$/, /\.p12$/, /\.pfx$/, /secret|credential|passwd/i];
  const LOCK_NAMES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|Gemfile\.lock|uv\.lock)$/i;
  const MAX_FILE_CHARS = 100000;
  const MAX_DIFF_LINES = 40;

  function extOf(p) {
    const m = /\.([^./]{1,8})$/.exec(String(p || ""));
    return m ? m[1].toLowerCase() : "";
  }

  // Reject absolute paths, traversal, null/control characters, Windows drive letters.
  function validatePath(path) {
    const p = String(path == null ? "" : path).trim();
    if (!p) return { ok: false, reason: "empty path" };
    if (/[\0-\x1f]/.test(p)) return { ok: false, reason: "control character in path" };
    if (/^[\\/]|^[A-Za-z]:/.test(p)) return { ok: false, reason: "absolute path not allowed" };
    if (p.includes("\\")) return { ok: false, reason: "backslashes not allowed (use /)" };
    const segs = p.split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) return { ok: false, reason: "invalid or traversal path segment" };
    if (p.length > 500) return { ok: false, reason: "path too long (>500 chars)" };
    return { ok: true, path: p };
  }

  function scanSecrets(path, text) {
    const findings = [];
    const p = String(path || "");
    if (SECRET_NAMES.some((re) => re.test(p))) findings.push("secret-like filename");
    const t = String(text == null ? "" : text);
    SECRET_RES.forEach((re, i) => {
      // Report the pattern index, never the matched secret text.
      if (re.test(t)) findings.push("secret pattern #" + (i + 1));
    });
    return findings;
  }

  function checkSyntax(path, text) {
    const p = String(path || "");
    const t = String(text == null ? "" : text);
    const e = extOf(p);
    if (/^(js|jsx|mjs|cjs)$/.test(e)) {
      try { new Function(t); return { ok: true, status: "checked", label: "JS parses OK" }; }
      catch (err) {
        // Top-level import/export is valid ESM but not accepted by new Function.
        // Neutralize module-only statements once; real syntax errors still fail.
        if (/\b(import|export)\b/.test(t)) {
          const relaxed = t
            .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
            .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
            .replace(/^\s*export\s+\*\s+from\s+["'][^"']+["'];?\s*$/gm, "")
            .replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s+["'][^"']+["'])?;?\s*$/gm, "")
            .replace(/^\s*export\s+(default\s+)?/gm, "");
          try { new Function(relaxed); return { ok: true, status: "checked", label: "JS parses OK (ES module)" }; }
          catch (e2) { /* fall through with the real syntax error */ }
        }
        return { ok: false, status: "checked", error: String((err && err.message) || err), label: "JS syntax error" };
      }
    }
    if (e === "json") {
      try { JSON.parse(t); return { ok: true, status: "checked", label: "JSON parses OK" }; }
      catch (err) { return { ok: false, status: "checked", error: String((err && err.message) || err), label: "JSON syntax error" }; }
    }
    return { ok: true, status: "not_checked", label: "syntax not checked (" + (e || "no extension") + ")" };
  }

  function riskFlags(path, text, size) {
    const p = String(path || "");
    const flags = [];
    if (/^\.github\/workflows\//i.test(p)) flags.push("workflow file");
    if (LOCK_NAMES.test(p)) flags.push("dependency lock");
    if (BINARY_EXT.has(extOf(p))) flags.push("binary");
    if ((size || String(text == null ? "" : text).length) > MAX_FILE_CHARS) flags.push("large file");
    return flags;
  }

  function validateOperation(op, opts) {
    opts = opts || {};
    const errors = [];
    const vp = validatePath(op && op.path);
    if (!vp.ok) errors.push(vp.reason);
    const path = vp.ok ? vp.path : "";
    const text = op && op.newText != null ? String(op.newText) : "";
    const secrets = scanSecrets(path, text);
    const syntax = checkSyntax(path, text);
    if (!syntax.ok) errors.push(syntax.error || syntax.label);
    if (text.length > MAX_FILE_CHARS) errors.push("content too big (" + text.length + " > " + MAX_FILE_CHARS + " chars)");
    if (secrets.length && !opts.allowSecrets) errors.push("secret scan: " + secrets.join(", "));
    return {
      ok: errors.length === 0,
      errors,
      path,
      secrets,
      syntax,
      risk: { secretFindings: secrets, syntaxErrors: syntax.ok ? [] : [syntax.error || syntax.label], flags: riskFlags(path, text, text.length), touchesWorkflow: /^\.github\/workflows\//i.test(path) },
    };
  }

  // Small line diff summary for approval cards (no external library, bounded output).
  function diffText(before, after) {
    const a = String(before == null ? "" : before).split("\n");
    const b = String(after == null ? "" : after).split("\n");
    let added = 0, removed = 0;
    const lines = [];
    let i = 0, j = 0;
    while ((i < a.length || j < b.length) && lines.length < MAX_DIFF_LINES) {
      if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue; }
      let ai = -1, bj = -1, best = Infinity;
      for (let k = i; k < Math.min(a.length, i + 12); k++) {
        for (let l = j; l < Math.min(b.length, j + 12); l++) {
          const d = Math.abs(k - i) + Math.abs(l - j) + (a[k] === b[l] ? 0 : 2);
          if (d < best) { best = d; ai = k; bj = l; }
        }
      }
      if (ai >= 0 && a[ai] === b[bj] && best >= 2) { i++; j++; continue; }
      if (ai >= 0) { while (i < ai && lines.length < MAX_DIFF_LINES) { lines.push("-" + a[i++]); removed++; } }
      if (bj >= 0) { while (j < bj && lines.length < MAX_DIFF_LINES) { lines.push("+" + b[j++]); added++; } }
      if (i < a.length && j < b.length && lines.length < MAX_DIFF_LINES) { lines.push("-" + a[i++]); lines.push("+" + b[j++]); removed++; added++; }
      else if (i < a.length && lines.length < MAX_DIFF_LINES) { lines.push("-" + a[i++]); removed++; }
      else if (j < b.length && lines.length < MAX_DIFF_LINES) { lines.push("+" + b[j++]); added++; }
      else break;
    }
    while (i < a.length) { removed++; i++; }
    while (j < b.length) { added++; j++; }
    return { added, removed, lines, truncated: lines.length >= MAX_DIFF_LINES };
  }

  function safeJsonParse(text, maxChars) {
    let s = String(text == null ? "" : text).trim();
    const m = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(s);
    if (m) s = m[1].trim();
    const o = s.indexOf("{"), c = s.lastIndexOf("}");
    if (o !== -1 && c > o) s = s.slice(o, c + 1);
    if (maxChars && s.length > maxChars) return { ok: false, error: "JSON too long" };
    try { return { ok: true, value: JSON.parse(s) }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }

  // Detect real test commands from repo config files (never invent commands).
  // filesByName: { "package.json": text, "pyproject.toml": text, ".github/workflows/ci.yml": text }
  function detectVerifyCommands(filesByName) {
    const out = [];
    const f = filesByName || {};
    try {
      const pkg = JSON.parse(f["package.json"] || "{}");
      const scripts = pkg.scripts || {};
      if (scripts.test) out.push("npm test");
      if (scripts.lint) out.push("npm run lint");
      if (scripts.build) out.push("npm run build");
    } catch (e) {}
    if (/\[tool\.pytest\]|pytest|unittest/i.test(f["pyproject.toml"] || "")) out.push("pytest");
    if (/scripts\s*=|\[tool\.poetry\.scripts\]/m.test(f["pyproject.toml"] || "")) out.push("python -m unittest discover");
    if (/npm test|npm ci|pytest|go test|cargo test|mvn test/i.test(Object.keys(f).filter((k) => /^\.github\/workflows\//.test(k)).map((k) => f[k]).join("\n"))) {
      out.push("Check the workflow jobs in .github/workflows/");
    }
    return [...new Set(out)].slice(0, 6);
  }

  window.Validators = {
    BINARY_EXT, SECRET_RES, SECRET_NAMES, MAX_FILE_CHARS, extOf, validatePath,
    scanSecrets, checkSyntax, riskFlags, validateOperation, diffText, safeJsonParse, detectVerifyCommands,
  };
})();
