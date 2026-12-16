/**
 * Pure shaping helpers shared by every tool: time-zone-aware date phrasing, HTML
 * to text, URL normalisation, and bounded truncation. Nothing here performs I/O,
 * so the whole module is unit-testable without a server.
 */

export interface ZonedClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const DAY_MS = 86_400_000
const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatterCache.set(timeZone, created)
  return created
}

/**
 * Read the wall-clock fields of an instant in one zone.
 *
 * @param ms - epoch milliseconds.
 * @param timeZone - IANA zone name.
 * @returns the local calendar fields.
 */
export function zonedParts(ms: number, timeZone: string): ZonedClock {
  const fields: Record<string, number> = {}
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value)
  }
  return {
    year: fields.year ?? 1970,
    month: fields.month ?? 1,
    day: fields.day ?? 1,
    hour: fields.hour ?? 0,
    minute: fields.minute ?? 0,
    second: fields.second ?? 0,
  }
}

/**
 * The local calendar date expressed as a whole-day index, so two instants can be
 * compared by how many calendar days apart they are rather than by elapsed time.
 *
 * @param ms - epoch milliseconds.
 * @param timeZone - IANA zone name.
 * @returns days since 1970-01-01 in that zone.
 */
export function zonedDayNumber(ms: number, timeZone: string): number {
  const p = zonedParts(ms, timeZone)
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS)
}

/**
 * Format an instant for display in one zone, as `YYYY-MM-DD HH:mm`.
 *
 * @param ms - epoch milliseconds.
 * @param timeZone - IANA zone name.
 * @returns the formatted local time.
 */
export function formatLocal(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone)
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

/**
 * Format an instant as a local date only, as `YYYY-MM-DD`.
 *
 * @param ms - epoch milliseconds.
 * @param timeZone - IANA zone name.
 * @returns the local calendar date.
 */
export function formatLocalDate(ms: number, timeZone: string): string {
  return formatLocal(ms, timeZone).slice(0, 10)
}

/**
 * A coarse, human duration such as `3 days` or `5 hours`, always using the
 * largest unit that still reads naturally.
 *
 * @param ms - a non-negative duration in milliseconds.
 * @returns the phrased duration without a direction.
 */
export function humanizeDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return plural(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (hours < 24) return plural(hours, 'hour')
  const days = Math.round(hours / 24)
  if (days < 60) return plural(days, 'day')
  return plural(Math.round(days / 30), 'month')
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

export interface DueSummary {
  /** The raw ISO timestamp Canvas returned. */
  iso: string
  /** The same instant in the configured zone. */
  local: string
  /** Calendar days from the reference day to the due day; negative is overdue. */
  dayDelta: number
  /** A short phrase such as `due in 3 days` or `overdue by 1 day`. */
  phrase: string
}

/**
 * Describe a due date relative to now, in calendar days of the given zone.
 *
 * @param dueIso - Canvas timestamp (ISO 8601 with offset).
 * @param nowMs - reference instant.
 * @param timeZone - IANA zone name.
 * @returns the phrased due summary, or `undefined` when the timestamp is unusable.
 */
export function dueSummary(dueIso: string | null | undefined, nowMs: number, timeZone: string): DueSummary | undefined {
  const dueMs = parseTimestamp(dueIso)
  if (dueMs === undefined) return undefined
  const dayDelta = zonedDayNumber(dueMs, timeZone) - zonedDayNumber(nowMs, timeZone)
  const remaining = dueMs - nowMs
  let phrase: string
  if (remaining >= 0) {
    if (dayDelta === 0) phrase = 'due today'
    else if (dayDelta === 1) phrase = 'due tomorrow'
    else phrase = `due in ${humanizeDuration(remaining)}`
  } else {
    const late = -remaining
    if (dayDelta === 0) phrase = 'overdue since earlier today'
    else if (dayDelta === -1) phrase = 'overdue by 1 day'
    else phrase = `overdue by ${humanizeDuration(late)}`
  }
  return { iso: new Date(dueMs).toISOString(), local: formatLocal(dueMs, timeZone), dayDelta, phrase }
}

/**
 * Parse a Canvas timestamp into epoch milliseconds.
 *
 * @param value - ISO 8601 string, or null/undefined.
 * @returns epoch milliseconds, or `undefined` when absent or unparsable.
 */
export function parseTimestamp(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  middot: '·',
  laquo: '«',
  raquo: '»',
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10_ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch {
        return match
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

/**
 * Convert a Canvas HTML fragment into plain text for a tool result.
 *
 * @param html - the fragment Canvas returned, or null/undefined.
 * @param maxChars - cap on the returned text length.
 * @returns plain text with block boundaries turned into newlines.
 */
export function stripHtml(html: string | null | undefined, maxChars = 1_500): string {
  if (typeof html !== 'string' || html === '') return ''
  const text = decodeEntities(
    html
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return truncateText(text, maxChars)
}

/**
 * Bound a string, marking the cut so a reader knows content was dropped.
 *
 * @param value - the source text.
 * @param maxChars - maximum returned length.
 * @returns the text, or its prefix with an explicit `… (+N chars)` marker.
 */
export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  const dropped = value.length - maxChars
  return `${value.slice(0, maxChars).trimEnd()}… (+${dropped} chars)`
}

/**
 * Turn a Canvas URL into something clickable. The planner returns paths
 * (`/courses/1/assignments/2`) while the assignment endpoint returns absolute
 * URLs, so both must work.
 *
 * @param baseUrl - the normalised site root.
 * @param raw - the value Canvas returned.
 * @returns an absolute URL, or `undefined` when there is nothing usable.
 */
export function absoluteUrl(baseUrl: string, raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = raw.trim()
  if (/^https?:\/\//i.test(value)) return value
  if (value.startsWith('/')) return `${baseUrl}${value}`
  return `${baseUrl}/${value}`
}

/**
 * Pick the first non-empty string among candidates, trimmed.
 *
 * @param values - candidates in preference order.
 * @returns the first usable string, or `undefined`.
 */
export function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * Coerce a JSON number-ish value to a finite number.
 *
 * @param value - candidate.
 * @returns the number, or `undefined`.
 */
export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}
