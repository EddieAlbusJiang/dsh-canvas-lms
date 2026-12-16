/**
 * Host bundle entry point. The plugin registers Canvas tools on the calling
 * context and resolves the bearer token per call, so a token stored through
 * `canvas_login` takes effect immediately without a restart or a config edit.
 */

import { resolveConfig } from './config.js'
import { CanvasApiError } from './errors.js'
import { TOKEN_RECORD_KEY, CanvasService, type ResolvedToken } from './service.js'
import { registerCanvasTools, type ToolHostContext } from './tools.js'

export const name = 'dsh-canvas-lms'

// `tools` is the only hard dependency: without a tool registry the plugin has
// nothing to contribute. The credential store is optional and is read on demand.
export const inject = ['tools']

/** The slice of a credential store this plugin uses. */
interface CredentialStore {
  readRecord(key: string): Promise<{ kind?: string; key?: string } | undefined>
  modifyRecord(
    key: string,
    mutate: (current: unknown) => Promise<{ kind: string; key: string }>,
  ): Promise<unknown>
}

function credentialStore(ctx: ToolHostContext): CredentialStore | undefined {
  try {
    const store = ctx.get('credentials')
    if (store === null || store === undefined) return undefined
    const candidate = store as Partial<CredentialStore>
    if (typeof candidate.readRecord !== 'function' || typeof candidate.modifyRecord !== 'function') return undefined
    return candidate as CredentialStore
  } catch {
    return undefined
  }
}

/**
 * Activate the plugin.
 *
 * @param ctx - the plugin context; every registration is owned by it.
 * @param rawConfig - the row's `config`, of unknown shape.
 */
export function apply(ctx: ToolHostContext, rawConfig: unknown): void {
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
      hint: `Run the canvas_login tool with a personal access token, or export ${config.tokenEnv}, or set apiToken in the plugin config.`,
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
}