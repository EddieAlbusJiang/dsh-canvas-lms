# dsh-canvas-lms

A DeepSeek Harness (DSH) bundle that lets an agent read **recent course
assignments** from Canvas LMS, so it can answer "what is due this week", "what
did I miss", or "what does this assignment actually ask for".

It talks to the site's official Canvas REST API with a personal access token and
registers five Host tools. No course data is stored anywhere except a short-lived
in-process cache.

## Tools

| Tool | What it answers | Canvas call |
| --- | --- | --- |
| `canvas_upcoming_assignments` | What is due soon, across every course, including what was missed | `GET /api/v1/planner/items` |
| `canvas_courses` | Which courses exist, with the ids the other tools take | `GET /api/v1/courses` |
| `canvas_course_assignments` | One course's assignments by bucket, with submission state | `GET /api/v1/courses/:id/assignments` |
| `canvas_assignment_detail` | One assignment's description, due/lock times, points, submission and grade | `GET /api/v1/courses/:id/assignments/:aid` |
| `canvas_setup` | Open the browser setup page; with a `token` argument, store and verify one directly | `GET /api/v1/users/self` |

## Setup

1. Install this directory as a DSH bundle (**Plugins** > **Add plugin**).
2. Ask the agent to run `canvas_setup`. It answers with a local URL such as
   `http://127.0.0.1:3080/canvas/setup`; open it, enter the Canvas site address
   (for example `https://oc.sjtu.edu.cn`), a personal access token
   (*Account* > *Settings* > *New Access Token*), and optionally the IANA time
   zone used to phrase due dates, then press **保存并验证**. Any field left
   blank keeps its current value, so changing one setting never means retyping
   the rest.
   The page proves both against Canvas before saving: the token goes to the DSH
   credential store, and the site address is written into the plugin config.
3. Without a browser, pass the token instead — `canvas_setup` with a `token`
   argument stores and verifies it — or export `CANVAS_API_TOKEN` before
   starting DSH.

The token goes into the DSH credential store, never into `cordis.patch.yml`. If
the profile has no credential store, set the environment variable named by
`tokenEnv` instead.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | — | Canvas site root. A trailing `/api/v1` is ignored. |
| `tokenEnv` | `CANVAS_API_TOKEN` | Environment variable to fall back to. |
| `apiToken` | — | Plaintext fallback; least preferred, it lands in the patch file. |
| `timeZone` | host zone | IANA zone used to decide "today" and to print due dates. Canvas does not return an account zone, so this must be explicit. |
| `windowDays` | `14` | Default look-ahead window. |
| `overdueDays` | `7` | Default look-back window for missed work. |
| `cacheTtlSeconds` | `120` | Aggregate cache lifetime; `0` disables it. |
| `maxPages` | `5` | Page cap per listing call; truncation is reported. |
| `requestTimeoutMs` | `20000` | Per-request budget. |

## Behaviour worth knowing

- Canvas clamps `per_page`, so page boundaries come from the `Link` header, never
  from an assumed page size.
- Requests are serialised: the documentation states that a client issuing one
  request at a time is effectively never throttled. A `429` is retried once after
  the advertised delay.
- The planner's `filter=incomplete_items` does **not** remove submitted work, so
  completion is decided client-side from `submissions` and `planner_override`.
- The planner returns a *stripped* assignment object with no description, which is
  why `canvas_assignment_detail` exists.

## Development

```bash
npm install --ignore-scripts   # if a sandbox blocks esbuild's postinstall
npm run build                  # bundle src/ -> dist/ with esbuild
npm run typecheck
npm test                       # node:test against a local mock Canvas server
CANVAS_BASE=... CANVAS_TOKEN=... npm run smoke   # live end-to-end check
```

`dist/index.js` is committed on purpose: it is a single self-contained file, so a
clone can be installed as a bundle without a build step. After changing
anything under `src/`, run `npm run build` and commit the refreshed `dist/`;
a stale bundle is the one failure mode this trade-off buys.

`docs/RESEARCH.md` records what the Canvas API actually does (including the
places where the live site disagrees with the documentation);
`docs/PLAN.md` records the design.

## Licence

MIT. Canvas and Instructure are trademarks of their respective owners; this
plugin is an independent client of the public Canvas API.
