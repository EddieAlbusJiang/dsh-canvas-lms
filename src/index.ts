/**
 * Host bundle entry point. It registers the Canvas tools, and — when this profile
 * has a Web server — a small setup page at `/canvas/setup` where the site address
 * and access token can be entered and saved without touching a YAML file.
 *
 * The token is resolved per call, so a token saved from the page (or through
 * `canvas_login`) takes effect immediately, without a restart.
 */

import { CanvasClient } from './canvas-client.js'
import { getSelf } from './canvas-api.js'
import { normalizeBaseUrl, resolveConfig } from './config.js'
import { CanvasApiError, describeFailure } from './errors.js'
import { firstText } from './format.js'
import { TOKEN_RECORD_KEY, CanvasService, type ResolvedToken } from './service.js'
import { renderSetupNoticePage, renderSetupPage, renderSetupResultPage } from './setup-page.js'
import { originAllowed, parseSetupForm, runSetup, type SaveBaseUrlOutcome } from './setup.js'
import { registerCanvasTools, type ToolHostContext } from './tools.js'

export const name = 'dsh-canvas-lms'

// `tools` is the only hard dependency: without a tool registry the plugin has
// nothing to contribute. The credential store, the config editor and the Web
// server are all optional and are read on demand.
export const inject = ['tools']

/** The slice of a credential store this plugin uses. */
interface CredentialStore {
  readRecord(key: string): Promise<{ kind?: string; key?: string } | undefined>
  modifyRecord(
    key: string,
    mutate: (current: unknown) => Promise<{ kind: string; key: string }>,
  ): Promise<unknown>
}

/** The slice of a config editor this plugin uses. */
interface ConfigEditor {
  edit(
    entry: unknown,
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<unknown>
}

/** Structural view of the Host context; Cordis types are erased at build time. */
interface PluginContext extends ToolHostContext {
  effect?(callback: () => (() => void) | void): unknown
  inject?(dependencies: readonly string[], callback: (context: any) => void): unknown
  fiber?: { entry?: unknown }
}

const SETUP_PATH = '/canvas/setup'
const MAX_FORM_BYTES = 8 * 1024

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: { summary: { type: 'string' } },
  required: ['summary'],
} as const

function credentialStore(ctx: PluginContext): CredentialStore | undefined {
  try {
    const candidate = ctx.get('credentials') as Partial<CredentialStore> | undefined
    if (candidate === undefined || candidate === null) return undefined
    if (typeof candidate.readRecord !== 'function' || typeof candidate.modifyRecord !== 'function') return undefined
    return candidate as CredentialStore
  } catch {
    return undefined
  }
}

/** The advertised base URL of this Host's Web UI, if it serves one. */
function pageBaseUrl(ctx: PluginContext): string | undefined {
  try {
    const webApp = ctx.get('webApp') as { getAdvertisedUrl?(): unknown } | undefined
    const advertised = webApp?.getAdvertisedUrl?.()
    if (typeof advertised === 'string' && advertised.trim() !== '') return advertised.trim().replace(/\/+$/, '')
    const webServer = ctx.get('webServer') as { getOrigin?(): unknown } | undefined
    const origin = webServer?.getOrigin?.()
    if (typeof origin === 'string' && origin.trim() !== '') return origin.trim().replace(/\/+$/, '')
  } catch {
    // The Web server may still be binding during activation.
  }
  return undefined
}

async function readBody(request: any, limit: number): Promise<string> {
  let data = ''
  for await (const chunk of request) {
    data += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    if (data.length > limit) throw new Error('请求体过大')
  }
  return data
}

/**
 * Activate the plugin.
 *
 * @param ctx - the plugin context; every registration is owned by it.
 * @param rawConfig - the row's `config`, of unknown shape.
 */
export function apply(ctx: PluginContext, rawConfig: unknown): void {
  const config = resolveConfig(rawConfig)

  const resolveToken = async (): Promise<ResolvedToken> => {
    const store = credentialStore(ctx)
    if (store !== undefined) {
      try {
        const record = await store.readRecord(TOKEN_RECORD_KEY)
        if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.trim() !== '') {
          return { token: record.key.trim(), source: 'record' }
        }
      } catch {
        // A broken credential store must not hide the environment fallback.
      }
    }
    const fromEnvironment = process.env[config.tokenEnv]?.trim()
    if (fromEnvironment !== undefined && fromEnvironment !== '') {
      return { token: fromEnvironment, source: 'environment' }
    }
    if (config.apiToken !== undefined) return { token: config.apiToken, source: 'config' }
    throw new CanvasApiError('canvas-not-configured', 'No Canvas access token is configured.', {
      hint: `Run the canvas_login tool with a personal access token, open the canvas_setup page, or export ${config.tokenEnv}, or set apiToken in the plugin config.`,
    })
  }

  const writeToken = async (token: string): Promise<boolean> => {
    const store = credentialStore(ctx)
    if (store === undefined) return false
    await store.modifyRecord(TOKEN_RECORD_KEY, async () => ({ kind: 'api-key', key: token }))
    return true
  }

  const service = new CanvasService(config, resolveToken)
  registerCanvasTools(ctx, service, writeToken)

  /** Persist a new site address through the config editor, when available. */
  const saveBaseUrl = async (baseUrl: string): Promise<SaveBaseUrlOutcome> => {
    if (baseUrl === config.baseUrl) return { status: 'unchanged' }
    const editor = ctx.get('configEditor') as Partial<ConfigEditor> | undefined
    const entry = ctx.fiber?.entry
    if (editor === undefined || typeof editor.edit !== 'function' || entry === undefined) {
      return {
        status: 'unavailable',
        detail: `无法自动写入插件配置（没有可用的 configEditor）。请在 profile 的 cordis.patch.yml 中把 baseUrl 改为 ${baseUrl}。`,
      }
    }
    await editor.edit(entry, (current) => ({ ...current, baseUrl }))
    return { status: 'saved' }
  }

  /** Prove a candidate site and token by reading the account behind them. */
  const verify = async (baseUrl: string, token: string): Promise<{ identity: string }> => {
    const client = new CanvasClient({
      baseUrl,
      token,
      maxPages: 1,
      timeoutMs: config.requestTimeoutMs,
      cacheTtlSeconds: 0,
    })
    const self = await getSelf(client)
    return { identity: firstText(self.name, self.short_name, self.login_id) ?? `user ${self.id ?? '?'}` }
  }

  const tokenSourceLabel = async (): Promise<string> => {
    try {
      const resolved = await resolveToken()
      if (resolved.source === 'record') return 'DSH 凭据库'
      if (resolved.source === 'environment') return `环境变量 ${config.tokenEnv}`
      return '插件配置 apiToken'
    } catch {
      return '未配置'
    }
  }

  const setupRoute = {
    kind: 'exact' as const,
    path: SETUP_PATH,
    auth: 'required' as const,
    async handler(request: any, response: any): Promise<void> {
      const advertised = pageBaseUrl(ctx)
      const headers: Record<string, string> = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
      }
      const send = (status: number, html: string): void => {
        response.writeHead(status, headers)
        response.end(request.method === 'HEAD' ? undefined : html)
      }

      if (request.method === 'GET' || request.method === 'HEAD') {
        send(
          200,
          renderSetupPage({
            baseUrl: config.baseUrl,
            tokenSource: await tokenSourceLabel(),
            timeZone: config.timeZone,
          }),
        )
        return
      }

      if (request.method !== 'POST') {
        response.writeHead(405, { ...headers, Allow: 'GET, HEAD, POST' })
        response.end()
        return
      }

      if (!originAllowed(request.headers ?? {}, advertised)) {
        send(403, renderSetupNoticePage('请求被拒绝', '这个表单只能从 DSH 页面本身提交。'))
        return
      }
      const contentType = String(request.headers?.['content-type'] ?? '')
      if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
        send(415, renderSetupNoticePage('请求格式不支持', '请从配置页面的表单提交。'))
        return
      }

      let body: string
      try {
        body = await readBody(request, MAX_FORM_BYTES)
      } catch (error) {
        send(413, renderSetupNoticePage('提交内容过大', describeFailure(error)))
        return
      }

      const outcome = await runSetup({ verify, saveToken: writeToken, saveBaseUrl }, parseSetupForm(body))
      send(outcome.ok ? 200 : 400, renderSetupResultPage(outcome))
    },
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webContext: any) => {
      if (typeof webContext.effect === 'function') {
        webContext.effect(() => webContext.webServer?.register?.(setupRoute))
      }
    })
  }

  ctx.tools.register({
    name: 'canvas_setup',
    host: 'independent',
    description:
      'Open the Canvas setup page in a browser to enter the site address and personal access token; saving verifies ' +
      'them against Canvas and stores both. Returns a local URL. Use it when Canvas tools report that no site or token ' +
      'is configured, or when the user wants to change either.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown) => {
        const summary = (value as { summary?: unknown } | null)?.summary
        return [{ type: 'text', text: typeof summary === 'string' ? summary : '' }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', kind: 'other', title: 'Canvas setup page' }),
    async execute() {
      const base = pageBaseUrl(ctx)
      if (base === undefined) {
        return {
          summary:
            'This profile has no reachable Web UI, so the setup page cannot be opened. ' +
            'Use the canvas_login tool with a token, or set the environment variable named by tokenEnv.',
        }
      }
      const url = `${base}${SETUP_PATH}`
      return {
        summary: `在浏览器中打开下面的地址，填写 Canvas 站点与访问令牌，保存时会自动验证并写入设置：\n${url}`,
        url,
      }
    },
  })
}
