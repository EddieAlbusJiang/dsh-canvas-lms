import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { resolveConfig } from '../src/config.js'
import { CanvasService } from '../src/service.js'
import { registerCanvasTools, type CanvasToolOptions, type ToolHostContext } from '../src/tools.js'
import { startMockCanvas, type MockCanvas, type MockHandler } from './mock-canvas.js'

const DAY = 86_400_000
const HOUR = 3_600_000

// Every harness starts a real HTTP server; they are closed once, after the file.
const openMocks: MockCanvas[] = []
after(async () => {
  await Promise.all(openMocks.map((mock) => mock.close()))
})

interface Harness {
  call(name: string, args?: unknown): Promise<Record<string, unknown> & { summary: string }>
  definitions: Map<string, { name: string; parameters: Record<string, unknown> }>
}

const SETUP_URL = 'http://127.0.0.1:3080/canvas/setup'

async function harnessFor(
  handler: MockHandler,
  rawConfig: Record<string, unknown> = {},
  toolOptions: CanvasToolOptions = {},
): Promise<Harness> {
  const mock = await startMockCanvas(handler)
  openMocks.push(mock)
  const config = resolveConfig({
    baseUrl: mock.origin,
    timeZone: 'Asia/Shanghai',
    cacheTtlSeconds: 0,
    ...rawConfig,
  })
  const service = new CanvasService(config, async () => ({ token: 'test-token', source: 'record' }))
  const definitions = new Map<
    string,
    { name: string; parameters: Record<string, unknown>; execute: (args: unknown) => Promise<unknown> }
  >()
  const ctx: ToolHostContext = {
    tools: {
      register(tool: unknown) {
        const definition = tool as {
          name: string
          parameters: Record<string, unknown>
          execute: (args: unknown) => Promise<unknown>
        }
        definitions.set(definition.name, definition)
        return () => undefined
      },
    },
    get: () => undefined,
  }
  registerCanvasTools(ctx, service, {
    writeToken: async () => true,
    openSetup: async () => ({ url: SETUP_URL, opened: true }),
    ...toolOptions,
  })
  return {
    definitions,
    async call(name, args = {}) {
      const definition = definitions.get(name)
      assert.ok(definition !== undefined, `tool ${name} is registered`)
      const result = (await definition.execute(args)) as Record<string, unknown> & { summary: string }
      assert.equal(typeof result.summary, 'string')
      return result
    },
  }
}

function plannerFixture(now: number) {
  const iso = (offset: number): string => new Date(now + offset).toISOString()
  return [
    {
      context_type: 'Course',
      course_id: 101,
      context_name: '数据结构',
      plannable_type: 'assignment',
      plannable_id: 1,
      plannable_date: iso(DAY),
      html_url: '/courses/101/assignments/1',
      plannable: { id: 1, title: '作业 A', due_at: iso(DAY), points_possible: 10 },
      submissions: { submitted: false, graded: false, excused: false, late: false, missing: false },
      planner_override: null,
    },
    {
      context_type: 'Course',
      course_id: 102,
      context_name: '大学物理',
      plannable_type: 'assignment',
      plannable_id: 2,
      plannable_date: iso(2 * HOUR),
      html_url: '/courses/102/assignments/2',
      plannable: { id: 2, title: '作业 B', due_at: iso(2 * HOUR), points_possible: 5 },
      submissions: { submitted: true, graded: false, excused: false, late: false, missing: false },
      planner_override: null,
    },
    {
      context_type: 'Course',
      course_id: 103,
      context_name: '电工学',
      plannable_type: 'assignment',
      plannable_id: 3,
      plannable_date: iso(-3 * DAY),
      html_url: '/courses/103/assignments/3',
      plannable: { id: 3, title: '作业 C', due_at: iso(-3 * DAY), points_possible: 13 },
      submissions: { submitted: false, graded: false, excused: false, late: false, missing: true },
      planner_override: null,
    },
    {
      context_type: 'Course',
      course_id: 104,
      context_name: '龙舟',
      plannable_type: 'quiz',
      plannable_id: 4,
      plannable_date: iso(DAY),
      html_url: '/courses/104/quizzes/4',
      plannable: { id: 4, title: '小测 D', due_at: iso(DAY), points_possible: 100 },
      submissions: { submitted: false, graded: false, excused: false, late: false, missing: false },
      planner_override: null,
    },
    {
      context_type: 'Course',
      course_id: 105,
      context_name: '形势与政策',
      plannable_type: 'assignment',
      plannable_id: 5,
      plannable_date: iso(DAY),
      html_url: '/courses/105/assignments/5',
      plannable: { id: 5, title: '作业 E（已手动完成）', due_at: iso(DAY), points_possible: 1 },
      submissions: { submitted: false, graded: false, excused: false, late: false, missing: false },
      planner_override: { marked_complete: true, dismissed: false },
    },
    {
      context_type: 'Course',
      course_id: 106,
      context_name: '数理方法',
      plannable_type: 'announcement',
      plannable_id: 6,
      plannable_date: iso(-HOUR),
      html_url: '/courses/106/discussion_topics/6',
      plannable: { id: 6, title: '公告 F' },
      submissions: false,
      planner_override: null,
    },
  ]
}

test('the headline tool separates upcoming from overdue and drops finished work', async () => {
  const items = plannerFixture(Date.now())
  const harness = await harnessFor(() => ({ body: items }))
  const result = await harness.call('canvas_upcoming_assignments')
  const counts = result.counts as Record<string, number>
  assert.equal(counts.overdue, 1)
  assert.equal(counts.upcoming, 1)
  assert.equal(counts.completed, 2)
  assert.equal(counts.returned, 2)
  const summary = result.summary
  assert.match(summary, /作业 A/)
  assert.match(summary, /作业 C/)
  assert.doesNotMatch(summary, /作业 B/)
  assert.match(summary, /Overdue and still open \(1\)/)
  const rows = result.items as { url?: string; bucket: string }[]
  assert.ok(rows[0].url?.startsWith('http://127.0.0.1:'))
  assert.equal(rows.some((row) => row.bucket === 'overdue'), true)
})

test('include_submitted keeps finished work in the list', async () => {
  const items = plannerFixture(Date.now())
  const harness = await harnessFor(() => ({ body: items }))
  const result = await harness.call('canvas_upcoming_assignments', { include_submitted: true })
  const counts = result.counts as Record<string, number>
  assert.equal(counts.completed, 0)
  // Three open items plus the one marked complete in the planner.
  assert.equal(counts.returned, 4)
  assert.match(result.summary, /作业 B/)
  assert.match(result.summary, /作业 E/)
})

test('something due earlier today is overdue, not upcoming', async () => {
  const now = Date.now()
  const harness = await harnessFor(() => ({
    body: [
      {
        context_type: 'Course',
        course_id: 107,
        context_name: '理论力学',
        plannable_type: 'assignment',
        plannable_id: 7,
        plannable_date: new Date(now - HOUR).toISOString(),
        html_url: '/courses/107/assignments/7',
        plannable: { id: 7, title: '早课作业', due_at: new Date(now - HOUR).toISOString(), points_possible: 2 },
        submissions: { submitted: false, graded: false, excused: false, late: false, missing: false },
        planner_override: null,
      },
    ],
  }))
  const result = await harness.call('canvas_upcoming_assignments')
  const counts = result.counts as Record<string, number>
  assert.equal(counts.upcoming, 0)
  assert.equal(counts.overdue, 1)
  assert.match(result.summary, /Overdue and still open \(1\)/)
  assert.doesNotMatch(result.summary, /Upcoming \(\d\)/)
})

test('the type filter defaults to assignments and can be widened', async () => {
  const items = plannerFixture(Date.now())
  const harness = await harnessFor(() => ({ body: items }))
  const quizzes = await harness.call('canvas_upcoming_assignments', { types: ['quiz'] })
  assert.equal((quizzes.counts as Record<string, number>).returned, 1)
  assert.match(quizzes.summary, /小测 D/)
})

test('the limit truncates and says so', async () => {
  const items = plannerFixture(Date.now())
  const harness = await harnessFor(() => ({ body: items }))
  const result = await harness.call('canvas_upcoming_assignments', { include_submitted: true, limit: 1 })
  assert.equal((result.counts as Record<string, number>).returned, 1)
  assert.match(result.summary, /Showing the first 1 of 4 items/)
})

test('course ids become planner context codes', async () => {
  const items = plannerFixture(Date.now())
  let seen = ''
  const harness = await harnessFor((url) => {
    seen = url.toString()
    return { body: items }
  })
  await harness.call('canvas_upcoming_assignments', { course_ids: [101, 102] })
  assert.match(seen, /context_codes%5B%5D=course_101/)
  assert.match(seen, /context_codes%5B%5D=course_102/)
  assert.match(seen, /start_date=/)
  assert.match(seen, /end_date=/)
})

test('courses without a visible name are skipped, not rendered blank', async () => {
  const harness = await harnessFor((url) => {
    if (url.pathname === '/api/v1/courses') {
      return {
        body: [
          { id: 91001, name: '数据结构', course_code: 'DEMO101', term: { name: '2026-2027 Fall' } },
          { id: 91004, access_restricted_by_date: true },
        ],
      }
    }
    return { status: 404, body: { errors: [{ message: 'nope' }] } }
  })
  const result = await harness.call('canvas_courses')
  assert.equal((result.courses as unknown[]).length, 1)
  assert.match(result.summary, /91001 · 数据结构 · DEMO101 · 2026-2027 Fall/)
  assert.match(result.summary, /1 course without a visible name was skipped/)
})

test('course assignments are shaped with submission state', async () => {
  const now = Date.now()
  const harness = await harnessFor((url) => {
    if (url.pathname === '/api/v1/courses/91002/assignments') {
      assert.match(url.toString(), /bucket=upcoming/)
      assert.match(url.toString(), /include%5B%5D=submission/)
      return {
        body: [
          {
            id: 100001,
            name: '第20章作业',
            due_at: new Date(now + 5 * DAY).toISOString(),
            points_possible: 13,
            html_url: 'https://example.test/courses/91002/assignments/100001',
            submission: { workflow_state: 'submitted', submitted_at: new Date(now - HOUR).toISOString(), score: 12 },
          },
        ],
      }
    }
    return { status: 404, body: { errors: [{ message: 'nope' }] } }
  })
  const result = await harness.call('canvas_course_assignments', { course_id: 91002 })
  assert.equal((result.items as unknown[]).length, 1)
  assert.match(result.summary, /第20章作业/)
  assert.match(result.summary, /submitted/)
  assert.match(result.summary, /13 pts/)
})

test('assignment detail strips HTML from the description', async () => {
  const harness = await harnessFor((url) => {
    if (url.pathname === '/api/v1/courses/91002/assignments/100001') {
      return {
        body: {
          id: 100001,
          name: '第20章作业',
          description: '<p>Read chapter 3 &amp; 4</p>',
          due_at: new Date(Date.now() + DAY).toISOString(),
          points_possible: 13,
          grading_type: 'points',
          submission_types: ['online_upload'],
          published: true,
          allowed_attempts: -1,
          html_url: 'https://example.test/courses/91002/assignments/100001',
          submission: { workflow_state: 'unsubmitted' },
        },
      }
    }
    return { status: 404, body: { errors: [{ message: 'nope' }] } }
  })
  const result = await harness.call('canvas_assignment_detail', { course_id: 91002, assignment_id: 100001 })
  assert.equal(result.description, 'Read chapter 3 & 4')
  assert.match(result.summary, /Allowed attempts: unlimited/)
  assert.match(result.summary, /Description:\nRead chapter 3 & 4/)
})

test('canvas_setup opens the setup page in the browser', async () => {
  const harness = await harnessFor(() => ({ body: [] }))
  const result = await harness.call('canvas_setup', {})
  assert.equal(result.ok, true)
  assert.equal(result.pageOpened, true)
  assert.equal(result.url, SETUP_URL)
  assert.match(result.summary, /已在浏览器打开/)
})

test('canvas_setup reports the link when no browser can be launched', async () => {
  const harness = await harnessFor(() => ({ body: [] }), {}, {
    openSetup: async () => ({ url: SETUP_URL, opened: false }),
  })
  const result = await harness.call('canvas_setup', {})
  assert.equal(result.ok, true)
  assert.equal(result.pageOpened, false)
  assert.match(result.summary, /请手动打开/)
  assert.match(result.summary, /canvas\/setup/)
})

test('canvas_setup explains itself when the profile serves no Web UI', async () => {
  const harness = await harnessFor(() => ({ body: [] }), {}, { openSetup: undefined })
  const result = await harness.call('canvas_setup', {})
  assert.equal(result.ok, false)
  assert.match(result.summary, /no reachable Web UI/)
})

test('canvas_setup stores a token directly when given one', async () => {
  const harness = await harnessFor((url) => {
    if (url.pathname === '/api/v1/users/self') return { body: { id: 1001234, name: 'Sample Student' } }
    return { status: 404, body: { errors: [{ message: 'nope' }] } }
  })
  const result = await harness.call('canvas_setup', { token: 'a-very-long-token-value' })
  assert.equal(result.ok, true)
  assert.equal(result.stored, true)
  assert.match(result.summary, /Sample Student/)
})

test('canvas_setup rejects a token that is obviously not one', async () => {
  const harness = await harnessFor(() => ({ body: [] }))
  await assert.rejects(harness.call('canvas_setup', { token: 'short' }), /does not look like a Canvas access token/)
})

test('invalid arguments are rejected before any request', async () => {
  const harness = await harnessFor(() => ({ body: [] }))
  await assert.rejects(harness.call('canvas_course_assignments', {}), /course_id must be a positive integer/)
  await assert.rejects(harness.call('canvas_course_assignments', { course_id: 1, bucket: 'nonsense' }), /bucket must be one of/)
  await assert.rejects(harness.call('canvas_upcoming_assignments', { types: ['nope'] }), /types entries must be one of/)
})

function staticHost(): { ctx: ToolHostContext; definitions: Map<string, { execute: (args: unknown) => Promise<unknown> }> } {
  const definitions = new Map<string, { execute: (args: unknown) => Promise<unknown> }>()
  const ctx: ToolHostContext = {
    tools: {
      register(tool: unknown) {
        const definition = tool as { name: string; execute: (args: unknown) => Promise<unknown> }
        definitions.set(definition.name, definition)
        return () => undefined
      },
    },
    get: () => undefined,
  }
  return { ctx, definitions }
}

test('an unconfigured site reports what to set', async () => {
  const service = new CanvasService(resolveConfig({}), async () => ({ token: 't', source: 'record' }))
  const { ctx, definitions } = staticHost()
  registerCanvasTools(ctx, service, { writeToken: async () => false })
  await assert.rejects(definitions.get('canvas_courses')!.execute({}), /No Canvas site is configured[\s\S]*baseUrl/)
})

test('a missing token is reported as a configuration problem', async () => {
  const service = new CanvasService(resolveConfig({ baseUrl: 'https://canvas.example.edu' }), async () => {
    throw new Error('No Canvas access token is configured. Run the canvas_setup tool')
  })
  const { ctx, definitions } = staticHost()
  registerCanvasTools(ctx, service, { writeToken: async () => false })
  await assert.rejects(definitions.get('canvas_courses')!.execute({}), /canvas_setup/)
})
