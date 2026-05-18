// kiro-proxy-anthropic: Anthropic Messages API compatible proxy for Kiro
// Endpoint: POST /v1/messages
// Token source: Kiro CLI local SQLite

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const path = require("path");
const os = require("os");
const fs = require("fs");
const Database = require("better-sqlite3");
const systemInstructions = require("./system-instructions");

const PORT = parseInt(process.env.KIRO_PROXY_PORT || "11437");
const HOST = "q.us-east-1.amazonaws.com";

// ─────────────────────────────────────────────────────────────
// Retry / fallback config
// ─────────────────────────────────────────────────────────────
const RETRY_MAX = parseInt(process.env.KIRO_RETRY_MAX || "5");
const RETRY_BASE_MS = parseInt(process.env.KIRO_RETRY_BASE_MS || "800");
const RETRY_CAP_MS = parseInt(process.env.KIRO_RETRY_CAP_MS || "8000");
const FALLBACK_AFTER = parseInt(process.env.KIRO_FALLBACK_AFTER || "2");

function parseFallbackChain(raw) {
  if (!raw) return null;
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}
const USER_FALLBACK = parseFallbackChain(process.env.KIRO_FALLBACK_MODELS);

const DEFAULT_FALLBACK = {
  "claude-opus-4.7":   ["claude-opus-4.7", "claude-opus-4.6", "claude-opus-4.5", "auto"],
  "claude-opus-4.6":   ["claude-opus-4.6", "claude-opus-4.5", "auto"],
  "claude-opus-4.5":   ["claude-opus-4.5", "auto"],
  "claude-sonnet-4.6": ["claude-sonnet-4.6", "claude-sonnet-4.5", "claude-sonnet-4", "auto"],
  "claude-sonnet-4.5": ["claude-sonnet-4.5", "claude-sonnet-4", "auto"],
  "claude-sonnet-4":   ["claude-sonnet-4.6", "claude-sonnet-4.5", "claude-sonnet-4", "auto"],
  "claude-haiku-4.5":  ["claude-haiku-4.5", "claude-haiku-4", "auto"],
  "claude-haiku-4":    ["claude-haiku-4.5", "claude-haiku-4", "auto"],
  "auto":              ["auto", "claude-sonnet-4.6", "claude-haiku-4.5"]
};

function fallbackFor(model) {
  if (USER_FALLBACK && USER_FALLBACK.length) return USER_FALLBACK;
  return DEFAULT_FALLBACK[model] || [model];
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function backoff(attempt) {
  const exp = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * Math.pow(2, attempt));
  return Math.floor(exp / 2 + Math.random() * (exp / 2));
}

function classifyError(statusCode, body) {
  if (statusCode === 401 || statusCode === 403) return { retryable: true, capacity: false, auth: true, reason: `${statusCode}` };
  if (statusCode === 429) return { retryable: true, capacity: true, reason: "429" };
  if (statusCode >= 500) return { retryable: true, capacity: false, reason: `${statusCode}` };
  if (statusCode === 400) {
    try {
      const j = JSON.parse(body);
      const t = (j.__type || j.type || "").toLowerCase();
      const m = (j.message || "").toLowerCase();
      if (t.includes("throttl")) return { retryable: true, capacity: true, reason: "throttling" };
      if (t.includes("expiredtoken") || t.includes("unauthorized") || t.includes("accessdenied") || (m.includes("token") && m.includes("expired")))
        return { retryable: true, capacity: false, auth: true, reason: "expired" };
      if (m.includes("insufficient_model_capacity") || m.includes("high traffic") || m.includes("try again"))
        return { retryable: true, capacity: true, reason: "capacity" };
    } catch {}
  }
  return { retryable: false, capacity: false, reason: "hard" };
}

// ─────────────────────────────────────────────────────────────
// Kiro DB / token
// ─────────────────────────────────────────────────────────────
const DB_PATH = process.env.KIRO_DB_PATH || (() => {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  const candidates = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(localAppData, "Kiro-Cli", "data.sqlite3"),
      path.join(localAppData, "kiro-cli", "data.sqlite3"),
      path.join(appData, "kiro-cli", "data.sqlite3"),
      path.join(appData, "Kiro-Cli", "data.sqlite3")
    );
  } else if (process.platform === "darwin") {
    const xdg = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
    candidates.push(
      path.join(xdg, "kiro-cli", "data.sqlite3"),
      path.join(home, "Library", "Application Support", "kiro-cli", "data.sqlite3"),
      path.join(home, "Library", "Application Support", "Kiro-Cli", "data.sqlite3")
    );
  } else {
    const xdg = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
    candidates.push(path.join(xdg, "kiro-cli", "data.sqlite3"));
  }
  try {
    for (const c of candidates) if (fs.existsSync(c)) return c;
  } catch {}
  return candidates[0];
})();

const DUMP_DIR = process.env.KIRO_DUMP_DIR || os.tmpdir();
const REFRESH_SKEW_MS = parseInt(process.env.KIRO_REFRESH_SKEW_MS || `${5 * 60 * 1000}`);
let tokenCache = null;
let inflightRefresh = null;

function kiroOsName() {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "mac";
  return "linux";
}

function loadTokenFromDb() {
  const db = new Database(DB_PATH, { readonly: true });
  const row = db.prepare("SELECT value FROM auth_kv WHERE key='kirocli:social:token'").get();
  db.close();
  if (!row) throw new Error(`No token in Kiro DB (${DB_PATH}). Run: kiro-cli login`);
  const j = JSON.parse(row.value);
  const exp = j.expires_at ? Date.parse(j.expires_at) : 0;
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    profile_arn: j.profile_arn,
    provider: j.provider || "social",
    expires_at_ms: Number.isFinite(exp) ? exp : 0,
    client_id: j.client_id,
    client_secret: j.client_secret,
    region: j.region || "us-east-1"
  };
}

function saveTokenToDb(tok) {
  try {
    const db = new Database(DB_PATH);
    const value = JSON.stringify({
      access_token: tok.access_token,
      expires_at: new Date(tok.expires_at_ms).toISOString(),
      refresh_token: tok.refresh_token,
      provider: tok.provider,
      profile_arn: tok.profile_arn,
      ...(tok.client_id ? { client_id: tok.client_id } : {}),
      ...(tok.client_secret ? { client_secret: tok.client_secret } : {}),
      ...(tok.region ? { region: tok.region } : {})
    });
    db.prepare("UPDATE auth_kv SET value = ? WHERE key = 'kirocli:social:token'").run(value);
    db.close();
  } catch (e) {
    console.error(`[KIRO] failed to persist refreshed token to DB: ${e.message}`);
  }
}

function httpsPostJson(hostname, requestPath, payload) {
  const body = JSON.stringify(payload);
  const opts = {
    hostname, port: 443, path: requestPath, method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
  };
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
        try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(`bad JSON from refresh: ${e.message}`)); }
      });
    });
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("refresh timeout")));
    req.write(body);
    req.end();
  });
}

async function refreshAccessToken(cur) {
  const provider = (cur.provider || "").toLowerCase();
  const isOidc = provider === "iam-identity-center" || provider === "builder-id" || provider === "idc" || !!cur.client_id;
  let j;
  if (isOidc) {
    if (!cur.client_id || !cur.client_secret) {
      throw new Error("OIDC refresh requires client_id/client_secret in token record");
    }
    j = await httpsPostJson(`oidc.${cur.region || "us-east-1"}.amazonaws.com`, "/token", {
      clientId: cur.client_id,
      clientSecret: cur.client_secret,
      refreshToken: cur.refresh_token,
      grantType: "refresh_token"
    });
  } else {
    j = await httpsPostJson("prod.us-east-1.auth.desktop.kiro.dev", "/refreshToken", {
      refreshToken: cur.refresh_token
    });
  }

  const accessToken = j.accessToken || j.access_token;
  const refreshToken = j.refreshToken || j.refresh_token || cur.refresh_token;
  const expiresIn = Number(j.expiresIn || j.expires_in || 3600);
  if (!accessToken) throw new Error(`refresh returned no accessToken: ${JSON.stringify(j).slice(0, 200)}`);

  const next = {
    ...cur,
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at_ms: Date.now() + expiresIn * 1000
  };
  saveTokenToDb(next);
  const secondsLeft = Math.round((next.expires_at_ms - Date.now()) / 1000);
  console.log(`[KIRO] token refreshed (provider=${cur.provider}), expires in ${secondsLeft}s`);
  return next;
}

async function getToken(forceRefresh = false) {
  if (!tokenCache) tokenCache = loadTokenFromDb();
  const mustRefresh = forceRefresh || (tokenCache.expires_at_ms && tokenCache.expires_at_ms - Date.now() < REFRESH_SKEW_MS);
  if (!mustRefresh) return tokenCache;
  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = (async () => {
    try {
      try { tokenCache = loadTokenFromDb(); } catch {}
      if (!forceRefresh && tokenCache.expires_at_ms - Date.now() >= REFRESH_SKEW_MS) return tokenCache;
      tokenCache = await refreshAccessToken(tokenCache);
      return tokenCache;
    } finally {
      inflightRefresh = null;
    }
  })();
  return inflightRefresh;
}

// ─────────────────────────────────────────────────────────────
// AWS Event Stream parser
// ─────────────────────────────────────────────────────────────
class EventStreamParser {
  constructor() { this.buf = Buffer.alloc(0); }
  feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const events = [];
    while (this.buf.length >= 12) {
      const totalLen = this.buf.readUInt32BE(0);
      if (this.buf.length < totalLen) break;
      const headersLen = this.buf.readUInt32BE(4);
      const headerEnd = 12 + headersLen;
      const payloadEnd = totalLen - 4;
      let hp = 12;
      const headers = {};
      while (hp < headerEnd) {
        const nl = this.buf[hp++];
        const name = this.buf.slice(hp, hp + nl).toString(); hp += nl;
        const vt = this.buf[hp++];
        if (vt === 7) {
          const vl = this.buf.readUInt16BE(hp); hp += 2;
          headers[name] = this.buf.slice(hp, hp + vl).toString(); hp += vl;
        } else break;
      }
      events.push({ type: headers[":event-type"], payload: this.buf.slice(headerEnd, payloadEnd).toString() });
      this.buf = this.buf.slice(totalLen);
    }
    return events;
  }
}

// ─────────────────────────────────────────────────────────────
// Model normalization
// ─────────────────────────────────────────────────────────────
const VALID_MODELS = new Set([
  "auto","claude-opus-4.7","claude-opus-4.6","claude-sonnet-4.6","claude-opus-4.5",
  "claude-sonnet-4.5","claude-sonnet-4","claude-haiku-4.5","claude-haiku-4",
  "deepseek-3.2","minimax-m2.5","minimax-m2.1","qwen3-coder-next","glm-5"
]);

const MODEL_CONTEXT_WINDOW = {
  "auto":              1000000,
  "claude-opus-4.7":   1000000,
  "claude-opus-4.6":   1000000,
  "claude-sonnet-4.6": 1000000,
  "claude-opus-4.5":   200000,
  "claude-sonnet-4.5": 200000,
  "claude-sonnet-4":   200000,
  "claude-haiku-4.5":  200000,
  "claude-haiku-4":    200000,
  "deepseek-3.2":      164000,
  "minimax-m2.5":      196000,
  "minimax-m2.1":      196000,
  "qwen3-coder-next":  256000,
  "glm-5":             200000
};

function contextWindowFor(model) {
  return MODEL_CONTEXT_WINDOW[model] || 200000;
}

function estimateTokens(value) {
  if (!value) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Math.max(1, Math.ceil(text.length / 4));
}

function estimateAnthropicContentTokens(content) {
  if (content == null) return 0;
  if (typeof content === "string") return estimateTokens(content);
  if (!Array.isArray(content)) return estimateTokens(content);

  let total = 0;
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") { total += estimateTokens(block); continue; }
    if (block.type === "text") total += estimateTokens(block.text || "");
    else if (block.type === "image") total += 256;
    else if (block.type === "tool_use") total += estimateTokens(block.name || "") + estimateTokens(block.input || {});
    else if (block.type === "tool_result") total += estimateTokens(block.content || "");
    else total += estimateTokens(block);
  }
  return total;
}

function estimateAnthropicPromptTokens(body) {
  if (!body) return 0;
  let total = estimateAnthropicContentTokens(body.system || "");
  for (const msg of body.messages || []) total += estimateAnthropicContentTokens(msg.content);
  for (const tool of body.tools || []) {
    total += estimateTokens(tool.name || "");
    total += estimateTokens(tool.description || "");
    total += estimateTokens(tool.input_schema || {});
  }
  return total;
}

function buildAnthropicUsage(model, body, outputText, ctxPct) {
  const output = estimateTokens(outputText || "");
  let input;
  if (typeof ctxPct === "number" && ctxPct >= 0) {
    const totalFromPct = Math.max(output, Math.round((ctxPct / 100) * contextWindowFor(model)));
    input = Math.max(0, totalFromPct - output);
  } else {
    input = estimateAnthropicPromptTokens(body);
  }
  return { input_tokens: input, output_tokens: output };
}

function buildKiroRequestTooLargeHint(body, outgoingBytes, historyLen) {
  const bodyLc = String(body || "").toLowerCase();
  if ((outgoingBytes > 900 * 1024 || historyLen > 400) && bodyLc.includes("improperly formed")) {
    return `Kiro rejected the request as too large (history=${historyLen} messages, ${Math.round(outgoingBytes / 1024)}KB). Start a new chat, or lower model_auto_compact_token_limit in your client config.`;
  }
  return null;
}

// Patch 4: When AWS returns "Improperly formed request", scan the outgoing
// payload for the structural problems we know cause it and return a short
// human-readable diagnosis. Runs only on 400, so it's fine to be O(history).
function diagnoseImproperlyFormed(kiroReq) {
  const issues = [];
  try {
    const cs = kiroReq && kiroReq.conversationState;
    const history = (cs && cs.history) || [];
    const current = cs && cs.currentMessage;

    const findPair = (declaredIds, nextEntry) => {
      const ctx = nextEntry && nextEntry.userInputMessage && nextEntry.userInputMessage.userInputMessageContext;
      const have = new Set((ctx && Array.isArray(ctx.toolResults) ? ctx.toolResults : [])
        .map(r => r && r.toolUseId).filter(Boolean));
      const missing = declaredIds.filter(id => !have.has(id));
      const orphans = ctx && Array.isArray(ctx.toolResults)
        ? ctx.toolResults.filter(r => r && r.toolUseId && !declaredIds.includes(r.toolUseId)).map(r => r.toolUseId)
        : [];
      return { missing, orphans };
    };

    for (let i = 0; i < history.length; i++) {
      const asst = history[i] && history[i].assistantResponseMessage;
      if (!asst || !Array.isArray(asst.toolUses) || asst.toolUses.length === 0) continue;
      const declared = asst.toolUses.map(t => t.toolUseId).filter(Boolean);
      const next = history[i + 1] || (i === history.length - 1 ? current : null);
      const { missing, orphans } = findPair(declared, next);
      if (missing.length) issues.push(`history[${i}] assistant.toolUses missing toolResults for: ${missing.join(", ")}`);
      if (orphans.length) issues.push(`history[${i + 1}] userInputMessage has orphan toolResults: ${orphans.join(", ")}`);
    }

    // Walk every userInputMessage and check for empty/blank tool_result content.
    const checkUim = (label, uim) => {
      const trs = uim && uim.userInputMessageContext && uim.userInputMessageContext.toolResults;
      if (!Array.isArray(trs)) return;
      for (const tr of trs) {
        if (!tr || !tr.toolUseId) { issues.push(`${label} toolResult without toolUseId`); continue; }
        const c = tr.content;
        if (!Array.isArray(c) || c.length === 0) { issues.push(`${label} toolResult ${tr.toolUseId} has empty content[]`); continue; }
        for (const part of c) {
          if (!part || typeof part !== "object") { issues.push(`${label} toolResult ${tr.toolUseId} has non-object content part`); continue; }
          if (part.json === undefined || part.json === null) issues.push(`${label} toolResult ${tr.toolUseId} has null/undefined .json`);
        }
      }
    };
    for (let i = 0; i < history.length; i++) {
      checkUim(`history[${i}]`, history[i] && history[i].userInputMessage);
    }
    checkUim("currentMessage", current && current.userInputMessage);

    // Images on currentMessage / history must have format + source.bytes.
    const checkImages = (label, uim) => {
      if (!uim || !Array.isArray(uim.images)) return;
      for (let k = 0; k < uim.images.length; k++) {
        const img = uim.images[k];
        if (!img || !img.format) issues.push(`${label} images[${k}] missing format`);
        if (!img || !img.source || typeof img.source.bytes !== "string" || !img.source.bytes) {
          issues.push(`${label} images[${k}] missing source.bytes`);
        }
      }
    };
    for (let i = 0; i < history.length; i++) {
      checkImages(`history[${i}]`, history[i] && history[i].userInputMessage);
    }
    checkImages("currentMessage", current && current.userInputMessage);
  } catch (e) {
    issues.push(`diagnose threw: ${e.message}`);
  }
  return issues;
}

function thinkingCompatibilityNotice(body) {
  if (body?.thinking?.type === "enabled") {
    return "Kiro upstream does not expose Anthropic thinking blocks; answering without signed thinking content.";
  }
  return null;
}

function normalizeModel(m) {
  if (!m) return "auto";
  if (VALID_MODELS.has(m)) return m;
  const s = m.toLowerCase();
  if (/claude-opus-4[-.]?7/i.test(s)) return "claude-opus-4.7";
  if (/claude-opus-4[-.]?6/i.test(s)) return "claude-opus-4.6";
  if (/claude-opus-4[-.]?5/i.test(s)) return "claude-opus-4.5";
  if (/claude-opus/i.test(s)) return "claude-opus-4.7";
  if (/claude-sonnet-4[-.]?6/i.test(s)) return "claude-sonnet-4.6";
  if (/claude-sonnet-4[-.]?5/i.test(s)) return "claude-sonnet-4.5";
  if (/claude-sonnet-4/i.test(s)) return "claude-sonnet-4";
  if (/sonnet/i.test(s)) return "claude-sonnet-4.6";
  if (/claude-haiku/i.test(s) || /haiku/i.test(s)) return "claude-haiku-4.5";
  if (/deepseek/i.test(s)) return "deepseek-3.2";
  if (/qwen/i.test(s)) return "qwen3-coder-next";
  if (/glm/i.test(s)) return "glm-5";
  if (/minimax/i.test(s)) return "minimax-m2.5";
  return "auto";
}

// ─────────────────────────────────────────────────────────────
// Vision / images
// ─────────────────────────────────────────────────────────────
const MAX_IMAGE_BYTES = parseInt(process.env.KIRO_IMAGE_MAX_BYTES || `${20 * 1024 * 1024}`);
const IMAGE_FETCH_ENABLED = (process.env.KIRO_IMAGE_FETCH ?? "1") !== "0";
const IMAGE_FETCH_TIMEOUT_MS = parseInt(process.env.KIRO_IMAGE_FETCH_TIMEOUT_MS || "10000");
const IMAGE_FETCH_MAX_REDIRECTS = 3;

const MIME_TO_IMAGE_FORMAT = {
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp"
};

function detectImageMimeFromBytes(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
      buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
      (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return "image/gif";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4D) return "image/bmp";
  return null;
}

function parseDataUrl(url) {
  if (typeof url !== "string") return null;
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(url);
  if (!m || !m[2]) return null;
  return { mime: (m[1] || "").toLowerCase(), b64: m[3] };
}

function makeKiroImage(mime, b64) {
  if (!b64) return null;
  let fmt = MIME_TO_IMAGE_FORMAT[(mime || "").toLowerCase()];
  if (!fmt) {
    try {
      const sniffed = detectImageMimeFromBytes(Buffer.from(b64, "base64").slice(0, 16));
      if (sniffed) fmt = MIME_TO_IMAGE_FORMAT[sniffed];
    } catch {}
  }
  if (!fmt) {
    console.error(`[KIRO] image dropped: unsupported media type "${mime}"`);
    return null;
  }
  const approxBytes = Math.floor(b64.length * 3 / 4);
  if (approxBytes > MAX_IMAGE_BYTES) {
    console.error(`[KIRO] image dropped: ~${approxBytes}B exceeds MAX_IMAGE_BYTES=${MAX_IMAGE_BYTES}`);
    return null;
  }
  return { format: fmt, source: { bytes: b64 } };
}

function fetchUrlToBuffer(url, depth = 0) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    const client = /^https:/i.test(url) ? https : http;

    const req = client.get(url, (resp) => {
      const loc = resp.headers && resp.headers.location;
      if (resp.statusCode >= 300 && resp.statusCode < 400 && loc) {
        resp.resume();
        if (depth >= IMAGE_FETCH_MAX_REDIRECTS) return done(reject, new Error("too many redirects"));
        const next = /^https?:/i.test(loc) ? loc : new URL(loc, url).toString();
        fetchUrlToBuffer(next, depth + 1).then(v => done(resolve, v), e => done(reject, e));
        return;
      }
      if (resp.statusCode !== 200) {
        resp.resume();
        return done(reject, new Error(`HTTP ${resp.statusCode}`));
      }

      const chunks = [];
      let total = 0;
      resp.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_IMAGE_BYTES) {
          resp.destroy();
          req.destroy();
          return done(reject, new Error(`image too large (> ${MAX_IMAGE_BYTES}B)`));
        }
        chunks.push(chunk);
      });
      resp.on("end", () => {
        const mime = ((resp.headers && resp.headers["content-type"]) || "").split(";")[0].trim().toLowerCase();
        done(resolve, { buf: Buffer.concat(chunks), mime });
      });
      resp.on("error", err => done(reject, err));
    });

    req.setTimeout(IMAGE_FETCH_TIMEOUT_MS, () => req.destroy(new Error("image fetch timeout")));
    req.on("error", err => done(reject, err));
  });
}

async function resolveImageSources(messages) {
  if (!Array.isArray(messages) || !IMAGE_FETCH_ENABLED) return;
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || part.type !== "image" || !part.source) continue;
      const source = part.source;
      if (source.type !== "url" || typeof source.url !== "string" || !/^https?:/i.test(source.url)) continue;

      try {
        const { buf, mime } = await fetchUrlToBuffer(source.url);
        const finalMime = MIME_TO_IMAGE_FORMAT[mime] ? mime : detectImageMimeFromBytes(buf);
        if (!finalMime) {
          console.error(`[KIRO] image skipped (unknown mime): ${source.url}`);
          continue;
        }
        source.type = "base64";
        source.media_type = finalMime;
        source.data = buf.toString("base64");
        delete source.url;
      } catch (e) {
        console.error(`[KIRO] image fetch failed (${source.url}): ${e.message}`);
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Anthropic content helpers
// ─────────────────────────────────────────────────────────────
function flattenAnthropicContent(content) {
  if (typeof content === "string") return { text: content, toolUses: [], toolResults: [], images: [] };
  if (!Array.isArray(content)) return { text: "", toolUses: [], toolResults: [], images: [] };
  let text = "";
  const toolUses = [], toolResults = [], images = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") text += (block.text || "") + "\n";
    else if (block.type === "tool_use") toolUses.push({ id: block.id, name: block.name, input: block.input || {} });
    else if (block.type === "thinking" || block.type === "redacted_thinking") {
      continue;
    }
    else if (block.type === "image" && block.source) {
      const source = block.source;
      if (source.type === "base64" && source.data) {
        const parsed = parseDataUrl(source.data);
        const img = parsed ? makeKiroImage(parsed.mime, parsed.b64) : makeKiroImage(source.media_type || "", source.data);
        if (img) images.push(img);
      } else if (source.type === "url" && typeof source.url === "string") {
        const parsed = parseDataUrl(source.url);
        if (parsed) {
          const img = makeKiroImage(parsed.mime, parsed.b64);
          if (img) images.push(img);
        } else {
          console.error("[KIRO] image.source.url not inlined as data URL, skipping");
        }
      }
    }
    else if (block.type === "tool_result") {
      let rc;
      if (typeof block.content === "string") rc = block.content;
      else if (Array.isArray(block.content)) {
        if (block.content.length === 0) rc = "";
        else rc = block.content.map(c => {
          if (!c) return "";
          if (c.type === "text") return c.text || "";
          return JSON.stringify(c);
        }).join("\n");
      }
      else if (block.content == null) rc = "";
      else rc = JSON.stringify(block.content);
      // Patch 2: AWS CodeWhisperer rejects empty/blank tool_result content with
      // "Improperly formed request". Normalize anything empty to a placeholder.
      if (rc == null || rc === "" || rc === "[]" || rc === "{}") rc = "(no output)";
      toolResults.push({ tool_use_id: block.tool_use_id, content: rc, is_error: !!block.is_error });
    }
  }
  return { text: text.trim(), toolUses, toolResults, images };
}

function tryParseJson(s) { try { return JSON.parse(s); } catch { return { result: s }; } }

// Patch 2: Build a CodeWhisperer-safe tool_result content payload.
// AWS rejects { json: undefined } / { json: null } as "Improperly formed request".
function safeToolResultContent(rawContent) {
  if (rawContent == null || rawContent === "") return [{ json: { result: "(no output)" } }];
  const parsed = tryParseJson(rawContent);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    // Drop undefined values that JSON.stringify would silently strip.
    const clean = {};
    let hasKey = false;
    for (const [k, v] of Object.entries(parsed)) {
      if (v === undefined) continue;
      clean[k] = v;
      hasKey = true;
    }
    if (!hasKey) return [{ json: { result: String(rawContent) } }];
    return [{ json: clean }];
  }
  return [{ json: { result: String(rawContent ?? "") } }];
}

// Patch 1+3: Synthesize a stand-in tool_result for an orphaned tool_use id.
// Used when an assistant turn declared tool_use IDs that the next user turn
// never answered (e.g. user aborted the tool call, /compact dropped the result,
// proxy retry replayed history). AWS CodeWhisperer requires every assistant
// toolUseId to have a paired toolResult in the very next userInputMessage —
// otherwise the whole request fails validation with "Improperly formed request".
function synthesizeMissingToolResult(toolUseId) {
  return {
    toolUseId,
    content: [{ json: { result: "(no result: tool call was interrupted)" } }],
    status: "error"
  };
}

function normalizeToolUseId(id) {
  if (!id) return `tooluse_${crypto.randomBytes(10).toString("hex")}`;
  if (id.startsWith("tooluse_")) return id;
  return `tooluse_${id.replace(/^(toolu_|call_|tool_)/, "")}`;
}

function lastAssistantToolIds(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h.assistantResponseMessage?.toolUses?.length)
      return new Set(h.assistantResponseMessage.toolUses.map(t => t.toolUseId));
    if (h.assistantResponseMessage) break;
  }
  return new Set();
}

function filterOrphanToolResults(results, validIds) {
  return results.filter(r => validIds.has(r.toolUseId));
}

// Patch 1+3: Walk the assembled history and ensure every assistant turn that
// declared toolUses[] is followed by a userInputMessage whose
// userInputMessageContext.toolResults[] contains a result for *each* of those
// toolUseIds. Missing pairs are filled with synthesized "(interrupted)" stubs,
// extra orphan results are stripped. Without this, a single aborted tool call
// earlier in the chat poisons every subsequent request with HTTP 400
// "Improperly formed request" from AWS CodeWhisperer.
function reconcileToolPairs(history) {
  for (let i = 0; i < history.length; i++) {
    const entry = history[i];
    const assistant = entry && entry.assistantResponseMessage;
    if (!assistant || !Array.isArray(assistant.toolUses) || assistant.toolUses.length === 0) continue;

    const declaredIds = assistant.toolUses.map(t => t.toolUseId).filter(Boolean);
    if (!declaredIds.length) continue;

    const next = history[i + 1];
    const nextUim = next && next.userInputMessage;

    if (!nextUim) {
      // Assistant declared tool_use but there is no following user turn at all.
      // Insert a synthetic user turn with stub results so AWS validation passes.
      const stubs = declaredIds.map(id => synthesizeMissingToolResult(id));
      history.splice(i + 1, 0, {
        userInputMessage: {
          content: "",
          userInputMessageContext: { toolResults: stubs },
          origin: "KIRO_CLI",
          modelId: assistant.__kiroModelId || "auto"
        }
      });
      continue;
    }

    const ctx = nextUim.userInputMessageContext = nextUim.userInputMessageContext || {};
    const existing = Array.isArray(ctx.toolResults) ? ctx.toolResults : [];
    const have = new Set(existing.map(r => r && r.toolUseId).filter(Boolean));
    const declaredSet = new Set(declaredIds);

    // Drop orphan tool_results that don't match any declared id.
    const kept = existing.filter(r => r && declaredSet.has(r.toolUseId));

    // Append stubs for declared ids that have no matching tool_result.
    for (const id of declaredIds) {
      if (!have.has(id)) kept.push(synthesizeMissingToolResult(id));
    }

    if (kept.length) ctx.toolResults = kept;
    else delete ctx.toolResults;
  }
  return history;
}

// Patch 5: AWS CodeWhisperer rejects consecutive userInputMessage entries in
// history (no assistant between them). This can happen when Claude Code sends
// a system-reminder as a separate user message, or after /compact merges turns.
// Merge adjacent user entries by concatenating content and combining toolResults.
function mergeAdjacentUsers(history) {
  let i = 0;
  while (i < history.length - 1) {
    const curr = history[i], next = history[i + 1];
    if (curr.userInputMessage && next.userInputMessage) {
      const u1 = curr.userInputMessage, u2 = next.userInputMessage;
      const merged = u1.content && u2.content ? u1.content + "\n\n" + u2.content : u1.content || u2.content || "";
      const ctx1 = u1.userInputMessageContext || {}, ctx2 = u2.userInputMessageContext || {};
      const trs = [...(ctx1.toolResults || []), ...(ctx2.toolResults || [])];
      const tools = ctx1.tools || ctx2.tools;
      const imgs = [...(u1.images || []), ...(u2.images || [])];
      const mergedCtx = { ...ctx1, ...ctx2 };
      if (trs.length) mergedCtx.toolResults = trs; else delete mergedCtx.toolResults;
      if (tools) mergedCtx.tools = tools;
      u1.content = merged;
      u1.userInputMessageContext = mergedCtx;
      if (imgs.length) u1.images = imgs; else delete u1.images;
      history.splice(i + 1, 1);
    } else { i++; }
  }
  return history;
}

// Patch 6: If the last history entry is a userInputMessage and currentMessage
// is also a userInputMessage, merge them. AWS requires assistant between users.
function mergeLastUserIntoCurrent(history, currentMessage) {
  if (!history.length || !currentMessage?.userInputMessage) return;
  const last = history[history.length - 1];
  if (!last.userInputMessage) return;
  const u1 = last.userInputMessage, u2 = currentMessage.userInputMessage;
  const merged = u1.content && u2.content ? u1.content + "\n\n" + u2.content : u1.content || u2.content || "";
  const ctx1 = u1.userInputMessageContext || {}, ctx2 = u2.userInputMessageContext || {};
  const trs = [...(ctx1.toolResults || []), ...(ctx2.toolResults || [])];
  const tools = ctx2.tools || ctx1.tools;
  const imgs = [...(u1.images || []), ...(u2.images || [])];
  const mergedCtx = { ...ctx1, ...ctx2 };
  if (trs.length) mergedCtx.toolResults = trs; else delete mergedCtx.toolResults;
  if (tools) mergedCtx.tools = tools;
  u2.content = merged;
  u2.userInputMessageContext = mergedCtx;
  if (imgs.length) u2.images = imgs; else delete u2.images;
  history.pop();
}

// Patch 7: AWS CodeWhisperer rejects userInputMessageContext.toolResults that
// contain duplicate toolUseIds. Claude Code can send the same tool_result
// twice (e.g. on retry, or when both an error and a success arrive for the
// same tool_use). Dedupe by toolUseId, preferring the entry with status
// "success" if present (otherwise keep the last one).
function dedupeToolResults(uim) {
  if (!uim) return;
  const ctx = uim.userInputMessageContext;
  const trs = ctx && Array.isArray(ctx.toolResults) ? ctx.toolResults : null;
  if (!trs || trs.length < 2) return;
  const byId = new Map();
  for (const tr of trs) {
    if (!tr || !tr.toolUseId) continue;
    const prev = byId.get(tr.toolUseId);
    if (!prev) { byId.set(tr.toolUseId, tr); continue; }
    // Prefer success over error; otherwise keep the latest one (overwrite).
    if (prev.status === "success") continue;
    byId.set(tr.toolUseId, tr);
  }
  ctx.toolResults = [...byId.values()];
}

// ─────────────────────────────────────────────────────────────
// Anthropic → Kiro conversion
// ─────────────────────────────────────────────────────────────
function anthropicToKiro(body, overrideModel, instructionsHeader) {
  const { messages, tools: anthropicTools, system } = body;
  const model = overrideModel || normalizeModel(body.model);

  let systemPrompt = "";
  if (typeof system === "string") systemPrompt = system;
  else if (Array.isArray(system)) systemPrompt = system.map(s => s.type === "text" ? s.text : "").join("\n");
  // Apply extra system instructions (loaded from files if configured).
  systemPrompt = systemInstructions.apply(systemPrompt, instructionsHeader);

  const kiroTools = (anthropicTools || []).map(t => ({
    toolSpecification: { name: t.name, description: t.description || "", inputSchema: { json: t.input_schema || { type: "object", properties: {} } } }
  }));

  const history = [];
  let pendingUserMessage = null, pendingAssistantMessage = null, pendingToolResults = [];

  for (const msg of messages) {
    const { text, toolUses, toolResults, images } = flattenAnthropicContent(msg.content);
    if (msg.role === "user") {
      if (pendingAssistantMessage) { history.push({ assistantResponseMessage: pendingAssistantMessage }); pendingAssistantMessage = null; }
      if (pendingToolResults.length) {
        const kept = filterOrphanToolResults(pendingToolResults, lastAssistantToolIds(history));
        if (kept.length) history.push({ userInputMessage: { content: "", userInputMessageContext: { toolResults: kept }, origin: "KIRO_CLI", modelId: model } });
        pendingToolResults = [];
      }
      if (pendingUserMessage) { history.push({ userInputMessage: pendingUserMessage }); pendingUserMessage = null; }
      if (toolResults.length) {
        for (const tr of toolResults)
          pendingToolResults.push({ toolUseId: normalizeToolUseId(tr.tool_use_id), content: safeToolResultContent(tr.content), status: tr.is_error ? "error" : "success" });
      }
      if (text || images.length) {
        pendingUserMessage = { content: text, userInputMessageContext: {}, origin: "KIRO_CLI", modelId: model };
        if (images.length) pendingUserMessage.images = images;
      } else if (toolResults.length && !pendingUserMessage) {
        pendingUserMessage = { content: "", userInputMessageContext: {}, origin: "KIRO_CLI", modelId: model };
      }
    } else if (msg.role === "assistant") {
      if (pendingAssistantMessage) { history.push({ assistantResponseMessage: pendingAssistantMessage }); pendingAssistantMessage = null; }
      if (pendingToolResults.length) {
        const kept = filterOrphanToolResults(pendingToolResults, lastAssistantToolIds(history));
        if (kept.length) {
          const merged = { content: pendingUserMessage ? pendingUserMessage.content : "", userInputMessageContext: { toolResults: kept }, origin: "KIRO_CLI", modelId: model };
          if (pendingUserMessage?.images?.length) merged.images = pendingUserMessage.images;
          history.push({ userInputMessage: merged });
        }
        else if (pendingUserMessage && (pendingUserMessage.content || pendingUserMessage.images?.length)) history.push({ userInputMessage: { ...pendingUserMessage } });
        pendingToolResults = []; pendingUserMessage = null;
      } else if (pendingUserMessage) { history.push({ userInputMessage: pendingUserMessage }); pendingUserMessage = null; }
      const assistantMsg = { messageId: crypto.randomUUID(), content: text };
      if (toolUses.length) assistantMsg.toolUses = toolUses.map(tu => ({ toolUseId: normalizeToolUseId(tu.id), name: tu.name, input: tu.input }));
      if (!assistantMsg.content && !assistantMsg.toolUses) assistantMsg.content = ".";
      pendingAssistantMessage = assistantMsg;
    }
  }

  if (pendingAssistantMessage) { history.push({ assistantResponseMessage: pendingAssistantMessage }); pendingAssistantMessage = null; }

  const userContext = { envState: { operatingSystem: kiroOsName(), currentWorkingDirectory: process.cwd() } };
  if (kiroTools.length) userContext.tools = kiroTools;
  if (pendingToolResults.length) {
    const kept = filterOrphanToolResults(pendingToolResults, lastAssistantToolIds(history));
    if (kept.length) userContext.toolResults = kept;
  }

  let currentMessage;
  if (pendingUserMessage) {
    let content = pendingUserMessage.content;
    if (systemPrompt && history.length === 0) content = systemPrompt + "\n\n" + content;
    if (!content && !pendingUserMessage.images?.length) content = userContext.toolResults ? "continue" : ".";
    const uim = { content, userInputMessageContext: userContext, origin: "KIRO_CLI", modelId: model };
    if (pendingUserMessage.images?.length) uim.images = pendingUserMessage.images;
    currentMessage = { userInputMessage: uim };
  } else if (pendingToolResults.length) {
    const uim = { content: "continue", userInputMessageContext: userContext, origin: "KIRO_CLI", modelId: model };
    if (pendingUserMessage?.images?.length) uim.images = pendingUserMessage.images;
    currentMessage = { userInputMessage: uim };
  } else {
    currentMessage = { userInputMessage: { content: systemPrompt || ".", userInputMessageContext: userContext, origin: "KIRO_CLI", modelId: model } };
  }

  // ── Persona history injection ──
  // (disabled — causes 400 on Kiro API)
  // TODO: inject persona through alternate mechanism

  // Patch 1+3: After assembling history + currentMessage, walk the timeline
  // one more time and fill any unpaired assistant tool_use ids with stub
  // tool_results so AWS validation accepts the request.
  reconcileToolPairs(history);

  // Special case: the *last* history entry is an assistantResponseMessage with
  // toolUses[]. The pair for those ids lives in `currentMessage`, not in
  // history — so reconcileToolPairs can't see it. Fix it manually.
  if (history.length > 0 && currentMessage && currentMessage.userInputMessage) {
    const lastEntry = history[history.length - 1];
    const lastAsst = lastEntry && lastEntry.assistantResponseMessage;
    if (lastAsst && Array.isArray(lastAsst.toolUses) && lastAsst.toolUses.length > 0) {
      const declared = lastAsst.toolUses.map(t => t.toolUseId).filter(Boolean);
      const ctx = currentMessage.userInputMessage.userInputMessageContext =
        currentMessage.userInputMessage.userInputMessageContext || {};
      const existing = Array.isArray(ctx.toolResults) ? ctx.toolResults : [];
      const declaredSet = new Set(declared);
      const have = new Set(existing.map(r => r && r.toolUseId).filter(Boolean));
      const kept = existing.filter(r => r && declaredSet.has(r.toolUseId));
      for (const id of declared) {
        if (!have.has(id)) kept.push(synthesizeMissingToolResult(id));
      }
      if (kept.length) ctx.toolResults = kept;
    }
  }

  // Patch 5+6: AWS rejects consecutive user turns. Merge adjacent users in
  // history, and merge a trailing user-history entry into currentMessage.
  mergeAdjacentUsers(history);
  mergeLastUserIntoCurrent(history, currentMessage);

  // Patch 7: AWS rejects duplicate toolUseIds in any single toolResults[].
  // Run dedupe on every userInputMessage after the merges (which can produce
  // duplicates by concatenating two trs[] lists).
  for (const h of history) {
    if (h && h.userInputMessage) dedupeToolResults(h.userInputMessage);
  }
  if (currentMessage && currentMessage.userInputMessage) dedupeToolResults(currentMessage.userInputMessage);

  return { conversationState: { conversationId: crypto.randomUUID(), history, currentMessage, chatTriggerType: "MANUAL", agentTaskType: "vibe" } };
}

// ─────────────────────────────────────────────────────────────
// Single HTTPS attempt to Kiro
// ─────────────────────────────────────────────────────────────
function kiroAttempt(body, tokenData) {
  return new Promise((resolve) => {
    const opts = {
      hostname: HOST, port: 443, path: "/", method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": "AmazonCodeWhispererStreamingService.GenerateAssistantResponse",
        "authorization": `Bearer ${tokenData.access_token}`,
        "content-length": Buffer.byteLength(body)
      }
    };
    const req = https.request(opts, (proxyRes) => {
      if (proxyRes.statusCode === 200) { resolve({ ok: true, proxyRes }); return; }
      let errBody = "";
      proxyRes.on("data", d => errBody += d);
      proxyRes.on("end", () => resolve({ ok: false, statusCode: proxyRes.statusCode, body: errBody, cls: classifyError(proxyRes.statusCode, errBody) }));
    });
    req.on("error", (err) => resolve({ ok: false, transport: err }));
    req.write(body);
    req.end();
  });
}

// Retry + fallback loop. Returns { ok, proxyRes, usedModel } or { ok:false, statusCode, body, usedModel }
async function sendWithRetry(parsed, tokenData, instructionsHeader) {
  try { await resolveImageSources(parsed.messages); } catch (e) { console.error("[KIRO] image prefetch error:", e.message); }

  const requestedModel = normalizeModel(parsed.model);
  const chain = fallbackFor(requestedModel);
  let lastErr = null;
  let authRefreshUsed = false;

  for (let modelIdx = 0; modelIdx < chain.length; modelIdx++) {
    const tryModel = chain[modelIdx];
    let capacityStrikes = 0;

    for (let attempt = 0; attempt < RETRY_MAX; attempt++) {
      const kiroReq = anthropicToKiro(parsed, tryModel, instructionsHeader);
      kiroReq.profileArn = tokenData.profile_arn;
      const bodyStr = JSON.stringify(kiroReq);

      const res = await kiroAttempt(bodyStr, tokenData);
      if (res.ok) return { ok: true, proxyRes: res.proxyRes, usedModel: tryModel };

      lastErr = res;
      if (res.transport) {
        console.error(`[KIRO] transport err: ${res.transport.message} (model=${tryModel} attempt=${attempt})`);
        await sleep(backoff(attempt));
        continue;
      }

      const { statusCode, body, cls } = res;
      console.error(`[KIRO] ${statusCode} (${cls.reason}) model=${tryModel} attempt=${attempt}: ${body.slice(0,180)}`);

      if (statusCode === 400) {
        const outgoingBytes = Buffer.byteLength(bodyStr);
        const historyLen = kiroReq?.conversationState?.history?.length || 0;
        console.error(`[KIRO]   outgoing=${outgoingBytes}B, history=${historyLen} entries`);
        let diagnosis = [];
        if (/improperly\s+formed/i.test(body)) {
          diagnosis = diagnoseImproperlyFormed(kiroReq);
          if (diagnosis.length) {
            console.error(`[KIRO]   diagnosis:`);
            for (const line of diagnosis) console.error(`[KIRO]     - ${line}`);
          } else {
            console.error(`[KIRO]   diagnosis: no structural issues detected (cause may be unsupported field, schema drift, or upstream bug)`);
          }
        }
        try {
          const dumpPath = path.join(DUMP_DIR, `kiro-proxy-anthropic-400-${Date.now()}.json`);
          fs.writeFileSync(dumpPath, JSON.stringify({ incoming: parsed, outgoing: kiroReq, err: body, model: tryModel, outgoingBytes, historyLen, diagnosis }, null, 2));
          console.error(`[KIRO]   dump: ${dumpPath}`);
        } catch {}
        const requestTooLargeHint = buildKiroRequestTooLargeHint(body, outgoingBytes, historyLen);
        if (requestTooLargeHint) return { ok: false, statusCode, body: requestTooLargeHint, usedModel: tryModel };
      }

      if (!cls.retryable) return { ok: false, statusCode, body, usedModel: tryModel };
      if (cls.auth && !authRefreshUsed) {
        authRefreshUsed = true;
        console.warn(`[KIRO] ${cls.reason} -> forcing token refresh`);
        try { tokenData = await getToken(true); } catch (e) {
          console.error(`[KIRO] forced refresh failed: ${e.message}`);
          return { ok: false, statusCode, body, usedModel: tryModel };
        }
        continue;
      }
      if (cls.capacity) capacityStrikes++;
      if (cls.capacity && capacityStrikes >= FALLBACK_AFTER && modelIdx < chain.length - 1) {
        console.warn(`[KIRO] capacity exhausted on ${tryModel}, falling back to ${chain[modelIdx+1]}`);
        break;
      }
      await sleep(backoff(attempt));
    }
  }

  if (lastErr?.transport) return { ok: false, statusCode: 502, body: JSON.stringify({ type: "error", error: { type: "api_error", message: lastErr.transport.message } }), usedModel: "none" };
  if (lastErr) return { ok: false, statusCode: lastErr.statusCode, body: lastErr.body, usedModel: "none" };
  return { ok: false, statusCode: 503, body: JSON.stringify({ type: "error", error: { type: "api_error", message: "All fallback models exhausted" } }), usedModel: "none" };
}

// ─────────────────────────────────────────────────────────────
// HTTP Server — Anthropic Messages API
// ─────────────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(200); res.end(); return; }
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }

  if (req.url === "/debug/instructions" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(systemInstructions.status(), null, 2));
    return;
  }
  if (req.url === "/debug/instructions/reload" && req.method === "POST") {
    systemInstructions.reload();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(systemInstructions.status(), null, 2));
    return;
  }

  if (req.url === "/v1/models" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [...VALID_MODELS].map(id => ({ type: "model", id, display_name: id, created_at: new Date().toISOString() })), has_more: false }));
    return;
  }

  if (req.url.startsWith("/v1/messages") && req.method === "POST") {
    let raw = "";
    req.on("data", c => raw += c);
    req.on("end", async () => {
      let parsed;
      try { parsed = JSON.parse(raw); } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Invalid JSON" } }));
        return;
      }

      const thinkingNotice = thinkingCompatibilityNotice(parsed);
      if (thinkingNotice) {
        console.warn(`[KIRO] ${thinkingNotice}`);
        res.setHeader("x-kiro-proxy-thinking", "unsupported-by-upstream");
      }

      let tokenData;
      try { tokenData = await getToken(); } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: e.message } }));
        return;
      }

      const result = await sendWithRetry(parsed, tokenData, req.headers["x-proxy-instructions"]);
      const model = result.usedModel || normalizeModel(parsed.model);
      const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`;

      if (!result.ok) {
        res.writeHead(result.statusCode || 502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: (result.body || "").slice(0, 400) } }));
        return;
      }

      const streaming = parsed.stream === true;
      const proxyRes = result.proxyRes;

      if (streaming) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
        const sendEvent = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

        sendEvent("message_start", { type: "message_start", message: { id: msgId, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: estimateAnthropicPromptTokens(parsed), output_tokens: 0 } } });

        const parser = new EventStreamParser();
        let textBlockIndex = -1, textBlockStarted = false;
        const toolBlocks = new Map();
        let blockCounter = 0, stopReason = "end_turn";
        let outputForUsage = "";
        let ctxPct = null;

        proxyRes.on("data", (chunk) => {
          for (const e of parser.feed(chunk)) {
            if (e.type === "assistantResponseEvent") {
              try {
                const d = JSON.parse(e.payload);
                if (d.content) {
                  if (!textBlockStarted) {
                    textBlockIndex = blockCounter++;
                    sendEvent("content_block_start", { type: "content_block_start", index: textBlockIndex, content_block: { type: "text", text: "" } });
                    textBlockStarted = true;
                  }
                  outputForUsage += d.content;
                  sendEvent("content_block_delta", { type: "content_block_delta", index: textBlockIndex, delta: { type: "text_delta", text: d.content } });
                }
              } catch {}
            } else if (e.type === "toolUseEvent") {
              try {
                const d = JSON.parse(e.payload);
                if (!toolBlocks.has(d.toolUseId)) {
                  if (textBlockStarted) { sendEvent("content_block_stop", { type: "content_block_stop", index: textBlockIndex }); textBlockStarted = false; }
                  const idx = blockCounter++;
                  toolBlocks.set(d.toolUseId, { index: idx });
                  sendEvent("content_block_start", { type: "content_block_start", index: idx, content_block: { type: "tool_use", id: d.toolUseId, name: d.name, input: {} } });
                  stopReason = "tool_use";
                }
                if (d.input !== undefined && d.input !== "") {
                  outputForUsage += String(d.input);
                  sendEvent("content_block_delta", { type: "content_block_delta", index: toolBlocks.get(d.toolUseId).index, delta: { type: "input_json_delta", partial_json: d.input } });
                }
                if (d.stop) sendEvent("content_block_stop", { type: "content_block_stop", index: toolBlocks.get(d.toolUseId).index });
              } catch {}
            } else if (e.type === "contextUsageEvent") {
              try { const d = JSON.parse(e.payload); if (typeof d.contextUsagePercentage === "number") ctxPct = d.contextUsagePercentage; } catch {}
            }
          }
        });

        proxyRes.on("end", () => {
          if (textBlockStarted) sendEvent("content_block_stop", { type: "content_block_stop", index: textBlockIndex });
          const usage = buildAnthropicUsage(model, parsed, outputForUsage, ctxPct);
          sendEvent("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
          sendEvent("message_stop", { type: "message_stop" });
          res.end();
        });
        proxyRes.on("error", (e) => { console.error("[KIRO] stream err:", e.message); try { res.end(); } catch {} });

      } else {
        // Non-streaming: buffer and return single response
        const chunks = [];
        proxyRes.on("data", d => chunks.push(d));
        proxyRes.on("end", () => {
          const parser = new EventStreamParser();
          const events = parser.feed(Buffer.concat(chunks));
          const textParts = [];
          const toolCallsById = new Map();
          let ctxPct = null;

          for (const e of events) {
            if (e.type === "assistantResponseEvent") {
              try { const d = JSON.parse(e.payload); if (d.content) textParts.push(d.content); } catch {}
            } else if (e.type === "toolUseEvent") {
              try {
                const d = JSON.parse(e.payload);
                if (!toolCallsById.has(d.toolUseId)) toolCallsById.set(d.toolUseId, { id: d.toolUseId, name: d.name, parts: [] });
                if (d.input !== undefined) toolCallsById.get(d.toolUseId).parts.push(d.input);
              } catch {}
            } else if (e.type === "contextUsageEvent") {
              try { const d = JSON.parse(e.payload); if (typeof d.contextUsagePercentage === "number") ctxPct = d.contextUsagePercentage; } catch {}
            }
          }

          const content = [];
          if (textParts.join("")) content.push({ type: "text", text: textParts.join("") });
          for (const tc of toolCallsById.values()) {
            let input = {}; try { input = JSON.parse(tc.parts.join("") || "{}"); } catch {}
            content.push({ type: "tool_use", id: tc.id, name: tc.name, input });
          }

          const outputForUsage = textParts.join("") + [...toolCallsById.values()].map(tc => tc.parts.join("")).join("");
          const usage = buildAnthropicUsage(model, parsed, outputForUsage, ctxPct);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: msgId, type: "message", role: "assistant", model, content, stop_reason: toolCallsById.size > 0 ? "tool_use" : "end_turn", stop_sequence: null, usage }));
        });
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not found" } }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[kiro-proxy-anthropic] listening http://127.0.0.1:${PORT}`);
  console.log(`[kiro-proxy-anthropic] Anthropic Messages API + retry/fallback (max ${RETRY_MAX} attempts, chain fallback after ${FALLBACK_AFTER} capacity hits)`);
});
