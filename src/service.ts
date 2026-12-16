/**
 * The bridge between the Host and one Canvas site: it owns the configuration,
 * resolves the token on every call (so a newly stored token applies without a
 * restart) and hands out a client bound to that token.
 */

import { CanvasApiError } from './errors.js'
import { CanvasClient } from './canvas-client.js'
import type { ResolvedCanvasConfig } from './config.js'

/** Credential record address: `<plugin scope>/<id>`. */
export const TOKEN_RECORD_KEY = 'dsh-canvas-lms/token'

/** Where the token currently in use came from, for diagnostics. */
export type TokenSource = 'record' | 'environment' | 'config'

export interface ResolvedToken {
  token: string
  source: TokenSource
}

/** Resolves the bearer token from wherever the deployment keeps it. */
export type TokenProvider = () => Promise<ResolvedToken>

/** A service bound to one resolved configuration. */
export class CanvasService {
  readonly config: ResolvedCanvasConfig
  readonly #resolveToken: TokenProvider
  #client: CanvasClient | undefined
  #clientToken: string | undefined

  constructor(config: ResolvedCanvasConfig, resolveToken: TokenProvider) {
    this.config = config
    this.#resolveToken = resolveToken
  }

  /** Whether a site address is configured at all. */
  get hasBaseUrl(): boolean {
    return this.config.baseUrl !== ''
  }

  /**
   * The configured site root.
   *
   * @returns the normalised root.
   * @throws CanvasApiError when no address is configured.
   */
  requireBaseUrl(): string {
    if (!this.hasBaseUrl) {
      throw new CanvasApiError('canvas-not-configured', 'No Canvas site is configured for this plugin.', {
        hint: 'Set baseUrl in the dsh-canvas-lms row of the DSH profile patch, for example https://oc.sjtu.edu.cn, then reload the plugin.',
      })
    }
    return this.config.baseUrl
  }

  /**
   * Resolve the token currently in effect.
   *
   * @returns the token and where it came from.
   */
  resolveToken(): Promise<ResolvedToken> {
    return this.#resolveToken()
  }

  /**
   * A client for the current token. Rebuilt when the token changes so a rotated
   * credential never serves a stale Authorization header or a stale cache.
   *
   * @returns the client.
   */
  async client(): Promise<CanvasClient> {
    const baseUrl = this.requireBaseUrl()
    const { token } = await this.resolveToken()
    if (this.#client !== undefined && this.#clientToken === token) return this.#client
    this.#client = new CanvasClient({
      baseUrl,
      token,
      maxPages: this.config.maxPages,
      timeoutMs: this.config.requestTimeoutMs,
      cacheTtlSeconds: this.config.cacheTtlSeconds,
    })
    this.#clientToken = token
    return this.#client
  }
}