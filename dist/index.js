// src/index.ts
import { spawn } from "node:child_process";

// src/errors.ts
var CanvasApiError = class extends Error {
  code;
  status;
  hint;
  constructor(code, message, options = {}) {
    super(message, options.cause === void 0 ? void 0 : { cause: options.cause });
    this.name = "CanvasApiError";
    this.code = code;
    this.status = options.status;
    this.hint = options.hint;
  }
  /** The one-line text a tool result shows: message plus hint. */
  get toolMessage() {
    return this.hint === void 0 ? this.message : `${this.message} ${this.hint}`;
  }
};
var CanvasArgumentError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "CanvasArgumentError";
  }
};
function describeFailure(error) {
  if (error instanceof CanvasApiError) return error.toolMessage;
  if (error instanceof CanvasArgumentError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

// src/canvas-client.ts
var DEFAULT_RETRY_DELAY_MS = 2e3;
var MAX_RETRY_DELAY_MS = 15e3;
var CACHE_ENTRY_LIMIT = 64;
function parseLink(header, relation) {
  if (typeof header !== "string" || header.trim() === "") return void 0;
  for (const part of header.split(",")) {
    const match = /<([^>]*)>\s*;\s*([^;]*)/.exec(part);
    if (match === null) continue;
    const target = match[1];
    const parameters = match[2] ?? "";
    const rel = /rel\s*=\s*"?([^";]+)"?/i.exec(parameters);
    if (rel === null) continue;
    const relations = rel[1].trim().toLowerCase().split(/\s+/);
    if (relations.includes(relation.toLowerCase())) return target.trim();
  }
  return void 0;
}
function encodeQuery(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === void 0 || value === null) continue;
    if (Array.isArray(value)) {
      for (const entry of value) params.append(key, String(entry));
      continue;
    }
    params.append(key, String(value));
  }
  const serialized = params.toString();
  return serialized === "" ? "" : `?${serialized}`;
}
function retryAfterMs(header, now) {
  if (header === null) return void 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_DELAY_MS, seconds * 1e3);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, at - now));
  return void 0;
}
function messageFromBody(body) {
  const trimmed = body.trim();
  if (trimmed === "") return void 0;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") {
      const candidate = parsed;
      if (typeof candidate.message === "string" && candidate.message.trim() !== "") return candidate.message.trim();
      if (Array.isArray(candidate.errors)) {
        const messages = candidate.errors.map(
          (entry) => entry !== null && typeof entry === "object" && typeof entry.message === "string" ? entry.message : void 0
        ).filter((entry) => entry !== void 0 && entry.trim() !== "");
        if (messages.length > 0) return messages.join("; ");
      }
    }
  } catch {
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}\u2026` : trimmed;
}
function isRateLimited(status, body) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return /rate.?limit/i.test(body);
}
var CanvasClient = class {
  baseUrl;
  #token;
  #maxPages;
  #timeoutMs;
  #cacheTtlMs;
  #fetch;
  #now;
  #sleep;
  #queue = Promise.resolve();
  #cache = /* @__PURE__ */ new Map();
  constructor(options) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    this.#maxPages = Math.max(1, options.maxPages);
    this.#timeoutMs = Math.max(1, options.timeoutMs);
    this.#cacheTtlMs = Math.max(0, options.cacheTtlSeconds) * 1e3;
    this.#fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }
  /**
   * Serialise work so the plugin never issues concurrent Canvas requests.
   *
   * @param task - the work to run in turn.
   * @returns the task's own result.
   */
  #serialize(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => void 0,
      () => void 0
    );
    return run;
  }
  /**
   * Read one page.
   *
   * @param path - an API path such as `/api/v1/courses`, or an absolute URL from
   *   a `Link` header.
   * @param query - appended to the path; ignored for absolute URLs.
   * @param signal - caller cancellation.
   * @returns the parsed items and the next-page URL.
   */
  async page(path, query = {}, signal) {
    const url = /^https?:\/\//i.test(path) ? path : `${this.baseUrl}${path}${encodeQuery(query)}`;
    const value = await this.#serialize(() => this.#request(url, signal));
    if (Array.isArray(value.items)) return { items: value.items, next: value.next };
    throw new CanvasApiError("canvas-bad-response", `Canvas returned a non-list response for ${url}.`, { status: 200 });
  }
  /**
   * Read a listing, following `Link: rel="next"` up to the configured page cap.
   * Results are cached as an aggregate, so a multi-step conversation does not
   * repeat the same walk.
   *
   * @param path - an API path.
   * @param query - request parameters.
   * @param signal - caller cancellation.
   * @param maxPages - overrides the client's page cap for this call.
   * @returns every item read, plus whether the cap truncated the listing.
   */
  async all(path, query = {}, signal, maxPages = this.#maxPages) {
    const key = `${path}${encodeQuery(query)}|${maxPages}`;
    const cached = this.#readCache(key);
    if (cached !== void 0) return cached;
    const items = [];
    const seen = /* @__PURE__ */ new Set();
    let next = `${this.baseUrl}${path}${encodeQuery(query)}`;
    let pages = 0;
    let truncated = false;
    while (next !== void 0) {
      if (pages >= maxPages) {
        truncated = true;
        break;
      }
      if (seen.has(next)) break;
      seen.add(next);
      const page2 = await this.page(next, {}, signal);
      pages += 1;
      items.push(...page2.items);
      next = page2.next;
    }
    const listing = { items, truncated, pages };
    this.#writeCache(key, listing);
    return listing;
  }
  /**
   * Read a single object.
   *
   * @param path - an API path.
   * @param query - request parameters.
   * @param signal - caller cancellation.
   * @returns the parsed body.
   */
  async one(path, query = {}, signal) {
    const url = `${this.baseUrl}${path}${encodeQuery(query)}`;
    const value = await this.#serialize(() => this.#request(url, signal));
    if (value.items !== void 0) {
      throw new CanvasApiError("canvas-bad-response", `Canvas returned a list where one object was expected for ${url}.`, {
        status: 200
      });
    }
    return value.body;
  }
  #readCache(key) {
    if (this.#cacheTtlMs === 0) return void 0;
    const entry = this.#cache.get(key);
    if (entry === void 0) return void 0;
    if (entry.expiresAt <= this.#now()) {
      this.#cache.delete(key);
      return void 0;
    }
    return entry.value;
  }
  #writeCache(key, value) {
    if (this.#cacheTtlMs === 0) return;
    if (this.#cache.size >= CACHE_ENTRY_LIMIT) {
      const oldest = this.#cache.keys().next();
      if (!oldest.done) this.#cache.delete(oldest.value);
    }
    this.#cache.set(key, { expiresAt: this.#now() + this.#cacheTtlMs, value });
  }
  /** One request, with a single throttling retry. */
  async #request(url, signal) {
    const first = await this.#attempt(url, signal);
    if (first.retryAfter === void 0) return first.value;
    await this.#sleep(first.retryAfter);
    const second = await this.#attempt(url, signal);
    if (second.retryAfter !== void 0) {
      throw new CanvasApiError("canvas-throttled", "Canvas is still rate limiting this account after one retry.", {
        status: 429,
        hint: `Wait a minute and try again; the request already waited ${Math.round(second.retryAfter / 1e3)} s.`
      });
    }
    return second.value;
  }
  async #attempt(url, signal) {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const composed = signal === void 0 ? timeout : AbortSignal.any([signal, timeout]);
    let response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: "application/json",
          "User-Agent": "dsh-canvas-lms"
        },
        signal: composed
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      if (timeout.aborted) {
        throw new CanvasApiError("canvas-timeout", `Canvas did not answer within ${this.#timeoutMs} ms.`, {
          hint: "Canvas may be slow; retry, or raise requestTimeoutMs in the plugin config.",
          cause: error
        });
      }
      throw new CanvasApiError("canvas-network", `Cannot reach Canvas at ${this.baseUrl}.`, {
        hint: "Check that baseUrl is the full site address, for example https://oc.sjtu.edu.cn.",
        cause: error
      });
    }
    const raw = await response.text();
    const status = response.status;
    if (status >= 200 && status < 300) {
      const parsed = this.#parse(raw, url, status);
      return { value: { ...parsed, next: parseLink(response.headers.get("link"), "next") } };
    }
    if (isRateLimited(status, raw)) {
      const delay = retryAfterMs(response.headers.get("retry-after"), this.#now()) ?? DEFAULT_RETRY_DELAY_MS;
      return {
        value: {},
        retryAfter: delay
      };
    }
    throw this.#failure(status, raw, url);
  }
  #parse(raw, url, status) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new CanvasApiError("canvas-bad-response", `Canvas returned a response that is not JSON (HTTP ${status}) for ${url}.`, {
        hint: "The site may be behind a login portal or proxy; check that baseUrl points at Canvas itself.",
        cause: error
      });
    }
    if (Array.isArray(parsed)) return { items: parsed };
    return { body: parsed };
  }
  #failure(status, raw, url) {
    const detail = messageFromBody(raw);
    const suffix = detail === void 0 ? "" : ` Canvas said: ${detail}`;
    if (status === 401) {
      return new CanvasApiError("canvas-unauthorized", `Canvas rejected the access token (HTTP 401).${suffix}`, {
        status,
        hint: "Open the canvas_setup page to store a fresh personal access token, or update the configured token."
      });
    }
    if (status === 403) {
      return new CanvasApiError("canvas-forbidden", `Canvas refused this request (HTTP 403).${suffix}`, {
        status,
        hint: "The token may lack the needed scope, or the course may not be visible to this account."
      });
    }
    if (status === 404) {
      return new CanvasApiError("canvas-not-found", `Canvas has no such resource (HTTP 404).${suffix}`, {
        status,
        hint: "The course or assignment id is wrong, or the course is not visible to this account."
      });
    }
    return new CanvasApiError("canvas-http", `Canvas answered HTTP ${status}${suffix === "" ? "." : `.${suffix}`}`, {
      status
    });
  }
};

// src/canvas-api.ts
function getSelf(client, signal) {
  return client.one("/api/v1/users/self", {}, signal);
}
function listCourses(client, signal) {
  return client.all("/api/v1/courses", { per_page: 100, "include[]": ["term"] }, signal);
}
function listPlannerItems(client, query, signal) {
  return client.all(
    "/api/v1/planner/items",
    {
      start_date: query.startDate,
      end_date: query.endDate,
      "context_codes[]": query.contextCodes,
      per_page: 100
    },
    signal
  );
}
function listAssignments(client, query, signal) {
  return client.all(
    `/api/v1/courses/${encodeURIComponent(String(query.courseId))}/assignments`,
    {
      bucket: query.bucket,
      "include[]": query.includeSubmission ? ["submission"] : void 0,
      per_page: 100
    },
    signal
  );
}
function getAssignment(client, courseId, assignmentId, signal) {
  return client.one(
    `/api/v1/courses/${encodeURIComponent(String(courseId))}/assignments/${encodeURIComponent(String(assignmentId))}`,
    { "include[]": ["submission", "all_dates"] },
    signal
  );
}

// src/config.ts
var DEFAULT_TOKEN_ENV = "CANVAS_API_TOKEN";
var DEFAULT_WINDOW_DAYS = 14;
var DEFAULT_OVERDUE_DAYS = 7;
var DEFAULT_MAX_PAGES = 5;
var DEFAULT_REQUEST_TIMEOUT_MS = 2e4;
var DEFAULT_CACHE_TTL_SECONDS = 120;
function normalizeBaseUrl(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim();
  if (value === "") return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  let path = url.pathname.replace(/\/+$/, "");
  for (const suffix of ["/api/v1", "/api"]) {
    if (path.toLowerCase().endsWith(suffix)) {
      path = path.slice(0, -suffix.length);
      break;
    }
  }
  path = path.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}
function isValidTimeZone(value) {
  if (value.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
function hostTimeZone() {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
function integer(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function resolveConfig(raw) {
  const input = raw ?? {};
  const configuredZone = text(input.timeZone);
  return {
    baseUrl: normalizeBaseUrl(input.baseUrl),
    tokenEnv: text(input.tokenEnv) ?? DEFAULT_TOKEN_ENV,
    apiToken: text(input.apiToken),
    timeZone: configuredZone !== void 0 && isValidTimeZone(configuredZone) ? configuredZone : hostTimeZone(),
    cacheTtlSeconds: integer(input.cacheTtlSeconds, DEFAULT_CACHE_TTL_SECONDS, 0, 3600),
    maxPages: integer(input.maxPages, DEFAULT_MAX_PAGES, 1, 50),
    requestTimeoutMs: integer(input.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1e3, 12e4),
    overdueDays: integer(input.overdueDays, DEFAULT_OVERDUE_DAYS, 0, 120),
    windowDays: integer(input.windowDays, DEFAULT_WINDOW_DAYS, 1, 120)
  };
}

// src/format.ts
var DAY_MS = 864e5;
var formatterCache = /* @__PURE__ */ new Map();
function formatter(timeZone) {
  const cached = formatterCache.get(timeZone);
  if (cached !== void 0) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  formatterCache.set(timeZone, created);
  return created;
}
function zonedParts(ms, timeZone) {
  const fields = {};
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") fields[part.type] = Number(part.value);
  }
  return {
    year: fields.year ?? 1970,
    month: fields.month ?? 1,
    day: fields.day ?? 1,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
    second: fields.second ?? 0
  };
}
function zonedDayNumber(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}
function formatLocal(ms, timeZone) {
  const p = zonedParts(ms, timeZone);
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}
function formatLocalDate(ms, timeZone) {
  return formatLocal(ms, timeZone).slice(0, 10);
}
function humanizeDuration(ms) {
  const minutes = Math.round(ms / 6e4);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 60) return plural(days, "day");
  return plural(Math.round(days / 30), "month");
}
function plural(count, unit) {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
function dueSummary(dueIso, nowMs, timeZone) {
  const dueMs = parseTimestamp(dueIso);
  if (dueMs === void 0) return void 0;
  const dayDelta = zonedDayNumber(dueMs, timeZone) - zonedDayNumber(nowMs, timeZone);
  const remaining = dueMs - nowMs;
  let phrase;
  if (remaining >= 0) {
    if (dayDelta === 0) phrase = "due today";
    else if (dayDelta === 1) phrase = "due tomorrow";
    else phrase = `due in ${humanizeDuration(remaining)}`;
  } else {
    const late = -remaining;
    if (dayDelta === 0) phrase = "overdue since earlier today";
    else if (dayDelta === -1) phrase = "overdue by 1 day";
    else phrase = `overdue by ${humanizeDuration(late)}`;
  }
  return { iso: new Date(dueMs).toISOString(), local: formatLocal(dueMs, timeZone), dayDelta, phrase };
}
function parseTimestamp(value) {
  if (typeof value !== "string" || value.trim() === "") return void 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : void 0;
}
var NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  middot: "\xB7",
  laquo: "\xAB",
  raquo: "\xBB"
};
function decodeEntities(value) {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 1114111) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}
function stripHtml(html, maxChars = 1500) {
  if (typeof html !== "string" || html === "") return "";
  const text2 = decodeEntities(
    html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, "\n").replace(/<li\b[^>]*>/gi, "- ").replace(/<[^>]+>/g, " ")
  ).replace(/\r\n?/g, "\n").replace(/[ \t\f\v\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return truncateText(text2, maxChars);
}
function truncateText(value, maxChars) {
  if (value.length <= maxChars) return value;
  const dropped = value.length - maxChars;
  return `${value.slice(0, maxChars).trimEnd()}\u2026 (+${dropped} chars)`;
}
function absoluteUrl(baseUrl, raw) {
  if (typeof raw !== "string" || raw.trim() === "") return void 0;
  const value = raw.trim();
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("/")) return `${baseUrl}${value}`;
  return `${baseUrl}/${value}`;
}
function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return void 0;
}
function finiteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return void 0;
}

// src/service.ts
var TOKEN_RECORD_KEY = "dsh-canvas-lms/token";
var CanvasService = class {
  config;
  #resolveToken;
  #client;
  #clientToken;
  constructor(config, resolveToken) {
    this.config = config;
    this.#resolveToken = resolveToken;
  }
  /** Whether a site address is configured at all. */
  get hasBaseUrl() {
    return this.config.baseUrl !== "";
  }
  /**
   * The configured site root.
   *
   * @returns the normalised root.
   * @throws CanvasApiError when no address is configured.
   */
  requireBaseUrl() {
    if (!this.hasBaseUrl) {
      throw new CanvasApiError("canvas-not-configured", "No Canvas site is configured for this plugin.", {
        hint: "Set baseUrl in the dsh-canvas-lms row of the DSH profile patch, for example https://oc.sjtu.edu.cn, then reload the plugin."
      });
    }
    return this.config.baseUrl;
  }
  /**
   * Resolve the token currently in effect.
   *
   * @returns the token and where it came from.
   */
  resolveToken() {
    return this.#resolveToken();
  }
  /**
   * A client for the current token. Rebuilt when the token changes so a rotated
   * credential never serves a stale Authorization header or a stale cache.
   *
   * @returns the client.
   */
  async client() {
    const baseUrl = this.requireBaseUrl();
    const { token } = await this.resolveToken();
    if (this.#client !== void 0 && this.#clientToken === token) return this.#client;
    this.#client = new CanvasClient({
      baseUrl,
      token,
      maxPages: this.config.maxPages,
      timeoutMs: this.config.requestTimeoutMs,
      cacheTtlSeconds: this.config.cacheTtlSeconds
    });
    this.#clientToken = token;
    return this.#client;
  }
};

// src/setup-page.ts
function escapeHtml(input) {
  return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
var STYLE = `
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f5f5f5; color: #1f2328; }
main { width: min(92vw, 480px); background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,.08); }
h1 { font-size: 22px; margin: 0 0 8px; }
h2 { font-size: 15px; margin: 24px 0 8px; }
p { line-height: 1.6; margin: 10px 0; }
ul { margin: 6px 0; padding-left: 20px; }
li { line-height: 1.7; }
.muted { color: #6b7280; font-size: 14px; }
.ok { color: #15803d; font-weight: 600; }
.fail { color: #b91c1c; font-weight: 600; }
form { display: grid; gap: 10px; margin-top: 18px; }
label { font-size: 14px; font-weight: 600; }
input { font: inherit; padding: 10px 12px; border: 1px solid #d1d5db; border-radius: 8px; width: 100%; box-sizing: border-box; }
button { font: inherit; padding: 10px 14px; border: 0; border-radius: 8px; background: #111827; color: #fff; cursor: pointer; margin-top: 6px; }
button:hover { opacity: .9; }
code { background: #f3f4f6; border-radius: 5px; padding: 1px 5px; }
a { color: #2563eb; }
@media (prefers-color-scheme: dark) {
  body { background: #0b0d10; color: #e5e7eb; }
  main { background: #15181d; border-color: #2a2f37; box-shadow: none; }
  .muted { color: #9ca3af; }
  input { background: #0f1216; color: #e5e7eb; border-color: #3a404a; }
  button { background: #e5e7eb; color: #111827; }
  code { background: #222730; }
}
`;
function page(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}
function renderSetupPage(state) {
  const error = state.error === void 0 ? "" : `<p class="fail">${escapeHtml(state.error)}</p>`;
  const tokenPlaceholder = state.hasToken ? "\u7559\u7A7A\u7EE7\u7EED\u4F7F\u7528\u5DF2\u4FDD\u5B58\u7684\u4EE4\u724C" : "\u7C98\u8D34\u8BBF\u95EE\u4EE4\u724C";
  const body = `<h1>Canvas LMS \u914D\u7F6E</h1>
<p class="fail" id="framed-note" hidden>\u672C\u9875\u6B63\u88AB\u5D4C\u5728\u6846\u67B6\u91CC\u6253\u5F00\uFF0C\u6B64\u65F6\u6D4F\u89C8\u5668\u4F1A\u628A\u63D0\u4EA4\u6807\u8BB0\u4E3A\u4E0D\u53EF\u4FE1\u6765\u6E90\uFF0CDSH \u4F1A\u62D2\u7EDD\u4FDD\u5B58\u3002
\u8BF7\u70B9\u4E0B\u9762\u7684\u300C\u5728\u65B0\u6807\u7B7E\u9875\u6253\u5F00\u300D\u540E\u91CD\u8BD5\u3002</p>
<p class="muted">\u4FDD\u5B58\u65F6\u4F1A\u5148\u5411 Canvas \u9A8C\u8BC1\uFF0C\u901A\u8FC7\u540E\u624D\u5199\u5165\u8BBE\u7F6E\u3002<strong>\u4EFB\u4F55\u4E00\u9879\u7559\u7A7A\uFF0C\u8868\u793A\u6CBF\u7528\u5F53\u524D\u8BBE\u7F6E</strong>\uFF0C\u6240\u4EE5\u53EA\u6539\u4E00\u9879\u65F6\u4E0D\u5FC5\u91CD\u586B\u5176\u4F59\u5185\u5BB9\u3002</p>
${error}
<form method="post" action="/canvas/setup">
  <label for="baseUrl">Canvas \u7AD9\u70B9\u5730\u5740</label>
  <input id="baseUrl" name="baseUrl" type="url" value="${escapeHtml(state.baseUrl)}" placeholder="${state.baseUrl === "" ? "https://oc.sjtu.edu.cn" : "\u7559\u7A7A\u6CBF\u7528\u5F53\u524D\u7AD9\u70B9"}" autocomplete="off" spellcheck="false">
  <label for="token">\u4E2A\u4EBA\u8BBF\u95EE\u4EE4\u724C</label>
  <input id="token" name="token" type="password" value="" placeholder="${tokenPlaceholder}" autocomplete="off" spellcheck="false">
  <p class="muted">Canvas\uFF1A\u8D26\u6237 \u2192 \u8BBE\u7F6E \u2192 \u65B0\u5EFA\u8BBF\u95EE\u4EE4\u724C\uFF08New Access Token\uFF09\u3002\u4EE4\u724C\u4FDD\u5B58\u5728 DSH \u51ED\u636E\u5E93\uFF0C\u4E0D\u5199\u5165\u914D\u7F6E\u6587\u4EF6\u3002</p>
  <label for="timeZone">\u65F6\u533A\uFF08IANA \u540D\u79F0\uFF09</label>
  <input id="timeZone" name="timeZone" type="text" value="${escapeHtml(state.timeZone)}" placeholder="\u7559\u7A7A\u6CBF\u7528 ${escapeHtml(state.timeZone)}" autocomplete="off" spellcheck="false">
  <p class="muted">\u7528\u4E8E\u5224\u65AD\u201C\u4ECA\u5929\u201D\u548C\u663E\u793A\u622A\u6B62\u65F6\u95F4\uFF0C\u4F8B\u5982 Asia/Shanghai\u3002</p>
  <button type="submit">\u4FDD\u5B58\u5E76\u9A8C\u8BC1</button>
</form>
<h2>\u5F53\u524D\u72B6\u6001</h2>
<ul class="muted">
  <li>\u5DF2\u914D\u7F6E\u7AD9\u70B9\uFF1A${state.baseUrl === "" ? "\u672A\u914D\u7F6E" : escapeHtml(state.baseUrl)}</li>
  <li>\u4EE4\u724C\u6765\u6E90\uFF1A${escapeHtml(state.tokenSource)}</li>
  <li>\u65F6\u533A\uFF1A${escapeHtml(state.timeZone)}</li>
</ul>
<p class="muted"><a href="/canvas/setup" target="_blank" rel="noopener noreferrer">\u5728\u65B0\u6807\u7B7E\u9875\u6253\u5F00</a> \xB7 <a href="/">\u8FD4\u56DE DSH</a></p>
<script>
(function () {
  if (window.top === window) return
  var note = document.getElementById('framed-note')
  if (note) note.hidden = false
})()
</script>`;
  return page("Canvas LMS \u914D\u7F6E", body);
}
function renderSetupResultPage(state) {
  const heading = state.ok ? "ok" : "fail";
  const identity = state.identity === void 0 ? "" : `<p>\u5DF2\u901A\u8FC7 Canvas \u9A8C\u8BC1\uFF0C\u8D26\u53F7\uFF1A<strong>${escapeHtml(state.identity)}</strong></p>`;
  const items = state.messages.map((message) => `<li>${escapeHtml(message)}</li>`).join("");
  const retry = state.ok ? "" : `<p class="muted">\u53EF\u4EE5\u8FD4\u56DE\u8868\u5355\u91CD\u65B0\u586B\u5199\uFF1A<a href="/canvas/setup">\u91CD\u65B0\u914D\u7F6E</a></p>`;
  const body = `<h1>${escapeHtml(state.title)}</h1>
<p class="${heading}">${state.ok ? "\u8BBE\u7F6E\u5DF2\u751F\u6548" : "\u8BBE\u7F6E\u672A\u4FDD\u5B58"}</p>
${identity}
<ul>${items}</ul>
${retry}
<p class="muted">\u56DE\u5230 DSH \u5BF9\u8BDD\u5373\u53EF\u4F7F\u7528 canvas_upcoming_assignments \u7B49\u5DE5\u5177\uFF1B\u4EE4\u724C\u66F4\u6362\u540E\u65E0\u9700\u91CD\u542F\u3002</p>
<p class="muted"><a href="/">\u8FD4\u56DE DSH</a></p>`;
  return page(state.title, body);
}
function renderSetupNoticePage(title, message) {
  return page(
    title,
    `<h1>${escapeHtml(title)}</h1>
<p class="fail">${escapeHtml(message)}</p>
<p class="muted"><a href="/canvas/setup">\u8FD4\u56DE\u914D\u7F6E\u9875</a></p>`
  );
}

// src/setup.ts
function parseSetupForm(body) {
  const params = new URLSearchParams(body);
  return {
    baseUrl: params.get("baseUrl") ?? "",
    token: params.get("token") ?? "",
    timeZone: params.get("timeZone") ?? ""
  };
}
function validateToken(token) {
  if (token === "") return "\u8BF7\u586B\u5199\u4E2A\u4EBA\u8BBF\u95EE\u4EE4\u724C\u3002";
  if (token.length < 8) return "\u8BBF\u95EE\u4EE4\u724C\u592A\u77ED\uFF0C\u8BF7\u786E\u8BA4\u662F\u5426\u590D\u5236\u5B8C\u6574\u3002";
  if (!/^[\x21-\x7e]+$/.test(token)) return "\u8BBF\u95EE\u4EE4\u724C\u53EA\u80FD\u5305\u542B\u53EF\u89C1 ASCII \u5B57\u7B26\uFF0C\u8BF7\u91CD\u65B0\u590D\u5236\uFF0C\u907F\u514D\u5E26\u5165\u7A7A\u683C\u6216\u6362\u884C\u3002";
  return void 0;
}
function originAllowed(headers, advertised) {
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== void 0 && fetchSite !== "" && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = headers.origin;
  if (origin === void 0 || origin === "") return true;
  const expected = origin.replace(/\/+$/, "");
  const candidates = /* @__PURE__ */ new Set();
  if (advertised !== void 0 && advertised !== "") candidates.add(advertised.replace(/\/+$/, ""));
  if (headers.host !== void 0 && headers.host !== "") {
    candidates.add(`http://${headers.host}`);
    candidates.add(`https://${headers.host}`);
  }
  return candidates.has(expected);
}
async function runSetup(deps, values) {
  const typedBaseUrl = values.baseUrl.trim();
  const baseUrl = typedBaseUrl === "" ? deps.currentBaseUrl : normalizeBaseUrl(typedBaseUrl);
  if (baseUrl === "") {
    return {
      ok: false,
      baseUrl: "",
      timeZone: deps.currentTimeZone,
      title: "\u7AD9\u70B9\u5730\u5740\u65E0\u6CD5\u8BC6\u522B",
      messages: ["\u8BF7\u586B\u5199 Canvas \u7AD9\u70B9\u5730\u5740\uFF0C\u4F8B\u5982 https://oc.sjtu.edu.cn\u3002"]
    };
  }
  const typedZone = values.timeZone.trim();
  const timeZone = typedZone === "" ? deps.currentTimeZone : typedZone;
  if (!isValidTimeZone(timeZone)) {
    return {
      ok: false,
      baseUrl,
      timeZone: deps.currentTimeZone,
      title: "\u65F6\u533A\u65E0\u6548",
      messages: [`\u201C${typedZone}\u201D \u4E0D\u662F\u5408\u6CD5\u7684 IANA \u65F6\u533A\u540D\uFF0C\u4F8B\u5982 Asia/Shanghai\u3002`]
    };
  }
  const typedToken = values.token.trim();
  let token = typedToken;
  if (token === "") {
    const stored = await deps.readToken();
    if (stored === void 0 || stored.trim() === "") {
      return {
        ok: false,
        baseUrl,
        timeZone,
        title: "\u9700\u8981\u8BBF\u95EE\u4EE4\u724C",
        messages: ["\u5F53\u524D\u6CA1\u6709\u5DF2\u4FDD\u5B58\u7684\u8BBF\u95EE\u4EE4\u724C\uFF0C\u8BF7\u586B\u5199\u4E00\u4E2A\u3002"]
      };
    }
    token = stored;
  } else {
    const problem = validateToken(token);
    if (problem !== void 0) return { ok: false, baseUrl, timeZone, title: "\u4EE4\u724C\u65E0\u6548", messages: [problem] };
  }
  let identity;
  try {
    ;
    ({ identity } = await deps.verify(baseUrl, token));
  } catch (error) {
    return {
      ok: false,
      baseUrl,
      timeZone,
      title: "\u9A8C\u8BC1\u5931\u8D25",
      messages: [`\u8FDE\u63A5 ${baseUrl} \u5931\u8D25\uFF1A${describeFailure(error)}`, "\u8BBE\u7F6E\u672A\u4FDD\u5B58\uFF0C\u73B0\u6709\u914D\u7F6E\u4FDD\u6301\u4E0D\u53D8\u3002"]
    };
  }
  const messages = [];
  if (typedToken === "") {
    messages.push("\u6CBF\u7528\u5DF2\u4FDD\u5B58\u7684\u8BBF\u95EE\u4EE4\u724C\u3002");
  } else if (await deps.saveToken(typedToken)) {
    messages.push("\u8BBF\u95EE\u4EE4\u724C\u5DF2\u4FDD\u5B58\u5230 DSH \u51ED\u636E\u5E93\u3002");
  } else {
    messages.push("\u8BE5 profile \u6CA1\u6709\u53EF\u7528\u7684\u51ED\u636E\u5E93\uFF0C\u4EE4\u724C\u672A\u80FD\u4FDD\u5B58\uFF1B\u8BF7\u6539\u7528\u73AF\u5883\u53D8\u91CF\u6216 apiToken \u914D\u7F6E\u9879\u3002");
    return { ok: false, baseUrl, timeZone, identity, title: "\u4EE4\u724C\u672A\u80FD\u4FDD\u5B58", messages };
  }
  let saved;
  try {
    saved = await deps.saveConfig({ baseUrl, timeZone });
  } catch (error) {
    saved = { status: "unavailable", detail: `\u914D\u7F6E\u5199\u5165\u5931\u8D25\uFF1A${describeFailure(error)}` };
  }
  if (saved.status === "saved") messages.push("\u7AD9\u70B9\u5730\u5740\u4E0E\u65F6\u533A\u5DF2\u5199\u5165\u63D2\u4EF6\u914D\u7F6E\u3002");
  else if (saved.status === "unchanged") messages.push("\u914D\u7F6E\u4E0E\u5F53\u524D\u4E00\u81F4\uFF0C\u672A\u6539\u52A8\u3002");
  else messages.push(saved.detail);
  return { ok: true, baseUrl, timeZone, identity, title: "\u914D\u7F6E\u5DF2\u4FDD\u5B58", messages };
}

// src/tools.ts
var PLANNER_TYPES = ["assignment", "quiz", "discussion_topic", "sub_assignment"];
var BUCKETS = [
  "past",
  "overdue",
  "undated",
  "ungraded",
  "unsubmitted",
  "upcoming",
  "future"
];
var DESCRIPTION_MAX_CHARS = 2e3;
var OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: true,
  properties: {
    summary: { type: "string", description: "Human-readable result text." }
  },
  required: ["summary"]
};
function renderSummary(value) {
  const summary = value?.summary;
  return [{ type: "text", text: typeof summary === "string" ? summary : "" }];
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function optionalInteger(args, name2, fallback, min, max) {
  if (!isRecord(args) || args[name2] === void 0) return fallback;
  const value = finiteNumber(args[name2]);
  if (value === void 0 || !Number.isInteger(value)) {
    throw new CanvasArgumentError(`${name2} must be an integer between ${min} and ${max}.`);
  }
  return Math.min(max, Math.max(min, value));
}
function optionalBoolean(args, name2, fallback) {
  if (!isRecord(args) || args[name2] === void 0) return fallback;
  const raw = args[name2];
  if (typeof raw !== "boolean") throw new CanvasArgumentError(`${name2} must be true or false.`);
  return raw;
}
function requiredInteger(args, name2) {
  const value = isRecord(args) ? finiteNumber(args[name2]) : void 0;
  if (value === void 0 || !Number.isInteger(value) || value <= 0) {
    throw new CanvasArgumentError(`${name2} must be a positive integer id.`);
  }
  return value;
}
function optionalIntegerList(args, name2) {
  if (!isRecord(args) || args[name2] === void 0) return void 0;
  const raw = args[name2];
  if (!Array.isArray(raw)) throw new CanvasArgumentError(`${name2} must be an array of course ids.`);
  const ids = [];
  for (const entry of raw) {
    const value = finiteNumber(entry);
    if (value === void 0 || !Number.isInteger(value) || value <= 0) {
      throw new CanvasArgumentError(`${name2} must contain positive integer course ids.`);
    }
    ids.push(value);
  }
  return ids.length === 0 ? void 0 : ids;
}
function optionalTypeList(args) {
  if (!isRecord(args) || args.types === void 0) return ["assignment"];
  const raw = args.types;
  if (!Array.isArray(raw)) throw new CanvasArgumentError("types must be an array of planner item types.");
  const allowed = new Set(PLANNER_TYPES);
  const types = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !allowed.has(entry)) {
      throw new CanvasArgumentError(`types entries must be one of ${PLANNER_TYPES.join(", ")}.`);
    }
    types.push(entry);
  }
  return types.length === 0 ? ["assignment"] : types;
}
function optionalBucket(args) {
  if (!isRecord(args) || args.bucket === void 0) return "upcoming";
  const raw = args.bucket;
  if (typeof raw !== "string" || !BUCKETS.includes(raw)) {
    throw new CanvasArgumentError(`bucket must be one of ${BUCKETS.join(", ")}.`);
  }
  return raw;
}
function plannerItemComplete(item) {
  if (item.planner_override?.marked_complete === true) return true;
  const submissions = item.submissions;
  if (submissions === false || submissions === void 0) return false;
  return submissions.submitted === true || submissions.graded === true || submissions.excused === true;
}
function plannerStatus(item) {
  const submissions = item.submissions;
  if (submissions === false || submissions === void 0) return "no submission status";
  if (submissions.excused === true) return "excused";
  if (submissions.graded === true) return "graded";
  if (submissions.submitted === true) return submissions.late === true ? "submitted late" : "submitted";
  if (submissions.missing === true) return "missing";
  return "not submitted";
}
function submissionStatus(submission) {
  if (submission === null || submission === void 0) return "no submission status";
  if (submission.excused === true) return "excused";
  const state = submission.workflow_state;
  if (state === "graded") return "graded";
  const submittedAt = firstText(submission.submitted_at);
  if (state === "submitted" || submittedAt !== void 0) {
    return submission.late === true ? "submitted late" : "submitted";
  }
  if (submission.missing === true) return "missing";
  return state === void 0 || state === "unsubmitted" ? "not submitted" : `not submitted (${state})`;
}
function pointsLabel(points) {
  const value = finiteNumber(points);
  if (value === void 0) return "";
  return value === 0 ? "0 pts" : `${value} pts`;
}
function joinMeta(parts) {
  return parts.filter((part) => part !== void 0 && part !== "").join(" \xB7 ");
}
function pluralize(count, unit) {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
function duePhrase(row) {
  if (row.dueInDays === void 0) return "";
  if (row.dueInDays === 0) return row.bucket === "upcoming" ? "today" : "earlier today";
  if (row.dueInDays === 1) return "tomorrow";
  if (row.dueInDays === -1) return "1 day ago";
  return row.dueInDays > 0 ? `in ${row.dueInDays} days` : `${-row.dueInDays} days ago`;
}
function toUpcomingRow(item, config, nowMs) {
  const plannable = item.plannable ?? {};
  const name2 = firstText(plannable.title, plannable.name);
  if (name2 === void 0) return void 0;
  const due = dueSummary(firstText(plannable.due_at, item.plannable_date), nowMs, config.timeZone);
  const dueMs = due === void 0 ? void 0 : parseTimestamp(due.iso);
  const past = dueMs !== void 0 && dueMs < nowMs;
  const complete = plannerItemComplete(item);
  return {
    courseId: finiteNumber(item.course_id),
    course: firstText(item.context_name) ?? `course ${item.course_id ?? "?"}`,
    assignmentId: finiteNumber(plannable.id),
    name: name2,
    type: firstText(item.plannable_type) ?? "unknown",
    dueAt: due?.iso,
    dueLocal: due?.local,
    dueInDays: due?.dayDelta,
    status: plannerStatus(item),
    points: finiteNumber(plannable.points_possible),
    url: absoluteUrl(config.baseUrl, item.html_url),
    bucket: past ? complete ? "done" : "overdue" : "upcoming"
  };
}
function rowLines(row, index) {
  const due = row.dueLocal === void 0 ? "no due date" : `due ${row.dueLocal}`;
  const lines = [`${index}. ${row.course} \xB7 ${row.name}`];
  lines.push(`   ${joinMeta([due, duePhrase(row), row.status, pointsLabel(row.points)])}`);
  if (row.url !== void 0) lines.push(`   ${row.url}`);
  return lines;
}
function describePlannerWindow(config, days, overdueDays) {
  const nowMs = Date.now();
  return {
    start: formatLocalDate(nowMs - overdueDays * 864e5, config.timeZone),
    end: formatLocalDate(nowMs + days * 864e5, config.timeZone)
  };
}
function assignmentRow(assignment, config, nowMs) {
  const name2 = firstText(assignment.name);
  if (name2 === void 0) return void 0;
  const due = dueSummary(assignment.due_at, nowMs, config.timeZone);
  return {
    id: finiteNumber(assignment.id),
    name: name2,
    dueAt: due?.iso,
    dueLocal: due?.local,
    relative: due?.phrase ?? "",
    status: submissionStatus(assignment.submission),
    points: finiteNumber(assignment.points_possible),
    url: absoluteUrl(config.baseUrl, assignment.html_url)
  };
}
function assignmentLines(row, index) {
  const due = row.dueLocal === void 0 ? "no due date" : `due ${row.dueLocal}`;
  const lines = [`${index}. ${row.name}`];
  lines.push(`   ${joinMeta([due, row.relative, row.status, pointsLabel(row.points)])}`);
  if (row.url !== void 0) lines.push(`   ${row.url}`);
  return lines;
}
function registerCanvasTools(ctx, service, options = {}) {
  const config = service.config;
  const timeoutMs = config.requestTimeoutMs * 2 + 5e3;
  ctx.tools.register({
    name: "canvas_upcoming_assignments",
    host: "independent",
    description: 'List upcoming and recently missed Canvas assignments across every course the account is enrolled in. Answers questions such as "what is due this week", "what did I miss", or "what should I work on". Each assignment comes with its course, due time, submission state, points and Canvas URL.',
    parameters: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          minimum: 1,
          maximum: 120,
          description: `How many days ahead to look. Default ${config.windowDays}.`
        },
        overdue_days: {
          type: "integer",
          minimum: 0,
          maximum: 60,
          description: `How many days back to look for work that is still open. Default ${config.overdueDays}.`
        },
        include_submitted: {
          type: "boolean",
          description: "Include items already submitted, graded, excused, or marked complete in the planner. Default false."
        },
        course_ids: {
          type: "array",
          items: { type: "integer" },
          description: "Restrict to these course ids; omit for every course."
        },
        types: {
          type: "array",
          items: { type: "string", enum: [...PLANNER_TYPES] },
          description: 'Planner item types to include. Default ["assignment"].'
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum items to return. Default 40."
        }
      },
      additionalProperties: false
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: "generic", kind: "fetch", title: "Canvas assignments" }),
    async execute(args) {
      const days = optionalInteger(args, "days", config.windowDays, 1, 120);
      const overdueDays = optionalInteger(args, "overdue_days", config.overdueDays, 0, 60);
      const includeSubmitted = optionalBoolean(args, "include_submitted", false);
      const courseIds = optionalIntegerList(args, "course_ids");
      const types = optionalTypeList(args);
      const limit = optionalInteger(args, "limit", 40, 1, 200);
      try {
        const client = await service.client();
        const window = describePlannerWindow(config, days, overdueDays);
        const listing = await listPlannerItems(client, {
          startDate: window.start,
          endDate: window.end,
          contextCodes: courseIds?.map((id) => `course_${id}`)
        });
        const nowMs = Date.now();
        const wanted = new Set(types);
        let undated = 0;
        let completed = 0;
        const rows = [];
        for (const item of listing.items) {
          const type = firstText(item.plannable_type);
          if (type === void 0 || !wanted.has(type)) continue;
          if (!includeSubmitted && plannerItemComplete(item)) {
            completed += 1;
            continue;
          }
          const row = toUpcomingRow(item, config, nowMs);
          if (row === void 0) continue;
          if (row.dueAt === void 0) {
            undated += 1;
            continue;
          }
          rows.push(row);
        }
        rows.sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""));
        const upcoming = rows.filter((row) => row.bucket === "upcoming");
        const overdue = rows.filter((row) => row.bucket === "overdue");
        const done = rows.filter((row) => row.bucket === "done");
        const selected = [...upcoming, ...overdue, ...done];
        const limited = selected.slice(0, limit);
        const omitted = selected.length - limited.length;
        const lines = [
          `Canvas assignments \xB7 ${formatLocal(nowMs, config.timeZone)} (${config.timeZone}) \xB7 window ${window.start} to ${window.end}`
        ];
        if (limited.length === 0) {
          lines.push("", "Nothing matches: no open assignments in this window and type set.");
        } else {
          const shownUpcoming = limited.filter((row) => row.bucket === "upcoming");
          const shownOverdue = limited.filter((row) => row.bucket === "overdue");
          const shownDone = limited.filter((row) => row.bucket === "done");
          if (shownUpcoming.length > 0) {
            lines.push("", `Upcoming (${shownUpcoming.length}):`);
            shownUpcoming.forEach((row, index) => lines.push(...rowLines(row, index + 1)));
          }
          if (shownOverdue.length > 0) {
            lines.push("", `Overdue and still open (${shownOverdue.length}):`);
            shownOverdue.forEach((row, index) => lines.push(...rowLines(row, index + 1)));
          }
          if (shownDone.length > 0) {
            lines.push("", `Past due and already done (${shownDone.length}):`);
            shownDone.forEach((row, index) => lines.push(...rowLines(row, index + 1)));
          }
        }
        const notes = [];
        if (omitted > 0) notes.push(`Showing the first ${limit} of ${pluralize(selected.length, "item")}.`);
        if (undated > 0) notes.push(`Skipped ${pluralize(undated, "item")} without a due date.`);
        if (completed > 0) {
          notes.push(`Left out ${pluralize(completed, "item")} already submitted, graded, or marked complete.`);
        }
        if (listing.truncated) {
          notes.push(`Canvas had more pages than the ${config.maxPages}-page cap, so this list may be partial.`);
        }
        if (notes.length > 0) lines.push("", notes.join(" "));
        return {
          summary: lines.join("\n"),
          timeZone: config.timeZone,
          window: { start: window.start, end: window.end },
          counts: {
            upcoming: upcoming.length,
            overdue: overdue.length,
            done: done.length,
            returned: limited.length,
            omitted,
            undated,
            completed
          },
          items: limited
        };
      } catch (error) {
        throw new Error(describeFailure(error));
      }
    }
  });
  ctx.tools.register({
    name: "canvas_courses",
    host: "independent",
    description: "List the Canvas courses this account can see, with course id, nickname, course code and term. Use it to turn a course name into the course id the other Canvas tools take.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: "generic", kind: "fetch", title: "Canvas courses" }),
    async execute() {
      try {
        const client = await service.client();
        const listing = await listCourses(client);
        const rows = [];
        let skipped = 0;
        for (const course of listing.items) {
          const id = finiteNumber(course.id);
          const name2 = firstText(course.name, course.original_name);
          if (id === void 0 || name2 === void 0) {
            skipped += 1;
            continue;
          }
          rows.push({ id, name: name2, code: firstText(course.course_code), term: firstText(course.term?.name) });
        }
        rows.sort((a, b) => a.name.localeCompare(b.name));
        const lines = [`Canvas courses (${rows.length}):`];
        for (const row of rows) {
          const extra = joinMeta([row.code, row.term]);
          lines.push(`- ${row.id} \xB7 ${row.name}${extra === "" ? "" : ` \xB7 ${extra}`}`);
        }
        if (rows.length === 0) lines.push("", "No named courses are visible to this account.");
        const notes = [];
        if (skipped > 0) notes.push(`${pluralize(skipped, "course")} without a visible name was skipped.`);
        if (listing.truncated) notes.push(`Canvas had more pages than the ${config.maxPages}-page cap.`);
        if (notes.length > 0) lines.push("", notes.join(" "));
        return { summary: lines.join("\n"), courses: rows };
      } catch (error) {
        throw new Error(describeFailure(error));
      }
    }
  });
  ctx.tools.register({
    name: "canvas_course_assignments",
    host: "independent",
    description: "List one Canvas course's assignments in a date bucket (upcoming, overdue, unsubmitted, past, undated, and so on), optionally with the caller's own submission state. Use it after canvas_courses when a question is about a single course rather than everything at once.",
    parameters: {
      type: "object",
      properties: {
        course_id: { type: "integer", description: "Canvas course id from canvas_courses." },
        bucket: {
          type: "string",
          enum: [...BUCKETS],
          description: 'Which slice of the course assignments to read. Default "upcoming".'
        },
        include_submission: {
          type: "boolean",
          description: "Attach the caller's submission (state, score, grade). Default true. Canvas can report a stale state here; confirm a specific assignment with canvas_assignment_detail."
        },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum items to return. Default 50." }
      },
      required: ["course_id"],
      additionalProperties: false
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: "generic", kind: "fetch", title: "Canvas course assignments" }),
    async execute(args) {
      const courseId = requiredInteger(args, "course_id");
      const bucket = optionalBucket(args);
      const includeSubmission = optionalBoolean(args, "include_submission", true);
      const limit = optionalInteger(args, "limit", 50, 1, 200);
      try {
        const client = await service.client();
        const listing = await listAssignments(client, { courseId, bucket, includeSubmission });
        const nowMs = Date.now();
        const rows = listing.items.map((assignment) => assignmentRow(assignment, config, nowMs)).filter((row) => row !== void 0);
        rows.sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""));
        const limited = rows.slice(0, limit);
        const lines = [`Course ${courseId} \xB7 ${bucket} \xB7 ${pluralize(limited.length, "assignment")}`];
        for (const [index, row] of limited.entries()) lines.push(...assignmentLines(row, index + 1));
        if (limited.length === 0) lines.push("", "No assignments in this bucket.");
        const notes = [];
        const omitted = rows.length - limited.length;
        if (omitted > 0) notes.push(`${pluralize(omitted, "assignment")} omitted by the limit of ${limit}.`);
        if (listing.truncated) notes.push(`Canvas had more pages than the ${config.maxPages}-page cap.`);
        if (notes.length > 0) lines.push("", notes.join(" "));
        return { summary: lines.join("\n"), courseId, bucket, items: limited };
      } catch (error) {
        throw new Error(describeFailure(error));
      }
    }
  });
  ctx.tools.register({
    name: "canvas_assignment_detail",
    host: "independent",
    description: "Read one Canvas assignment in full: description text, due and lock times, points, submission types, and the caller's own submission, score and grade. Use it when the user asks what an assignment actually requires.",
    parameters: {
      type: "object",
      properties: {
        course_id: { type: "integer", description: "Canvas course id." },
        assignment_id: { type: "integer", description: "Canvas assignment id." }
      },
      required: ["course_id", "assignment_id"],
      additionalProperties: false
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: "generic", kind: "fetch", title: "Canvas assignment detail" }),
    async execute(args) {
      const courseId = requiredInteger(args, "course_id");
      const assignmentId = requiredInteger(args, "assignment_id");
      try {
        const client = await service.client();
        const assignment = await getAssignment(client, courseId, assignmentId);
        const nowMs = Date.now();
        const due = dueSummary(assignment.due_at, nowMs, config.timeZone);
        const name2 = firstText(assignment.name) ?? `assignment ${assignmentId}`;
        const lines = [`${name2} \xB7 course ${courseId} \xB7 assignment ${assignmentId}`];
        lines.push(
          joinMeta([
            due === void 0 ? "no due date" : `due ${due.local} (${due.phrase})`,
            pointsLabel(assignment.points_possible),
            assignment.grading_type,
            assignment.submission_types?.join(", ")
          ])
        );
        const lock = dueSummary(assignment.lock_at, nowMs, config.timeZone);
        if (lock !== void 0) lines.push(`Locks ${lock.local}.`);
        const unlock = dueSummary(assignment.unlock_at, nowMs, config.timeZone);
        if (unlock !== void 0) lines.push(`Unlocks ${unlock.local}.`);
        lines.push(
          `Status: ${assignment.published === false ? "unpublished" : "published"} \xB7 submission ${submissionStatus(assignment.submission)}`
        );
        const submission = assignment.submission;
        if (submission !== null && submission !== void 0) {
          const scored = finiteNumber(submission.score);
          const submittedMs = firstText(submission.submitted_at);
          lines.push(
            joinMeta([
              scored === void 0 ? void 0 : `score ${scored}`,
              firstText(submission.grade) === void 0 ? void 0 : `grade ${submission.grade}`,
              finiteNumber(submission.attempt) === void 0 ? void 0 : `attempt ${submission.attempt}`,
              submittedMs === void 0 ? void 0 : `submitted ${formatLocal(Date.parse(submittedMs), config.timeZone)}`
            ])
          );
        }
        if (assignment.allowed_attempts !== void 0) {
          lines.push(`Allowed attempts: ${assignment.allowed_attempts < 0 ? "unlimited" : assignment.allowed_attempts}`);
        }
        if (assignment.locked_for_user === true) {
          lines.push(`Locked for this account: ${firstText(assignment.lock_explanation) ?? "yes"}`);
        }
        const url = absoluteUrl(config.baseUrl, assignment.html_url);
        if (url !== void 0) lines.push(url);
        const description = stripHtml(assignment.description, DESCRIPTION_MAX_CHARS);
        lines.push("", "Description:", description === "" ? "(empty)" : description);
        return {
          summary: lines.join("\n"),
          courseId,
          assignmentId,
          name: name2,
          dueAt: due?.iso,
          points: finiteNumber(assignment.points_possible),
          submissionTypes: assignment.submission_types ?? [],
          status: submissionStatus(assignment.submission),
          url,
          description
        };
      } catch (error) {
        throw new Error(describeFailure(error));
      }
    }
  });
  ctx.tools.register({
    name: "canvas_setup",
    host: "independent",
    description: "Open the Canvas setup page in this machine's browser so the user can enter the Canvas site address and a personal access token; the page verifies both against Canvas and saves them. Call it when Canvas tools report that no site or token is configured, when authentication fails, or when the user wants to change either. Pass token only when a browser is unavailable: that stores the token directly and verifies it without the page.",
    parameters: {
      type: "object",
      properties: {
        token: {
          type: "string",
          description: "Personal access token to store directly, without opening the page. Omit to open the setup page instead."
        }
      },
      additionalProperties: false
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => false,
    presentCall: () => ({ card: "generic", kind: "other", title: "Canvas setup" }),
    async execute(args) {
      const token = isRecord(args) && typeof args.token === "string" ? args.token.trim() : "";
      try {
        if (token === "") {
          const opened = await options.openSetup?.();
          if (opened === void 0) {
            return {
              summary: `This profile has no reachable Web UI, so the setup page cannot be opened. Pass a personal access token to canvas_setup instead, or set the environment variable named by tokenEnv (${config.tokenEnv}).`,
              ok: false,
              pageOpened: false
            };
          }
          return {
            summary: opened.opened ? `\u5DF2\u5728\u6D4F\u89C8\u5668\u6253\u5F00 Canvas \u914D\u7F6E\u9875\u3002\u586B\u5165\u7AD9\u70B9\u5730\u5740\u4E0E\u8BBF\u95EE\u4EE4\u724C\u540E\u70B9\u300C\u4FDD\u5B58\u5E76\u9A8C\u8BC1\u300D\uFF1A
${opened.url}` : `\u65E0\u6CD5\u81EA\u52A8\u542F\u52A8\u6D4F\u89C8\u5668\uFF0C\u8BF7\u624B\u52A8\u6253\u5F00\u4E0B\u9762\u7684\u5730\u5740\uFF1A
${opened.url}`,
            ok: true,
            pageOpened: opened.opened,
            url: opened.url
          };
        }
        if (token.length < 8) {
          throw new CanvasArgumentError("That does not look like a Canvas access token; tokens are long opaque strings.");
        }
        const site = service.requireBaseUrl();
        const stored = await options.writeToken?.(token) ?? false;
        if (!stored) {
          return {
            summary: `This profile has no credential store, so the token cannot be saved. Open the setup page instead, or set the environment variable named by tokenEnv (${config.tokenEnv}) before starting DSH.`,
            ok: false,
            stored: false
          };
        }
        const client = await service.client();
        const self = await getSelf(client);
        const identity = firstText(self.name, self.short_name) ?? `user ${self.id ?? "?"}`;
        const resolved = await service.resolveToken();
        return {
          summary: `Canvas token saved and verified: ${identity}.
Site: ${site}
Token source: ${resolved.source}.`,
          ok: true,
          stored: true,
          identity,
          site,
          tokenSource: resolved.source
        };
      } catch (error) {
        throw new Error(describeFailure(error));
      }
    }
  });
}

// src/index.ts
var name = "dsh-canvas-lms";
var inject = ["tools"];
var SETUP_PATH = "/canvas/setup";
var MAX_FORM_BYTES = 8 * 1024;
function credentialStore(ctx) {
  try {
    const candidate = ctx.get("credentials");
    if (candidate === void 0 || candidate === null) return void 0;
    if (typeof candidate.readRecord !== "function" || typeof candidate.modifyRecord !== "function") return void 0;
    return candidate;
  } catch {
    return void 0;
  }
}
function pageBaseUrl(ctx) {
  try {
    const webApp = ctx.get("webApp");
    const advertised = webApp?.getAdvertisedUrl?.();
    if (typeof advertised === "string" && advertised.trim() !== "") return advertised.trim().replace(/\/+$/, "");
    const webServer = ctx.get("webServer");
    const origin = webServer?.getOrigin?.();
    if (typeof origin === "string" && origin.trim() !== "") return origin.trim().replace(/\/+$/, "");
  } catch {
  }
  return void 0;
}
async function readBody(request, limit) {
  let data = "";
  for await (const chunk of request) {
    data += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (data.length > limit) throw new Error("\u8BF7\u6C42\u4F53\u8FC7\u5927");
  }
  return data;
}
function isLoopbackUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}
function openInBrowser(url) {
  const [command, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" });
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve(value);
      };
      child.once("spawn", () => settle(true));
      child.once("error", () => settle(false));
    } catch {
      resolve(false);
    }
  });
}
function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  const resolveToken = async () => {
    const store = credentialStore(ctx);
    if (store !== void 0) {
      try {
        const record = await store.readRecord(TOKEN_RECORD_KEY);
        if (record?.kind === "api-key" && typeof record.key === "string" && record.key.trim() !== "") {
          return { token: record.key.trim(), source: "record" };
        }
      } catch {
      }
    }
    const fromEnvironment = process.env[config.tokenEnv]?.trim();
    if (fromEnvironment !== void 0 && fromEnvironment !== "") {
      return { token: fromEnvironment, source: "environment" };
    }
    if (config.apiToken !== void 0) return { token: config.apiToken, source: "config" };
    throw new CanvasApiError("canvas-not-configured", "No Canvas access token is configured.", {
      hint: `Run the canvas_setup tool to open the setup page, or pass a token to it directly, or export ${config.tokenEnv}, or set apiToken in the plugin config.`
    });
  };
  const writeToken = async (token) => {
    const store = credentialStore(ctx);
    if (store === void 0) return false;
    await store.modifyRecord(TOKEN_RECORD_KEY, async () => ({ kind: "api-key", key: token }));
    return true;
  };
  const service = new CanvasService(config, resolveToken);
  const openSetup = async () => {
    const base = pageBaseUrl(ctx);
    if (base === void 0) return void 0;
    const url = `${base}${SETUP_PATH}`;
    return { url, opened: isLoopbackUrl(base) ? await openInBrowser(url) : false };
  };
  registerCanvasTools(ctx, service, { writeToken, openSetup });
  const saveConfig = async (change) => {
    if (change.baseUrl === config.baseUrl && change.timeZone === config.timeZone) return { status: "unchanged" };
    const editor = ctx.get("configEditor");
    const entry = ctx.fiber?.entry;
    if (editor === void 0 || typeof editor.edit !== "function" || entry === void 0) {
      return {
        status: "unavailable",
        detail: `\u65E0\u6CD5\u81EA\u52A8\u5199\u5165\u63D2\u4EF6\u914D\u7F6E\uFF08\u6CA1\u6709\u53EF\u7528\u7684 configEditor\uFF09\u3002\u8BF7\u5728 profile \u7684 cordis.patch.yml \u4E2D\u628A baseUrl \u6539\u4E3A ${change.baseUrl}\u3001timeZone \u6539\u4E3A ${change.timeZone}\u3002`
      };
    }
    await editor.edit(entry, (current) => ({ ...current, ...change }));
    const row = editor.configuration?.().find((candidate) => candidate.entry === entry);
    if (row !== void 0 && (row.override?.baseUrl !== change.baseUrl || row.override?.timeZone !== change.timeZone)) {
      return { status: "unchanged" };
    }
    return { status: "saved" };
  };
  const readToken = async () => {
    try {
      return (await resolveToken()).token;
    } catch {
      return void 0;
    }
  };
  const verify = async (baseUrl, token) => {
    const client = new CanvasClient({
      baseUrl,
      token,
      maxPages: 1,
      timeoutMs: config.requestTimeoutMs,
      cacheTtlSeconds: 0
    });
    const self = await getSelf(client);
    return { identity: firstText(self.name, self.short_name, self.login_id) ?? `user ${self.id ?? "?"}` };
  };
  const tokenSourceLabel = async () => {
    try {
      const resolved = await resolveToken();
      if (resolved.source === "record") return "DSH \u51ED\u636E\u5E93";
      if (resolved.source === "environment") return `\u73AF\u5883\u53D8\u91CF ${config.tokenEnv}`;
      return "\u63D2\u4EF6\u914D\u7F6E apiToken";
    } catch {
      return "\u672A\u914D\u7F6E";
    }
  };
  const setupRoute = {
    kind: "exact",
    path: SETUP_PATH,
    auth: "required",
    async handler(request, response) {
      const advertised = pageBaseUrl(ctx);
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        // Must not be no-referrer: Chromium then serialises a same-origin form
        // POST's Origin as "null", which DSH's admission layer rejects.
        "Referrer-Policy": "same-origin",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff"
      };
      const send = (status, html) => {
        response.writeHead(status, headers);
        response.end(request.method === "HEAD" ? void 0 : html);
      };
      if (request.method === "GET" || request.method === "HEAD") {
        const tokenSource = await tokenSourceLabel();
        send(
          200,
          renderSetupPage({
            baseUrl: config.baseUrl,
            timeZone: config.timeZone,
            tokenSource,
            hasToken: tokenSource !== "\u672A\u914D\u7F6E"
          })
        );
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { ...headers, Allow: "GET, HEAD, POST" });
        response.end();
        return;
      }
      if (!originAllowed(request.headers ?? {}, advertised)) {
        send(
          403,
          renderSetupNoticePage(
            "\u8BF7\u6C42\u88AB\u62D2\u7EDD",
            "DSH \u7684\u51C6\u5165\u5C42\u62D2\u7EDD\u4E86\u8FD9\u6B21\u63D0\u4EA4\uFF1A\u6D4F\u89C8\u5668\u6CA1\u6709\u62A5\u544A\u53EF\u7528\u7684\u6765\u6E90\uFF0C\u901A\u5E38\u662F\u56E0\u4E3A\u672C\u9875\u88AB\u5D4C\u5728\u6846\u67B6\u91CC\u6253\u5F00\u3002\u8BF7\u5728\u672C\u673A\u6D4F\u89C8\u5668\u7684\u65B0\u6807\u7B7E\u9875\u4E2D\u76F4\u63A5\u6253\u5F00\u672C\u9875\u540E\u518D\u4FDD\u5B58\u3002"
          )
        );
        return;
      }
      const contentType = String(request.headers?.["content-type"] ?? "");
      if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
        send(415, renderSetupNoticePage("\u8BF7\u6C42\u683C\u5F0F\u4E0D\u652F\u6301", "\u8BF7\u4ECE\u914D\u7F6E\u9875\u9762\u7684\u8868\u5355\u63D0\u4EA4\u3002"));
        return;
      }
      let body;
      try {
        body = await readBody(request, MAX_FORM_BYTES);
      } catch (error) {
        send(413, renderSetupNoticePage("\u63D0\u4EA4\u5185\u5BB9\u8FC7\u5927", describeFailure(error)));
        return;
      }
      const outcome = await runSetup(
        {
          currentBaseUrl: config.baseUrl,
          currentTimeZone: config.timeZone,
          readToken,
          verify,
          saveToken: writeToken,
          saveConfig
        },
        parseSetupForm(body)
      );
      send(outcome.ok ? 200 : 400, renderSetupResultPage(outcome));
    }
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webContext) => {
      if (typeof webContext.effect === "function") {
        webContext.effect(() => webContext.webServer?.register?.(setupRoute));
      }
    });
  }
}
export {
  apply,
  inject,
  name
};
