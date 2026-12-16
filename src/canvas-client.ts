/**
 * The one HTTP path to Canvas. Every tool goes through this client so that
 * bearer auth, pagination, throttling, timeouts, caching and error
 * classification behave identically everywhere.
 *
 * Two rules come from the live API rather than the documentation and are
 * implemented here deliberately:
 *   - the server may clamp `per_page`, so the `Link` header decides page
 *     boundaries and the request never assumes it received a full page;
 *   - a byte-frugal plugin should not fan out, because the documentation states
 *     that a client making one request at a time is effectively never throttled.
 *     Requests are therefore serialised through an internal queue.
 */

import { CanvasApiError } from './errors.js'

/** Minimal `fetch` surface, so tests can inject a fake without a server. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** One query value; arrays repeat the key. */
export type QueryValue = string | number | boolean | undefined | null | readonly (string | number)[]

export interface CanvasClientOptions {
  /** Normalised site root, without a trailing slash. */
  baseUrl: string
  /** Bearer token for this client. */
  token: string
  /** Page cap for a single listing call. */
  maxPages: number
  /** Per-request timeout in milliseconds. */
  timeoutMs: number
  /** Aggregated-cache lifetime in seconds; `0` disables it. */
  cacheTtlSeconds: number
  /** Injection point for tests. */
  fetchImpl?: FetchLike
  /** Injection point for tests and deterministic ordering. */
  now?: () => number
  /** Injection point for tests: must resolve after the requested delay. */
  sleep?: (ms: number) => Promise<void>
}

export interface CanvasPage<T> {
  items: T[]
  /** Absolute URL of the next page, when the `Link` header offered one. */
  next: string | undefined
}

export interface CanvasListing<T> {
  items: T[]
  /** True when the page cap stopped the walk before the last page. */
  truncated: boolean
  /** How many pages were actually read. */
  pages: number
}

const DEFAULT_RETRY_DELAY_MS = 2_000
const MAX_RETRY_DELAY_MS = 15_000
const CACHE_ENTRY_LIMIT = 64

/**
 * Parse an RFC 8288 `Link` header for one relation.
 *
 * @param header - the header value, possibly absent.
 * @param relation - the `rel` to look for, such as `next`.
 * @returns the referenced URL, or `undefined`.
 */
export function parseLink(header: string | null | undefined, relation: string): string | undefined {
  if (typeof header !== 'string' || header.trim() === '') return undefined
  for (const part of header.split(',')) {
    const match = /<([^>]*)>\s*;\s*([^;]*)/.exec(part)
    if (match === null) continue
    const target = match[1]
    const parameters = match[2] ?? ''
    const rel = /rel\s*=\s*"?([^";]+)"?/i.exec(parameters)
    if (rel === null) continue
    const relations = rel[1].trim().toLowerCase().split(/\s+/)
    if (relations.includes(relation.toLowerCase())) return target.trim()
  }
  return undefined
}

/**
 * Render a query object into a URL suffix. Array values repeat the key, and
 * bracketed keys such as `include[]` are percent-encoded as Canvas expects.
 *
 * @param query - the query values.
 * @returns `''` when empty, otherwise `?k=v&…`.
 */
export function encodeQuery(query: Record<string, QueryValue>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const entry of value) params.append(key, String(entry))
      continue
    }
    params.append(key, String(value))
  }
  const serialized = params.toString()
  return serialized === '' ? '' : `?${serialized}`
}

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_DELAY_MS, seconds * 1_000)
  const at = Date.parse(header)
  if (Number.isFinite(at)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, at - now))
  return undefined
}

function messageFromBody(body: string): string | undefined {
  const trimmed = body.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      const candidate = parsed as { errors?: unknown; message?: unknown }
      if (typeof candidate.message === 'string' && candidate.message.trim() !== '') return candidate.message.trim()
      if (Array.isArray(candidate.errors)) {
        const messages = candidate.errors
          .map((entry) =>
            entry !== null && typeof entry === 'object' && typeof (entry as { message?: unknown }).message === 'string'
              ? (entry as { message: string }).message
              : undefined,
          )
          .filter((entry): entry is string => entry !== undefined && entry.trim() !== '')
        if (messages.length > 0) return messages.join('; ')
      }
    }
  } catch {
    // Not JSON: fall through to the truncated raw text.
  }
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed
}

function isRateLimited(status: number, body: string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  return /rate.?limit/i.test(body)
}

/** One Canvas API client bound to a fixed site and token. */
export class CanvasClient {
  readonly baseUrl: string
  readonly #token: string
  readonly #maxPages: number
  readonly #timeoutMs: number
  readonly #cacheTtlMs: number
  readonly #fetch: FetchLike
  readonly #now: () => number
  readonly #sleep: (ms: number) => Promise<void>
  #queue: Promise<unknown> = Promise.resolve()
  readonly #cache = new Map<string, { expiresAt: number; value: unknown }>()

  constructor(options: CanvasClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#token = options.token
    this.#maxPages = Math.max(1, options.maxPages)
    this.#timeoutMs = Math.max(1, options.timeoutMs)
    this.#cacheTtlMs = Math.max(0, options.cacheTtlSeconds) * 1_000
    this.#fetch = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.#now = options.now ?? Date.now
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  /**
   * Serialise work so the plugin never issues concurrent Canvas requests.
   *
   * @param task - the work to run in turn.
   * @returns the task's own result.
   */
  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task)
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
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
  async page<T>(path: string, query: Record<string, QueryValue> = {}, signal?: AbortSignal): Promise<CanvasPage<T>> {
    const url = /^https?:\/\//i.test(path) ? path : `${this.baseUrl}${path}${encodeQuery(query)}`
    const value = await this.#serialize(() => this.#request(url, signal))
    if (Array.isArray(value.items)) return { items: value.items as T[], next: value.next }
    throw new CanvasApiError('canvas-bad-response', `Canvas returned a non-list response for ${url}.`, { status: 200 })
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
  async all<T>(
    path: string,
    query: Record<string, QueryValue> = {},
    signal?: AbortSignal,
    maxPages = this.#maxPages,
  ): Promise<CanvasListing<T>> {
    const key = `${path}${encodeQuery(query)}|${maxPages}`
    const cached = this.#readCache<CanvasListing<T>>(key)
    if (cached !== undefined) return cached

    const items: T[] = []
    const seen = new Set<string>()
    let next: string | undefined = `${this.baseUrl}${path}${encodeQuery(query)}`
    let pages = 0
    let truncated = false
    while (next !== undefined) {
      if (pages >= maxPages) {
        truncated = true
        break
      }
      if (seen.has(next)) break
      seen.add(next)
      const page: CanvasPage<T> = await this.page<T>(next, {}, signal)
      pages += 1
      items.push(...page.items)
      next = page.next
    }
    const listing: CanvasListing<T> = { items, truncated, pages }
    this.#writeCache(key, listing)
    return listing
  }

  /**
   * Read a single object.
   *
   * @param path - an API path.
   * @param query - request parameters.
   * @param signal - caller cancellation.
   * @returns the parsed body.
   */
  async one<T>(path: string, query: Record<string, QueryValue> = {}, signal?: AbortSignal): Promise<T> {
    const url = `${this.baseUrl}${path}${encodeQuery(query)}`
    const value = await this.#serialize(() => this.#request(url, signal))
    if (value.items !== undefined) {
      throw new CanvasApiError('canvas-bad-response', `Canvas returned a list where one object was expected for ${url}.`, {
        status: 200,
      })
    }
    return value.body as T
  }

  #readCache<T>(key: string): T | undefined {
    if (this.#cacheTtlMs === 0) return undefined
    const entry = this.#cache.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= this.#now()) {
      this.#cache.delete(key)
      return undefined
    }
    return entry.value as T
  }

  #writeCache(key: string, value: unknown): void {
    if (this.#cacheTtlMs === 0) return
    if (this.#cache.size >= CACHE_ENTRY_LIMIT) {
      const oldest = this.#cache.keys().next()
      if (!oldest.done) this.#cache.delete(oldest.value)
    }
    this.#cache.set(key, { expiresAt: this.#now() + this.#cacheTtlMs, value })
  }

  /** One request, with a single throttling retry. */
  async #request(url: string, signal?: AbortSignal): Promise<{ items?: unknown; body?: unknown; next?: string }> {
    const first = await this.#attempt(url, signal)
    if (first.retryAfter === undefined) return first.value
    await this.#sleep(first.retryAfter)
    const second = await this.#attempt(url, signal)
    if (second.retryAfter !== undefined) {
      throw new CanvasApiError('canvas-throttled', 'Canvas is still rate limiting this account after one retry.', {
        status: 429,
        hint: `Wait a minute and try again; the request already waited ${Math.round(second.retryAfter / 1000)} s.`,
      })
    }
    return second.value
  }

  async #attempt(
    url: string,
    signal?: AbortSignal,
  ): Promise<{ value: { items?: unknown; body?: unknown; next?: string }; retryAfter?: number }> {
    const timeout = AbortSignal.timeout(this.#timeoutMs)
    const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
    let response: Response
    try {
      response = await this.#fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: 'application/json',
          'User-Agent': 'dsh-canvas-lms',
        },
        signal: composed,
      })
    } catch (error) {
      if (signal?.aborted === true) throw error
      if (timeout.aborted) {
        throw new CanvasApiError('canvas-timeout', `Canvas did not answer within ${this.#timeoutMs} ms.`, {
          hint: 'Canvas may be slow; retry, or raise requestTimeoutMs in the plugin config.',
          cause: error,
        })
      }
      throw new CanvasApiError('canvas-network', `Cannot reach Canvas at ${this.baseUrl}.`, {
        hint: 'Check that baseUrl is the full site address, for example https://oc.sjtu.edu.cn.',
        cause: error,
      })
    }

    const raw = await response.text()
    const status = response.status
    if (status >= 200 && status < 300) {
      const parsed = this.#parse(raw, url, status)
      return { value: { ...parsed, next: parseLink(response.headers.get('link'), 'next') } }
    }

    if (isRateLimited(status, raw)) {
      const delay = retryAfterMs(response.headers.get('retry-after'), this.#now()) ?? DEFAULT_RETRY_DELAY_MS
      return {
        value: {},
        retryAfter: delay,
      }
    }

    throw this.#failure(status, raw, url)
  }

  #parse(raw: string, url: string, status: number): { items?: unknown; body?: unknown } {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new CanvasApiError('canvas-bad-response', `Canvas returned a response that is not JSON (HTTP ${status}) for ${url}.`, {
        hint: 'The site may be behind a login portal or proxy; check that baseUrl points at Canvas itself.',
        cause: error,
      })
    }
    if (Array.isArray(parsed)) return { items: parsed }
    return { body: parsed }
  }

  #failure(status: number, raw: string, url: string): CanvasApiError {
    const detail = messageFromBody(raw)
    const suffix = detail === undefined ? '' : ` Canvas said: ${detail}`
    if (status === 401) {
      return new CanvasApiError('canvas-unauthorized', `Canvas rejected the access token (HTTP 401).${suffix}`, {
        status,
        hint: 'Open the canvas_setup page to store a fresh personal access token, or update the configured token.',
      })
    }
    if (status === 403) {
      return new CanvasApiError('canvas-forbidden', `Canvas refused this request (HTTP 403).${suffix}`, {
        status,
        hint: 'The token may lack the needed scope, or the course may not be visible to this account.',
      })
    }
    if (status === 404) {
      return new CanvasApiError('canvas-not-found', `Canvas has no such resource (HTTP 404).${suffix}`, {
        status,
        hint: 'The course or assignment id is wrong, or the course is not visible to this account.',
      })
    }
    return new CanvasApiError('canvas-http', `Canvas answered HTTP ${status}${suffix === '' ? '.' : `.${suffix}`}`, {
      status,
    })
  }
}
