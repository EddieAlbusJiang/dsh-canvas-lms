/**
 * Live smoke test against a real Canvas site. Not part of `npm test`: it needs a
 * token and a reachable server, so it is run by hand during development.
 *
 * It loads the *built* bundle and drives it through a minimal Host context, so
 * what runs here is exactly what DSH loads.
 *
 *   CANVAS_BASE=https://oc.sjtu.edu.cn CANVAS_TOKEN=... npm run smoke
 */

import { apply } from '../dist/index.js'

const baseUrl = process.env.CANVAS_BASE
const token = process.env.CANVAS_TOKEN
const timeZone = process.env.CANVAS_TZ ?? 'Asia/Shanghai'

if (baseUrl === undefined || token === undefined) {
  console.error('Set CANVAS_BASE and CANVAS_TOKEN (and optionally CANVAS_TZ).')
  process.exit(2)
}

const definitions = new Map()
const stored = new Map()

const ctx = {
  tools: {
    register(tool) {
      definitions.set(tool.name, tool)
      return () => definitions.delete(tool.name)
    },
  },
  get(name) {
    if (name !== 'credentials') return undefined
    return {
      async readRecord(key) {
        return stored.get(key)
      },
      async modifyRecord(key) {
        stored.set(key, { kind: 'api-key', key: token })
        return stored.get(key)
      },
    }
  },
}

apply(ctx, { baseUrl, timeZone, cacheTtlSeconds: 0 })

async function run(name, args = {}) {
  const definition = definitions.get(name)
  if (definition === undefined) throw new Error(`tool ${name} was not registered`)
  const started = Date.now()
  try {
    const value = await definition.execute(args)
    console.log(`\n===== ${name} (${Date.now() - started} ms) =====`)
    console.log(value.summary)
    return value
  } catch (error) {
    console.log(`\n===== ${name} FAILED =====`)
    console.log(String(error))
    process.exitCode = 1
    return undefined
  }
}

console.log(`Registered tools: ${[...definitions.keys()].join(', ')}`)

await run('canvas_login', { token })
const courses = await run('canvas_courses')
const upcoming = await run('canvas_upcoming_assignments', { days: 14 })
await run('canvas_upcoming_assignments', { days: 30, include_submitted: true, limit: 5 })

const first = upcoming?.items?.[0]
if (first !== undefined && first.courseId !== undefined && first.assignmentId !== undefined) {
  await run('canvas_assignment_detail', { course_id: first.courseId, assignment_id: first.assignmentId })
}
if (courses?.courses?.[0] !== undefined) {
  await run('canvas_course_assignments', { course_id: courses.courses[0].id, bucket: 'upcoming' })
}