# dsh-canvas-lms

A DeepSeek Harness (DSH) bundle that lets an agent read **recent course
assignments** from Canvas LMS, so the agent can answer questions like "what is
due this week", "what did I miss", or "what does assignment 3 ask for".

The plugin talks to the official Canvas REST API with a personal access token
and registers Host tools the agent can call. It stores no course data beyond a
short-lived in-process cache.

## Status

Research and design are complete (`docs/RESEARCH.md`, `docs/PLAN.md`).
Implementation follows the approved plan.

## Documentation

- `docs/RESEARCH.md` — what the Canvas API actually provides, and the
  constraints that shape the design.
- `docs/PLAN.md` — the implementation plan: tools, configuration, auth,
  error handling, and test strategy.
- `docs/DETAIL.md` / `docs/DETAIL.zh.md` — the plugin detail page documents.

## Development

```bash
npm install
npm run build        # bundle src/ -> dist/ with esbuild
npm run typecheck
npm test             # node:test against a local mock Canvas server
```

Install the resulting directory as a DSH bundle (`Plugins` > `Add plugin`),
point `baseUrl` at the Canvas site, then run `canvas_login` (or export
`CANVAS_API_TOKEN`) once.

## Licence

MIT. Canvas and Instructure are trademarks of their respective owners; this
plugin is an independent client of the public Canvas API.

