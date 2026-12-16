# Canvas API research

Findings that constrain the design. Everything below comes from the official
developer documentation at <https://developerdocs.instructure.com/services/canvas>
(pages are also readable as `.md` by appending `.md` to the URL).

## 1. Authentication

Canvas accepts a bearer token on every request:

```
Authorization: Bearer <token>
```

Two ways to obtain one:

- **Personal access token** — a user creates it in Canvas under
  *Account* > *Settings* > *Approved Integrations*. No administrator action is
  needed, which makes it the only practical option for a personal agent plugin.
- **OAuth2** — requires a developer key issued by a Canvas administrator for the
  specific account, plus a redirect URL and token refresh handling. Not usable
  by an ordinary student without institutional cooperation.

**Decision input:** the plugin is designed around a personal access token, with
OAuth2 explicitly out of scope for v1.

Throttling is per token: "For applications that go through the OAuth flow and
obtain an access token for each user, each access token has its own quota".

## 2. Endpoints that matter

### `GET /api/v1/planner/items` — the cross-course feed

This is the "what is coming up" endpoint and the single best source for the
requested feature: one call returns assignments, quizzes, discussions, calendar
events and planner notes across every course the user is enrolled in.

| Parameter | Notes |
| --- | --- |
| `start_date`, `end_date` | `yyyy-mm-dd` or ISO 8601. Window over the item date. |
| `context_codes[]` | `course_42`, `group_123`. Omitted = all contexts of the user. |
| `observed_user_id` | Only for observer enrolments. |
| `filter` | `new_activity`, `incomplete_items`, `complete_items`. |

Response items carry `plannable_type`
(`assignment`, `discussion_topic`, `quiz`, `wiki_page`, `calendar_event`,
`planner_note`, `sub_assignment`, `assessment_request`), `plannable`,
`plannable_id`, `course_id`, `html_url`, an optional `planner_override`
(`marked_complete`, `dismissed`) and — for things that can be submitted — a
`submissions` status object:

```json
{ "excused": false, "graded": false, "late": false, "missing": true,
  "needs_grading": false, "with_feedback": false }
```

`submissions` is `false` when the item has no associated assignment. The first
page of results also returns `X-Total-Items`.

**Why this is the primary source:** one request covers every course, already
filtered by enrolment visibility and assignment overrides, and already carries
submission state. Per-course assignment listing would need N requests and would
not carry submission state without `include[]=submission`.

### `GET /api/v1/courses` — the course list

| Parameter | Notes |
| --- | --- |
| `enrollment_type` | `teacher`, `student`, `ta`, `observer`, `designer`. |
| `enrollment_state` | `active`, `invited_or_pending`, `completed`. |
| `state[]` | `unpublished`, `available`, `completed`, `deleted`. |
| `include[]` | `term`, `teachers`, `total_scores`, `sections`, `favorites`, `concluded`, … |
| `exclude_blueprint_courses` | Boolean. |

Default state is `available` for students/observers. Course names may be the
user's nickname (`name`) with the real title in `original_name`.

### `GET /api/v1/courses/:course_id/assignments` — the per-course list

| Parameter | Notes |
| --- | --- |
| `bucket` | `past`, `overdue`, `undated`, `ungraded`, `unsubmitted`, `upcoming`, `future`. |
| `order_by` / `sort` | `position`, `name`, `due_at`, `created_at`, `updated_at`. |
| `include[]` | `submission`, `all_dates`, `overrides`, `assignment_visibility`, `can_edit`, `score_statistics`. |
| `assignment_ids[]` | Restrict to specific assignments. |

`due_at`, `lock_at` and `unlock_at` on the returned assignment are **already
resolved for the requesting user** through assignment overrides, which is what a
student-facing feature wants. `has_overrides` and `all_dates` expose the raw
schedule when needed.

Fields worth surfacing to a model: `name`, `description` (HTML fragment),
`due_at`, `points_possible`, `submission_types`, `html_url`, `published`,
`locked_for_user`, `lock_explanation`, `workflow_state`, `quiz_id`,
`omit_from_final_grade`, `allowed_attempts`.

### `GET /api/v1/users/self` — identity / credential check

Cheap call to prove the token works and to learn `name`, `id` and the effective
`time_zone`. Useful as an explicit diagnostic tool.

## 3. Cross-cutting API behaviour

**Pagination.** Items paginate at 10 by default, `per_page` raises it (the
documented ceiling is unspecified). Clients must follow the `Link` header and
treat the URLs as opaque; header names are case-insensitive; the links do not
carry an `access_token` query parameter if that style of auth was used, so a
client must re-append it. A bounded page count is therefore required to keep one
tool call from walking an entire term.

**Throttling.** Dynamic, quota-based, cost reported through `X-Request-Cost` and
`X-Rate-Limit-Remaining`. A throttled request answers `429` (the page's prose
says "429 Forbidden (Rate Limit Exceeded)"; older deployments used 403, so a
robust client treats both as rate limiting). The docs state that "any API client
that makes no more than one simultaneous request is unlikely to be throttled",
so the design serialises requests instead of fanning out.

**Time.** Every timestamp is ISO 8601 with an offset. Courses carry an IANA
`time_zone`; the user has an account time zone (`GET /users/self`). The agent
side runs in the DSH host's time zone, so the plugin resolves "today" in a
configurable time zone rather than trusting the host clock's zone.

**Error body.** Errors are JSON `{ "status": [...], "errors": [...] }` or
`{ "message": "..." }`, so a client must read the body for the reason instead of
only the status line.

## 4. What the documentation does *not* give

- No documented rate-limit headers for the unauthenticated failure path.
- No stable `per_page` maximum — hence the page cap.
- `planner/items` is documented for students and observers; a teacher's
  `needs_grading` view is a different concern (submissions), out of scope.

## 5. Conclusions carried into the design

1. Use `planner/items` for "recent/upcoming assignments"; it is one request,
   cross-course, override-aware, and carries submission status.
2. Use `courses` + `assignments` as the drill-down path for a single course or a
   single assignment's detail.
3. Serialise requests, follow `Link`, cap pages, and retry once on 429/403 with
   the advertised wait.
4. Treat a personal access token as the only realistic credential and keep it
   out of configuration.

## 6. Live probe results (`https://oc.sjtu.edu.cn`, 2026-12)

Verified against the real site. Several behaviours are not in the documentation
and change the implementation:

| Observation | Consequence |
| --- | --- |
| `per_page=100` is silently clamped to `50`; the `Link` header reports `per_page=50`. | Never derive the page size from the request; always follow `Link`. |
| `X-Request-Cost` ≈ 0.1–0.3 and `X-Rate-Limit-Remaining: 600` are returned. | The budget is large for sequential calls; no fan-out is needed. |
| `GET /users/self` has **no** `time_zone` field (only `id`, `name`, `locale`). | The time zone must come from configuration, not from the API. |
| Planner `plannable` for an assignment is a **stripped** object: `id`, `title`, `created_at`, `updated_at`, `points_possible`, `due_at` (plus `assignment_id` for quizzes). No `description`, no `submission_types`. | A second call to `GET /courses/:id/assignments/:aid` is required for detail. |
| Planner items carry undocumented `context_name` (the course name), `plannable_date`, `context_image`, `new_activity`. | The course name is available without the course list. |
| Planner `html_url` is **relative** (`/courses/1/assignments/2`); the assignment endpoint returns an **absolute** `html_url`. | URL normalisation must handle both. |
| `submissions` on a planner item is richer than documented: `submitted`, `excused`, `graded`, `posted_at`, `late`, `missing`, `needs_grading`, `has_feedback`, `redo_request`. | Read `submitted`/`graded` directly. |
| `filter=incomplete_items` **does not** remove submitted assignments. | Completion must be decided client-side. |
| `filter` also removes the `X-Total-Items` header. | Do not depend on `X-Total-Items`. |
| `GET /courses` can return a course with only `{ "id": 12345, "access_restricted_by_date": true }` — no `name`, no `course_code`. | Drop unusable course rows instead of rendering blanks. |
| `enrollments` is empty even for student enrollments. | Do not surface an enrolment role that the payload does not carry. |
| A bad token returns `401` with `{"errors":[{"message":"Invalid access token."}]}` and `WWW-Authenticate: Bearer realm="canvas-lms"`. A bad course id returns `404` with `{"errors":[{"message":"The specified resource does not exist."}]}`. | Error bodies carry the actionable reason; surface it verbatim. |
| The documented `429` is the throttling status; this deployment did not throttle during probing. | Retry once on `429`, and on `403` only when the body says rate limit. |
| The **same assignment can carry two different submission records** depending on the endpoint. Observed on course 93216 / assignment 421178: `GET /courses/:id/assignments?bucket=upcoming&include[]=submission` returned submission id `…540` in state `submitted` (submitted 2026-12-07), while `GET /courses/:id/assignments/:aid?include[]=submission` returned submission id `…601` in state `unsubmitted`, and the planner reported it as not submitted. | Two of three sources agreed, so the list endpoint appears stale for this assignment. Report each endpoint's own state faithfully rather than reconciling, and treat the single-assignment endpoint as authoritative for submission state. |

### Resulting corrections to sections 2 and 3

- The planner feed is still the right primary source, but its assignment payload
  is an index, not the assignment itself.
- "Recent assignments" means: window `[now - overdueDays, now + days]`, keep
  `plannable_type` in the requested set, then drop items that are submitted,
  graded, excused, or marked complete in the planner override.
