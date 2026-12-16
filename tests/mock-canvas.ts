/**
 * A tiny stand-in for a Canvas site, used by the automated tests. It speaks real
 * HTTP so the production client — including `fetch`, the `Link` header,
 * `Retry-After`, and timeouts — is exercised rather than mocked out.
 */

import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface MockResponse {
  status?: number
  /** Serialised as JSON unless `raw` is given. */
  body?: unknown
  raw?: string
  headers?: Record<string, string>
  /** Delay before answering, so concurrency and timeouts can be observed. */
  delayMs?: number
}

export type MockHandler = (url: URL, headers: http.IncomingHttpHeaders) => MockResponse | Promise<MockResponse>

export interface RecordedCall {
  url: string
  authorization: string | undefined
}

export interface MockCanvas {
  origin: string
  calls: RecordedCall[]
  /** Highest number of requests that were in flight at the same time. */
  peakConcurrency(): number
  close(): Promise<void>
}

/**
 * Start a Canvas-shaped mock server.
 *
 * @param handler - decides the response for each request.
 * @returns the origin, the recorded calls, and a closer.
 */
export async function startMockCanvas(handler: MockHandler): Promise<MockCanvas> {
  const calls: RecordedCall[] = []
  let active = 0
  let peak = 0

  const server = http.createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`)
      calls.push({ url: url.toString(), authorization: request.headers.authorization })
      active += 1
      peak = Math.max(peak, active)
      try {
        const result = await handler(url, request.headers)
        if (result.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, result.delayMs))
        }
        const payload = result.raw ?? JSON.stringify(result.body ?? {})
        response.writeHead(result.status ?? 200, {
          'Content-Type': 'application/json; charset=utf-8',
          ...result.headers,
        })
        response.end(payload)
      } catch (error) {
        response.writeHead(500, { 'Content-Type': 'text/plain' })
        response.end(`mock failure: ${String(error)}`)
      } finally {
        active -= 1
      }
    })()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo

  return {
    origin: `http://127.0.0.1:${address.port}`,
    calls,
    peakConcurrency: () => peak,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}