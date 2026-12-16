/**
 * Configuration for the bundle. Every field is optional so a profile patch can
 * override one value without restating the rest, and a missing `baseUrl` is a
 * runtime condition (reported by the tools) rather than an activation failure:
 * the plugin stays loadable so the user can configure it afterwards.
 */

/** Raw plugin configuration as it appears in `cordis.patch.yml`. */
export interface CanvasPluginConfig {
  /** Canvas site root, e.g. `https://oc.sjtu.edu.cn`. Trailing `/api/v1` ignored. */
  baseUrl?: string
  /** Environment variable consulted for the token after the stored record. */
  tokenEnv?: string
  /** Plaintext token fallback. Least preferred: it lands in the patch file. */
  apiToken?: string
  /** IANA zone used to decide "today" and to phrase due dates. */
  timeZone?: string
  /** In-process read cache lifetime in seconds; `0` disables caching. */
  cacheTtlSeconds?: number
  /** Page cap per listing call. */
  maxPages?: number
  /** Per-request budget in milliseconds. */
  requestTimeoutMs?: number
  /** How far back a "recent" query looks for missed work, in days. */
  overdueDays?: number
  /** Default look-ahead window in days when a tool call does not name one. */
  windowDays?: number
}

/** Configuration after defaults and normalisation. */
export interface ResolvedCanvasConfig {
  baseUrl: string
  tokenEnv: string
  apiToken: string | undefined
  timeZone: string
  cacheTtlSeconds: number
  maxPages: number
  requestTimeoutMs: number
  overdueDays: number
  windowDays: number
}

export const DEFAULT_TOKEN_ENV = 'CANVAS_API_TOKEN'
export const DEFAULT_WINDOW_DAYS = 14
export const DEFAULT_OVERDUE_DAYS = 7
export const DEFAULT_MAX_PAGES = 5
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
export const DEFAULT_CACHE_TTL_SECONDS = 120

/**
 * Normalise a Canvas site address to a bare origin plus path prefix.
 * Accepts `oc.sjtu.edu.cn`, `https://oc.sjtu.edu.cn/`, and
 * `https://oc.sjtu.edu.cn/api/v1`, all of which mean the same site.
 *
 * @param raw - user-supplied address, possibly empty.
 * @returns the normalised root, or an empty string when nothing usable was given.
 */
export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let value = raw.trim()
  if (value === '') return ''
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return ''
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
  let path = url.pathname.replace(/\/+$/, '')
  for (const suffix of ['/api/v1', '/api']) {
    if (path.toLowerCase().endsWith(suffix)) {
      path = path.slice(0, -suffix.length)
      break
    }
  }
  path = path.replace(/\/+$/, '')
  return `${url.origin}${path}`
}

/**
 * Whether a string is an IANA zone this runtime understands.
 *
 * @param value - candidate zone name.
 * @returns true when `Intl` accepts it.
 */
export function isValidTimeZone(value: string): boolean {
  if (value.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** The host's own zone, used when the user configures none. */
export function hostTimeZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Apply defaults and bounds to a raw config object.
 *
 * @param raw - the row's `config`, of unknown shape.
 * @returns the resolved configuration; never throws, so activation cannot fail
 *   on a partially written row.
 */
export function resolveConfig(raw: unknown): ResolvedCanvasConfig {
  const input = (raw ?? {}) as Record<string, unknown>
  const configuredZone = text(input.timeZone)
  return {
    baseUrl: normalizeBaseUrl(input.baseUrl),
    tokenEnv: text(input.tokenEnv) ?? DEFAULT_TOKEN_ENV,
    apiToken: text(input.apiToken),
    timeZone: configuredZone !== undefined && isValidTimeZone(configuredZone) ? configuredZone : hostTimeZone(),
    cacheTtlSeconds: integer(input.cacheTtlSeconds, DEFAULT_CACHE_TTL_SECONDS, 0, 3_600),
    maxPages: integer(input.maxPages, DEFAULT_MAX_PAGES, 1, 50),
    requestTimeoutMs: integer(input.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 1_000, 120_000),
    overdueDays: integer(input.overdueDays, DEFAULT_OVERDUE_DAYS, 0, 120),
    windowDays: integer(input.windowDays, DEFAULT_WINDOW_DAYS, 1, 120),
  }
}
