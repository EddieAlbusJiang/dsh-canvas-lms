/**
 * Error taxonomy for the Canvas client. Every failure the agent can act on gets
 * a distinct code, an English message stating what happened, and — where the
 * user has to do something — a `hint` naming the exact next step. Messages are
 * model-facing, so they carry no stack traces or token material.
 */

export type CanvasErrorCode =
  | 'canvas-not-configured'
  | 'canvas-unauthorized'
  | 'canvas-forbidden'
  | 'canvas-not-found'
  | 'canvas-throttled'
  | 'canvas-timeout'
  | 'canvas-network'
  | 'canvas-bad-response'
  | 'canvas-http'

export interface CanvasErrorOptions {
  /** HTTP status, when the failure came from a response. */
  status?: number
  /** What the user or agent should do next. */
  hint?: string
  cause?: unknown
}

/** One Canvas request failure, classified so tools can render it usefully. */
export class CanvasApiError extends Error {
  readonly code: CanvasErrorCode
  readonly status: number | undefined
  readonly hint: string | undefined

  constructor(code: CanvasErrorCode, message: string, options: CanvasErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CanvasApiError'
    this.code = code
    this.status = options.status
    this.hint = options.hint
  }

  /** The one-line text a tool result shows: message plus hint. */
  get toolMessage(): string {
    return this.hint === undefined ? this.message : `${this.message} ${this.hint}`
  }
}

/** A tool argument that cannot be used; the caller's mistake, not Canvas's. */
export class CanvasArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CanvasArgumentError'
  }
}

/** Narrow an unknown thrown value to the Canvas taxonomy. */
export function isCanvasApiError(error: unknown): error is CanvasApiError {
  return error instanceof CanvasApiError
}

/**
 * Render any thrown value as the text a tool result should carry.
 *
 * @param error - the caught value.
 * @returns a model-facing sentence, never a stack trace.
 */
export function describeFailure(error: unknown): string {
  if (error instanceof CanvasApiError) return error.toolMessage
  if (error instanceof CanvasArgumentError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
