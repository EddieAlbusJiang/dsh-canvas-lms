/**
 * Submission handling for the setup page, kept free of HTTP so it can be tested
 * without a server: parse the form, fill blanks from the current settings, prove
 * the result against Canvas, then persist only what changed.
 *
 * Every field is optional by design — a blank field means "keep what is already
 * configured" — so a user can change the time zone without retyping the token,
 * or move to another site without touching either.
 */

import { isValidTimeZone, normalizeBaseUrl } from './config.js'
import { describeFailure } from './errors.js'
import type { SetupResultState } from './setup-page.js'

/** Raw form values as submitted by the page; any of them may be blank. */
export interface SetupFormValues {
  baseUrl: string
  token: string
  timeZone: string
}

/** Persisting configuration can fail without failing the whole submission. */
export type SaveConfigOutcome =
  | { status: 'saved' }
  | { status: 'unchanged' }
  | { status: 'unavailable'; detail: string }

/** Everything the submission needs from the Host, injected for testability. */
export interface SetupDeps {
  /** Site currently in effect; empty when nothing is configured. */
  currentBaseUrl: string
  /** Time zone currently in effect. */
  currentTimeZone: string
  /** Reads the stored token, when one exists. */
  readToken(): Promise<string | undefined>
  /** Reads the account behind a candidate site and token. */
  verify(baseUrl: string, token: string): Promise<{ identity: string }>
  /** Stores the token; resolves false when this profile has no credential store. */
  saveToken(token: string): Promise<boolean>
  /** Writes the site and time zone into the plugin configuration. */
  saveConfig(change: { baseUrl: string; timeZone: string }): Promise<SaveConfigOutcome>
}

/** The outcome, ready to hand to the result page renderer. */
export interface SetupOutcome extends SetupResultState {
  /** The site the submission resolved to. */
  baseUrl: string
  /** The time zone the submission resolved to. */
  timeZone: string
}

/**
 * Parse an `application/x-www-form-urlencoded` body into form values.
 *
 * @param body - the raw request body.
 * @returns the fields, defaulting to empty strings.
 */
export function parseSetupForm(body: string): SetupFormValues {
  const params = new URLSearchParams(body)
  return {
    baseUrl: params.get('baseUrl') ?? '',
    token: params.get('token') ?? '',
    timeZone: params.get('timeZone') ?? '',
  }
}

/**
 * Check a token before it is used in an HTTP header.
 *
 * @param token - the trimmed token.
 * @returns a user-facing problem description, or `undefined` when usable.
 */
export function validateToken(token: string): string | undefined {
  if (token === '') return '请填写个人访问令牌。'
  if (token.length < 8) return '访问令牌太短，请确认是否复制完整。'
  if (!/^[\x21-\x7e]+$/.test(token)) return '访问令牌只能包含可见 ASCII 字符，请重新复制，避免带入空格或换行。'
  return undefined
}

/** The request headers the origin check reads. */
export interface OriginHeaders {
  origin?: string | undefined
  host?: string | undefined
  'sec-fetch-site'?: string | undefined
}

/**
 * Decide whether a form post came from the page itself.
 *
 * Browsers always send `Origin` on a form POST, so a mismatching or missing
 * value is rejected; the header's absence marks a non-browser client, which is
 * allowed. `Sec-Fetch-Site` is checked first when present because page script
 * cannot forge it.
 *
 * @param headers - the request headers.
 * @param advertised - the Web UI's advertised base URL, when known.
 * @returns true when the submission may proceed.
 */
export function originAllowed(headers: OriginHeaders, advertised: string | undefined): boolean {
  const fetchSite = headers['sec-fetch-site']
  if (fetchSite !== undefined && fetchSite !== '' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false
  }
  const origin = headers.origin
  if (origin === undefined || origin === '') return true
  const expected = origin.replace(/\/+$/, '')
  const candidates = new Set<string>()
  if (advertised !== undefined && advertised !== '') candidates.add(advertised.replace(/\/+$/, ''))
  if (headers.host !== undefined && headers.host !== '') {
    candidates.add(`http://${headers.host}`)
    candidates.add(`https://${headers.host}`)
  }
  return candidates.has(expected)
}

/**
 * Apply one setup submission. Blank fields keep their current value; only the
 * fields that actually change are written.
 *
 * @param deps - Host operations, injected.
 * @param values - the submitted form values.
 * @returns the outcome and the lines the result page shows.
 */
export async function runSetup(deps: SetupDeps, values: SetupFormValues): Promise<SetupOutcome> {
  const typedBaseUrl = values.baseUrl.trim()
  const baseUrl = typedBaseUrl === '' ? deps.currentBaseUrl : normalizeBaseUrl(typedBaseUrl)
  if (baseUrl === '') {
    return {
      ok: false,
      baseUrl: '',
      timeZone: deps.currentTimeZone,
      title: '站点地址无法识别',
      messages: ['请填写 Canvas 站点地址，例如 https://oc.sjtu.edu.cn。'],
    }
  }

  const typedZone = values.timeZone.trim()
  const timeZone = typedZone === '' ? deps.currentTimeZone : typedZone
  if (!isValidTimeZone(timeZone)) {
    return {
      ok: false,
      baseUrl,
      timeZone: deps.currentTimeZone,
      title: '时区无效',
      messages: [`“${typedZone}” 不是合法的 IANA 时区名，例如 Asia/Shanghai。`],
    }
  }

  const typedToken = values.token.trim()
  let token = typedToken
  if (token === '') {
    const stored = await deps.readToken()
    if (stored === undefined || stored.trim() === '') {
      return {
        ok: false,
        baseUrl,
        timeZone,
        title: '需要访问令牌',
        messages: ['当前没有已保存的访问令牌，请填写一个。'],
      }
    }
    token = stored
  } else {
    const problem = validateToken(token)
    if (problem !== undefined) return { ok: false, baseUrl, timeZone, title: '令牌无效', messages: [problem] }
  }

  let identity: string
  try {
    ;({ identity } = await deps.verify(baseUrl, token))
  } catch (error) {
    return {
      ok: false,
      baseUrl,
      timeZone,
      title: '验证失败',
      messages: [`连接 ${baseUrl} 失败：${describeFailure(error)}`, '设置未保存，现有配置保持不变。'],
    }
  }

  const messages: string[] = []
  if (typedToken === '') {
    messages.push('沿用已保存的访问令牌。')
  } else if (await deps.saveToken(typedToken)) {
    messages.push('访问令牌已保存到 DSH 凭据库。')
  } else {
    messages.push('该 profile 没有可用的凭据库，令牌未能保存；请改用环境变量或 apiToken 配置项。')
    return { ok: false, baseUrl, timeZone, identity, title: '令牌未能保存', messages }
  }

  let saved: SaveConfigOutcome
  try {
    saved = await deps.saveConfig({ baseUrl, timeZone })
  } catch (error) {
    saved = { status: 'unavailable', detail: `配置写入失败：${describeFailure(error)}` }
  }
  if (saved.status === 'saved') messages.push('站点地址与时区已写入插件配置。')
  else if (saved.status === 'unchanged') messages.push('配置与当前一致，未改动。')
  else messages.push(saved.detail)

  return { ok: true, baseUrl, timeZone, identity, title: '配置已保存', messages }
}
