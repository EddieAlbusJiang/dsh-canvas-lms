import assert from 'node:assert/strict'
import test from 'node:test'

import { CanvasClient, encodeQuery, parseLink } from '../src/canvas-client.js'
import { CanvasApiError } from '../src/errors.js'
import { startMockCanvas } from './mock-canvas.js'

function clientFor(origin: string, overrides: Partial<ConstructorParameters<typeof CanvasClient>[0]> = {}): CanvasClient {
  return new CanvasClient({
    baseUrl: origin,
    token: 'test-token',
    maxPages: 5,
    timeoutMs: 5_000,
    cacheTtlSeconds: 0,
    ...overrides,
  })
}

test('parseLink finds each relation and ignores unrelated ones', () => {
  const header =
    '<https://canvas/api/v1/courses?page=1&per_page=50>; rel="current",' +
    '<https://canvas/api/v1/courses?page=2&per_page=50>; rel="next",' +
    '<https://canvas/api/v1/courses?page=4&per_page=50>; rel="last"'
  assert.equal(parseLink(header, 'next'), 'https://canvas/api/v1/courses?page=2&per_page=50')
  assert.equal(parseLink(header, 'last'), 'https://canvas/api/v1/courses?page=4&per_page=50')
  assert.equal(parseLink(header, 'prev'), undefined)
  assert.equal(parseLink(null, 'next'), undefined)
  assert.equal(parseLink('', 'next'), undefined)
})

test('encodeQuery repeats array keys and encodes bracketed names', () => {
  assert.equal(encodeQuery({}), '')
  assert.equal(encodeQuery({ per_page: 100 }), '?per_page=100')
  assert.equal(
    encodeQuery({ 'include[]': ['term', 'teachers'], bucket: 'upcoming', missing: undefined }),
    '?include%5B%5D=term&include%5B%5D=teachers&bucket=upcoming',
  )
})

test('all() follows the Link header to the last page', async () => {
  const mock = await startMockCanvas((url) => {
    const page = url.searchParams.get('page') ?? '1'
    if (page === '1') {
      return {
        body: [{ id: 1 }, { id: 2 }],
        headers: { Link: `<${mock.origin}/api/v1/courses?page=2>; rel="next"` },
      }
    }
    return { body: [{ id: 3 }] }
  })
  try {
    const listing = await clientFor(mock.origin).all<{ id: number }>('/api/v1/courses', { per_page: 100 })
    assert.deepEqual(listing.items.map((item) => item.id), [1, 2, 3])
    assert.equal(listing.pages, 2)
    assert.equal(listing.truncated, false)
    assert.equal(mock.calls.length, 2)
    assert.equal(mock.calls[0].authorization, 'Bearer test-token')
  } finally {
    await mock.close()
  }
})

test('all() reports truncation when the page cap stops the walk', async () => {
  const mock = await startMockCanvas((url) => {
    const page = Number(url.searchParams.get('page') ?? '1')
    return { body: [{ id: page }], headers: { Link: `<${mock.origin}/api/v1/courses?page=${page + 1}>; rel="next"` } }
  })
  try {
    const listing = await clientFor(mock.origin, { maxPages: 2 }).all<{ id: number }>('/api/v1/courses')
    assert.equal(listing.pages, 2)
    assert.equal(listing.truncated, true)
  } finally {
    await mock.close()
  }
})

test('requests are serialised, never concurrent', async () => {
  const mock = await startMockCanvas(() => ({ body: [{ id: 1 }], delayMs: 10 }))
  try {
    const client = clientFor(mock.origin)
    await Promise.all([
      client.page('/api/v1/courses?a=1'),
      client.page('/api/v1/courses?a=2'),
      client.page('/api/v1/courses?a=3'),
    ])
    assert.equal(mock.calls.length, 3)
    assert.equal(mock.peakConcurrency(), 1)
  } finally {
    await mock.close()
  }
})

test('a 429 is retried once after the advertised delay', async () => {
  let attempt = 0
  const mock = await startMockCanvas(() => {
    attempt += 1
    if (attempt === 1) {
      return { status: 429, body: { message: 'Rate Limit Exceeded' }, headers: { 'Retry-After': '0' } }
    }
    return { body: [{ id: 7 }] }
  })
  try {
    const delays: number[] = []
    const client = clientFor(mock.origin, {
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    const page = await client.page<{ id: number }>('/api/v1/courses')
    assert.deepEqual(page.items.map((item) => item.id), [7])
    assert.equal(mock.calls.length, 2)
    assert.deepEqual(delays, [0])
  } finally {
    await mock.close()
  }
})

test('persistent throttling becomes canvas-throttled', async () => {
  const mock = await startMockCanvas(() => ({ status: 429, body: { message: 'Rate Limit Exceeded' } }))
  try {
    const client = clientFor(mock.origin, { sleep: async () => undefined })
    await assert.rejects(client.page('/api/v1/courses'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-throttled')
      return true
    })
    assert.equal(mock.calls.length, 2)
  } finally {
    await mock.close()
  }
})

test('a 401 carries the Canvas reason and the login hint', async () => {
  const mock = await startMockCanvas(() => ({
    status: 401,
    body: { errors: [{ message: 'Invalid access token.' }] },
  }))
  try {
    await assert.rejects(clientFor(mock.origin).page('/api/v1/courses'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-unauthorized')
      assert.match(error.message, /Invalid access token\./)
      assert.match(error.toolMessage, /canvas_setup/)
      return true
    })
  } finally {
    await mock.close()
  }
})

test('a 404 is classified as not-found', async () => {
  const mock = await startMockCanvas(() => ({
    status: 404,
    body: { errors: [{ message: 'The specified resource does not exist.' }] },
  }))
  try {
    await assert.rejects(clientFor(mock.origin).one('/api/v1/courses/9'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-not-found')
      assert.equal(error.status, 404)
      return true
    })
  } finally {
    await mock.close()
  }
})

test('a non-JSON body is a bad response, not a crash', async () => {
  const mock = await startMockCanvas(() => ({ raw: '<html>login</html>' }))
  try {
    await assert.rejects(clientFor(mock.origin).page('/api/v1/courses'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-bad-response')
      return true
    })
  } finally {
    await mock.close()
  }
})

test('a slow server becomes canvas-timeout', async () => {
  const mock = await startMockCanvas(() => ({ body: [{ id: 1 }], delayMs: 300 }))
  try {
    await assert.rejects(clientFor(mock.origin, { timeoutMs: 40 }).page('/api/v1/courses'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-timeout')
      return true
    })
  } finally {
    await mock.close()
  }
})

test('an unreachable site becomes canvas-network with the baseUrl hint', async () => {
  const client = new CanvasClient({
    baseUrl: 'http://127.0.0.1:1',
    token: 'test-token',
    maxPages: 1,
    timeoutMs: 2_000,
    cacheTtlSeconds: 0,
  })
  await assert.rejects(client.page('/api/v1/courses'), (error: unknown) => {
    assert.ok(error instanceof CanvasApiError)
    assert.equal(error.code, 'canvas-network')
    assert.match(error.toolMessage, /baseUrl/)
    return true
  })
})

test('all() caches its aggregate result for the configured lifetime', async () => {
  const mock = await startMockCanvas(() => ({ body: [{ id: 1 }] }))
  try {
    const client = clientFor(mock.origin, { cacheTtlSeconds: 60 })
    await client.all('/api/v1/courses')
    await client.all('/api/v1/courses')
    assert.equal(mock.calls.length, 1)
  } finally {
    await mock.close()
  }
})

test('a zero cache lifetime always re-reads', async () => {
  const mock = await startMockCanvas(() => ({ body: [{ id: 1 }] }))
  try {
    const client = clientFor(mock.origin, { cacheTtlSeconds: 0 })
    await client.all('/api/v1/courses')
    await client.all('/api/v1/courses')
    assert.equal(mock.calls.length, 2)
  } finally {
    await mock.close()
  }
})

test('one() rejects a list where an object was expected', async () => {
  const mock = await startMockCanvas(() => ({ body: [{ id: 1 }] }))
  try {
    await assert.rejects(clientFor(mock.origin).one('/api/v1/courses/1'), (error: unknown) => {
      assert.ok(error instanceof CanvasApiError)
      assert.equal(error.code, 'canvas-bad-response')
      return true
    })
  } finally {
    await mock.close()
  }
})
