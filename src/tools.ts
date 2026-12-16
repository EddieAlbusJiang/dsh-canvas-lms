/**
 * The agent-facing surface: five tools plus the shared shaping that turns Canvas
 * payloads into a short, bounded result. Every tool returns
 * `{ summary, ...data }`, where `summary` is the text the model reads and the
 * remaining fields carry the same facts in structured form.
 */

import {
  getAssignment,
  getSelf,
  listAssignments,
  listCourses,
  listPlannerItems,
  type AssignmentBucket,
  type CanvasAssignment,
  type CanvasPlannerItem,
  type CanvasSubmission,
} from './canvas-api.js'
import type { ResolvedCanvasConfig } from './config.js'
import { CanvasArgumentError, describeFailure } from './errors.js'
import {
  absoluteUrl,
  dueSummary,
  finiteNumber,
  firstText,
  formatLocal,
  formatLocalDate,
  parseTimestamp,
  stripHtml,
} from './format.js'
import type { CanvasService } from './service.js'

/** Structural stand-in for the part of the Cordis context the tools need. */
export interface ToolHostContext {
  tools: { register(tool: unknown): () => void }
  get(name: string): unknown
}

const PLANNER_TYPES = ['assignment', 'quiz', 'discussion_topic', 'sub_assignment'] as const
const BUCKETS: readonly AssignmentBucket[] = [
  'past',
  'overdue',
  'undated',
  'ungraded',
  'unsubmitted',
  'upcoming',
  'future',
]
const DESCRIPTION_MAX_CHARS = 2_000

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    summary: { type: 'string', description: 'Human-readable result text.' },
  },
  required: ['summary'],
} as const

function renderSummary(value: unknown): { type: 'text'; text: string }[] {
  const summary = (value as { summary?: unknown } | null)?.summary
  return [{ type: 'text', text: typeof summary === 'string' ? summary : '' }]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalInteger(args: unknown, name: string, fallback: number, min: number, max: number): number {
  if (!isRecord(args) || args[name] === undefined) return fallback
  const value = finiteNumber(args[name])
  if (value === undefined || !Number.isInteger(value)) {
    throw new CanvasArgumentError(`${name} must be an integer between ${min} and ${max}.`)
  }
  return Math.min(max, Math.max(min, value))
}

function optionalBoolean(args: unknown, name: string, fallback: boolean): boolean {
  if (!isRecord(args) || args[name] === undefined) return fallback
  const raw = args[name]
  if (typeof raw !== 'boolean') throw new CanvasArgumentError(`${name} must be true or false.`)
  return raw
}

function requiredInteger(args: unknown, name: string): number {
  const value = isRecord(args) ? finiteNumber(args[name]) : undefined
  if (value === undefined || !Number.isInteger(value) || value <= 0) {
    throw new CanvasArgumentError(`${name} must be a positive integer id.`)
  }
  return value
}

function optionalIntegerList(args: unknown, name: string): number[] | undefined {
  if (!isRecord(args) || args[name] === undefined) return undefined
  const raw = args[name]
  if (!Array.isArray(raw)) throw new CanvasArgumentError(`${name} must be an array of course ids.`)
  const ids: number[] = []
  for (const entry of raw) {
    const value = finiteNumber(entry)
    if (value === undefined || !Number.isInteger(value) || value <= 0) {
      throw new CanvasArgumentError(`${name} must contain positive integer course ids.`)
    }
    ids.push(value)
  }
  return ids.length === 0 ? undefined : ids
}

function optionalTypeList(args: unknown): readonly string[] {
  if (!isRecord(args) || args.types === undefined) return ['assignment']
  const raw = args.types
  if (!Array.isArray(raw)) throw new CanvasArgumentError('types must be an array of planner item types.')
  const allowed = new Set<string>(PLANNER_TYPES)
  const types: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !allowed.has(entry)) {
      throw new CanvasArgumentError(`types entries must be one of ${PLANNER_TYPES.join(', ')}.`)
    }
    types.push(entry)
  }
  return types.length === 0 ? ['assignment'] : types
}

function optionalBucket(args: unknown): AssignmentBucket {
  if (!isRecord(args) || args.bucket === undefined) return 'upcoming'
  const raw = args.bucket
  if (typeof raw !== 'string' || !BUCKETS.includes(raw as AssignmentBucket)) {
    throw new CanvasArgumentError(`bucket must be one of ${BUCKETS.join(', ')}.`)
  }
  return raw as AssignmentBucket
}

/** Whether the caller is done with a planner item, by any signal Canvas gives. */
function plannerItemComplete(item: CanvasPlannerItem): boolean {
  if (item.planner_override?.marked_complete === true) return true
  const submissions = item.submissions
  if (submissions === false || submissions === undefined) return false
  return submissions.submitted === true || submissions.graded === true || submissions.excused === true
}

/** A short status word for a planner item. */
function plannerStatus(item: CanvasPlannerItem): string {
  const submissions = item.submissions
  if (submissions === false || submissions === undefined) return 'no submission status'
  if (submissions.excused === true) return 'excused'
  if (submissions.graded === true) return 'graded'
  if (submissions.submitted === true) return submissions.late === true ? 'submitted late' : 'submitted'
  if (submissions.missing === true) return 'missing'
  return 'not submitted'
}

/** A short status word for a submission object. */
function submissionStatus(submission: CanvasSubmission | null | undefined): string {
  if (submission === null || submission === undefined) return 'no submission status'
  if (submission.excused === true) return 'excused'
  const state = submission.workflow_state
  if (state === 'graded') return 'graded'
  const submittedAt = firstText(submission.submitted_at)
  if (state === 'submitted' || submittedAt !== undefined) {
    return submission.late === true ? 'submitted late' : 'submitted'
  }
  if (submission.missing === true) return 'missing'
  return state === undefined || state === 'unsubmitted' ? 'not submitted' : `not submitted (${state})`
}

function pointsLabel(points: number | null | undefined): string {
  const value = finiteNumber(points)
  if (value === undefined) return ''
  return value === 0 ? '0 pts' : `${value} pts`
}

function joinMeta(parts: (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part !== '').join(' · ')
}

function pluralize(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

interface UpcomingRow {
  courseId: number | undefined
  course: string
  assignmentId: number | undefined
  name: string
  type: string
  dueAt: string | undefined
  dueLocal: string | undefined
  dueInDays: number | undefined
  status: string
  points: number | undefined
  url: string | undefined
  /** Where the row belongs in the answer: still ahead, missed and open, or past and done. */
  bucket: 'upcoming' | 'overdue' | 'done'
}

function duePhrase(row: UpcomingRow): string {
  if (row.dueInDays === undefined) return ''
  if (row.dueInDays === 0) return row.bucket === 'upcoming' ? 'today' : 'earlier today'
  if (row.dueInDays === 1) return 'tomorrow'
  if (row.dueInDays === -1) return '1 day ago'
  return row.dueInDays > 0 ? `in ${row.dueInDays} days` : `${-row.dueInDays} days ago`
}

function toUpcomingRow(item: CanvasPlannerItem, config: ResolvedCanvasConfig, nowMs: number): UpcomingRow | undefined {
  const plannable = item.plannable ?? {}
  const name = firstText(plannable.title, plannable.name)
  if (name === undefined) return undefined
  const due = dueSummary(firstText(plannable.due_at, item.plannable_date), nowMs, config.timeZone)
  // "Past" is decided on the instant, not the calendar day: something due at
  // 10:00 today is already overdue at 15:00 today even though the day matches.
  const dueMs = due === undefined ? undefined : parseTimestamp(due.iso)
  const past = dueMs !== undefined && dueMs < nowMs
  const complete = plannerItemComplete(item)
  return {
    courseId: finiteNumber(item.course_id),
    course: firstText(item.context_name) ?? `course ${item.course_id ?? '?'}`,
    assignmentId: finiteNumber(plannable.id),
    name,
    type: firstText(item.plannable_type) ?? 'unknown',
    dueAt: due?.iso,
    dueLocal: due?.local,
    dueInDays: due?.dayDelta,
    status: plannerStatus(item),
    points: finiteNumber(plannable.points_possible),
    url: absoluteUrl(config.baseUrl, item.html_url),
    bucket: past ? (complete ? 'done' : 'overdue') : 'upcoming',
  }
}

function rowLines(row: UpcomingRow, index: number): string[] {
  const due = row.dueLocal === undefined ? 'no due date' : `due ${row.dueLocal}`
  const lines = [`${index}. ${row.course} · ${row.name}`]
  lines.push(`   ${joinMeta([due, duePhrase(row), row.status, pointsLabel(row.points)])}`)
  if (row.url !== undefined) lines.push(`   ${row.url}`)
  return lines
}

function describePlannerWindow(
  config: ResolvedCanvasConfig,
  days: number,
  overdueDays: number,
): { start: string; end: string } {
  const nowMs = Date.now()
  return {
    start: formatLocalDate(nowMs - overdueDays * 86_400_000, config.timeZone),
    end: formatLocalDate(nowMs + days * 86_400_000, config.timeZone),
  }
}

interface AssignmentRow {
  id: number | undefined
  name: string
  dueAt: string | undefined
  dueLocal: string | undefined
  relative: string
  status: string
  points: number | undefined
  url: string | undefined
}

function assignmentRow(
  assignment: CanvasAssignment,
  config: ResolvedCanvasConfig,
  nowMs: number,
): AssignmentRow | undefined {
  const name = firstText(assignment.name)
  if (name === undefined) return undefined
  const due = dueSummary(assignment.due_at, nowMs, config.timeZone)
  return {
    id: finiteNumber(assignment.id),
    name,
    dueAt: due?.iso,
    dueLocal: due?.local,
    relative: due?.phrase ?? '',
    status: submissionStatus(assignment.submission),
    points: finiteNumber(assignment.points_possible),
    url: absoluteUrl(config.baseUrl, assignment.html_url),
  }
}

function assignmentLines(row: AssignmentRow, index: number): string[] {
  const due = row.dueLocal === undefined ? 'no due date' : `due ${row.dueLocal}`
  const lines = [`${index}. ${row.name}`]
  lines.push(`   ${joinMeta([due, row.relative, row.status, pointsLabel(row.points)])}`)
  if (row.url !== undefined) lines.push(`   ${row.url}`)
  return lines
}

/** Host operations the setup tool needs; optional so tests can omit them. */
export interface CanvasToolOptions {
  /** Stores a token; resolves false when this profile has no credential store. */
  writeToken?: (token: string) => Promise<boolean>
  /**
   * Opens the setup page in the user's browser.
   *
   * @returns the page URL and whether a browser was actually launched, or
   *   `undefined` when this profile serves no Web UI.
   */
  openSetup?: () => Promise<{ url: string; opened: boolean } | undefined>
}

/**
 * Register every Canvas tool on the context.
 *
 * @param ctx - the plugin context; registrations are owned by it.
 * @param service - the Canvas service bound to this configuration.
 * @param options - Host operations the setup tool delegates to.
 */
export function registerCanvasTools(
  ctx: ToolHostContext,
  service: CanvasService,
  options: CanvasToolOptions = {},
): void {
  const config = service.config
  const timeoutMs = config.requestTimeoutMs * 2 + 5_000

  ctx.tools.register({
    name: 'canvas_upcoming_assignments',
    host: 'independent',
    description:
      'List upcoming and recently missed Canvas assignments across every course the account is enrolled in. ' +
      'Answers questions such as "what is due this week", "what did I miss", or "what should I work on". ' +
      'Each assignment comes with its course, due time, submission state, points and Canvas URL.',
    parameters: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          description: `How many days ahead to look. Default ${config.windowDays}.`,
        },
        overdue_days: {
          type: 'integer',
          minimum: 0,
          maximum: 60,
          description: `How many days back to look for work that is still open. Default ${config.overdueDays}.`,
        },
        include_submitted: {
          type: 'boolean',
          description:
            'Include items already submitted, graded, excused, or marked complete in the planner. Default false.',
        },
        course_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Restrict to these course ids; omit for every course.',
        },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...PLANNER_TYPES] },
          description: 'Planner item types to include. Default ["assignment"].',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum items to return. Default 40.',
        },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', kind: 'fetch', title: 'Canvas assignments' }),
    async execute(args: unknown) {
      const days = optionalInteger(args, 'days', config.windowDays, 1, 120)
      const overdueDays = optionalInteger(args, 'overdue_days', config.overdueDays, 0, 60)
      const includeSubmitted = optionalBoolean(args, 'include_submitted', false)
      const courseIds = optionalIntegerList(args, 'course_ids')
      const types = optionalTypeList(args)
      const limit = optionalInteger(args, 'limit', 40, 1, 200)

      try {
        const client = await service.client()
        const window = describePlannerWindow(config, days, overdueDays)
        const listing = await listPlannerItems(client, {
          startDate: window.start,
          endDate: window.end,
          contextCodes: courseIds?.map((id) => `course_${id}`),
        })
        const nowMs = Date.now()
        const wanted = new Set(types)
        let undated = 0
        let completed = 0
        const rows: UpcomingRow[] = []
        for (const item of listing.items) {
          const type = firstText(item.plannable_type)
          if (type === undefined || !wanted.has(type)) continue
          if (!includeSubmitted && plannerItemComplete(item)) {
            completed += 1
            continue
          }
          const row = toUpcomingRow(item, config, nowMs)
          if (row === undefined) continue
          if (row.dueAt === undefined) {
            undated += 1
            continue
          }
          rows.push(row)
        }
        rows.sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''))
        const upcoming = rows.filter((row) => row.bucket === 'upcoming')
        const overdue = rows.filter((row) => row.bucket === 'overdue')
        const done = rows.filter((row) => row.bucket === 'done')
        const selected = [...upcoming, ...overdue, ...done]
        const limited = selected.slice(0, limit)
        const omitted = selected.length - limited.length

        const lines: string[] = [
          `Canvas assignments · ${formatLocal(nowMs, config.timeZone)} (${config.timeZone}) · window ${window.start} to ${window.end}`,
        ]
        if (limited.length === 0) {
          lines.push('', 'Nothing matches: no open assignments in this window and type set.')
        } else {
          const shownUpcoming = limited.filter((row) => row.bucket === 'upcoming')
          const shownOverdue = limited.filter((row) => row.bucket === 'overdue')
          const shownDone = limited.filter((row) => row.bucket === 'done')
          if (shownUpcoming.length > 0) {
            lines.push('', `Upcoming (${shownUpcoming.length}):`)
            shownUpcoming.forEach((row, index) => lines.push(...rowLines(row, index + 1)))
          }
          if (shownOverdue.length > 0) {
            lines.push('', `Overdue and still open (${shownOverdue.length}):`)
            shownOverdue.forEach((row, index) => lines.push(...rowLines(row, index + 1)))
          }
          if (shownDone.length > 0) {
            lines.push('', `Past due and already done (${shownDone.length}):`)
            shownDone.forEach((row, index) => lines.push(...rowLines(row, index + 1)))
          }
        }
        const notes: string[] = []
        if (omitted > 0) notes.push(`Showing the first ${limit} of ${pluralize(selected.length, 'item')}.`)
        if (undated > 0) notes.push(`Skipped ${pluralize(undated, 'item')} without a due date.`)
        if (completed > 0) {
          notes.push(`Left out ${pluralize(completed, 'item')} already submitted, graded, or marked complete.`)
        }
        if (listing.truncated) {
          notes.push(`Canvas had more pages than the ${config.maxPages}-page cap, so this list may be partial.`)
        }
        if (notes.length > 0) lines.push('', notes.join(' '))

        return {
          summary: lines.join('\n'),
          timeZone: config.timeZone,
          window: { start: window.start, end: window.end },
          counts: {
            upcoming: upcoming.length,
            overdue: overdue.length,
            done: done.length,
            returned: limited.length,
            omitted,
            undated,
            completed,
          },
          items: limited,
        }
      } catch (error) {
        throw new Error(describeFailure(error))
      }
    },
  })

  ctx.tools.register({
    name: 'canvas_courses',
    host: 'independent',
    description:
      'List the Canvas courses this account can see, with course id, nickname, course code and term. ' +
      'Use it to turn a course name into the course id the other Canvas tools take.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', kind: 'fetch', title: 'Canvas courses' }),
    async execute() {
      try {
        const client = await service.client()
        const listing = await listCourses(client)
        const rows: { id: number; name: string; code: string | undefined; term: string | undefined }[] = []
        let skipped = 0
        for (const course of listing.items) {
          const id = finiteNumber(course.id)
          const name = firstText(course.name, course.original_name)
          if (id === undefined || name === undefined) {
            skipped += 1
            continue
          }
          rows.push({ id, name, code: firstText(course.course_code), term: firstText(course.term?.name) })
        }
        rows.sort((a, b) => a.name.localeCompare(b.name))
        const lines = [`Canvas courses (${rows.length}):`]
        for (const row of rows) {
          const extra = joinMeta([row.code, row.term])
          lines.push(`- ${row.id} · ${row.name}${extra === '' ? '' : ` · ${extra}`}`)
        }
        if (rows.length === 0) lines.push('', 'No named courses are visible to this account.')
        const notes: string[] = []
        if (skipped > 0) notes.push(`${pluralize(skipped, 'course')} without a visible name was skipped.`)
        if (listing.truncated) notes.push(`Canvas had more pages than the ${config.maxPages}-page cap.`)
        if (notes.length > 0) lines.push('', notes.join(' '))
        return { summary: lines.join('\n'), courses: rows }
      } catch (error) {
        throw new Error(describeFailure(error))
      }
    },
  })

  ctx.tools.register({
    name: 'canvas_course_assignments',
    host: 'independent',
    description:
      "List one Canvas course's assignments in a date bucket (upcoming, overdue, unsubmitted, past, undated, and so on), " +
      "optionally with the caller's own submission state. Use it after canvas_courses when a question is about a single " +
      'course rather than everything at once.',
    parameters: {
      type: 'object',
      properties: {
        course_id: { type: 'integer', description: 'Canvas course id from canvas_courses.' },
        bucket: {
          type: 'string',
          enum: [...BUCKETS],
          description: 'Which slice of the course assignments to read. Default "upcoming".',
        },
        include_submission: {
          type: 'boolean',
          description:
            "Attach the caller's submission (state, score, grade). Default true. Canvas can report a stale state here; " +
            'confirm a specific assignment with canvas_assignment_detail.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum items to return. Default 50.' },
      },
      required: ['course_id'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', kind: 'fetch', title: 'Canvas course assignments' }),
    async execute(args: unknown) {
      const courseId = requiredInteger(args, 'course_id')
      const bucket = optionalBucket(args)
      const includeSubmission = optionalBoolean(args, 'include_submission', true)
      const limit = optionalInteger(args, 'limit', 50, 1, 200)
      try {
        const client = await service.client()
        const listing = await listAssignments(client, { courseId, bucket, includeSubmission })
        const nowMs = Date.now()
        const rows = listing.items
          .map((assignment) => assignmentRow(assignment, config, nowMs))
          .filter((row): row is AssignmentRow => row !== undefined)
        rows.sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''))
        const limited = rows.slice(0, limit)
        const lines = [`Course ${courseId} · ${bucket} · ${pluralize(limited.length, 'assignment')}`]
        for (const [index, row] of limited.entries()) lines.push(...assignmentLines(row, index + 1))
        if (limited.length === 0) lines.push('', 'No assignments in this bucket.')
        const notes: string[] = []
        const omitted = rows.length - limited.length
        if (omitted > 0) notes.push(`${pluralize(omitted, 'assignment')} omitted by the limit of ${limit}.`)
        if (listing.truncated) notes.push(`Canvas had more pages than the ${config.maxPages}-page cap.`)
        if (notes.length > 0) lines.push('', notes.join(' '))
        return { summary: lines.join('\n'), courseId, bucket, items: limited }
      } catch (error) {
        throw new Error(describeFailure(error))
      }
    },
  })

  ctx.tools.register({
    name: 'canvas_assignment_detail',
    host: 'independent',
    description:
      'Read one Canvas assignment in full: description text, due and lock times, points, submission types, and the ' +
      "caller's own submission, score and grade. Use it when the user asks what an assignment actually requires.",
    parameters: {
      type: 'object',
      properties: {
        course_id: { type: 'integer', description: 'Canvas course id.' },
        assignment_id: { type: 'integer', description: 'Canvas assignment id.' },
      },
      required: ['course_id', 'assignment_id'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: () => ({ card: 'generic', kind: 'fetch', title: 'Canvas assignment detail' }),
    async execute(args: unknown) {
      const courseId = requiredInteger(args, 'course_id')
      const assignmentId = requiredInteger(args, 'assignment_id')
      try {
        const client = await service.client()
        const assignment = await getAssignment(client, courseId, assignmentId)
        const nowMs = Date.now()
        const due = dueSummary(assignment.due_at, nowMs, config.timeZone)
        const name = firstText(assignment.name) ?? `assignment ${assignmentId}`
        const lines = [`${name} · course ${courseId} · assignment ${assignmentId}`]
        lines.push(
          joinMeta([
            due === undefined ? 'no due date' : `due ${due.local} (${due.phrase})`,
            pointsLabel(assignment.points_possible),
            assignment.grading_type,
            assignment.submission_types?.join(', '),
          ]),
        )
        const lock = dueSummary(assignment.lock_at, nowMs, config.timeZone)
        if (lock !== undefined) lines.push(`Locks ${lock.local}.`)
        const unlock = dueSummary(assignment.unlock_at, nowMs, config.timeZone)
        if (unlock !== undefined) lines.push(`Unlocks ${unlock.local}.`)
        lines.push(
          `Status: ${assignment.published === false ? 'unpublished' : 'published'} · submission ${submissionStatus(assignment.submission)}`,
        )
        const submission = assignment.submission
        if (submission !== null && submission !== undefined) {
          const scored = finiteNumber(submission.score)
          const submittedMs = firstText(submission.submitted_at)
          lines.push(
            joinMeta([
              scored === undefined ? undefined : `score ${scored}`,
              firstText(submission.grade) === undefined ? undefined : `grade ${submission.grade}`,
              finiteNumber(submission.attempt) === undefined ? undefined : `attempt ${submission.attempt}`,
              submittedMs === undefined
                ? undefined
                : `submitted ${formatLocal(Date.parse(submittedMs), config.timeZone)}`,
            ]),
          )
        }
        if (assignment.allowed_attempts !== undefined) {
          lines.push(`Allowed attempts: ${assignment.allowed_attempts < 0 ? 'unlimited' : assignment.allowed_attempts}`)
        }
        if (assignment.locked_for_user === true) {
          lines.push(`Locked for this account: ${firstText(assignment.lock_explanation) ?? 'yes'}`)
        }
        const url = absoluteUrl(config.baseUrl, assignment.html_url)
        if (url !== undefined) lines.push(url)
        const description = stripHtml(assignment.description, DESCRIPTION_MAX_CHARS)
        lines.push('', 'Description:', description === '' ? '(empty)' : description)
        return {
          summary: lines.join('\n'),
          courseId,
          assignmentId,
          name,
          dueAt: due?.iso,
          points: finiteNumber(assignment.points_possible),
          submissionTypes: assignment.submission_types ?? [],
          status: submissionStatus(assignment.submission),
          url,
          description,
        }
      } catch (error) {
        throw new Error(describeFailure(error))
      }
    },
  })

  ctx.tools.register({
    name: 'canvas_setup',
    host: 'independent',
    description:
      "Open the Canvas setup page in this machine's browser so the user can enter the Canvas site address and a personal " +
      'access token; the page verifies both against Canvas and saves them. Call it when Canvas tools report that no site or ' +
      'token is configured, when authentication fails, or when the user wants to change either. Pass token only when a ' +
      'browser is unavailable: that stores the token directly and verifies it without the page.',
    parameters: {
      type: 'object',
      properties: {
        token: {
          type: 'string',
          description:
            'Personal access token to store directly, without opening the page. Omit to open the setup page instead.',
        },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderSummary(value) },
    timeoutMs,
    isConcurrencySafe: () => false,
    presentCall: () => ({ card: 'generic', kind: 'other', title: 'Canvas setup' }),
    async execute(args: unknown) {
      const token = isRecord(args) && typeof args.token === 'string' ? args.token.trim() : ''
      try {
        if (token === '') {
          const opened = await options.openSetup?.()
          if (opened === undefined) {
            return {
              summary:
                'This profile has no reachable Web UI, so the setup page cannot be opened. Pass a personal access token to ' +
                `canvas_setup instead, or set the environment variable named by tokenEnv (${config.tokenEnv}).`,
              ok: false,
              pageOpened: false,
            }
          }
          return {
            summary: opened.opened
              ? `已在浏览器打开 Canvas 配置页。填入站点地址与访问令牌后点「保存并验证」：\n${opened.url}`
              : `无法自动启动浏览器，请手动打开下面的地址：\n${opened.url}`,
            ok: true,
            pageOpened: opened.opened,
            url: opened.url,
          }
        }

        if (token.length < 8) {
          throw new CanvasArgumentError('That does not look like a Canvas access token; tokens are long opaque strings.')
        }
        const site = service.requireBaseUrl()
        const stored = (await options.writeToken?.(token)) ?? false
        if (!stored) {
          return {
            summary:
              'This profile has no credential store, so the token cannot be saved. Open the setup page instead, or set the ' +
              `environment variable named by tokenEnv (${config.tokenEnv}) before starting DSH.`,
            ok: false,
            stored: false,
          }
        }
        const client = await service.client()
        const self = await getSelf(client)
        const identity = firstText(self.name, self.short_name) ?? `user ${self.id ?? '?'}`
        const resolved = await service.resolveToken()
        return {
          summary: `Canvas token saved and verified: ${identity}.\nSite: ${site}\nToken source: ${resolved.source}.`,
          ok: true,
          stored: true,
          identity,
          site,
          tokenSource: resolved.source,
        }
      } catch (error) {
        throw new Error(describeFailure(error))
      }
    },
  })
}
