/**
 * Submission handling for the setup page, kept free of HTTP so it can be tested
 * without a server: parse the form, validate it, prove the token against Canvas,
 * then persist the token and the site address.
 *
 * The order matters. Nothing is saved until Canvas has accepted the token for
 * the submitted site, so a typo never overwrites a working configuration.
 */

import { normalizeBaseUrl } from './config.js'
import { describeFailure } from './errors.js'
import type { SetupResultState } from './setup-page.js'

/** Raw form values as submitted by the page. */
export interface SetupFormValues {
  baseUrl: string
  token: string
}

/** Persisting the site address can fail without failing the whole submission. */
export type SaveBaseUrlOutcome =
  | { status: 'saved' }
  | { status: 'unchanged' }
  | { status: 'inherited'; detail: string }
  | { status: 'unavailable'; detail: string }

/** Everything the submission needs from the Host, injected for testability. */
export interface SetupDeps {
  /** Reads the account behind a candidate site and token. */
  verify(baseUrl: string, token: string): Promise<{ identity: string }>
  /** Stores the token; resolves false when this profile has no credential store. */
  saveToken(token: string): Promise<boolean>
  /** Writes the site address into the plugin configuration. */
  saveBaseUrl(baseUrl: string): Promise<SaveBaseUrlOutcome>
}

/** The outcome, ready to hand to the result page renderer. */
export interface SetupOutcome extends SetupResultState {
  /** The normalised site address the submission was about. */
  baseUrl: string
}

/**
 * Parse an `application/x-www-form-urlencoded` body into form values.
 *
 * @param body - the raw request body.
 * @returns the two fields, defaulting to empty strings.
 */
export function parseSetupForm(body: string): SetupFormValues {
  const params = new URLSearchParams(body)
  return { baseUrl: params.get('baseUrl') ?? '', token: params.get('token') ?? '' }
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
 * allowed. `Sec-Fetch-Site` is checked first when present because it cannot be
 * forged by page script.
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
 * Apply one setup submission.
 *
 * @param deps - Host operations, injected.
 * @param values - the submitted form values.
 * @returns the outcome and the lines the result page shows.
 */
export async function runSetup(deps: SetupDeps, values: SetupFormValues): Promise<SetupOutcome> {
  const baseUrl = normalizeBaseUrl(values.baseUrl)
  if (baseUrl === '') {
    return {
      ok: false,
      baseUrl: '',
      title: '站点地址无法识别',
      messages: ['请输入完整的 Canvas 地址，例如 https://oc.sjtu.edu.cn。'],
    }
  }

  const token = values.token.trim()
  const problem = validateToken(token)
  if (problem !== undefined) {
    return { ok: false, baseUrl, title: '令牌无效', messages: [problem] }
  }

  let identity: string
  try {
    ;({ identity } = await deps.verify(baseUrl, token))
  } catch (error) {
    return {
      ok: false,
      baseUrl,
      title: '验证失败',
      messages: [`连接 ${baseUrl} 失败：${describeFailure(error)}`, '设置未保存，现有配置保持不变。'],
    }
  }

  const messages: string[] = []
  const stored = await deps.saveToken(token)
  messages.push(
    stored
      ? '访问令牌已保存到 DSH 凭据库。'
      : '该 profile 没有可用的凭据库，令牌未能保存；请改用环境变量或 apiToken 配置项。',
  )

  let saved: SaveBaseUrlOutcome
  try {
    saved = await deps.saveBaseUrl(baseUrl)
  } catch (error) {
    saved = { status: 'unavailable', detail: `站点地址写入配置失败：${describeFailure(error)}` }
  }
  if (saved.status === 'saved') messages.push('站点地址已写入插件配置。')
  else if (saved.status === 'unchanged') messages.push('站点地址与当前配置一致，未改动。')
  else if (saved.status === 'inherited') messages.push(saved.detail)
  else messages.push(saved.detail)

  return {
    ok: stored,
    baseUrl,
    identity,
    title: stored ? '配置已保存' : '令牌未能保存',
    messages,
  }
}
