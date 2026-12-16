# Implementation plan

## Shape of the deliverable

A DSH **Host-only bundle** (`dsh-canvas-lms`): TypeScript source compiled by
esbuild into a single ESM file (`dist/index.js`, committed so a clone installs
without a build step), installed as a local directory bundle. There is
no Client half: the requested capability is "let the agent see recent
assignments", which is a tool problem, not a UI problem. The one page it serves —
`/canvas/setup` — is rendered by the Host as a plain document, because it must
work before the plugin is configured, when no Client bundle can know anything.

## Setup page

`canvas_setup` launches this machine's browser at `GET /canvas/setup`, which
returns a form for the site address and the access token;
`POST` to the same path verifies the pair against Canvas and then persists it.
It follows the pattern of the WeChat bridge's `/weixin/login` page rather than a
React slot.

| Aspect | Decision |
| --- | --- |
| Route | `kind: 'exact'`, `path: '/canvas/setup'`, `auth: 'required'` — the DSH session gates it. |
| Opening it | The tool hands the URL to the platform launcher (`cmd /c start`, `open`, `xdg-open`), but only when the advertised URL is loopback; otherwise it returns the link without launching anything. |
| Rendering | Server-rendered HTML with an inline stylesheet using `prefers-color-scheme`; no JavaScript, no external resources, no `text/html` from user input. |
| Token handling | Never written into the HTML and never echoed back; the input is `type=password` with an empty value. |
| Cross-site posts | Rejected by `Sec-Fetch-Site` and `Origin`, matching the advertised URL or the `Host` header. A request without `Origin` (a non-browser client) is allowed. The page must send `Referrer-Policy: same-origin`, never `no-referrer`: under `no-referrer` Chromium serialises a same-origin form POST's `Origin` as `null`, which the Host's admission layer refuses with 403 before the route runs. |
| Blank fields | Every field is optional: an empty site, token or time zone keeps the value already in effect, so one setting can be changed without retyping the others. A blank token with nothing stored is an error, because there would be nothing to verify with. |
| Order of effects | Canvas verification first, so a typo cannot overwrite a working configuration; the token is stored second, the configuration third. |
| Persistence | Token → credential record `dsh-canvas-lms/token` (no restart). Site address and time zone → `configEditor.edit` on the row, which restarts the plugin once. Only values that differ from the current ones are written. |
| Missing services | No `webServer` → the `canvas_setup` tool says the page is unavailable. No `configEditor` → the page saves the token and tells the user to edit `baseUrl` in the patch. |

The package follows the conventions already used by `dsh-wechat-moss` in this
workspace: `src/*.ts` + `build.mjs` + `node:test` suites over a compiled copy,
`locale/{en,zh}.json`, `icon.svg`, `docs/`, and `engines.dsh`.

## Tools exposed to the agent

Four tools, deliberately few and bounded. Each returns a compact JSON value plus
a rendered text summary; the JSON is what a later call can refine, the text is
what the model reads first.

| Tool | Purpose | Canvas call |
| --- | --- | --- |
| `canvas_upcoming_assignments` | The headline feature: assignments due in the next *N* days, plus recently missed ones. One call, all courses. | `GET /api/v1/planner/items?start_date&end_date` |
| `canvas_courses` | Course list with ids, codes, term, enrolment role; the id lookup the other tools need. | `GET /api/v1/courses?include[]=term` |
| `canvas_course_assignments` | One course's assignments by bucket (`upcoming`, `overdue`, `unsubmitted`, `past`, `undated`) with optional submission state. | `GET /api/v1/courses/:id/assignments?bucket&include[]=submission` |
| `canvas_assignment_detail` | One assignment: full description, points, submission types, the caller's submission and grade, lock state. | `GET /api/v1/courses/:id/assignments/:aid?include[]=submission` |

Plus one non-academic tool:

| Tool | Purpose |
| --- | --- |
| `canvas_setup` | Open the setup page in this machine's browser, where the site address and token are entered, verified and saved. Given a `token` argument it stores and verifies one directly, for a profile with no browser. |

### `canvas_upcoming_assignments` contract

Parameters:

- `days` (default 14, capped at 120) — how far ahead to look.
- `include_overdue` (default true) — also return items whose due date already
  passed and which are neither submitted nor marked complete.
- `course_ids` (optional) — restrict to specific courses.
- `types` (default `["assignment"]`) — allow `quiz`, `discussion_topic`,
  `sub_assignment` as well, because students experience all of them as work.
- `limit` (default 40, capped at 200) — truncation is explicit in the result.

Returns, per item: course name and id, title, type, `due_at` plus a
host-relative `due_in` phrase, submission state (`submitted`, `graded`, `late`,
`missing`, `excused`), points, and `html_url`. Overdue-but-done items are
filtered out by default so the model is not asked to reason about noise.

### `canvas_course_assignments`

Parameters: `course_id` (required), `bucket` (default `upcoming`, enum from the
API), `include_submission` (default false), `limit`.

## Configuration (`cordis.patch.yml` row `config`)

```yaml
- id: dsh-canvas-lms
  name: dsh-canvas-lms
  config:
    baseUrl: https://canvas.example.edu
    tokenEnv: CANVAS_API_TOKEN
    timeZone: Asia/Shanghai
    cacheTtlSeconds: 120
    maxPages: 5
    requestTimeoutMs: 20000
```

| Field | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | — (required) | Canvas site root, e.g. `https://oc.sjtu.edu.cn`. Trailing slash and a trailing `/api/v1` are normalised away. |
| `tokenEnv` | `CANVAS_API_TOKEN` | Environment variable consulted after the stored credential. |
| `timeZone` | host time zone | IANA zone used to decide "today" and to phrase due dates. |
| `cacheTtlSeconds` | `120` | In-process read cache; `0` disables. Keeps a multi-step conversation from re-hitting Canvas. |
| `maxPages` | `5` | Page cap per listing call; truncation is reported. |
| `requestTimeoutMs` | `20000` | Per-request budget, also attached to the tool as `timeoutMs`. |

## Credential handling

The token is a secret, so it never lives in `cordis.patch.yml`. Resolution
order, first hit wins:

1. `ctx.credentials` record `dsh-canvas-lms/token` — written by `canvas_setup`
   (or the setup page),
   which keeps it out of configuration and out of the profile patch file.
2. Environment variable named by `tokenEnv`.
3. `apiToken` config field — supported for parity, documented as the least
   preferred option because it is plaintext in the patch file.

`ctx.credentials` is looked up optionally (`ctx.get('credentials')`) so the
plugin still loads in a composition without a credential store.

## HTTP layer

One small client (`src/canvas-client.ts`) shared by all tools:

- `Authorization: Bearer`, `Accept: application/json`, `User-Agent`.
- Serialised requests (a promise chain), because the docs state sequential
  clients are effectively never throttled.
- Follows `Link rel="next"`, capped at `maxPages`, re-appending nothing (bearer
  auth keeps the URLs usable).
- Timeout through `AbortSignal.timeout`, chained to the tool's `exec.signal`.
- Retries a 429/403-throttle once with the `Retry-After` (or 2 s) delay, then
  reports a structured throttle error.
- Maps failures to distinct, actionable messages: `401` → run `canvas_setup`;
  `404` → bad course/assignment id; throttle → wait and retry; network → check
  `baseUrl`.

## Output shaping

A separate pure module (`src/format.ts`) turns Canvas JSON into the tool's
bounded result: drops unknown fields, caps description length, strips HTML to
text for the rendered summary, and produces the `due_in` phrasing. Being pure,
it is unit-tested without a network.

## Tests

`node --test` over a compiled copy (`.test-dist`), as `dsh-wechat-moss` does:

1. **Mock Canvas server** (`node:http`): a fixture-backed server that can serve
   planner items, courses and assignments, paginate with a real `Link` header,
   return `429` once then succeed, and return `401`/`404`. Verifies the client's
   pagination, retry, error mapping, header usage and timeout.
2. **Formatting/date tests**: due-date phrasing across time zones, DST and
   year boundaries, HTML stripping, truncation markers.
3. **Tool tests**: the registered definitions are exercised against the mock
   server for argument validation, default handling, filtering of completed
   overdue items, and result shape.
4. **Optional live smoke test** (`scripts/smoke.mjs`, not part of `npm test`):
   runs against a real Canvas site when a token is available, so the shape of
   live data can be confirmed without making CI depend on a third party.

## Display resources

- `locale/en.json`, `locale/zh.json` with `meta.title`, `meta.description`,
  `meta.detail`.
- `icon.svg` — original artwork, a Canvas-ish page sheet with a due-date dot.
- `docs/DETAIL.md` + `docs/DETAIL.zh.md`, each one image line, sharing a
  text-free `docs/preview.svg` (640×300) that reads in light and dark themes.

## Sequence

1. Scaffold: manifest, patch, tsconfig, build script, licences. *(started)*
2. `src/config.ts` → `src/canvas-client.ts` → `src/format.ts` → `src/tools.ts`
   → `src/index.ts`.
3. Tests: mock server first, then formatting, then tools.
4. `npm run build`, `npm test`, `npm run typecheck`.
5. Install with `plugin_manager` and verify in a new session: `canvas_setup`
   opens the page, then `canvas_courses` reads data.
6. Display resources, then the UX/verification pass.

## Open questions

Recorded in the conversation rather than here; the plan above states the
defaults that apply if nothing is overridden.

## Decisions taken (approved by the user)

- **Authentication:** personal access token only. OAuth2 is out of scope because
  it needs an administrator-issued developer key.
- **Surface:** Host tools only, no Web panel.
- **Scope:** assignments only. `canvas_upcoming_assignments` therefore defaults to
  `types: ["assignment"]`; quizzes, discussions and sub-assignments remain
  reachable through the optional `types` parameter rather than being silently
  forced into every answer.
- **Time zone:** `Asia/Shanghai`, configured explicitly because `GET
  /users/self` does not return one.
- **Site:** `https://oc.sjtu.edu.cn`, pre-filled in `cordis.patch.yml`.

## Delivered behaviour that differs from the first draft

- Rows are grouped as *upcoming*, *overdue and still open*, and *past due and
  already done*. The first draft put every non-overdue row under "upcoming",
  which read wrongly once `include_submitted` was on.
- "Past" is decided on the due instant, not the calendar day, so an assignment
  due at 10:00 today is already overdue at 15:00 today.
- `include_submitted` means "include finished work of any kind", including items
  the user marked complete in the planner.
- Every note states what was withheld ("Left out 5 items already submitted…",
  "Showing the first 5 of 12 items") instead of silently trimming.

## Verification status

- 40 automated tests pass (`node --test`): pagination, throttling retry,
  timeout, error classification, cache, serialisation, time-zone/date phrasing,
  HTML shaping, and all five tools against a mock Canvas server.
- The built bundle was driven end to end against the live site: login, course
  list, upcoming assignments, assignment detail, and per-course assignments all
  returned correct, current data.
- Installed into the `web` profile (`application: applied`), the five tools
  appeared in the running agent's tool registry, and all five answered correctly
  in-session after a `set_plugin` reload.
- Not verified by automation: the rendered icon and detail image inside Plugin
  Manager, which need a human look in the running Web UI.

## Known limitation

The bundle declares no schemastery `Config` export, matching the house style of
`dsh-wechat-moss`; configuration is validated in `resolveConfig`. Consequently
`Config.listConfigs` reports the row's schema status as `absent`, and Plugin
Manager offers no generated form for these fields. Change `baseUrl`, `timeZone`
and the rest in the profile patch instead.
