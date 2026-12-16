/**
 * Typed wrappers over the handful of Canvas endpoints this plugin uses. The
 * interfaces describe only the fields the plugin reads; Canvas returns far more,
 * and an unknown extra field must never break a call.
 */

import type { CanvasClient } from './canvas-client.js'

export interface CanvasUser {
  id?: number
  name?: string
  short_name?: string
  login_id?: string
  time_zone?: string
}

export interface CanvasTerm {
  id?: number
  name?: string
  start_at?: string | null
  end_at?: string | null
}

export interface CanvasCourse {
  id?: number
  name?: string
  course_code?: string
  original_name?: string
  workflow_state?: string
  start_at?: string | null
  end_at?: string | null
  time_zone?: string
  access_restricted_by_date?: boolean
  term?: CanvasTerm
  teachers?: { display_name?: string; name?: string }[]
  enrollments?: { type?: string; enrollment_state?: string; role?: string }[]
}

export interface CanvasSubmission {
  id?: number
  workflow_state?: string
  submitted_at?: string | null
  score?: number | null
  grade?: string | null
  entered_grade?: string | null
  late?: boolean
  missing?: boolean
  excused?: boolean | null
  attempt?: number | null
  graded_at?: string | null
  posted_at?: string | null
  submission_type?: string | null
  body?: string | null
  url?: string | null
}

export interface CanvasAssignment {
  id?: number
  name?: string
  description?: string | null
  due_at?: string | null
  unlock_at?: string | null
  lock_at?: string | null
  points_possible?: number | null
  grading_type?: string
  submission_types?: string[]
  allowed_extensions?: string[]
  allowed_attempts?: number
  html_url?: string
  course_id?: number
  published?: boolean
  workflow_state?: string
  locked_for_user?: boolean
  lock_explanation?: string | null
  omit_from_final_grade?: boolean
  is_quiz_assignment?: boolean
  quiz_id?: number
  assignment_group_id?: number
  has_submitted_submissions?: boolean
  graded_submissions_exist?: boolean
  bucket?: string
  submission?: CanvasSubmission | null
  all_dates?: { title?: string; due_at?: string | null; base?: boolean }[]
}

/** The submission summary the planner attaches to a submittable item. */
export interface CanvasPlannerSubmission {
  submitted?: boolean
  graded?: boolean
  excused?: boolean
  late?: boolean
  missing?: boolean
  needs_grading?: boolean
  has_feedback?: boolean
  redo_request?: boolean
  posted_at?: string | null
}

export interface CanvasPlannerItem {
  plannable_type?: string
  plannable_id?: number
  course_id?: number
  context_type?: string
  context_name?: string
  html_url?: string
  plannable_date?: string
  new_activity?: boolean
  plannable?: {
    id?: number
    title?: string
    name?: string
    due_at?: string | null
    points_possible?: number | null
    assignment_id?: number
    created_at?: string
    updated_at?: string
  }
  submissions?: false | CanvasPlannerSubmission
  planner_override?: { marked_complete?: boolean; dismissed?: boolean } | null
}

/**
 * Read the authenticated account.
 *
 * @param client - bound client.
 * @param signal - caller cancellation.
 * @returns the user object.
 */
export function getSelf(client: CanvasClient, signal?: AbortSignal): Promise<CanvasUser> {
  return client.one<CanvasUser>('/api/v1/users/self', {}, signal)
}

/**
 * List the courses the account can see.
 *
 * @param client - bound client.
 * @param signal - caller cancellation.
 * @returns every course page read, plus truncation state.
 */
export function listCourses(client: CanvasClient, signal?: AbortSignal) {
  return client.all<CanvasCourse>('/api/v1/courses', { per_page: 100, 'include[]': ['term'] }, signal)
}

export interface PlannerQuery {
  /** Inclusive start date, `YYYY-MM-DD`. */
  startDate: string
  /** Inclusive end date, `YYYY-MM-DD`. */
  endDate: string
  /** Optional `course_<id>` context codes. */
  contextCodes?: readonly string[]
}

/**
 * Read the cross-course planner feed.
 *
 * @param client - bound client.
 * @param query - date window and optional course restriction.
 * @param signal - caller cancellation.
 * @returns planner items and truncation state.
 */
export function listPlannerItems(client: CanvasClient, query: PlannerQuery, signal?: AbortSignal) {
  return client.all<CanvasPlannerItem>(
    '/api/v1/planner/items',
    {
      start_date: query.startDate,
      end_date: query.endDate,
      'context_codes[]': query.contextCodes,
      per_page: 100,
    },
    signal,
  )
}

/** Which slice of a course's assignments to list. */
export type AssignmentBucket = 'past' | 'overdue' | 'undated' | 'ungraded' | 'unsubmitted' | 'upcoming' | 'future'

export interface AssignmentListQuery {
  courseId: number
  bucket: AssignmentBucket
  includeSubmission: boolean
}

/**
 * List one course's assignments in a bucket.
 *
 * @param client - bound client.
 * @param query - course, bucket, and whether to attach the caller's submission.
 * @param signal - caller cancellation.
 * @returns assignments and truncation state.
 */
export function listAssignments(client: CanvasClient, query: AssignmentListQuery, signal?: AbortSignal) {
  return client.all<CanvasAssignment>(
    `/api/v1/courses/${encodeURIComponent(String(query.courseId))}/assignments`,
    {
      bucket: query.bucket,
      'include[]': query.includeSubmission ? ['submission'] : undefined,
      per_page: 100,
    },
    signal,
  )
}

/**
 * Read one assignment, with the caller's submission and every date override.
 *
 * @param client - bound client.
 * @param courseId - the course.
 * @param assignmentId - the assignment.
 * @param signal - caller cancellation.
 * @returns the assignment.
 */
export function getAssignment(
  client: CanvasClient,
  courseId: number,
  assignmentId: number,
  signal?: AbortSignal,
): Promise<CanvasAssignment> {
  return client.one<CanvasAssignment>(
    `/api/v1/courses/${encodeURIComponent(String(courseId))}/assignments/${encodeURIComponent(String(assignmentId))}`,
    { 'include[]': ['submission', 'all_dates'] },
    signal,
  )
}
