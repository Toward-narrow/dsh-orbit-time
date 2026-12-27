#!/usr/bin/env node
/**
 * Host-half integration test.
 *
 * Boots `lib/index.js` the way the Cordis loader would — a mock context that
 * records route registrations, timer handles, service lookups, and spawned
 * processes — serves those routes from a real node:http server on an ephemeral
 * port, and drives the plugin over HTTP.
 *
 * The model is scripted rather than real: every failure shape a provider can
 * produce (a throw, an `error` finish, an empty stream, a missing service) is
 * exercised, because those are the paths that decide whether the panel shows an
 * answer at all.
 *
 * Run: node scripts/test-host.mjs                  (~90 s, waits out one reminder)
 *      node scripts/test-host.mjs --fast           (skips the reminder wait)
 *      node scripts/test-host.mjs --installed      (also boot the profile copy)
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const fast = process.argv.includes('--fast')
const checkInstalled = process.argv.includes('--installed')

const failures = []
async function check(label, fn) {
  try {
    const detail = await fn()
    console.log(`  ok   ${label}${detail === undefined ? '' : ' — ' + detail}`)
    return detail
  } catch (error) {
    // Node wraps a connection-level failure in a bare "fetch failed"; the cause
    // is the only part that says what actually went wrong.
    const cause = error?.cause
    const extra = cause === undefined ? '' : ` (cause: ${cause?.code ?? ''} ${cause?.message ?? String(cause)})`
    failures.push(`${label}: ${error.message}${extra}`)
    console.log(`  FAIL ${label}: ${error.message}${extra}`)
    return undefined
  }
}

// Plugin state lives under DSH_HOME/storages, so point that at a scratch
// directory and leave the real profile's state untouched. The real home is read
// first because the installed-copy check needs it later.
const realDshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
const scratch = mkdtempSync(join(tmpdir(), 'orbit-time-host-'))
process.env.DSH_HOME = scratch

// ------------------------------------------------------------------ mock host ctx

const routes = new Map()
const intervals = []
const timeouts = []
const logs = []
const spawnedProcesses = []

/** Scripted stand-in for the harness `llm` service. */
const modelStub = {
  calls: [],
  answer: null,
  fail: null,
  async *stream(options) {
    modelStub.calls.push(options)
    if (modelStub.fail === 'throw') throw new Error('provider exploded')
    if (modelStub.fail === 'error-finish') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'rate-limit' } } }
      return
    }
    if (modelStub.fail === 'empty') {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const text = modelStub.answer ?? '先做示例课程三实验。'
    for (const piece of text.match(/.{1,12}/gu) ?? []) yield { type: 'text-delta', index: 0, text: piece }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

/**
 * Everything this mock host exposes through `ctx.get()`. One shared object so a
 * test can remove a service and observe the degradation path.
 */
const services = {
  llm: modelStub,
  agentDefaultModel: {
    currentSelection: () => ({ provider: 'demo-provider', model: 'demo-model', reasoningEffort: 'max' }),
  },
  /** Spawn seam: records the argument list instead of opening real windows. */
  orbitTimeSpawn: (command, args, options) => {
    spawnedProcesses.push({ command, args, options })
    return {
      pid: 424242,
      killed: false,
      stdin: { end() {} },
      stdout: { on() {} },
      stderr: { on() {} },
      kill() {
        this.killed = true
      },
      on() {
        return this
      },
    }
  },
}

function makeCtx() {
  return {
    get: (name) => services[name],
    logger: {
      info: (...args) => logs.push(['info', args.join(' ')]),
      warn: (...args) => logs.push(['warn', args.join(' ')]),
      error: (...args) => logs.push(['error', args.join(' ')]),
    },
    webServer: {
      port: 0,
      register(route) {
        if (route.kind !== 'exact') throw new Error(`unexpected route kind ${route.kind}`)
        if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    interval(callback, delay) {
      const handle = setInterval(callback, delay)
      intervals.push(handle)
      return () => {
        clearInterval(handle)
        const at = intervals.indexOf(handle)
        if (at !== -1) intervals.splice(at, 1)
      }
    },
    timeout(callback, delay) {
      const handle = { callback, delay, cancelled: false }
      timeouts.push(handle)
      return () => {
        handle.cancelled = true
      }
    },
    effect() {
      return () => {}
    },
  }
}

/** Run every pending `ctx.timeout` body now, as a settled host would. */
function runTimeouts() {
  for (const handle of timeouts.splice(0, timeouts.length)) {
    if (!handle.cancelled) handle.callback()
  }
}

void logs

// ------------------------------------------------------------------ boot

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const handler = routes.get(url.pathname)
  if (handler === undefined) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'no route ' + url.pathname }))
    return
  }
  handler(req, res)
})

await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}/api/orbit-time`

console.log('orbit-time host integration test')
console.log(`  server: ${base}`)

const hostModule = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)

/**
 * How many routes this build registers. Read from the local boot so the
 * installed-copy check compares against the real number rather than a literal
 * that has to be updated whenever a route is added.
 */
let localRouteCount = 0

await check('module exports the plugin contract', () => {
  if (typeof hostModule.apply !== 'function') throw new Error('apply is not exported')
  if (!Array.isArray(hostModule.inject)) throw new Error('inject is not exported')
  // DSH 0.4 renamed the timer service key to std:timer. The old key leaves the
  // host half pending forever and every route answers 404.
  if (!hostModule.inject.includes('std:timer')) throw new Error('inject must include std:timer')
  if (hostModule.inject.includes('timer')) throw new Error('inject still uses the removed timer service key')
  return `name=${hostModule.name} inject=${hostModule.inject.join(', ')}`
})

await check('apply() registers the full route table', () => {
  hostModule.apply(makeCtx(), {
    profile: { name: '张三', aliases: ['张老师'] },
    workbook: { path: '', watch: false, sources: [] },
    reminders: { enabled: true, offsetsMinutes: [1, 0], osToast: false, respectQuietHours: false },
    ui: { showFloatingWidget: false },
  })
  const expected = [
    '/api/orbit-time/health',
    '/api/orbit-time/snapshot',
    '/api/orbit-time/settings',
    '/api/orbit-time/preview',
    '/api/orbit-time/import',
    '/api/orbit-time/events',
    '/api/orbit-time/timer',
    '/api/orbit-time/feed',
    '/api/orbit-time/assistant',
    '/api/orbit-time/hud',
    '/api/orbit-time/open-float',
    '/api/orbit-time/export',
    '/api/orbit-time/events-stream',
    '/api/orbit-time/netddl/status',
    '/api/orbit-time/netddl/login',
    '/api/orbit-time/netddl/courses',
    '/api/orbit-time/netddl/pull',
    '/api/orbit-time/netddl/page',
    '/api/orbit-time/netddl/commit',
    '/api/orbit-time/netddl/logout',
  ]
  for (const path of expected) {
    if (!routes.has(path)) throw new Error(`route missing: ${path}`)
  }
  localRouteCount = routes.size
  return `${routes.size} routes`
})

/**
 * One request, retried if the socket was already dead.
 *
 * Node's fetch keeps connections alive between calls. The mock server here is
 * created and torn down by the test itself, so a pooled connection can be closed
 * by the server between two requests and the next one fails with a bare
 * ECONNRESET before it ever reaches the server — nothing to do with the plugin,
 * and only sometimes, which is what makes it look like a real failure. A genuine
 * failure fails every attempt; a stale socket succeeds on the next one.
 */
async function fetchWithRetry(path, options, attempts = 3) {
  let last = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetch(base + path, options)
    } catch (error) {
      last = error
      const code = error?.cause?.code
      if (code !== 'ECONNRESET' && code !== 'ECONNREFUSED' && code !== 'EPIPE') throw error
      await new Promise((done) => setTimeout(done, 25 * (attempt + 1)))
    }
  }
  throw last
}

async function api(path, options) {
  const response = await fetchWithRetry(path, options)
  const text = await response.text()
  let payload = null
  try {
    payload = text === '' ? null : JSON.parse(text)
  } catch {
    throw new Error(`non-JSON response from ${path}: ${text.slice(0, 200)}`)
  }
  if (!response.ok) throw new Error(`${path} -> ${response.status}: ${payload?.error ?? text.slice(0, 200)}`)
  return payload
}

/** Like api() but returns the payload even for a refused request. */
async function apiAllowFailure(path, body) {
  const response = await fetchWithRetry(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return JSON.parse(await response.text())
}

function post(path, body) {
  return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
}

const pad = (value) => String(value).padStart(2, '0')
const dayKeyOf = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const hhmm = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`

// ------------------------------------------------------------------ health

const health = await api('/health')
await check('GET /health reports the boot state', () => {
  if (health.ok !== true) throw new Error('ok was not true')
  if (health.ownerNames.join('/') !== '张三/张老师') throw new Error(`ownerNames=${health.ownerNames.join('/')}`)
  return `events=${health.events} workbook=${JSON.stringify(health.workbook)}`
})

await check('a cross-site request is refused before it can spend a model call', async () => {
  // The harness hands plugin routes the raw request: without this check a page
  // the user merely visits could call /assistant through an <img> tag and burn
  // a model call. Fetch metadata is what the browser adds; a local script that
  // adds none keeps working.
  const hostile = await fetchWithRetry('/assistant?question=hi', {
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  })
  if (hostile.status !== 403) throw new Error(`cross-site status=${hostile.status}`)
  const sameOrigin = await fetchWithRetry('/health', {
    headers: { origin: new URL(base).origin, 'sec-fetch-site': 'same-origin' },
  })
  if (sameOrigin.status !== 200) throw new Error(`same-origin status=${sameOrigin.status}`)
  const local = await fetchWithRetry('/health')
  if (local.status !== 200) throw new Error(`headerless status=${local.status}`)
  return 'cross-site 403 · same-origin 200 · no metadata 200'
})

await check('GET cannot enter a model-calling or browser-capture route', async () => {
  // These paths all parse a request body or launch/consult expensive work. A
  // plain img/link navigation must get a 405 before any of that begins.
  const paths = [
    '/assistant?question=hi',
    '/analyze',
    '/extract?text=hi',
    '/timetable/parse',
    '/timetable/document',
    '/timetable/browser/capture',
    '/timetable/account/login',
    '/timetable/quick',
    '/netddl/ai',
    '/netddl/repair',
    '/netddl/replay',
  ]
  for (const path of paths) {
    const response = await fetchWithRetry(path)
    if (response.status !== 405) throw new Error(`${path}: GET -> ${response.status}, expected 405`)
    if (response.headers.get('allow') !== 'POST') throw new Error(`${path}: missing Allow: POST`)
  }
  return `${paths.length} routes refuse GET with 405`
})

const empty = await api('/snapshot')
await check('an empty snapshot is well formed', () => {
  if (empty.day.events.length !== 0) throw new Error(`expected no events, got ${empty.day.events.length}`)
  if (empty.nextEvent !== null) throw new Error('nextEvent should be null')
  if (empty.timer.phase !== 'idle') throw new Error(`timer phase ${empty.timer.phase}`)
  if (!Array.isArray(empty.week) || empty.week.length !== 10) throw new Error(`week has ${empty.week?.length} days`)
  return `week=${empty.week.length} feed=${empty.feed.length}`
})

const emptyMonth = empty.month
await check('the snapshot carries a whole month for the calendar', () => {
  if (emptyMonth === undefined || emptyMonth === null) throw new Error('the snapshot has no month')
  if (!/^\d{4}-\d{2}$/.test(emptyMonth.monthKey ?? '')) throw new Error(`monthKey=${emptyMonth.monthKey}`)
  // Whole weeks only, Monday to Sunday, and never a row of orphaned dates.
  if (emptyMonth.grid.length % 7 !== 0) throw new Error(`grid has ${emptyMonth.grid.length} cells, not whole weeks`)
  if (emptyMonth.grid.length !== 35 && emptyMonth.grid.length !== 42) {
    throw new Error(`grid has ${emptyMonth.grid.length} cells, expected 35 or 42`)
  }
  const first = new Date(`${emptyMonth.grid[0].dayKey}T00:00:00`)
  const last = new Date(`${emptyMonth.grid[emptyMonth.grid.length - 1].dayKey}T00:00:00`)
  if (first.getDay() !== 1) throw new Error(`the grid opens on ${emptyMonth.grid[0].dayKey}, which is not a Monday`)
  if (last.getDay() !== 0) throw new Error(`the grid ends on ${emptyMonth.grid[emptyMonth.grid.length - 1].dayKey}, which is not a Sunday`)
  const span = Math.round((last.getTime() - first.getTime()) / 86_400_000) + 1
  if (span !== emptyMonth.grid.length) throw new Error(`the grid spans ${span} days but lists ${emptyMonth.grid.length} cells`)
  const inMonth = emptyMonth.grid.filter((cell) => cell.inMonth === true)
  const monthDays = new Date(emptyMonth.year, emptyMonth.month, 0).getDate()
  if (inMonth.length !== monthDays) throw new Error(`${inMonth.length} cells claim to be in a ${monthDays}-day month`)
  const lead = emptyMonth.grid.findIndex((cell) => cell.inMonth === true)
  if (lead + monthDays > emptyMonth.grid.length) throw new Error(`${lead} + ${monthDays} days overflow ${emptyMonth.grid.length} cells`)
  if (emptyMonth.dayCount !== 0 || emptyMonth.eventCount !== 0) throw new Error('an empty schedule marked days')
  return `${emptyMonth.monthKey} ${inMonth.length} days, ${emptyMonth.grid.length} cells, lead ${lead}`
})

// ------------------------------------------------------------------ fixtures

const soon = new Date(Date.now() + 11 * 60_000)
const soonish = new Date(Date.now() + 210_000)
const later = new Date(Date.now() + 3 * 60 * 60_000)
const soonDay = dayKeyOf(soon)
const laterDay = dayKeyOf(later)
// Noon *yesterday*, computed on the calendar rather than "24 hours ago": at
// 00:05, `now - 24h` is yesterday's 00:05 — the previous calendar day, but only
// by five minutes, and it slips onto today for the first hours of any day.
const yesterday = new Date()
yesterday.setDate(yesterday.getDate() - 1)
yesterday.setHours(12, 0, 0, 0)

/**
 * Late in the evening these fixtures cross midnight: "now + 11 minutes" is
 * tomorrow, so the day projection legitimately shows nothing for today until
 * then. That is correct behaviour, not a defect, so the day-scoped assertions are
 * skipped with a stated reason rather than weakened into checks that would also
 * pass on a real bug.
 */
const todayKey = dayKeyOf(new Date())
const crossesMidnight = soonDay !== todayKey || dayKeyOf(soonish) !== todayKey || laterDay !== todayKey
if (crossesMidnight) {
  console.log('  --   the fixture window crosses midnight; day-scoped checks are skipped')
}

// Date and time come from the same instant, so this run is correct at any hour.
const added = []
for (const spec of [
  { title: '示例课程二', date: soonDay, start: hhmm(soon), end: hhmm(new Date(soon.getTime() + 40 * 60_000)), person: '张三', location: '示例教室 101' },
  { title: '临近事件', date: dayKeyOf(soonish), start: hhmm(soonish), person: '张三' },
  { title: '项目周会', date: laterDay, start: hhmm(later), person: '张老师', classroom: '会议室 A' },
  { title: '别人的会', date: soonDay, start: '23:30', person: '李四' },
  { title: '昨天的事', date: dayKeyOf(yesterday), start: '10:00', person: '张三' },
  { title: '没有时间的备忘', date: '', start: '', person: '张三' },
  // Pinned to today on purpose, and last so the index-based handles below keep
  // pointing at the rows they name. Every other row is "now + N", so after 23:00
  // they all land on tomorrow and nothing is left on today's timeline — correct
  // behaviour, but it makes any "today" assertion measure the clock instead of the
  // plugin. This one keeps a today-shaped question answerable at any hour.
  { title: '今天的固定日程', date: todayKey, start: '08:00', person: '张三' },
]) {
  added.push((await post('/events', { action: 'add', event: spec })).event)
}

const lecture = added[0]
const imminent = added[1]
const meeting = added[2]
const timeless = added[5]

await check('POST /events add normalizes each row', () => {
  if (lecture.date !== soonDay || lecture.start !== hhmm(soon)) throw new Error(`first event ${lecture.date} ${lecture.start}`)
  if (lecture.end === '') throw new Error('end time was not derived')
  if (meeting.end === '') throw new Error('default end should be start + 60 minutes')
  if (timeless.date !== '') throw new Error('a row without a time should stay undated')
  return `${added.length} events, first at ${lecture.date} ${lecture.start}`
})

const withEvents = await api('/snapshot?day=' + soonDay)
await check('snapshot projects the day correctly', () => {
  const titles = withEvents.day.events.map((event) => event.title)
  if (!titles.includes('示例课程二')) throw new Error(`the day is missing 示例课程二: ${titles.join(', ')}`)
  if (titles.includes('昨天的事')) throw new Error('yesterday leaked into the day')
  if (titles.includes('没有时间的备忘')) throw new Error('an undated row leaked into the day')
  if (withEvents.day.undated.length !== 1) throw new Error(`undated bucket has ${withEvents.day.undated.length}`)
  if (crossesMidnight) {
    // The fixture day is tomorrow, so "now" is legitimately not inside it and
    // there is no coherent phase or countdown to assert.
    return `cross-midnight fixture: ${withEvents.day.events.length} events on ${soonDay}`
  }
  if (laterDay !== soonDay && titles.includes('项目周会')) throw new Error('another day leaked into this day')
  // 示例课程二 + 临近事件 + 别人的会 share the day; 项目周会 joins them when three hours
  // stay inside it; and 今天的固定日程 is on every day by construction.
  const expectedCount = (laterDay === soonDay ? 4 : 3) + 1
  if (withEvents.day.events.length !== expectedCount) {
    throw new Error(`expected ${expectedCount} timed events, got ${withEvents.day.events.length}`)
  }
  if (withEvents.nextEvent?.title !== '临近事件') throw new Error(`nextEvent is ${withEvents.nextEvent?.title}`)
  // Every row here is "now + N minutes" except 今天的固定日程, which is pinned to
  // 08:00 today so a today-shaped question stays answerable at any hour. After
  // 08:00 that one is legitimately past, so the assertion is about the shape of
  // the projection (a row whose time has gone is 'past', not 'upcoming') rather
  // than about the clock happening to read before breakfast.
  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes()
  for (const event of withEvents.day.events) {
    const pinned = event.title === '今天的固定日程' && nowMinutes > 8 * 60 + 30
    const wanted = pinned ? 'past' : 'upcoming'
    if (event.phase !== wanted) throw new Error(`${event.title} is ${event.phase}, expected ${wanted}`)
  }
  return `next=${withEvents.nextEvent.title} in ${withEvents.nextEvent.minutesUntilStart} min, ${withEvents.day.stats.totalMinutes} min booked`
})

const fixtureMonth = await api('/snapshot?day=' + soonDay + '&month=' + soonDay.slice(0, 7))
// The same month with a different day open: the grid must be identical and the
// rows must follow the open day. (`laterDay` can equal `soonDay` late at night,
// which is why the row check below is guarded.)
const otherDay = await api('/snapshot?day=' + laterDay + '&month=' + laterDay.slice(0, 7))
await check('the calendar marks exactly the days the schedule has events on', () => {
  const marked = fixtureMonth.month.grid.filter((cell) => cell.inMonth === true && cell.hasEvents === true)
  const soonCell = fixtureMonth.month.grid.find((cell) => cell.dayKey === soonDay)
  if (soonCell === undefined) throw new Error(`${soonDay} is not in its own month's grid`)
  if (soonCell.count < 1) throw new Error(`${soonDay} has ${soonCell.count} events on the calendar but the day has some`)
  if (soonCell.hasEvents !== true) throw new Error(`${soonDay} carries no events flag`)
  // The panel decides whether to draw a dot from the same flag this summary
  // counts with, so a cell can never be marked without being counted.
  const dotted = fixtureMonth.month.grid.filter((cell) => cell.inMonth && cell.hasEvents === true).length
  if (dotted !== fixtureMonth.month.dayCount) {
    throw new Error(`${dotted} dotted cells but dayCount=${fixtureMonth.month.dayCount}`)
  }
  // The month carries the rows of the open day, which is what the grid lists when
  // a date is picked: a day that says "1 条" and then lists nothing is the
  // failure this catches.
  if (!fixtureMonth.month.items.some((item) => item.title === '示例课程二')) {
    throw new Error(`${soonDay} lists ${JSON.stringify(fixtureMonth.month.items.map((item) => item.title))}`)
  }
  // …and only that day's rows, or the payload grows without the panel using it.
  const onSoonDay = withEvents.day.events.map((event) => event.title)
  for (const item of fixtureMonth.month.items) {
    if (!onSoonDay.includes(item.title)) throw new Error(`${item.title} is not on ${soonDay} at all`)
  }
  if (laterDay !== soonDay) {
    if (!otherDay.month.items.some((item) => item.title === '项目周会')) {
      throw new Error(`opening ${laterDay} listed ${JSON.stringify(otherDay.month.items.map((item) => item.title))}`)
    }
    if (otherDay.month.items.some((item) => item.title === '示例课程二')) {
      throw new Error(`opening ${laterDay} still listed ${soonDay}'s rows`)
    }
  }
  if (marked.length !== fixtureMonth.month.dayCount) {
    throw new Error(`${marked.length} marked cells but dayCount=${fixtureMonth.month.dayCount}`)
  }
  const summed = marked.reduce((total, cell) => total + cell.count, 0)
  if (summed !== fixtureMonth.month.eventCount) throw new Error(`${summed} events in cells but eventCount=${fixtureMonth.month.eventCount}`)
  // Row-wrapping days of the neighbouring month are marked too, but they must
  // never be counted as part of this month's totals.
  for (const cell of fixtureMonth.month.grid) {
    if (cell.inMonth === false && cell.dayKey.slice(0, 7) === fixtureMonth.month.monthKey) {
      throw new Error(`${cell.dayKey} is in the month but flagged outside it`)
    }
  }
  return `${marked.length} day(s) marked, ${fixtureMonth.month.eventCount} event(s)`
})

  const otherMonth = await api('/snapshot?month=2030-01')
await check('another month is answered as its own month, and paging does not move the open day', () => {
  if (otherMonth.month.monthKey !== '2030-01') throw new Error(`asked for 2030-01, got ${otherMonth.month.monthKey}`)
  if (otherMonth.month.eventCount !== 0) throw new Error(`2030-01 reports ${otherMonth.month.eventCount} events`)
  if (otherMonth.month.dayCount !== 0) throw new Error(`2030-01 reports ${otherMonth.month.dayCount} marked days`)
  if (otherMonth.month.grid.some((cell) => cell.hasEvents === true)) throw new Error('an empty month has marked cells')
  if (otherMonth.day.dayKey !== dayKeyOf(new Date())) throw new Error(`paging months changed the open day to ${otherMonth.day.dayKey}`)
  if (otherMonth.month.prevMonth !== '2029-12' || otherMonth.month.nextMonth !== '2030-02') {
    throw new Error(`neighbours are ${otherMonth.month.prevMonth} / ${otherMonth.month.nextMonth}`)
  }
  return `${otherMonth.month.title}, open day stayed ${otherMonth.day.dayKey}`
})

const nonsenseMonth = await api('/snapshot?month=nonsense')
await check('an unusable month falls back to the current one instead of erroring', () => {
  const expected = dayKeyOf(new Date()).slice(0, 7)
  if (nonsenseMonth.month.monthKey !== expected) throw new Error(`fell back to ${nonsenseMonth.month.monthKey}, expected ${expected}`)
  return nonsenseMonth.month.monthKey
})

await check('a start time that wraps past midnight derives an end the same day', () => {  // The row the tests above use is the one that exposes this: a late-evening
  // start plus a duration must not silently roll the end into the next day.
  const startMinutes = Number(lecture.start.slice(0, 2)) * 60 + Number(lecture.start.slice(3))
  const endMinutes = Number(lecture.end.slice(0, 2)) * 60 + Number(lecture.end.slice(3))
  const span = endMinutes > startMinutes ? endMinutes - startMinutes : endMinutes + 1440 - startMinutes
  if (span !== 40) throw new Error(`start ${lecture.start} end ${lecture.end} spans ${span} minutes, expected 40`)
  return `${lecture.start} -> ${lecture.end} (${span} min)`
})

await check('free slots respect the 20-minute floor', () => {
  const slots = withEvents.day.stats.freeSlots
  if (!Array.isArray(slots)) throw new Error('freeSlots is not an array')
  for (const slot of slots) {
    if (slot.minutes < 20) throw new Error(`slot shorter than the floor: ${JSON.stringify(slot)}`)
  }
  return slots.length === 0 ? 'none left today' : slots.map((slot) => `${slot.from}-${slot.to}`).join(' ')
})

// ------------------------------------------------------------------ overrides

/**
 * The snapshot for the day the fixtures actually landed on.
 *
 * `/events` answers with the projection for *today*, which is the panel's
 * question, not this test's: run after 23:00 and "now + 11 minutes" is tomorrow,
 * so the fixture day and today are different days and reading the reply would
 * report the row as vanished when it is simply not today's.
 */
function fixtureDaySnapshot() {
  return api('/snapshot?day=' + soonDay + '&month=' + soonDay.slice(0, 7))
}

const shifted = await post('/events', { action: 'shift', id: lecture.id, minutes: 10 })
const shiftedDay = await fixtureDaySnapshot()
await check('POST /events shift moves the start and the reminder window', () => {
  const event = shiftedDay.day.events.find((row) => row.id === lecture.id)
  if (event === undefined) throw new Error(`the shifted event vanished from ${soonDay}`)
  if (event.effectiveStart === event.start) throw new Error('effectiveStart was not shifted')
  const expected = new Date(soon.getTime() + 10 * 60_000)
  if (event.effectiveStart !== hhmm(expected)) throw new Error(`shifted to ${event.effectiveStart}, expected ${hhmm(expected)}`)
  if (event.minutesUntilStart < 3) throw new Error(`minutesUntilStart=${event.minutesUntilStart} was not recomputed`)
  return `${event.start} -> ${event.effectiveStart}`
})

const refusedShift = await apiAllowFailure('/events', { action: 'shift', id: timeless.id, minutes: 10 })
await check('a timeless event refuses to shift', () => {
  if (refusedShift.ok !== false) throw new Error('a timeless shift should be refused')
  if (!String(refusedShift.error).includes('时间')) throw new Error(`error was ${refusedShift.error}`)
  return refusedShift.error
})

const snoozed = await post('/events', { action: 'snooze', id: lecture.id, minutes: 5 })
const snoozedDay = await fixtureDaySnapshot()
await check('POST /events snooze records a snooze target', () => {
  const event = snoozedDay.day.events.find((row) => row.id === lecture.id)
  if (event === undefined) throw new Error(`the snoozed event vanished from ${soonDay}`)
  if (typeof event.snoozedUntil !== 'string') throw new Error('snoozedUntil missing')
  const delta = Date.parse(event.snoozedUntil) - Date.now()
  if (delta < 4 * 60_000 || delta > 6 * 60_000) throw new Error(`snooze delta ${delta} ms`)
  return event.snoozedUntil
})

await check('a snoozed event stays silent while snoozed', async () => {
  await new Promise((done) => setTimeout(done, 2500))
  const feed = await api('/feed')
  const fired = feed.feed.filter((entry) => entry.kind === 'reminder' && entry.eventId === lecture.id)
  if (fired.length !== 0) throw new Error(`a snoozed event fired ${fired.length} time(s)`)
  return 'silent while snoozed'
})

const done = await post('/events', { action: 'done', id: lecture.id, done: true })
const doneDay = await fixtureDaySnapshot()
await check('POST /events done removes the row from the day', () => {
  const titles = doneDay.day.events.map((event) => event.title)
  if (titles.includes('示例课程二')) throw new Error('a completed event still occupies the day')
  // Whatever else shares that day must be untouched. The sibling is looked up
  // from the row set rather than named: which of the fixtures lands on the same
  // day as `lecture` depends on where midnight falls.
  const siblings = added
    .filter((event) => event.id !== lecture.id && event.date === lecture.date)
    .map((event) => event.title)
  for (const title of siblings) {
    if (!titles.includes(title)) throw new Error(`${title} shares ${lecture.date} but was removed too`)
  }
  return `remaining ${titles.join(', ') || '(nothing)'} on ${lecture.date}`
})

const reset = await post('/events', { action: 'reset', id: lecture.id })
const resetDay = await fixtureDaySnapshot()
await check('POST /events reset restores the row, the time, and clears the snooze', () => {
  const event = resetDay.day.events.find((row) => row.id === lecture.id)
  if (event === undefined) throw new Error(`reset did not restore the event to ${soonDay}`)
  if (event.snoozedUntil !== null) throw new Error('snooze survived the reset')
  if (event.effectiveStart !== hhmm(soon)) throw new Error(`the shift survived the reset: ${event.effectiveStart}`)
  return `restored ${event.title} at ${event.effectiveStart}`
})

// ------------------------------------------------------------------ editing
//
// The panel lets a row be corrected in place — "it got pushed back", "I typed
// the wrong room". What makes that more than a text edit is that the correction
// has to reach the places that act on it: the day totals, the free-slot search,
// the next-up card, and the reminder ladder. These checks drive the real route.

const edited = await post('/events', { action: 'edit', id: lecture.id, patch: { start: hhmm(new Date(soon.getTime() + 30 * 60_000)), title: '示例课程二（改到示例楼）' } })
await check('POST /events edit corrects the row without touching the roster', async () => {
  const day = await fixtureDaySnapshot()
  const event = day.day.events.find((row) => row.id === lecture.id)
  if (event === undefined) throw new Error(`the edited row vanished from ${soonDay}`)
  const expected = hhmm(new Date(soon.getTime() + 30 * 60_000))
  if (event.effectiveStart !== expected) throw new Error(`effectiveStart=${event.effectiveStart}, expected ${expected}`)
  if (event.effectiveTitle !== '示例课程二（改到示例楼）') throw new Error(`effectiveTitle=${event.effectiveTitle}`)
  // The stored row is the roster's, untouched: the next scan must still find it.
  if (event.start !== hhmm(soon)) throw new Error(`the stored start was rewritten to ${event.start}`)
  if (event.title !== '示例课程二') throw new Error(`the stored title was rewritten to ${event.title}`)
  if (event.edited !== true) throw new Error('the row is not marked as corrected')
  return `${event.start} -> ${event.effectiveStart}, roster row intact`
})

await check('an edit reaches the day stats, not just the label', async () => {
  // Total booked minutes are computed from the clock times; if the edit only
  // changed what is printed, the shift would not show up here.
  const before = await api('/snapshot?day=' + soonDay)
  const movedStart = hhmm(new Date(soon.getTime() + 4 * 60 * 60_000))
  await post('/events', { action: 'edit', id: lecture.id, patch: { start: movedStart } })
  const after = await api('/snapshot?day=' + soonDay)
  const row = after.day.events.find((event) => event.id === lecture.id)
  if (row === undefined) throw new Error('the row left the day after being moved')
  if (row.effectiveStart !== movedStart) throw new Error(`effectiveStart=${row.effectiveStart}`)
  // Same duration, so the total must be unchanged — but the row has to have
  // moved in the ordering, which is what proves the sort used the new time.
  if (before.day.stats.totalMinutes !== after.day.stats.totalMinutes) {
    throw new Error(`moving a row changed the total: ${before.day.stats.totalMinutes} -> ${after.day.stats.totalMinutes}`)
  }
  const order = after.day.events.map((event) => event.id)
  const movedAt = order.indexOf(lecture.id)
  if (movedAt === -1) throw new Error('the moved row is not in the day')
  return `total held at ${after.day.stats.totalMinutes} min, row now #${movedAt + 1}`
})

await post('/events', { action: 'reset', id: lecture.id })

await check('an edit is refused for a value that would break the row', async () => {
  const cases = [
    { patch: { date: 'not-a-date' }, why: 'date' },
    { patch: { start: '25:99' }, why: 'start' },
    { patch: { title: '   ' }, why: 'title' },
    { patch: {}, why: 'empty patch' },
  ]
  for (const item of cases) {
    const answer = await apiAllowFailure('/events', { action: 'edit', id: lecture.id, patch: item.patch })
    if (answer.ok !== false) throw new Error(`${item.why} was accepted`)
  }
  return `${cases.length} invalid patches refused`
})

// ------------------------------------------------------------------ open rows
//
// The second complaint: an end time is often unknowable when the row is created,
// and the old default (start + 60 min) turned "I don't know when this ends" into
// "you are busy for exactly an hour, then it is over" — with everything after it
// hidden behind a current-event card that never let go.

/**
 * Date and clock come from the same instant, so "started 40 minutes ago" stays
 * true at any hour — including across midnight, where a separately computed
 * `todayKey` would place yesterday's 23:20 on today's calendar.
 */
const openStart = new Date(Date.now() - 40 * 60_000)
const openDayKey = dayKeyOf(openStart)
const openRow = (await post('/events', {
  action: 'add',
  event: { title: '示例任务丙', date: openDayKey, start: hhmm(openStart), end: '', timeShape: 'open' },
})).event

await check('an open-ended row is stored without an invented end', () => {
  if (openRow.end !== '') throw new Error(`an end was fabricated: ${openRow.end}`)
  if (openRow.timeShape !== 'open') throw new Error(`timeShape=${openRow.timeShape}`)
  return `${openRow.title} @ ${openRow.start}, no end`
})

const openDay = await api('/snapshot?day=' + openDayKey)
await check('an open row stays in progress past the hour it did not have', () => {
  // Started 40 minutes ago. Under the old derived end it would already be over.
  const row = openDay.day.events.find((event) => event.id === openRow.id)
  if (row === undefined) throw new Error(`the open row is not on ${openDayKey}`)
  if (row.phase !== 'current') throw new Error(`phase=${row.phase}, expected current`)
  if (row.minutesUntilEnd !== null) throw new Error(`a non-existent end was reported as ${row.minutesUntilEnd} minutes away`)
  return `${row.title} is current with no end`
})

await check('an open row does not swallow the rest of the day', () => {
  // This is the visible bug in the screenshot: "10:00 · 剩余 89 分钟 · 提交课程项目…"
  // while a later appointment existed. `nextEvent` must be that later row, and it
  // must be reachable even though something is in progress right now.
  const current = openDay.currentEvent
  if (current === null) throw new Error('currentEvent is null although a row is in progress')
  if (current.id !== openRow.id) throw new Error(`currentEvent is ${current.title}, not the open row`)
  const next = openDay.nextEvent
  if (next !== null && next.id === openRow.id) {
    throw new Error('nextEvent is the row that is already running')
  }
  // Whenever another row starts later than the open one, it has to be the answer.
  const laterRow = openDay.upcoming.find((event) => event.id !== openRow.id && event.minutesUntilStart > 0)
  if (laterRow !== undefined && next === null) {
    throw new Error(`${laterRow.title} starts later but nextEvent is empty`)
  }
  return `current=${current.title}, next=${next === null ? '(nothing later)' : next.title}`
})

await check('finishing an open row is what ends it', async () => {
  await post('/events', { action: 'done', id: openRow.id, done: true })
  const after = await api('/snapshot?day=' + openDayKey)
  if (after.day.events.some((event) => event.id === openRow.id)) throw new Error('a finished row is still listed')
  if (after.currentEvent !== null && after.currentEvent.id === openRow.id) {
    throw new Error('a finished open row is still reported as in progress')
  }
  await post('/events', { action: 'remove', id: openRow.id })
  return 'done removes it'
})

await check('a shape can be changed back, not only away from a span', async () => {
  // The subtle direction: `span` is a value, not the absence of one. A change
  // accepted and then ignored on the next read is the worst kind — the user is
  // told it saved.
  const row = (await post('/events', {
    action: 'add',
    event: { title: '形式要变回来', date: todayKey, start: '00:01', end: '', timeShape: 'open' },
  })).event
  await post('/events', { action: 'edit', id: row.id, patch: { timeShape: 'span', end: '23:59' } })
  const day = await api('/snapshot?day=' + todayKey)
  const view = day.day.events.find((event) => event.id === row.id)
  if (view === undefined) throw new Error('the row vanished')
  if (view.timeShape !== 'span') throw new Error(`the shape stayed ${view.timeShape}`)
  if (view.effectiveEnd !== '23:59') throw new Error(`the end did not take: ${view.effectiveEnd}`)
  await post('/events', { action: 'remove', id: row.id })
  return 'open -> span, and the end stuck'
})

await check('an open row left over from another day is over, not still running', async () => {
  // Left unbounded, "started yesterday, never ticked done" would report itself as
  // in progress forever — and once it owns `currentEvent`, this morning's real
  // appointment never becomes the answer.
  const yesterday999 = new Date()
  yesterday999.setDate(yesterday999.getDate() - 1)
  const staleDay = dayKeyOf(yesterday999)
  const stale = (await post('/events', {
    action: 'add',
    event: { title: '昨天没点完成的事', date: staleDay, start: '09:00', end: '', timeShape: 'open' },
  })).event
  const today = await api('/snapshot?day=' + todayKey)
  if (today.currentEvent !== null && today.currentEvent.id === stale.id) {
    throw new Error('yesterday’s open row is still masking today’s schedule')
  }
  const staleView = await api('/snapshot?day=' + staleDay)
  const row = staleView.day.events.find((event) => event.id === stale.id)
  if (row !== undefined && row.phase === 'current') throw new Error('a stale open row reports itself as current')
  await post('/events', { action: 'remove', id: stale.id })
  return `stale row is ${row === undefined ? 'gone' : row.phase}`
})

const dueSoon = new Date(Date.now() + 45 * 60_000)
const dueRow = (await post('/events', {
  action: 'add',
  event: { title: '课程项目截止', date: dayKeyOf(dueSoon), start: hhmm(dueSoon), end: '', timeShape: 'due' },
})).event

await check('a deadline row is never "in progress" and never books the clock', async () => {
  const day = await api('/snapshot?day=' + dayKeyOf(dueSoon))
  const row = day.day.events.find((event) => event.id === dueRow.id)
  if (row === undefined) throw new Error(`the deadline is not on ${dayKeyOf(dueSoon)}`)
  if (row.phase !== 'upcoming') throw new Error(`phase=${row.phase}, expected upcoming`)
  if (row.started === true) throw new Error('a deadline was treated as running')
  // A deadline is an instant: it must not carve a span out of the day the way a
  // fabricated end did. The row counts as a row, but contributes no booked time.
  const withoutIt = day.day.stats.totalMinutes
  await post('/events', { action: 'done', id: dueRow.id, done: true })
  const after = await api('/snapshot?day=' + dayKeyOf(dueSoon))
  if (after.day.stats.totalMinutes !== withoutIt) {
    throw new Error(`the deadline booked ${withoutIt - after.day.stats.totalMinutes} minutes of the day`)
  }
  await post('/events', { action: 'remove', id: dueRow.id })
  return `${row.title} upcoming, no span`
})

// ------------------------------------------------------------------ multi-day tasks

const spanStart = new Date(Date.now() - 2 * 86_400_000)
const spanEnd = new Date(Date.now() + 2 * 86_400_000)
const spanStartKey = dayKeyOf(spanStart)
const spanEndKey = dayKeyOf(spanEnd)
const beforeSpan = await api('/snapshot')
const spanRow = (await post('/events', {
  action: 'add-span',
  span: { title: '示例任务', startDate: spanStartKey, endDate: spanEndKey },
})).span

await check('a multi-day task is one record with a day count, not five rows', async () => {
  if (spanRow === undefined || spanRow.id === undefined) throw new Error('add-span returned no span')
  const snapshot = await api('/snapshot?day=' + dayKeyOf(new Date()))
  const span = snapshot.spans.find((entry) => entry.id === spanRow.id)
  if (span === undefined) throw new Error('the span is not in the day it covers')
  // Today is the middle of a five-day run that began two days ago.
  if (span.totalDays !== 5) throw new Error(`totalDays=${span.totalDays}`)
  if (span.dayIndex !== 3) throw new Error(`dayIndex=${span.dayIndex}, expected 3`)
  if (span.leftDays !== 2) throw new Error(`leftDays=${span.leftDays}, expected 2`)
  if (span.phase !== 'current') throw new Error(`phase=${span.phase}`)
  // The day's own schedule is untouched: a span is not a row in it, so it cannot
  // inflate the counts, the booked minutes or the free-slot search.
  if (snapshot.day.stats.eventCount !== beforeSpan.day.stats.eventCount) {
    throw new Error('the span leaked into the day stats')
  }
  return `${span.title} day ${span.dayIndex}/${span.totalDays}`
})

await check('the ring over a multi-day task counts days instead of time', async () => {
  const snapshot = await api('/snapshot')
  const clock = snapshot.clock
  // With nothing else on the schedule the ring counts days. If a commitment is
  // still ahead inside the run the number counts to it (`guard`) and the days
  // stay on the ring — a five-day run must not hide the quiz inside it.
  if (clock.mode !== 'span' && clock.mode !== 'guard') throw new Error(`clock.mode=${clock.mode}`)
  if (clock.days === undefined || clock.days.index !== 3 || clock.days.total !== 5 || clock.days.left !== 2) {
    throw new Error(`clock.days=${JSON.stringify(clock.days)}`)
  }
  if (clock.progress !== 0.6) throw new Error(`clock.progress=${clock.progress}`)
  if (clock.mode === 'span') {
    if (clock.text !== '3/5') throw new Error(`clock.text=${clock.text}`)
    if (clock.caption !== '第 3 天') throw new Error(`clock.caption=${clock.caption}`)
    return `${clock.text} · ${clock.caption}`
  }
  if (!clock.span || clock.span.title !== '示例任务') throw new Error(`guard lost the run: ${JSON.stringify(clock.span)}`)
  if (!clock.guard || !(clock.guard.seconds > 0)) throw new Error(`guard face has no commitment: ${JSON.stringify(clock.guard)}`)
  if (!['后开始', '后截止'].includes(clock.caption)) throw new Error(`guard was captioned ${clock.caption}`)
  return `${clock.title} in ${clock.guard.when} · ring ${clock.days.index}/${clock.days.total}`
})

await check('a commitment inside a run owns the number, and the ring keeps the days', async () => {
  // A five-day run used to own the big number for five days, so a quiz inside it
  // was invisible on the card — the "小环里看不到这个期间要干的事" report.
  const soon = new Date(Date.now() + 5 * 60_000)
  const probe = (await post('/events', {
    action: 'add',
    event: { title: '插入的测验', date: dayKeyOf(soon), start: hhmm(soon), end: hhmm(new Date(soon.getTime() + 30 * 60_000)) },
  })).event
  try {
    const snapshot = await api('/snapshot')
    const clock = snapshot.clock
    const next = snapshot.nextEvent
    if (clock.mode !== 'guard') throw new Error(`clock.mode=${clock.mode}, expected guard`)
    if (next === null) throw new Error('a guard face with no next row')
    if (clock.title !== (next.effectiveTitle || next.title)) throw new Error(`guard names ${clock.title}, next is ${next.title}`)
    if (Math.round(clock.seconds / 60) !== next.minutesUntilStart) {
      throw new Error(`guard counts ${clock.seconds}s, next starts in ${next.minutesUntilStart}min`)
    }
    if (!clock.days || clock.days.index !== 3 || clock.days.total !== 5) throw new Error(`guard lost the days: ${JSON.stringify(clock.days)}`)
    if (!clock.span || clock.span.title !== '示例任务') throw new Error('guard lost the run it belongs to')
    if (!clock.guard || clock.guard.when === '') throw new Error('guard cannot say when')
    const hud = await post('/hud', { action: 'status' })
    if (hud.state.clock.mode !== 'guard') throw new Error(`the HUD got ${hud.state.clock.mode}, the panel got guard`)
    if (hud.state.spanTitle !== '示例任务') throw new Error(`the HUD lost the run's name: ${hud.state.spanTitle}`)
    return `${clock.title} · ${clock.guard.when} · ring ${clock.days.index}/${clock.days.total}`
  } finally {
    await post('/events', { action: 'remove', id: probe.id })
  }
})

await check('a timed row in progress outranks the multi-day task on the ring', async () => {
  // Started this minute: an open row is "current" from its start minute on, and
  // using the same instant for date and clock keeps this true at 00:01 too.
  const soon = new Date()
  const open = (await post('/events', {
    action: 'add',
    event: { title: '正在进行的事', date: dayKeyOf(soon), start: hhmm(soon), end: '', timeShape: 'open' },
  })).event
  const snapshot = await api('/snapshot?day=' + dayKeyOf(soon))
  if (snapshot.clock.mode !== 'event-elapsed') throw new Error(`clock.mode=${snapshot.clock.mode}, expected event-elapsed`)
  // The span is still reported, so the card can say it exists even though the
  // ring is busy — "it vanished because something else had the number".
  if (snapshot.activeSpan === null || snapshot.activeSpan.id !== spanRow.id) throw new Error('the span disappeared from the snapshot')
  await post('/events', { action: 'remove', id: open.id })
  const after = await api('/snapshot')
  // The run comes back — as the day ring, or as `guard` if a row inside it is
  // still ahead. Either way its cells are there and the run is still listed.
  if (after.clock.mode !== 'span' && after.clock.mode !== 'guard') throw new Error(`the ring did not come back: ${after.clock.mode}`)
  if (!after.clock.days || after.clock.days.total !== 5) throw new Error(`the run lost its cells: ${JSON.stringify(after.clock.days)}`)
  return `event first, span still listed (${after.clock.mode})`
})

await check('the calendar carries the band, and the open day carries its span', async () => {
  const snapshot = await api('/snapshot?day=' + dayKeyOf(new Date()))
  const month = snapshot.month
  if (!Array.isArray(month.spans)) throw new Error('month.spans missing')
  const band = month.spans.find((entry) => entry.id === spanRow.id)
  if (band === undefined) throw new Error('the span is not in the month bands')
  if (band.startDate !== spanStartKey || band.endDate !== spanEndKey) throw new Error('the band lost its real ends')
  if (!Array.isArray(month.daySpans) || month.daySpans.length === 0) throw new Error('month.daySpans missing')
  return `${month.spans.length} band(s), ${month.daySpans.length} on the open day`
})

await check('the HUD state names the multi-day task its ring is counting', async () => {
  const hud = await post('/hud', { action: 'status' })
  // `guard` is the same run with a commitment inside it; the run's own fields
  // (spanTitle / currentTitle / currentMeta) have to survive either face.
  if (hud.state.clock.mode !== 'span' && hud.state.clock.mode !== 'guard') {
    throw new Error(`hud clock mode=${hud.state.clock.mode}`)
  }
  if (hud.state.spanTitle !== '示例任务') throw new Error(`spanTitle=${hud.state.spanTitle}`)
  if (hud.state.currentTitle !== '示例任务') throw new Error(`currentTitle=${hud.state.currentTitle}`)
  if (!/第 3\/5 天/.test(hud.state.currentMeta)) throw new Error(`currentMeta=${hud.state.currentMeta}`)
  return hud.state.currentMeta
})

await check('moving the first day of a span carries its length', async () => {
  const moved = dayKeyOf(new Date(Date.now() - 86_400_000))
  await post('/events', { action: 'edit-span', id: spanRow.id, patch: { startDate: moved } })
  const snapshot = await api('/snapshot?day=' + dayKeyOf(new Date()))
  const span = snapshot.spans.find((entry) => entry.id === spanRow.id)
  if (span === undefined) throw new Error('the span vanished after the edit')
  if (span.startDate !== moved) throw new Error(`startDate=${span.startDate}`)
  if (span.totalDays !== 5) throw new Error(`the length changed to ${span.totalDays} days`)
  // Restore, so the remaining checks describe the same run.
  await post('/events', { action: 'edit-span', id: spanRow.id, patch: { startDate: spanStartKey, endDate: spanEndKey } })
  return '5 days kept'
})

await check('a span that has not started does not take the ring', async () => {
  const future = new Date(Date.now() + 3 * 86_400_000)
  const later = (await post('/events', {
    action: 'add-span',
    span: { title: '下周的出差', startDate: dayKeyOf(future), endDate: dayKeyOf(new Date(future.getTime() + 2 * 86_400_000)) },
  })).span
  const snapshot = await api('/snapshot?day=' + dayKeyOf(future))
  if (snapshot.spans.length !== 1 || snapshot.spans[0].phase !== 'upcoming') throw new Error('the upcoming span is not listed as upcoming')
  if (snapshot.spans[0].dayIndex !== 0) throw new Error(`dayIndex=${snapshot.spans[0].dayIndex} for a span that has not started`)
  const today = await api('/snapshot')
  if (today.clock.mode === 'span' && today.clock.id === later.id) throw new Error('an unstarted span took the ring')
  await post('/events', { action: 'remove-span', id: later.id })
  return 'upcoming · ring untouched'
})

await check('a span without dates is refused instead of being stored as today', async () => {
  const refused = await apiAllowFailure('/events', { action: 'add-span', span: { title: '没有日期' } })
  if (refused.ok !== false) throw new Error('a date-less span was accepted')
  if (!/日期/.test(String(refused.error))) throw new Error(`error=${refused.error}`)
  return refused.error
})

await check('finishing a multi-day task ends the whole run at once', async () => {
  await post('/events', { action: 'done-span', id: spanRow.id })
  const snapshot = await api('/snapshot?day=' + dayKeyOf(new Date()))
  if (snapshot.spans.some((entry) => entry.id === spanRow.id)) throw new Error('the finished span is still on the day')
  if (snapshot.clock.mode === 'span') throw new Error('a finished span still owns the ring')
  const month = snapshot.month
  if (month.spans.some((entry) => entry.id === spanRow.id)) throw new Error('the finished band is still on the calendar')
  const exported = await api('/export')
  if (!Array.isArray(exported.spans)) throw new Error('the backup does not carry spans')
  if (!exported.spans.some((entry) => entry.id === spanRow.id && entry.done === true)) {
    throw new Error('the finished span is not in the backup')
  }
  return 'one press, whole run gone'
})

await check('a span is normalised when its two ends arrive the wrong way round', async () => {
  const later = dayKeyOf(new Date(Date.now() + 6 * 86_400_000))
  const earlier = dayKeyOf(new Date(Date.now() + 4 * 86_400_000))
  const created = (await post('/events', {
    action: 'add-span',
    span: { title: '倒着填的', startDate: later, endDate: earlier },
  })).span
  if (created.startDate !== earlier || created.endDate !== later) {
    throw new Error(`stored as ${created.startDate} – ${created.endDate}`)
  }
  await post('/events', { action: 'remove-span', id: created.id })
  return `${created.startDate} – ${created.endDate}`
})

await check('a multi-day task with a daily window books that time on every day', async () => {
  // A past day with nothing else on it, so the delta is the window and nothing
  // else. `statsFor` is deterministic for a day that is not today.
  const past = new Date(Date.now() - 3 * 86_400_000)
  const when = dayKeyOf(past)
  const before = (await api('/snapshot?day=' + when)).day.stats.totalMinutes
  const created = (await post('/events', {
    action: 'add-span',
    span: { title: '复习周', startDate: when, endDate: when, start: '09:00', end: '11:00' },
  })).span
  if (created.start !== '09:00' || created.end !== '11:00') throw new Error(`window=${created.start}-${created.end}`)
  const snapshot = await api('/snapshot?day=' + when)
  const span = snapshot.spans.find((entry) => entry.id === created.id)
  if (span === undefined) throw new Error('the windowed span is not on its day')
  if (span.hasWindow !== true || span.windowStart !== '09:00' || span.windowEnd !== '11:00') {
    throw new Error(`window fields=${JSON.stringify({ hasWindow: span.hasWindow, start: span.windowStart, end: span.windowEnd })}`)
  }
  if (snapshot.day.stats.totalMinutes - before !== 120) {
    throw new Error(`the window booked ${snapshot.day.stats.totalMinutes - before} minutes, expected 120`)
  }
  if (snapshot.day.stats.spanWindowCount !== 1) throw new Error(`spanWindowCount=${snapshot.day.stats.spanWindowCount}`)
  // It is still not a day row: the window is booked time, not an event.
  if (snapshot.day.events.some((event) => event.title === '复习周')) throw new Error('the span leaked into the day rows')
  await post('/events', { action: 'remove-span', id: created.id })
  return '120 分钟 · 仍然不是一条日程'
})

await check('a windowless multi-day task books no time at all', async () => {
  const past = new Date(Date.now() - 4 * 86_400_000)
  const when = dayKeyOf(past)
  const before = (await api('/snapshot?day=' + when)).day.stats.totalMinutes
  const created = (await post('/events', {
    action: 'add-span',
    span: { title: '没时段的示例任务', startDate: when, endDate: when },
  })).span
  const after = (await api('/snapshot?day=' + when)).day.stats.totalMinutes
  if (after !== before) throw new Error(`a windowless span booked ${after - before} minutes`)
  await post('/events', { action: 'remove-span', id: created.id })
  return '0 分钟'
})

// ------------------------------------------------------------------ repeating

/** The next date on the given weekday (today when it already is that weekday). */
function nextWeekday(target) {
  const date = new Date()
  date.setDate(date.getDate() + ((target - date.getDay() + 7) % 7))
  return date
}

const seriesStart = nextWeekday(1)
const seriesEnd = new Date(seriesStart)
seriesEnd.setDate(seriesEnd.getDate() + 13)
const seriesCreated = await post('/events', {
  action: 'add-series',
  series: {
    title: '示例课程二',
    start: '09:00',
    end: '10:30',
    from: dayKeyOf(seriesStart),
    to: dayKeyOf(seriesEnd),
    weekdays: [1, 3],
  },
})

await check('a repeating row becomes one real row per occurrence', async () => {
  if (seriesCreated.ok !== true) throw new Error('ok was not true')
  const series = seriesCreated.series
  if (series === undefined || series.id === undefined) throw new Error('no series returned')
  // A fortnight of Mondays and Wednesdays is four occurrences.
  if (seriesCreated.rows !== 4) throw new Error(`rows=${seriesCreated.rows}, expected 4`)
  const exported = await api('/export')
  const rows = exported.events.filter((event) => event.seriesId === series.id)
  if (rows.length !== 4) throw new Error(`exported ${rows.length} occurrences`)
  for (const row of rows) {
    // Each occurrence is an ordinary event — that is the whole reason the rest of
    // the app needed no changes: timeline, reminders, stats, calendar all apply.
    if (row.source?.sheet !== '重复日程') throw new Error(`sheet=${row.source?.sheet}`)
    if (row.timeShape !== 'span' || row.start !== '09:00' || row.end !== '10:30') throw new Error('occurrence shape lost')
  }
  const days = rows.map((row) => row.date).sort()
  if (days[0] !== dayKeyOf(seriesStart)) throw new Error(`first occurrence is ${days[0]}`)
  return `${rows.length} occurrences, ${days[0]} → ${days[days.length - 1]}`
})

await check('a repeating occurrence is an ordinary row: it has a phase and can be edited alone', async () => {
  const firstDay = dayKeyOf(seriesStart)
  const snapshot = await api(`/snapshot?day=${firstDay}`)
  const row = snapshot.day.events.find((event) => event.seriesId === seriesCreated.series.id)
  if (row === undefined) throw new Error('the occurrence is not on its day')
  if (row.phase === 'undated') throw new Error('the occurrence has no phase')
  await post('/events', { action: 'edit', id: row.id, patch: { start: '10:00' } })
  const after = await api(`/snapshot?day=${firstDay}`)
  const updated = after.day.events.find((event) => event.id === row.id)
  if (updated.effectiveStart !== '10:00') throw new Error(`start=${updated.effectiveStart}`)
  // The correction is an override on one row; its siblings keep the rule's time.
  const exported = await api('/export')
  const siblings = exported.events.filter((event) => event.seriesId === row.seriesId && event.id !== row.id)
  if (siblings.some((event) => event.start !== '09:00')) throw new Error('editing one occurrence moved the others')
  return 'one row corrected, the rest untouched'
})

await check('deleting one occurrence skips it, even when the rule is re-materialised', async () => {
  const exported = await api('/export')
  const rows = exported.events
    .filter((event) => event.seriesId === seriesCreated.series.id)
    .sort((left, right) => left.date.localeCompare(right.date))
  const skipped = rows[1]
  if (skipped === undefined) throw new Error('the series has no second occurrence to skip')
  await post('/events', { action: 'remove', id: skipped.id })
  // Editing the rule rewrites every occurrence; the skipped day must stay gone.
  await post('/events', { action: 'edit-series', id: seriesCreated.series.id, patch: { title: '示例课程二（复习）' } })
  const after = await api('/export')
  const remaining = after.events.filter((event) => event.seriesId === seriesCreated.series.id)
  if (remaining.some((event) => event.date === skipped.date)) throw new Error('the skipped occurrence came back')
  if (remaining.length !== 3) throw new Error(`remaining=${remaining.length}`)
  if (remaining.some((event) => event.title !== '示例课程二（复习）')) throw new Error('the rule edit did not reach the occurrences')
  return `${skipped.date} stays skipped`
})

await check('stopping the rule removes every occurrence it wrote', async () => {
  const stopped = await post('/events', { action: 'stop-series', id: seriesCreated.series.id })
  if (stopped.ok !== true) throw new Error('ok was not true')
  const exported = await api('/export')
  if (exported.events.some((event) => event.seriesId === seriesCreated.series.id)) throw new Error('rows survived the stop')
  if (!Array.isArray(exported.series)) throw new Error('the backup has no series list')
  if (exported.series.some((series) => series.id === seriesCreated.series.id)) throw new Error('the stopped rule is still in the backup')
  return 'rule + rows gone'
})

// ------------------------------------------------------------------ timer

const idle = await api('/timer')
await check('GET /timer returns the idle state', () => {
  if (idle.timer.phase !== 'idle' || idle.timer.running !== false) {
    throw new Error(`phase=${idle.timer.phase} running=${idle.timer.running}`)
  }
  return `remainingMs=${idle.timer.remainingMs}`
})

const started = await post('/timer', { action: 'start', phase: 'focus', subject: '示例复习' })
await check('POST /timer start begins a focus phase', () => {
  const timer = started.timer
  if (timer.phase !== 'focus' || timer.running !== true) throw new Error(`${timer.phase}/${timer.running}`)
  if (timer.subject !== '示例复习') throw new Error(`subject=${timer.subject}`)
  const expectedMs = timer.config.focusMinutes * 60_000
  if (Math.abs(timer.endsAt - timer.startedAt - expectedMs) > 1000) throw new Error('endsAt does not match the focus length')
  return `${timer.subject} for ${timer.config.focusMinutes} min`
})

await new Promise((done) => setTimeout(done, 1100))
const paused = await post('/timer', { action: 'pause' })
await check('POST /timer pause freezes the remaining time', () => {
  const timer = paused.timer
  if (timer.running !== false) throw new Error('still running')
  const expected = timer.config.focusMinutes * 60_000
  if (timer.remainingMs >= expected) throw new Error(`remaining did not decrease: ${timer.remainingMs}`)
  if (timer.endsAt !== null) throw new Error('endsAt should be cleared')
  return `remaining=${Math.round(timer.remainingMs / 1000)}s`
})

const resumed = await post('/timer', { action: 'resume' })
await check('POST /timer resume restarts from the frozen remainder', () => {
  const timer = resumed.timer
  if (timer.running !== true) throw new Error('not running')
  const expected = timer.config.focusMinutes * 60_000
  if (timer.endsAt - Date.now() >= expected) throw new Error('resume did not preserve the remainder')
  return `endsAt in ${Math.round((timer.endsAt - Date.now()) / 1000)}s`
})

const skipped = await post('/timer', { action: 'skip' })
await check('POST /timer skip advances the cycle', () => {
  const timer = skipped.timer
  if (timer.phase !== 'short' && timer.phase !== 'long') throw new Error(`phase=${timer.phase}`)
  if (timer.completedToday !== 1) throw new Error(`completedToday=${timer.completedToday}`)
  return `${timer.phase}, completedToday=${timer.completedToday}`
})

const timerReset = await post('/timer', { action: 'reset' })
await check('POST /timer reset returns to idle', () => {
  if (timerReset.timer.phase !== 'idle') throw new Error(`phase=${timerReset.timer.phase}`)
  if (timerReset.timer.remainingMs !== 0) throw new Error(`remainingMs=${timerReset.timer.remainingMs}`)
  return 'idle'
})

// ------------------------------------------------------------------ settings

const settingsPayload = await api('/settings')
await check('GET /settings merges over the defaults', () => {
  const settings = settingsPayload.settings
  if (settings.profile.name !== '张三') throw new Error(`name=${settings.profile.name}`)
  if (!settings.profile.aliases.includes('张老师')) throw new Error('aliases lost')
  if (settings.pomodoro.focusMinutes !== 25) throw new Error('default focus length lost')
  if (settings.workbook.importHorizonDays !== 30) throw new Error('default horizon lost')
  return `name=${settings.profile.name} offsets=${settings.reminders.offsetsMinutes.join(',')}`
})

await post('/settings', { settings: { pomodoro: { focusMinutes: 45 } } })
const reread = await api('/settings')
await check('POST /settings persists an override without dropping siblings', () => {
  if (reread.settings.pomodoro.focusMinutes !== 45) throw new Error(`focusMinutes=${reread.settings.pomodoro.focusMinutes}`)
  if (reread.settings.pomodoro.shortBreakMinutes !== 5) throw new Error('the deep merge dropped a sibling default')
  return 'focusMinutes=45, shortBreakMinutes kept at 5'
})

// ------------------------------------------------------------------ assistant (rules)

// The companion answers from the built-in rules first, with the model switched
// off, so these assertions test the rule engine's grounding rather than whatever
// a stub happened to say. The model path gets its own section below.
await post('/settings', { settings: { assistant: { useModel: false } } })

const brief = await post('/assistant', { action: 'brief' })
await check('POST /assistant brief answers from the loaded schedule', () => {
  const reply = brief.reply
  if (typeof reply.speak !== 'string' || reply.speak === '') throw new Error('speak was empty')
  if (!Array.isArray(reply.chips) || reply.chips.length === 0) throw new Error('no follow-up chips')
  const combined = reply.speak + reply.detail
  const known = ['示例课程二', '临近事件', '项目周会', '别人的会']
  if (!known.some((title) => combined.includes(title))) {
    throw new Error(`answer does not mention a real event: ${reply.speak}`)
  }
  return reply.speak
})

await check('POST /assistant prep lists a checklist for the next event', async () => {
  const prep = await post('/assistant', { action: 'prep' })
  const combined = prep.reply.speak + prep.reply.detail
  // Which event is "next" depends on the hour — after 23:00 the nearest one is on
  // tomorrow's date. The property under test is that prep grounds itself in the
  // event the snapshot actually reports as next, not a fixed title.
  const nextTitle = (await api('/snapshot')).nextEvent?.title
  if (nextTitle === undefined) throw new Error('the snapshot reports no next event')
  if (!combined.includes(nextTitle) && !combined.includes('没有日程')) {
    throw new Error(`prep spoke about ${prep.reply.speak}, but next is ${nextTitle}`)
  }
  if (!prep.reply.detail.includes('1.')) throw new Error('no numbered checklist')
  return `${prep.reply.speak} (next=${nextTitle})`
})

await check('POST /assistant answers a free-form question about a known event', async () => {
  // Ask about an event that is definitely on the queried day, so the answer does
  // not depend on where midnight falls. The day goes in the **query string**:
  // `post()` puts its second argument in the body, and the host reads the
  // projection from the URL, so `{ day }` in the body selects nothing. Late at
  // night the fixtures land on tomorrow, and this asked about today.
  const day = dayKeyOf(soon)
  const asked = await api('/assistant?day=' + day, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'ask', question: '示例课程二在哪' }),
  })
  if (asked.reply.speak.includes('暂时只能')) throw new Error('the mention was not matched')
  if (!(asked.reply.detail + asked.reply.speak).includes('示例课程二')) {
    throw new Error(`the answer does not mention the event: ${asked.reply.speak}`)
  }
  return asked.reply.speak
})

await check('POST /assistant explains the reminder ladder from settings', async () => {
  const answer = await post('/assistant', { action: 'ask', question: '提醒是怎么设置的？' })
  if (!answer.reply.speak.includes('提醒')) throw new Error(answer.reply.speak)
  return answer.reply.speak.slice(0, 60)
})

await check('POST /assistant gap finds a focus window', async () => {
  const gap = await post('/assistant', { action: 'gap' })
  if (typeof gap.reply.speak !== 'string' || gap.reply.speak === '') throw new Error('empty gap answer')
  return gap.reply.speak
})

await check('prep describes an in-flight event as running, never as upcoming', async () => {
  // An event that started a few minutes ago is the case that used to answer
  // "已过 3 分钟开始" — a sentence that cannot be true of the next thing starting.
  // The fixture set already contains one such event after 23:30, so rather than
  // adding a second, this asserts on whatever the snapshot reports as nearest.
  const snapshot = await api('/snapshot')
  const nearest = snapshot.nextEvent
  if (nearest === null) return 'no upcoming event to inspect'
  if (nearest.isCurrent !== true) {
    return `the nearest event (${nearest.title}) has not started yet; nothing in flight to check`
  }
  const prep = await post('/assistant', { action: 'prep' })
  const answer = prep.reply.speak + prep.reply.detail
  if (/已过\s*\d+\s*分钟开始/.test(answer)) {
    throw new Error(`prep called an in-flight event "starting in the past": ${prep.reply.speak}`)
  }
  if (!prep.reply.speak.includes(nearest.title)) {
    throw new Error(`prep did not speak about the in-flight event: ${prep.reply.speak}`)
  }
  if (!prep.reply.speak.includes('正在进行')) {
    throw new Error(`prep did not describe it as running: ${prep.reply.speak}`)
  }
  return prep.reply.speak
})

// ------------------------------------------------------------------ assistant (model)

await post('/settings', { settings: { assistant: { useModel: true } } })

await check('the assistant reports its mode before being asked anything', async () => {
  const status = await post('/assistant', { action: 'status' })
  if (status.status?.mode !== 'model') throw new Error(`mode=${status.status?.mode} (${status.status?.detail})`)
  if (!String(status.status.detail).includes('demo-provider')) throw new Error(`detail=${status.status.detail}`)
  return status.status.detail
})

await check('a question is answered by the model when one is available', async () => {
  modelStub.calls.length = 0
  modelStub.answer = '项目周会在线上腾讯会议，18 分钟后开始，先把上次的结论翻出来。'
  const answer = await post('/assistant', { action: 'ask', question: '项目周会我该准备什么？' })
  if (answer.reply.mode !== 'model') throw new Error(`mode=${answer.reply.mode} (${JSON.stringify(answer.reply.fallback)})`)
  if (!answer.reply.speak.includes('腾讯会议')) throw new Error(`speak=${answer.reply.speak}`)
  if (modelStub.calls.length !== 1) throw new Error(`the model was called ${modelStub.calls.length} times`)
  return answer.reply.speak
})

await check('the model receives the schedule as grounding context', async () => {
  const call = modelStub.calls[0]
  if (call === undefined) throw new Error('no recorded call')
  if (call.provider !== 'demo-provider' || call.model !== 'demo-model') {
    throw new Error(`route=${call.provider}/${call.model}`)
  }
  if (typeof call.system !== 'string' || !call.system.includes('Orbyt')) throw new Error('system prompt missing')
  for (const needle of ['示例课程二', '今日日程', '关注的人']) {
    if (!call.system.includes(needle)) throw new Error(`grounding context is missing ${needle}`)
  }
  if (!Array.isArray(call.messages) || call.messages.length === 0) throw new Error('no messages')
  const last = call.messages[call.messages.length - 1]
  if (last.role !== 'user' || last.content?.[0]?.text !== '项目周会我该准备什么？') {
    throw new Error(`last message=${JSON.stringify(last)}`)
  }
  if (call.reasoningEffort !== 'max') throw new Error(`reasoningEffort=${call.reasoningEffort}`)
  if (call.signal === undefined) throw new Error('no cancellation signal was passed')
  return `${call.system.length} char context, ${call.messages.length} messages`
})

await check('history shaping drops junk and never opens on an assistant turn', async () => {
  await post('/assistant', {
    action: 'ask',
    question: '那第二件事呢？',
    history: [
      { role: 'assistant', text: '这条开场白不该被当成我说过的话' },
      { role: 'user', text: '今天有什么？' },
      { role: 'tool', text: 'this role must be dropped' },
      { role: 'user', text: '   ' },
      { role: 'assistant', text: '有示例课程二和项目周会。' },
    ],
  })
  const call = modelStub.calls[modelStub.calls.length - 1]
  const roles = call.messages.map((message) => message.role)
  if (roles[0] !== 'user') throw new Error(`the first turn is ${roles[0]}; providers reject that`)
  if (roles.length !== 3) throw new Error(`roles=${roles.join(',')} (junk turns were not filtered)`)
  if (roles[1] !== 'assistant' || roles[2] !== 'user') throw new Error(`role order=${roles.join(',')}`)
  if (JSON.stringify(call.messages).includes('开场白')) throw new Error('a leading assistant turn survived')
  return roles.join(' -> ')
})

await check('the chips come from the rule engine even on a model answer', async () => {
  const answer = await post('/assistant', { action: 'focus', minutes: 25 })
  if (answer.reply.mode !== 'model') throw new Error(`mode=${answer.reply.mode}`)
  if (!Array.isArray(answer.reply.chips) || answer.reply.chips.length === 0) {
    throw new Error('no follow-up chips were supplied')
  }
  return answer.reply.chips.join(' / ')
})

await check('a throwing model falls back to the rule engine', async () => {
  modelStub.fail = 'throw'
  const answer = await post('/assistant', { action: 'brief' })
  modelStub.fail = null
  if (answer.reply.mode !== 'local') throw new Error(`mode=${answer.reply.mode}`)
  if (answer.reply.fallback?.reason !== 'threw') throw new Error(`fallback=${JSON.stringify(answer.reply.fallback)}`)
  if (typeof answer.reply.speak !== 'string' || answer.reply.speak === '') throw new Error('no local answer')
  return `${answer.reply.fallback.reason}: ${answer.reply.speak.slice(0, 30)}`
})

await check('a model error finish falls back to the rule engine', async () => {
  modelStub.fail = 'error-finish'
  const answer = await post('/assistant', { action: 'brief' })
  modelStub.fail = null
  if (answer.reply.mode !== 'local') throw new Error(`mode=${answer.reply.mode}`)
  if (answer.reply.fallback?.reason !== 'model-error') throw new Error(`fallback=${JSON.stringify(answer.reply.fallback)}`)
  if (!String(answer.reply.fallback.detail).includes('rate limited')) throw new Error(`detail=${answer.reply.fallback.detail}`)
  return answer.reply.fallback.detail
})

await check('an empty model answer falls back instead of showing nothing', async () => {
  modelStub.fail = 'empty'
  const answer = await post('/assistant', { action: 'brief' })
  modelStub.fail = null
  if (answer.reply.mode !== 'local') throw new Error(`mode=${answer.reply.mode}`)
  if (answer.reply.fallback?.reason !== 'empty') throw new Error(`fallback=${JSON.stringify(answer.reply.fallback)}`)
  if (answer.reply.speak === '') throw new Error('the panel would have rendered an empty bubble')
  return answer.reply.speak.slice(0, 30)
})

await check('the model can be switched off, and the panel is told why', async () => {
  await post('/settings', { settings: { assistant: { useModel: false } } })
  const status = await post('/assistant', { action: 'status' })
  if (status.status?.mode !== 'local') throw new Error(`mode=${status.status.mode}`)
  if (status.status.reason !== 'disabled') throw new Error(`reason=${status.status.reason}`)
  const answer = await post('/assistant', { action: 'brief' })
  if (answer.reply.mode !== 'local') throw new Error(`mode=${answer.reply.mode}`)
  if (answer.reply.fallback?.reason !== 'disabled') throw new Error(`fallback=${JSON.stringify(answer.reply.fallback)}`)
  await post('/settings', { settings: { assistant: { useModel: true } } })
  return status.status.detail
})

await check('a composition without the model service degrades cleanly', async () => {
  const saved = services.llm
  delete services.llm
  const status = await post('/assistant', { action: 'status' })
  services.llm = saved
  if (status.status?.mode !== 'local') throw new Error(`mode=${status.status.mode}`)
  if (status.status.reason !== 'no-service') throw new Error(`reason=${status.status.reason}`)
  return status.status.detail
})

await check('the feed records which brain answered', async () => {
  const feed = await api('/feed')
  const ai = feed.feed.filter((entry) => entry.kind === 'ai')
  if (ai.length === 0) throw new Error('no ai entries')
  const byModel = ai.filter((entry) => String(entry.body).includes('生成'))
  const byRules = ai.filter((entry) => String(entry.body).includes('内置规则'))
  if (byModel.length === 0) throw new Error('no model-attributed entry')
  if (byRules.length === 0) throw new Error('no rule-attributed entry')
  return `${byModel.length} model / ${byRules.length} local`
})

// ------------------------------------------------------------------ feed & export

const feed = await api('/feed')
await check('GET /feed returns newest-first activity', () => {
  if (feed.feed.length === 0) throw new Error('feed is empty')
  const seqs = feed.feed.map((entry) => entry.seq)
  for (let i = 1; i < seqs.length; i += 1) {
    if (seqs[i] >= seqs[i - 1]) throw new Error(`feed is not newest-first: ${seqs.join(',')}`)
  }
  return `${feed.feed.length} entries, kinds=${[...new Set(feed.feed.map((entry) => entry.kind))].join(',')}`
})

const exported = await api('/export')
await check('GET /export returns the durable state', () => {
  // Counted from the fixtures rather than written down: the probe rows the checks
  // above add are removed again, so what is left is exactly what this run added.
  if (exported.events.length !== added.length) {
    throw new Error(`exported ${exported.events.length} events, the run added ${added.length}: ${exported.events.map((event) => event.title).join(', ')}`)
  }
  if (exported.settings.profile.name !== '张三') throw new Error('settings missing from the export')
  return `${exported.events.length} events, exportedAt=${exported.exportedAt.slice(0, 19)}`
})

// ------------------------------------------------------------------ hud

const hud = await post('/hud', { action: 'status' })
await check('POST /hud reports the floating-window state without spawning it', () => {
  if (hud.ok !== true) throw new Error(`ok=${hud.ok} error=${hud.error}`)
  if (typeof hud.running !== 'boolean') throw new Error('running is not a boolean')
  if (hud.running !== false) throw new Error('a status probe must not start the widget')
  if (hud.state === undefined) throw new Error('hud state missing')
  return `running=${hud.running} phase=${hud.state.phase} next=${hud.state.nextTitle}`
})

await check('the HUD state mirrors the live snapshot', () => {
  // The pinned fixture, not a count: every other row is "now + N" and slides onto
  // tomorrow late in the evening, so counting would measure the clock.
  if (!hud.state.eventsToday.some((row) => row.title === '今天的固定日程')) {
    throw new Error(`today's row is missing from the HUD: ${hud.state.eventsToday.map((row) => row.title).join('/') || '(none)'}`)
  }
  if (hud.state.eventCount !== hud.state.eventsToday.length && hud.state.eventCount > 12) {
    throw new Error(`eventCount=${hud.state.eventCount} but ${hud.state.eventsToday.length} rows were sent`)
  }
  if (hud.state.ownerNames.join('/') !== '张三/张老师') throw new Error('owner names missing from the HUD state')
  if (!Array.isArray(hud.state.eventsToday)) throw new Error('eventsToday missing')
  if (hud.state.phase !== 'idle') throw new Error(`phase=${hud.state.phase} after the timer reset`)
  if (hud.state.totalSeconds !== 0) throw new Error(`an idle timer should report 0 total seconds, got ${hud.state.totalSeconds}`)
  return `${hud.state.eventCount} events, titles=${hud.state.eventsToday.map((row) => row.title).join('/')}`
})

await check('the HUD state carries the live countdown once the timer runs', async () => {
  await post('/timer', { action: 'start', phase: 'focus', subject: '悬浮窗联动' })
  const live = await post('/hud', { action: 'status' })
  if (live.state.phase !== 'focus') throw new Error(`phase=${live.state.phase}`)
  if (live.state.totalSeconds !== 45 * 60) throw new Error(`totalSeconds=${live.state.totalSeconds}, expected the 45-minute override`)
  if (live.state.remainingSeconds <= 0 || live.state.remainingSeconds > live.state.totalSeconds) {
    throw new Error(`remainingSeconds=${live.state.remainingSeconds}`)
  }
  if (live.state.subject !== '悬浮窗联动') throw new Error(`subject=${live.state.subject}`)
  await post('/timer', { action: 'reset' })
  return `focus ${live.state.remainingSeconds}s / ${live.state.totalSeconds}s`
})

await check('an unknown HUD action is refused instead of starting the widget', async () => {
  const refused = await apiAllowFailure('/hud', { action: 'nonsense' })
  if (refused.ok !== false) throw new Error('an unknown action was accepted')
  if (!String(refused.error).includes('nonsense')) throw new Error(`error=${refused.error}`)
  const after = await post('/hud', { action: 'status' })
  if (after.running !== false) throw new Error('the widget was started by an invalid request')
  return refused.error
})

// ------------------------------------------------------------------ the clock face
//
// "00:00 forever" was the complaint: the capsule drew the pomodoro's remaining
// time and nothing else, so with no focus session running it showed a number that
// meant "not running" dressed up as information. `clockFaceOf` decides what that
// number should be, and every branch is a different answer.

await check('the clock face says what it counts, not just how much', async () => {
  const face = (await api('/snapshot')).clock
  if (face === undefined || face === null) throw new Error('the snapshot carries no clock face')
  for (const key of ['mode', 'text', 'short', 'tiny', 'scale', 'caption', 'progress', 'direction']) {
    if (face[key] === undefined) throw new Error(`the clock face is missing ${key}`)
  }
  // The bug: whatever the state, the widget was handed the pomodoro's `00:00`.
  if (face.mode !== 'timer' && face.text === '00:00') {
    throw new Error('a schedule state still reports the old meaningless 00:00')
  }
  if (!['timer', 'interrupt', 'event-end', 'event-elapsed', 'next', 'idle'].includes(face.mode)) {
    throw new Error(`unknown clock mode ${face.mode}`)
  }
  if (!['time', 'word', 'day', 'none'].includes(face.scale)) throw new Error(`unknown clock scale ${face.scale}`)
  return `${face.mode} · ${face.short || '(widget formats)'} ${face.caption}`
})

await check('a countdown past a day is said in days, not in hours', async () => {
  // The reported defect: a row three and a half days out drew `86:42`. Hours were
  // the only unit the face had, so a distance nobody budgets in was the only thing
  // it could say. Three widths, because three surfaces have three rooms.
  //
  // The face answers with the *nearest* upcoming row, so the fixtures already on
  // the schedule have to stand aside for the duration of the probe — otherwise
  // this measures "now + 11 minutes" and always sees a clock.
  const parked = (await api('/events')).events.filter((row) => row.date !== '' && row.start !== '')
  for (const row of parked) await post('/events', { action: 'done', id: row.id, done: true })
  // A fixed distance, not a fixed clock time: "three days out at 21:30" is 2.97
  // days when the suite runs at 22:05 and reads as "2 天", which made this test
  // fail by the hour it was started at.
  const nextDay = new Date(Date.now() + 84 * 3_600_000)
  let probe = null
  try {
    probe = (await post('/events', {
      action: 'add',
      event: { title: '三天后的值班', date: dayKeyOf(nextDay), start: hhmm(nextDay), person: '张三' },
    })).event
    const face = (await api('/snapshot')).clock
    if (face.mode !== 'next') throw new Error(`clock mode=${face.mode}, expected next`)
    if (face.scale !== 'day') throw new Error(`clock scale=${face.scale}, expected day (text=${face.text})`)
    if (/^\d+:\d\d$/.test(face.text)) throw new Error(`the face still counts hours past a day: ${face.text}`)
    for (const [key, pattern] of [
      ['text', /^\d+ 天( \d+ 小时)?$/],
      ['short', /^\d+天(\d+时)?$/],
      ['tiny', /^\d+天$/],
    ]) {
      if (!pattern.test(face[key])) throw new Error(`the ${key} form is not a day count: ${face[key]}`)
    }
    // The three widths say the same thing: only the units are abbreviated.
    const days = Number(/^(\d+)天/.exec(face.short)[1])
    if (days < 3 || days > 4) throw new Error(`a row ${Math.round((nextDay - Date.now()) / 3.6e6)}h out was read as ${days} days`)
    if (!face.text.startsWith(`${days} 天`)) throw new Error(`text=${face.text} disagrees with short=${face.short}`)
    return `${face.text} / ${face.short} / ${face.tiny}`
  } finally {
    if (probe !== null) await post('/events', { action: 'remove', id: probe.id })
    for (const row of parked) await post('/events', { action: 'reset', id: row.id })
  }
})

await check('a countdown inside a day is a duration with units, not a colon', async () => {
  const soon = new Date(Date.now() + 210_000)
  const face = (await api('/snapshot?day=' + dayKeyOf(soon))).clock
  // The reported defect: `3:52` — three hours fifty-two, or three minutes
  // fifty-two, or 3:52 on a clock? The colon cannot say, so a schedule duration
  // now carries its units and `time` is only the pomodoro's stopwatch.
  if (face.scale === 'word') {
    for (const key of ['text', 'short', 'tiny']) {
      if (String(face[key]).includes(':')) throw new Error(`a duration still draws a clock: ${key}=${face[key]}`)
      if (!/[秒分时]/.test(face[key])) throw new Error(`the ${key} form carries no unit: ${face[key]}`)
    }
    if (face.text === face.short && face.short === face.tiny) {
      throw new Error(`a word-scale face lost its three widths: ${face.text}`)
    }
    return `${face.text} / ${face.short} / ${face.tiny}`
  }
  // Whatever the fixture is at this instant, the widths must agree with the scale:
  // a clock has one string, a day count has three.
  if (face.scale === 'time' && !(face.text === face.short && face.short === face.tiny)) {
    throw new Error(`a clock published different widths: ${face.text} / ${face.short} / ${face.tiny}`)
  }
  if (face.scale === 'time' && !/^\d{1,2}:\d{2}(:\d{2})?$/.test(face.text)) {
    throw new Error(`a time-scale face is not a clock: ${face.text}`)
  }
  return `${face.scale} · ${face.text}`
})

await check('the clock face and the schedule agree about what is happening', async () => {
  // The face is derived from the same two answers the panel draws, so these have
  // to match: a widget saying "后开始 2:14" while the panel says a row is in
  // progress is the kind of split-brain that made the number untrustworthy.
  const cases = []
  const pomodoro = await post('/timer', { action: 'start', phase: 'focus', subject: '示例任务甲' })
  if (pomodoro.timer.running !== true) throw new Error('the timer did not start')
  const whileFocus = (await api('/snapshot')).clock
  if (whileFocus.mode !== 'timer') throw new Error(`a running pomodoro lost the clock: ${whileFocus.mode}`)
  if (whileFocus.direction !== 'down') throw new Error(`timer direction=${whileFocus.direction}`)
  if (!(whileFocus.totalSeconds > 0)) throw new Error('a pomodoro face with no total to count from')
  cases.push('timer')

  await post('/timer', { action: 'reset' })
  for (const snapshot of [await api('/snapshot'), await api('/snapshot?day=' + todayKey)]) {
    const clock = snapshot.clock
    const current = snapshot.currentEvent
    const next = snapshot.nextEvent
    if (current !== null) {
      // Three honest answers while a row is in progress: the row's own end, the
      // row's elapsed time (open-ended), or a row that starts inside this block
      // and therefore owns the number. The last one is the case the widget used
      // to hide: the block's end was hours away and the meeting inside it was
      // never spoken of.
      if (clock.mode !== 'event-end' && clock.mode !== 'event-elapsed' && clock.mode !== 'interrupt') {
        throw new Error(`a row is in progress but the clock says ${clock.mode}`)
      }
      if (clock.mode !== 'interrupt' && clock.caption !== (clock.mode === 'event-end' ? '后结束' : '已进行')) {
        throw new Error(`${clock.mode} was captioned ${clock.caption}`)
      }
      if (clock.mode === 'interrupt') {
        if (!['后开始', '后截止'].includes(clock.caption)) throw new Error(`interrupt was captioned ${clock.caption}`)
        if (next === null || Math.round(clock.seconds / 60) !== next.minutesUntilStart) {
          throw new Error(`interrupt counts ${clock.seconds}s but next starts in ${next === null ? 'nothing' : next.minutesUntilStart + 'min'}`)
        }
        if (clock.marks === undefined || !Array.isArray(clock.marks) || clock.marks.length === 0) {
          throw new Error('an interrupt face carries no mark for the ring')
        }
        if (clock.title !== (next.effectiveTitle || next.title)) throw new Error(`interrupt names "${clock.title}"`)
      }
      cases.push(clock.mode)
      continue
    }
    if (next !== null) {
      if (clock.mode !== 'next') throw new Error(`nothing is running but the clock says ${clock.mode}`)
      if (!['后开始', '后截止'].includes(clock.caption)) throw new Error(`next was captioned ${clock.caption}`)
      cases.push('next')
      continue
    }
    if (clock.mode !== 'idle') throw new Error(`an empty day drew ${clock.mode}`)
    cases.push('idle')
  }
  return [...new Set(cases)].join(' / ')
})

// ---------------------------------------------------------------------- relay
//
// "上课的时候看小环，只知道下一节要上什么，上完课之后的安排它不说" — during a full
// afternoon of classes the capsule answered "when does this block end" and never
// "and then what", which is exactly when the user cannot open the panel to look
// for the evening. `relay` is the host's one answer, published to the page, the
// in-page card and the desktop widget: the first events after the current *run*.
// Rows closer than 30 minutes are one run, so two back-to-back classes do not
// hide the dinner after them.

/** Park every dated fixture row as done, so a check owns the whole schedule. */
async function parkEverything() {
  const rows = (await api('/events')).events.filter((row) => row.date !== '' && row.start !== '')
  for (const row of rows) await post('/events', { action: 'done', id: row.id, done: true })
  return rows
}

async function unparkEverything(rows) {
  for (const row of rows) await post('/events', { action: 'reset', id: row.id })
}

async function addProbeEvent(spec) {
  return (await post('/events', { action: 'add', event: { person: '张三', ...spec } })).event
}

await check('the relay names the plan after the run instead of the next class in it', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const base = Date.now()
    const at = (minutes) => new Date(base + minutes * 60_000)
    const add = async (title, from, to) => {
      const event = await addProbeEvent({
        title,
        course: title.startsWith('示例') ? title : '',
        date: dayKeyOf(at(from)),
        start: hhmm(at(from)),
        end: hhmm(at(to)),
      })
      created.push(event.id)
      return event
    }
    await add('示例课程甲', -30, 30) // in progress now
    await add('示例课程甲（第二节）', 50, 95) // same run: a 20-minute break
    await add('示例活动甲', 185, 245) // the evening, after a 90-minute gap

    const relay = (await api('/snapshot')).relay
    if (relay === null || relay === undefined) throw new Error('no relay while a run of classes is in progress')
    if (relay.label !== '课后') throw new Error(`relay label=${relay.label}, expected 课后 for a class anchor`)
    if (relay.items.length !== 1) throw new Error(`relay listed ${relay.items.length} items; the second class belongs to the run`)
    if (relay.items[0].title !== '示例活动甲') throw new Error(`relay named ${relay.items[0].title}`)
    if (relay.items[0].start !== hhmm(at(185))) throw new Error(`relay time=${relay.items[0].start}`)
    if (relay.items[0].dayLabel !== '今天') throw new Error(`relay day=${relay.items[0].dayLabel}`)
    if (relay.runEnd !== hhmm(at(95))) throw new Error(`runEnd=${relay.runEnd}, expected the end of the second class`)
    if (relay.gapMinutes !== 90) throw new Error(`gap=${relay.gapMinutes} minutes, expected 90`)
    if (!String(relay.line).startsWith('课后 ') || !String(relay.line).includes('示例活动甲')) {
      throw new Error(`relay line=${relay.line}`)
    }
    // The widget reads the same object, not a second derivation: the capsule has
    // room for one trimmed item, and it must name the same row the card does.
    const hud = (await post('/hud', { action: 'status' })).state
    if (hud.relay === null || hud.relay === undefined) throw new Error('the HUD state carries no relay')
    if (hud.relay.lineShort !== relay.lineShort) throw new Error('the HUD relay line and the snapshot relay line disagree')
    if (!String(hud.relay.lineShort).startsWith('课后 ')) throw new Error(`HUD relay line=${hud.relay.lineShort}`)
    return `${relay.line} · run ends ${relay.runEnd} · +${relay.gapMinutes}min`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('nothing after the run is published as null, and the week strip carries the grid rows', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const start = new Date(Date.now() - 30 * 60_000)
    const end = new Date(Date.now() + 30 * 60_000)
    const probe = await addProbeEvent({ title: '只有这一段', date: dayKeyOf(start), start: hhmm(start), end: hhmm(end) })
    created.push(probe.id)

    const snapshot = await api('/snapshot')
    if (snapshot.relay !== null) throw new Error(`relay=${JSON.stringify(snapshot.relay)} for a day with nothing after it`)
    const hud = (await post('/hud', { action: 'status' })).state
    if (hud.relay !== null) throw new Error('the HUD state still carries a relay line')

    // The timetable's other-events layer is fed by the day strip, so the strip
    // has to carry the rows — compact, but with the clock time the grid places
    // them by.
    const today = snapshot.week.find((day) => day.dayKey === todayKey)
    if (!today || !Array.isArray(today.items)) throw new Error('the week strip carries no items array')
    const row = today.items.find((item) => item.title === '只有这一段')
    if (!row) throw new Error(`the week strip dropped a row the grid needs: ${JSON.stringify(today.items.map((item) => item.title))}`)
    if (row.origin !== 'manual') throw new Error(`week item origin=${row.origin}`)
    if (row.isCourse !== false) throw new Error('a row the user typed was marked as a course')
    if (row.start !== hhmm(start)) throw new Error(`week item start=${row.start}`)

    // The grid pages through the term, so the overlay cannot depend on the ten
    // days the strip happens to carry: the week it is showing is asked for by its
    // Monday.
    const farDay = new Date(Date.now() + 20 * 86_400_000)
    const far = await addProbeEvent({ title: '三周后的示例答辩', date: dayKeyOf(farDay), start: '15:00', end: '16:00' })
    created.push(far.id)
    const monday = new Date(farDay)
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
    const week = await api('/week-items?monday=' + dayKeyOf(monday))
    if (!Array.isArray(week.days) || week.days.length !== 7) {
      throw new Error(`/week-items returned ${week.days?.length} days`)
    }
    const farEntry = week.days.find((entry) => entry.dayKey === dayKeyOf(farDay))
    if (!farEntry || !farEntry.items.some((item) => item.title === '三周后的示例答辩')) {
      throw new Error(`the far week did not carry its row: ${JSON.stringify(week.days.map((entry) => entry.dayKey))}`)
    }
    const badWeek = await fetchWithRetry('/week-items?monday=nope', { method: 'GET' })
    if (badWeek.status !== 400) throw new Error(`a bad monday answered ${badWeek.status}`)
    return `relay=null · week items=${today.items.length} · far week rows=${farEntry.items.length}`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('overlapping rows share the live lane and the next row brings its tight neighbours', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const base = Date.now()
    const at = (minutes) => new Date(base + minutes * 60_000)
    const add = async (title, from, to) => {
      const event = await addProbeEvent({ title, date: dayKeyOf(at(from)), start: hhmm(at(from)), end: hhmm(at(to)) })
      created.push(event.id)
      return event
    }
    const shortLive = await add('正在·短', -25, 50)
    await add('正在·长', -25, 180)
    await add('下一件·课', 45, 105)
    await add('紧邻·会', 55, 80)
    await add('稍后·链', 160, 200)
    await add('之后·晚饭', 260, 300)

    const snapshot = await api('/snapshot')
    // Both live rows are published, not just whichever one had the earlier id.
    const liveTitles = snapshot.currentEvents.map((row) => row.title)
    if (liveTitles.join('/') !== '正在·短/正在·长') {
      throw new Error(`currentEvents=${liveTitles.join('/')}, expected both live rows, urgent-first`)
    }
    if (snapshot.currentEvent?.title !== '正在·短') {
      throw new Error(`currentEvent=${snapshot.currentEvent?.title}, expected the soonest-ending live row`)
    }
    // The upcoming cluster is the next row plus the one that overlaps it, not
    // the 16:00-ish row outside the tight horizon. Relations explain the pairing.
    const nearTitles = snapshot.nearEvents.map((row) => row.title)
    if (nearTitles.join('/') !== '下一件·课/紧邻·会') {
      throw new Error(`nearEvents=${nearTitles.join('/')}, expected the tight pair only`)
    }
    if (snapshot.nextEvent?.title !== '下一件·课' || snapshot.nearEvents[0]?.relation !== 'next') {
      throw new Error(`nextEvent=${snapshot.nextEvent?.title}, near[0]=${JSON.stringify(snapshot.nearEvents[0])}`)
    }
    if (snapshot.nearEvents[1]?.relation !== 'overlap') {
      throw new Error(`tight neighbour relation=${snapshot.nearEvents[1]?.relation}, expected overlap`)
    }
    // The relay anchors the soonest-ending live row (正在·短 ends at +50), extends
    // through the overlap at +55, then names the rows after that run: the 160 row
    // and the 260 row. The long live row ending at +180 does not swallow them; the
    // near rail already names the overlapping 下一件·课 / 紧邻·会 pair.
    if (snapshot.relay === null || snapshot.relay.items.length !== 2 || snapshot.relay.items.map((row) => row.title).join('/') !== '稍后·链/之后·晚饭') {
      throw new Error(`relay=${JSON.stringify(snapshot.relay)}`)
    }
    if (snapshot.relay.runEnd !== hhmm(at(105))) throw new Error(`relay.runEnd=${snapshot.relay.runEnd}, expected ${hhmm(at(105))}`)

    // The desktop widget reads the same two lists, not its own derivation.
    const hud = (await post('/hud', { action: 'status' })).state
    if (hud.currentEvents.map((row) => row.title).join('/') !== liveTitles.join('/')) {
      throw new Error(`HUD currentEvents=${hud.currentEvents.map((row) => row.title).join('/')}`)
    }
    if (hud.nearEvents.map((row) => row.title).join('/') !== nearTitles.join('/')) {
      throw new Error(`HUD nearEvents=${hud.nearEvents.map((row) => row.title).join('/')}`)
    }
    if (hud.currentTitle !== '正在·短' || hud.nextTitle !== '下一件·课') {
      throw new Error(`HUD singular fields=${hud.currentTitle}/${hud.nextTitle}`)
    }

    // Ticking one live row done removes it from the live lane immediately; its
    // simultaneously-running neighbour stays. The span branch of phaseOf asks the
    // calendar, so this check guards the done filter in currentEventsOf.
    await post('/events', { action: 'done', id: shortLive.id, done: true })
    const afterDone = await api('/snapshot')
    if (afterDone.currentEvents.some((row) => row.title === '正在·短')) {
      throw new Error(`a finished row is still in currentEvents: ${afterDone.currentEvents.map((row) => row.title).join('/')}`)
    }
    if (afterDone.currentEvent?.title !== '正在·长') {
      throw new Error(`currentEvent=${afterDone.currentEvent?.title}, expected 正在·长 after the short row was finished`)
    }
    const hudAfterDone = (await post('/hud', { action: 'status' })).state
    if (hudAfterDone.currentEvents.some((row) => row.title === '正在·短')) {
      throw new Error('the HUD live lane still shows the finished row')
    }
    return `${liveTitles.join(' + ')} · near ${nearTitles.join(' → ')} · relay ${snapshot.relay.items.map((row) => row.title).join(' → ')}`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('two rows at the same start both stay in the near lane, and a long first row does not swallow the day', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const base = Date.now()
    const at = (minutes) => new Date(base + minutes * 60_000)
    const add = async (title, from, to) => {
      const event = await addProbeEvent({ title, date: dayKeyOf(at(from)), start: hhmm(at(from)), end: hhmm(at(to)) })
      created.push(event.id)
      return event
    }
    // The 10:00 shape from the report: two same-start rows, one three hours long
    // and one most of the day, plus a third that starts inside their first half
    // hour and a genuinely separate afternoon class.
    await add('十点·示例课程互评', 60, 240)
    await add('十点·示例报名', 60, 780)
    await add('十点半·紧邻', 80, 110)
    // Starts 25 minutes after the *earliest* end in the 10:00 wave (13:00), while
    // the all-day twin is still running. Measuring only the seed's own end would
    // hide this one; the clustered window ends at earliest end + 30 minutes.
    await add('下午·紧接', 265, 295)
    await add('傍晚·示例课程', 420, 480)

    const snapshot = await api('/snapshot')
    if (snapshot.currentEvents.length !== 0) throw new Error(`unexpected currentEvents=${snapshot.currentEvents.length}`)
    const nearTitles = snapshot.nearEvents.map((row) => row.title)
    if (nearTitles.join('/') !== '十点·示例课程互评/十点·示例报名/十点半·紧邻/下午·紧接') {
      throw new Error(`nearEvents=${nearTitles.join('/')}, expected both 10:00 rows, the 10:30 neighbour and the follow-up after the earliest end`)
    }
    if (snapshot.nearEvents.map((row) => row.relation).join('/') !== 'next/same/overlap/overlap') {
      throw new Error(`relations=${snapshot.nearEvents.map((row) => row.relation).join('/')}`)
    }
    if (snapshot.nextEvent?.title !== '十点·示例课程互评') throw new Error(`nextEvent=${snapshot.nextEvent?.title}`)
    if (snapshot.upcoming.length !== 5) throw new Error(`upcoming=${snapshot.upcoming.length}, expected the full day's five rows`)

    const hud = (await post('/hud', { action: 'status' })).state
    if (hud.nearEvents.map((row) => row.title).join('/') !== nearTitles.join('/')) {
      throw new Error(`HUD nearEvents=${hud.nearEvents.map((row) => row.title).join('/')}`)
    }
    if (hud.nearEvents[1]?.relation !== 'same' || hud.currentEvents.length !== 0) {
      throw new Error(`HUD near relation=${hud.nearEvents[1]?.relation}, current=${hud.currentEvents.length}`)
    }
    return `${nearTitles.join(' + ')} · 傍晚 row kept out of the tight lane`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('a chain of short back-to-back rows stays visible for the whole afternoon, not just one hop', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const base = Date.now()
    const at = (minutes) => new Date(base + minutes * 60_000)
    const add = async (title, from, to) => {
      const event = await addProbeEvent({ title, date: dayKeyOf(at(from)), start: hhmm(at(from)), end: hhmm(at(to)) })
      created.push(event.id)
      return event
    }
    await add('第一段', 30, 75)
    await add('第二段', 80, 125) // 5-minute gap after the first
    await add('第三段', 130, 160) // 5-minute gap after the second
    await add('第四段', 200, 230) // 40 minutes after the third: outside the 30-minute tail

    const snapshot = await api('/snapshot')
    const nearTitles = snapshot.nearEvents.map((row) => row.title)
    if (nearTitles.join('/') !== '第一段/第二段/第三段') {
      throw new Error(`nearEvents=${nearTitles.join('/')}, expected the three-hop chain and not 第四段`)
    }
    if (snapshot.nearEvents.map((row) => row.relation).join('/') !== 'next/tight/tight') {
      throw new Error(`relations=${snapshot.nearEvents.map((row) => row.relation).join('/')}, expected next/tight/tight`)
    }
    if (snapshot.upcoming.length !== 4) throw new Error(`upcoming=${snapshot.upcoming.length}, expected all four rows in the expanded list`)
    return `${nearTitles.join(' → ')} · 第四段 kept out (40 min gap)`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('the desktop relay drops a row the agenda rail already names and keeps the genuinely later one', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const base = Date.now()
    const at = (minutes) => new Date(base + minutes * 60_000)
    const add = async (title, from, to) => {
      const event = await addProbeEvent({ title, date: dayKeyOf(at(from)), start: hhmm(at(from)), end: hhmm(at(to)) })
      created.push(event.id)
      return event
    }
    await add('当前课', -30, 30)
    const next = await add('下一件', 90, 120)
    const later = await add('稍后的事', 180, 210)

    const snapshot = await api('/snapshot')
    if (snapshot.relay === null || snapshot.relay.items.map((row) => row.title).join('/') !== '下一件/稍后的事') {
      throw new Error(`raw relay=${JSON.stringify(snapshot.relay)}; expected both after-run rows`)
    }
    if (snapshot.nearEvents.map((row) => row.title).join('/') !== '下一件') {
      throw new Error(`nearEvents=${snapshot.nearEvents.map((row) => row.title).join('/')}`)
    }
    const hud = (await post('/hud', { action: 'status' })).state
    if (hud.relay === null) throw new Error('the HUD relay vanished although a genuinely later row exists')
    if (hud.relay.items.map((row) => row.title).join('/') !== '稍后的事') {
      throw new Error(`HUD relay items=${hud.relay.items.map((row) => row.title).join('/')}; expected only the later row`)
    }
    if (String(hud.relay.lineShort).includes('下一件') || !String(hud.relay.lineShort).includes('稍后')) {
      throw new Error(`HUD relay line=${hud.relay.lineShort}`)
    }
    // The raw snapshot relay is still the complete after-run plan for the web
    // card and the companion; only the HUD's display copy is filtered.
    if (snapshot.relay.items.some((row) => row.id === next.id) === false || snapshot.relay.items.some((row) => row.id === later.id) === false) {
      throw new Error('the raw snapshot relay lost a row')
    }
    return `HUD relay: ${hud.relay.lineShort} · raw keeps both rows`
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

await check('ten minutes before a long block ends, one briefing names what comes after', async () => {
  if (crossesMidnight) return 'skipped: the fixture window crosses midnight'
  const parked = await parkEverything()
  const created = []
  try {
    const now = Date.now()
    const start = new Date(now - 50 * 60_000)
    const end = new Date(now + 9 * 60_000)
    const current = await addProbeEvent({
      title: '示例课程甲',
      course: '示例课程甲',
      date: dayKeyOf(start),
      start: hhmm(start),
      end: hhmm(end),
    })
    created.push(current.id)
    const eveningStart = new Date(now + 200 * 60_000)
    const eveningEnd = new Date(now + 260 * 60_000)
    const evening = await addProbeEvent({
      title: '示例活动甲',
      date: dayKeyOf(eveningStart),
      start: hhmm(eveningStart),
      end: hhmm(eveningEnd),
    })
    created.push(evening.id)
    await api('/feed', { method: 'DELETE' })
    // The plugin's clock interval runs the scan once a second; give it two ticks.
    await new Promise((done) => setTimeout(done, 2200))
    const feed = (await api('/feed')).feed
    const briefing = feed.find((entry) => entry.kind === 'reminder' && entry.eventId === current.id && /分钟下课/.test(entry.title || ''))
    if (!briefing) throw new Error(`no relay briefing: ${JSON.stringify(feed.map((entry) => entry.title))}`)
    if (!String(briefing.title).includes('示例活动甲')) throw new Error(`briefing title=${briefing.title}`)
    if (!String(briefing.body).includes(hhmm(eveningStart))) throw new Error(`briefing body=${briefing.body}`)
    return briefing.title
  } finally {
    for (const id of created) await post('/events', { action: 'remove', id })
    await unparkEverything(parked)
  }
})

// ------------------------------------------------------------------ boot: HUD autostart

// The boot timer is what launches the floating window in the real host. Run it
// here with the spawn seam observed, so the argument list that reaches PowerShell
// is asserted rather than assumed.
await check('the boot timer launches the floating HUD with the right arguments', async () => {
  await post('/settings', { settings: { ui: { showFloatingWidget: true } } })
  spawnedProcesses.length = 0
  runTimeouts()
  await new Promise((done) => setTimeout(done, 60))

  if (spawnedProcesses.length !== 1) throw new Error(`spawn was called ${spawnedProcesses.length} times`)
  const call = spawnedProcesses[0]
  if (!/powershell\.exe$/i.test(call.command)) throw new Error(`command=${call.command}`)
  const args = call.args
  for (const required of ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File']) {
    if (!args.includes(required)) throw new Error(`missing argument ${required}: ${args.join(' ')}`)
  }
  if (args.some((arg) => /hud\.ps1$/.test(arg)) === false) throw new Error('hud.ps1 was not passed')
  if (args.some((arg) => /hud-state\.json$/.test(arg)) === false) throw new Error('no state path was passed')
  if (!args.includes('-logPath')) throw new Error('no interaction log path was passed')
  const portAt = args.indexOf('-port')
  if (portAt === -1 || !/^\d+$/.test(args[portAt + 1])) throw new Error('no usable port was passed')
  // The mock web server reports port 0, so the widget must fall back to the
  // configured DSH_WEB_URL rather than handing the user a dead button. The
  // expected value comes from the environment, not a literal: the port belongs
  // to the install that happens to be running, and a fixed one only passes on
  // the machine the test was written on.
  const urlAt = args.indexOf('-dashboardUrl')
  if (urlAt === -1) throw new Error(`no dashboardUrl was passed: ${args.join(' ')}`)
  const fallback = process.env.DSH_WEB_URL
  if (typeof fallback === 'string' && /^https?:\/\//.test(fallback)) {
    const expected = fallback.endsWith('/') ? fallback : fallback + '/'
    if (args[urlAt + 1] !== expected) {
      throw new Error(`dashboardUrl=${args[urlAt + 1]} (expected the DSH_WEB_URL fallback ${expected})`)
    }
  } else if (!/^https?:\/\/127\.0\.0\.1:\d+\/$/.test(args[urlAt + 1])) {
    throw new Error(`dashboardUrl=${args[urlAt + 1]} is not a usable local URL`)
  }

  const running = await post('/hud', { action: 'status' })
  if (running.running !== true) throw new Error('the HUD was launched but status does not say so')
  await api('/feed', { method: 'DELETE' })
  return `${args.slice(0, 5).join(' ')} … -dashboardUrl ${args[urlAt + 1]}`
})

await check('the HUD bridge is torn down with the plugin', async () => {
  const stopped = await post('/hud', { action: 'stop' })
  if (stopped.running !== false) throw new Error('stop did not report the widget as gone')
  const after = await post('/hud', { action: 'status' })
  if (after.running !== false) throw new Error('the widget is still reported as running')
  return 'stopped'
})

// A widget outlives a DSH restart, so the host that is running now may have no
// child of its own while a window sits on screen. The panel asks `/hud` whether
// it is there and offers 关闭悬浮窗 when it is — and that button used to be a
// no-op in exactly this case, because the only thing it could kill was its own
// spawned process. This drives the durable record instead: the pid file names the
// process, the heartbeat file (rewritten twice a second by a live widget) says it
// is running now, and `hud.ps1 -shutdown` proves identity before it kills.
//
// The stand-in is a *real* window titled "Orbit Time" owned by a process this
// host did not spawn, which is what the identity check looks for. A process with
// no such window is refused (there is a check for that too, further down).
await check('a widget from a previous host generation is reported and can be closed', async () => {
  const hudDir = join(scratch, 'storages', 'orbit-time')
  const pidPath = join(hudDir, 'hud.pid')
  const alivePath = join(hudDir, 'hud-alive.json')
  const modePath = join(hudDir, 'hud-mode.json')
  const standIn = spawn(
    'powershell.exe',
    ['-NoProfile', '-Command', "$host.UI.RawUI.WindowTitle = 'Orbit Time'; Start-Sleep -Seconds 60"],
    { windowsHide: false, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  let standInGone = false
  standIn.on('exit', () => {
    standInGone = true
  })
  await new Promise((done) => setTimeout(done, 2500))
  if (standInGone) throw new Error('the stand-in window closed before the check could run')
  writeFileSync(pidPath, String(standIn.pid), 'utf8')
  writeFileSync(alivePath, JSON.stringify({ pid: standIn.pid, mode: 'pill', at: new Date().toISOString() }), 'utf8')

  const seen = await post('/hud', { action: 'status' })
  if (seen.running !== true) throw new Error(`the orphan was not reported as running: ${JSON.stringify(seen)}`)
  const closed = await Promise.race([
    post('/hud', { action: 'stop' }),
    new Promise((done) => setTimeout(() => done({ timeout: true }), 30_000)),
  ])
  if (closed.timeout === true) {
    standIn.kill()
    throw new Error('stop never answered')
  }
  if (closed.running !== false) throw new Error('stop did not report the widget as gone')
  for (let wait = 0; wait < 40 && !standInGone; wait += 1) {
    await new Promise((done) => setTimeout(done, 250))
  }
  const killed = standInGone
  if (!killed) standIn.kill()
  const after = await post('/hud', { action: 'status' })
  if (!killed) throw new Error('the widget process was not stopped')
  if (after.running !== false) throw new Error('the widget is still reported as running')
  if (existsSync(pidPath)) throw new Error('hud.pid was left behind after stop')
  if (!existsSync(modePath)) throw new Error('the close was not recorded, so the next boot would restore the widget')
  const mode = JSON.parse(readFileSync(modePath, 'utf8'))
  if (mode.state !== 'closed') throw new Error(`hud-mode.json says ${JSON.stringify(mode.state)}`)
  rmSync(alivePath, { force: true })
  return 'reported, stopped, and recorded as closed'
})

// The other half of that: a heartbeat that has gone stale belongs to a widget
// that is gone (or to a pid the OS has since reused), and must not be described
// as running — nor handed to a kill.
await check('a stale heartbeat is not mistaken for a running widget', async () => {
  const hudDir = join(scratch, 'storages', 'orbit-time')
  const pidPath = join(hudDir, 'hud.pid')
  const alivePath = join(hudDir, 'hud-alive.json')
  writeFileSync(pidPath, String(process.pid), 'utf8')
  writeFileSync(alivePath, JSON.stringify({ pid: process.pid, mode: 'pill', at: new Date().toISOString() }), 'utf8')
  const stale = new Date(Date.now() - 120_000)
  utimesSync(alivePath, stale, stale)
  const seen = await post('/hud', { action: 'status' })
  if (seen.running !== false) throw new Error('a two-minute-old heartbeat was reported as running')
  rmSync(pidPath, { force: true })
  rmSync(alivePath, { force: true })
  return 'ignored'
})

// Settings used to be read once at mount and cached, so editing config.json — by
// hand, or by another tool — was ignored until the next app start. Since the
// panel offers `ui.showFloatingWidget`, the file has to be a supported way to set
// it, which means the two have to agree.
await check('a config.json edited outside the panel is picked up', async () => {
  const configPath = join(scratch, 'storages', 'orbit-time', 'config.json')
  if (!existsSync(configPath)) throw new Error(`the host never wrote ${configPath}`)

  const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))
  if (onDisk.ui?.showFloatingWidget !== true) {
    throw new Error(`expected the widget to start enabled, saw ${JSON.stringify(onDisk.ui)}`)
  }
  onDisk.ui = { ...onDisk.ui, showFloatingWidget: false }
  writeFileSync(configPath, JSON.stringify(onDisk, null, 2), 'utf8')

  // The watcher runs on an interval; wait for a couple of passes.
  await new Promise((done) => setTimeout(done, 4000))

  const after = await api('/settings')
  if (after.settings?.ui?.showFloatingWidget !== false) {
    throw new Error(`the host still reports showFloatingWidget=${JSON.stringify(after.settings?.ui?.showFloatingWidget)}`)
  }
  const snapshot = await api('/snapshot')
  if (snapshot.settings?.ui?.showFloatingWidget !== false) {
    throw new Error('the snapshot the panel renders from did not pick the change up')
  }
  return 'the panel now hides itself without a host restart'
})

await check('a reminder posts a Windows toast through the spawn seam', async () => {
  // Land an event roughly a minute out so the toast path runs without waiting for
  // a real countdown.
  //
  // Stored start times have minute precision while "now" does not, so a start
  // built from "now + 100 s" is anywhere between 1 and 2 minutes away once
  // truncated. Rather than fight that, the ladder declares both rungs and the
  // assertion accepts either: the point under test is that a due rung reaches
  // PowerShell, not which rung the clock selected.
  await post('/settings', { settings: { reminders: { offsetsMinutes: [2, 1, 0], osToast: true, sound: true } } })

  const target = new Date(Date.now() + 100_000)
  const probe = (
    await post('/events', {
      action: 'add',
      event: { title: '通知探针', date: dayKeyOf(target), start: hhmm(target), person: '张三' },
    })
  ).event
  const view = (await api('/snapshot?day=' + probe.date)).day.events.find((event) => event.id === probe.id)
  if (view === undefined) throw new Error('the probe event is not on the requested day')
  if (view.minutesUntilStart > 2) throw new Error(`probe landed ${view.minutesUntilStart} minutes out; the ladder covers 0-2`)
  spawnedProcesses.length = 0

  const deadline = Date.now() + 8000
  let toast = null
  while (Date.now() < deadline && toast === null) {
    await new Promise((done) => setTimeout(done, 500))
    // The toast helper is identified by its inline script, which is the argument
    // after -Command; the HUD has a different shape (-STA -File).
    toast =
      spawnedProcesses.find((entry) => {
        if (!/powershell\.exe$/i.test(entry.command)) return false
        const at = entry.args.indexOf('-Command')
        return at !== -1 && String(entry.args[at + 1]).includes('ToastNotificationManager')
      }) ?? null
  }
  const diagnostics = {
    spawns: spawnedProcesses.map((entry) => entry.args.slice(0, 3).join(' ')),
    feed: (await api('/feed')).feed.filter((entry) => entry.kind === 'reminder').map((entry) => entry.title),
  }
  await post('/events', { action: 'remove', id: probe.id })
  await post('/settings', { settings: { reminders: { osToast: false } } })

  if (toast === null) throw new Error(`no toast was posted; diagnostics: ${JSON.stringify(diagnostics)}`)
  const script = toast.args[toast.args.indexOf('-Command') + 1]
  for (const needle of ['ToastNotificationManager', 'LoadXml']) {
    if (!script.includes(needle)) throw new Error(`the toast script is missing ${needle}`)
  }
  if (toast.options?.stdio?.[0] !== 'pipe') throw new Error('the toast script needs stdin to receive the XML')
  return 'ToastNotificationManager invoked with piped XML'
})

// ------------------------------------------------------------------ reminders

if (fast) {
  console.log('  --   reminder ladder skipped (--fast)')
} else {
  console.log('  ...  waiting out the 1-minute rung (about 70 s)')

  let reminderEntry = null
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline && reminderEntry === null) {
    await new Promise((done) => setTimeout(done, 1500))
    const list = (await api('/feed')).feed
    reminderEntry = list.find((entry) => entry.kind === 'reminder' && entry.eventId === imminent.id) ?? null
  }

  await check('the 1-minute rung fires exactly once', async () => {
    if (reminderEntry === null) throw new Error('no reminder was emitted within 120 s')
    const first = (await api('/feed')).feed.filter((entry) => entry.kind === 'reminder' && entry.eventId === imminent.id)
    if (first.length !== 1) throw new Error(`fired ${first.length} times at first sight; a rung must not repeat`)
    // Keep watching across several more scans: the rung window stays open for
    // minutes, so a missing dedup key would keep re-firing here.
    await new Promise((done) => setTimeout(done, 7000))
    const settled = (await api('/feed')).feed.filter((entry) => entry.kind === 'reminder' && entry.eventId === imminent.id)
    if (settled.length !== 1) throw new Error(`fired ${settled.length} times after the window stayed open`)
    return 'offset=1, stable across subsequent scans'
  })

  await check('the reminder says the time that is actually left', () => {
    if (reminderEntry === null) throw new Error('no reminder to inspect')
    if (!Array.isArray(reminderEntry.actions) || !reminderEntry.actions.includes('snooze')) {
      throw new Error(`actions=${JSON.stringify(reminderEntry.actions)}`)
    }
    if (!reminderEntry.title.includes('临近事件')) throw new Error(`title=${reminderEntry.title}`)
    // The card's claim is decided by the clock at delivery, not by the rung's
    // nominal offset. It used to be the other way round: any rung delivered inside
    // its catch-up window was relabelled "现在开始", so a "5 分钟前" rung announced
    // the event as starting — and, because editing an event clears its ladder, one
    // edit could put two "现在开始" cards on screen 26 seconds apart.
    const startMs = new Date(`${reminderEntry.meta.date}T${reminderEntry.meta.start}:00`).getTime()
    const left = (startMs - Date.parse(reminderEntry.at)) / 60_000
    const claimed = /还有 (\d+) 分钟/.exec(reminderEntry.title) ?? /(\d+) 分钟后开始/.exec(reminderEntry.title)
    if (claimed !== null) {
      const said = Number(claimed[1])
      if (Math.abs(said - left) > 1) {
        throw new Error(`the title claims ${said} min but ${left.toFixed(1)} were left: ${reminderEntry.title}`)
      }
    } else if (reminderEntry.title.includes('现在开始')) {
      if (left > 1) throw new Error(`said 现在开始 with ${left.toFixed(1)} min still to go: ${reminderEntry.title}`)
    } else {
      throw new Error(`the title makes no time claim: ${reminderEntry.title}`)
    }
    if (reminderEntry.level !== 'urgent') throw new Error(`level=${reminderEntry.level}`)
    return `${reminderEntry.title} (left ${left.toFixed(1)} min)`
  })

  await check('a snooze absorbs the rung that is due with it instead of stacking a card', async () => {
    // The duplicate the user reported: "稍后提醒" and "现在开始" one second apart
    // for one event, because the snooze hold had covered the start rung's window
    // and the scan right after the snooze delivered that rung. A snooze that comes
    // due now consumes whatever the ladder has due at that moment, so the ledger —
    // not a race — is what the next scan reads.
    const target = new Date(Date.now() + 100_000)
    const probe = (
      await post('/events', {
        action: 'add',
        event: { title: '重复探针', date: dayKeyOf(target), start: hhmm(target), person: '张三' },
      })
    ).event
    // A 1-second snooze lands inside the start rung's window, which is exactly
    // where the two cards used to collide.
    await post('/events', { action: 'snooze', id: probe.id, minutes: 0.02 })

    let snoozed = false
    const hip = Date.now() + 15_000
    while (Date.now() < hip) {
      await new Promise((done) => setTimeout(done, 400))
      const list = (await api('/feed')).feed
      if (list.some((entry) => entry.kind === 'reminder' && entry.eventId === probe.id && entry.title.includes('稍后提醒'))) {
        snoozed = true
        break
      }
    }
    const debug = await api('/debug')
    await post('/events', { action: 'remove', id: probe.id })
    if (!snoozed) throw new Error('the snooze never fired')
    const keys = new Set((debug.reminders?.firedRecent ?? []).map((entry) => entry.key))
    if (!keys.has(`${probe.id}:snooze`)) throw new Error('the snooze is not in the ladder ledger')
    // Consumed, not merely not-yet-due: the key is set, so no card can follow it.
    if (!keys.has(`${probe.id}:0`)) {
      throw new Error(`the start rung was left armed; it will stack on the snooze (keys: ${[...keys].slice(0, 10).join(', ')})`)
    }
    return 'snooze consumed the start rung'
  })

  await check('the far-away event did not fire a rung early', async () => {
    const list = (await api('/feed')).feed
    const early = list.filter((entry) => entry.kind === 'reminder' && entry.eventId === lecture.id)
    if (early.length !== 0) throw new Error(`an event 10+ minutes out fired ${early.length} rung(s)`)
    return 'no early rungs'
  })

  await check('a completed event never fires a rung', async () => {
    const target = await api('/snapshot?day=' + soonDay)
    const candidate = target.day.events.find((event) => event.title === '临近事件')
    if (candidate === undefined) throw new Error('the reminder event vanished')
    await post('/events', { action: 'done', id: candidate.id, done: true })
    const before = (await api('/feed')).feed.filter((entry) => entry.kind === 'reminder' && entry.eventId === candidate.id).length
    await new Promise((done) => setTimeout(done, 4000))
    const after = (await api('/feed')).feed.filter((entry) => entry.kind === 'reminder' && entry.eventId === candidate.id).length
    await post('/events', { action: 'reset', id: candidate.id })
    if (after !== before) throw new Error(`a completed event fired ${after - before} more rung(s)`)
    return `stable at ${after} rung(s)`
  })
}

// ------------------------------------------------------------------ multi-roster import
//
// The failure this section locks down: every import rebuilt the schedule from
// only the file the panel named, so importing a second roster silently deleted
// the first one's events ("前一份被顶替了"), and a roster that failed to read took
// its rows with it. A second host instance is booted against its own state
// directory, and its Excel spawn seam is scripted — the parse result is fed in as
// JSON, so the assertions are about the import's bookkeeping rather than about
// openpyxl.

/**
 * A child-process stand-in that emits a canned parse result and closes cleanly.
 *
 * `runPython()` only needs `stdout`/`stderr` streams, an `error` listener, a
 * `close` listener, and `kill()`; emulating those is enough to drive the whole
 * import path without a Python interpreter (which this sandbox cannot spawn with
 * piped stdio at all).
 */
function scriptedPython(respond) {
  return function spawn(command, args) {
    const script = args[0] ?? ''
    const workbookPath = args[1] ?? ''
    const payload = script.endsWith('parse-xlsx.py') ? respond(workbookPath) : { ok: false, error: 'unexpected script' }
    const handlers = {}
    const child = {
      pid: 909090,
      killed: false,
      stdout: { on: (event, fn) => { if (event === 'data') handlers.stdout = fn } },
      stderr: { on: (event, fn) => { if (event === 'data') handlers.stderr = fn } },
      on: (event, fn) => {
        handlers[event] = fn
        return child
      },
      kill() {
        this.killed = true
      },
    }
    setTimeout(() => {
      if (payload === null) {
        handlers.stderr?.(`找不到文件：${workbookPath}\n`)
        handlers.close?.(1)
        return
      }
      handlers.stdout?.(JSON.stringify(payload))
      handlers.close?.(0)
    }, 0)
    return child
  }
}

/** A parsed-workbook payload shaped like `parse-xlsx.py`'s own output. */
function parsedWorkbook(file, titles) {
  const day = dayKeyOf(new Date(Date.now() + 3 * 86_400_000))
  const rows = titles.map((title, index) => ({
    _row: index + 2,
    date: day,
    start: '08:00',
    end: '08:30',
    title,
    person: '张三',
    teacher: '',
    notes: '',
    location: '',
    course: '',
    classroom: '',
    weekday: '周三',
    extras: {},
    _warnings: [],
  }))
  return {
    ok: true,
    file,
    sheet: 'Sheet1',
    sheets: ['Sheet1'],
    layout: 'records',
    headerRow: 1,
    mapping: { date: '日期', start: '开始时间', end: '结束时间', title: '事项', person: '姓名' },
    unmapped: [],
    headers: [],
    rowCount: rows.length,
    rows,
    preview: rows,
    warnings: [],
  }
}

/** Boot one more host into its own routes/server/state directory. */
async function bootRosterHost() {
  const { createServer: createHttpServer } = await import('node:http')
  const stateRoot = mkdtempSync(join(tmpdir(), 'orbit-time-rosters-'))
  const rosters = {
    a: join(stateRoot, 'roster-a.xlsx'),
    b: join(stateRoot, 'roster-b.xlsx'),
  }
  writeFileSync(rosters.a, 'placeholder-a', 'utf8')
  writeFileSync(rosters.b, 'placeholder-b', 'utf8')
  const titles = {
    a: ['A-晨间活动', 'A-值班'],
    b: ['B-晚间活动'],
  }
  const routes = new Map()
  const ctx = {
    get: (service) =>
      service === 'orbitTimeSpawn'
        ? scriptedPython((workbookPath) => {
            const key = Object.keys(rosters).find((name) => workbookPath === rosters[name])
            return key === undefined ? null : parsedWorkbook(workbookPath, titles[key])
          })
        : undefined,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    webServer: {
      port: 0,
      register(route) {
        if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    interval: () => () => {},
    timeout: () => () => {},
    effect: () => () => {},
  }
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = stateRoot
  try {
    hostModule.apply(ctx, {
      profile: { name: '张三' },
      workbook: { path: '', watch: false, sources: [] },
      reminders: { enabled: false },
      ui: { showFloatingWidget: false },
    })
  } finally {
    process.env.DSH_HOME = savedHome
  }
  const httpServer = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const handler = routes.get(url.pathname)
    if (handler === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'no route ' + url.pathname }))
      return
    }
    handler(req, res)
  })
  await new Promise((done) => httpServer.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api/orbit-time`
  const call = async (path, options) => {
    const response = await fetch(baseUrl + path, options)
    const text = await response.text()
    return text === '' ? null : JSON.parse(text)
  }
  const postJson = (path, body) =>
    call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  return {
    rosters,
    titles,
    stateRoot,
    get: (path) => call(path),
    post: postJson,
    close: async () => {
      await new Promise((done) => httpServer.close(done))
      rmSync(stateRoot, { recursive: true, force: true })
    },
  }
}

{
  const rosterHost = await bootRosterHost()
  // The scripted rows are dated a few days out, so "today's" snapshot is empty by
  // definition; the whole imported set is what these checks are about.
  const allTitles = async () => {
    const payload = await rosterHost.get('/events')
    return payload.events.map((event) => event.title)
  }

  await check('importing one roster brings in exactly that roster', async () => {
    const result = await rosterHost.post('/import', { path: rosterHost.rosters.a, subject: '示例值班甲' })
    if (result.ok !== true) throw new Error(result.error || 'import refused')
    if (result.excel.importedCount !== 2) throw new Error(`imported ${result.excel.importedCount}, expected 2`)
    const titles = (await allTitles()).sort()
    const wanted = ['A-晨间活动', 'A-值班'].sort()
    if (titles.join('|') !== wanted.join('|')) throw new Error(`the schedule holds ${titles.join('|')}`)
    return titles.join(' / ')
  })

  await check('importing a second roster keeps the first one', async () => {
    const result = await rosterHost.post('/import', { path: rosterHost.rosters.b, subject: '示例签到' })
    if (result.ok !== true) throw new Error(result.error || 'import refused')
    if (result.excel.importedCount !== 3) throw new Error(`imported ${result.excel.importedCount}, expected 3 (2 + 1)`)
    const titles = (await allTitles()).sort()
    const wanted = ['A-晨间活动', 'A-值班', 'B-晚间活动'].sort()
    if (titles.join('|') !== wanted.join('|')) throw new Error(`the schedule holds ${titles.join('|')} instead of ${wanted.join('|')}`)
    const health = await rosterHost.get('/health')
    if (health.sources.length !== 2) throw new Error(`${health.sources.length} roster(s) configured, expected 2`)
    if (!health.sources.some((path) => path.endsWith('roster-a.xlsx'))) throw new Error('the first roster was dropped from the config')
    return `${titles.join(' / ')} · ${health.sources.length} rosters`
  })

  await check('re-importing one roster does not evict the other', async () => {
    const result = await rosterHost.post('/import', { path: rosterHost.rosters.a })
    if (result.excel.importedCount !== 3) throw new Error(`imported ${result.excel.importedCount}, expected 3`)
    const titles = await allTitles()
    if (!titles.includes('B-晚间活动')) throw new Error(`the evening roster vanished: ${titles.join('|')}`)
    return `${titles.length} events across both rosters`
  })

  await check('a hand-added row survives an import, and is persisted with one', async () => {
    const day = dayKeyOf(new Date(Date.now() + 3 * 86_400_000))
    await rosterHost.post('/events', { action: 'add', event: { title: '自己加的体检', date: day, start: '15:00', person: '张三' } })
    const imported = await rosterHost.post('/import', {})
    if (imported.excel.manualCount !== 1) throw new Error(`manualCount=${imported.excel.manualCount}`)
    const titles = await allTitles()
    if (!titles.includes('自己加的体检')) throw new Error(`the hand-added row was swept away: ${titles.join('|')}`)
    const stateFile = join(rosterHost.stateRoot, 'storages', 'orbit-time', 'runtime.json')
    await new Promise((done) => setTimeout(done, 1200))
    const stored = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (!Array.isArray(stored.manualEvents) || stored.manualEvents.length !== 1) {
      throw new Error('runtime.json did not persist the hand-added rows')
    }
    if (!stored.events.some((event) => event.title === '自己加的体检')) throw new Error('the manual row is missing from the persisted events')
    return `${imported.excel.importedCount} imported + 1 manual, persisted`
  })

  await check('a roster that cannot be read keeps the rows it already had', async () => {
    rmSync(rosterHost.rosters.a, { force: true })
    const result = await rosterHost.post('/import', {})
    if (result.ok !== true) throw new Error(result.error || 'import refused')
    if (result.excel.carriedCount !== 2) throw new Error(`carriedCount=${result.excel.carriedCount}, expected 2`)
    const titles = await allTitles()
    for (const wanted of ['A-晨间活动', 'A-值班', 'B-晚间活动']) {
      if (!titles.includes(wanted)) throw new Error(`${wanted} was lost when another roster failed: ${titles.join('|')}`)
    }
    if (result.excel.failures.length !== 1) throw new Error('the unreadable roster was not reported as a failure')
    return `kept ${titles.length} events, 1 file reported`
  })

  await rosterHost.close()
}

// ------------------------------------------- week grid: course name vs timetable row
//
// A web-DDL quiz can name the course it belongs to without being a class the
// timetable materialised. The grid's `isCourse` flag must mean "the timetable
// already draws this row as a course block", not "this row mentions a course":
// the client drops every `isCourse: true` item from 其他安排 as a duplicate.
await check('a web-DDL row with a course name stays in the grid’s other-arrangements data', async () => {
  // A weekday far enough out that it is not in the snapshot's rolling ten-day
  // strip, so the check exercises the paged `/week-items` overlay itself.
  const targetDay = new Date()
  targetDay.setHours(0, 0, 0, 0)
  targetDay.setDate(targetDay.getDate() + 28)
  while (targetDay.getDay() !== 3) targetDay.setDate(targetDay.getDate() + 1)
  const targetKey = dayKeyOf(targetDay)
  const monday = new Date(targetDay)
  monday.setDate(targetDay.getDate() - ((targetDay.getDay() + 6) % 7))
  const mondayKey = dayKeyOf(monday)
  const quizTitle = '第三章 示例课程测验'
  let quizId = ''
  try {
    // Commit through the real web-DDL path so the row has the same source and
    // `course` shape as the quiz that went missing from the grid (网络 DDL).
    const committed = await post('/netddl/commit', {
      items: [{
        key: 'wd_regress01',
        course: '示例课程',
        title: quizTitle,
        dueDate: targetKey,
        dueTime: '14:00',
        url: 'https://mooc.example/quiz/regression',
      }],
    })
    if (committed.added !== 1) throw new Error(`/netddl/commit added ${committed.added}, expected the quiz row`)
    const quiz = committed.events?.[0]
    if (!quiz || quiz.id === '') throw new Error('the committed web-DDL row has no id')
    quizId = quiz.id
    if (quiz.course !== '示例课程') throw new Error(`committed quiz course=${quiz.course}`)

    const before = await api('/week-items?monday=' + mondayKey)
    const dayEntry = before.days?.find((entry) => entry.dayKey === targetKey)
    if (!dayEntry) throw new Error(`/week-items did not return ${targetKey}: ${JSON.stringify(before.days?.map((entry) => entry.dayKey))}`)
    const quizItem = dayEntry.items.find((item) => item.id === quizId)
    if (!quizItem) {
      throw new Error(`the web-DDL quiz vanished from week items: ${JSON.stringify(dayEntry.items.map((item) => item.title))}`)
    }
    if (quizItem.isCourse !== false) throw new Error(`web-DDL quiz isCourse=${quizItem.isCourse}, expected false`)
    if (quizItem.origin === 'course') throw new Error(`web-DDL quiz origin=${quizItem.origin}`)
    // The course name must still travel: it was the fact that used to make the
    // row look like a timetable duplicate.
    if (quizItem.course !== '示例课程') throw new Error(`week item course=${quizItem.course}`)
    if (quizItem.start !== '14:00' || quizItem.end !== '14:30') throw new Error(`quiz clock=${quizItem.start}–${quizItem.end}`)

    // A real timetable-materialised row on the same day must still be marked as
    // a course so the grid keeps filtering it out of the overlay.
    const classTitle = '回归·课表课程'
    const committedTable = await post('/timetable/commit', {
      term: { name: '回归测试课表', weekOneMonday: mondayKey, totalWeeks: 1 },
      source: 'manual',
      courses: [{
        name: classTitle,
        weekday: 3,
        sections: [1, 2],
        weeks: [1],
        location: '示例教室 103',
        teacher: '张老师',
      }],
    })
    if (committedTable.ok !== true) throw new Error(`/timetable/commit: ${committedTable.error ?? 'ok was not true'}`)
    if (committedTable.added !== 1) throw new Error(`/timetable/commit added ${committedTable.added}, expected 1 class row`)

    const after = await api('/week-items?monday=' + mondayKey)
    const afterEntry = after.days?.find((entry) => entry.dayKey === targetKey)
    const classItem = afterEntry?.items.find((item) => item.title === classTitle)
    if (!classItem) {
      throw new Error(`the materialised class vanished from week items: ${JSON.stringify(afterEntry?.items.map((item) => item.title))}`)
    }
    if (classItem.isCourse !== true) throw new Error(`materialised class isCourse=${classItem.isCourse}, expected true`)
    if (classItem.origin !== 'course') throw new Error(`materialised class origin=${classItem.origin}, expected course`)
    // The quiz is still there beside the class; adding the timetable must not
    // have swept the non-course row out.
    if (!afterEntry.items.some((item) => item.id === quizId)) throw new Error('the quiz vanished after the timetable was committed')
    return `quiz isCourse=${quizItem.isCourse} origin=${quizItem.origin} · class isCourse=${classItem.isCourse} origin=${classItem.origin}`
  } finally {
    if (quizId !== '') await post('/events', { action: 'remove', id: quizId })
    await post('/timetable/clear', {})
  }
})

// ------------------------------------------------------------------ teardown

for (const handle of intervals) clearInterval(handle)
for (const handle of timeouts) handle.cancelled = true
await new Promise((done) => server.close(done))
rmSync(scratch, { recursive: true, force: true })

// ------------------------------------------------------------------ installed copy

if (checkInstalled) {
  const installed = join(realDshHome, 'profiles', 'desktop', 'node_modules', 'dsh-orbit-time')
  await check('the profile copy is present and boots', async () => {
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
    if (manifest.name !== 'dsh-orbit-time') throw new Error(`profile copy is ${manifest.name}`)
    if (manifest.dsh?.client?.platform !== 'web') throw new Error('dsh.client.platform is missing from the copy')
    const localBytes = readFileSync(join(root, 'lib', 'client.js'))
    const installedBytes = readFileSync(join(installed, 'lib', 'client.js'))
    if (!localBytes.equals(installedBytes)) throw new Error('the installed client.js differs from the build — run sync-profile.mjs')

    // Boot the installed host half in its own scratch state directory.
    const installedScratch = mkdtempSync(join(tmpdir(), 'orbit-time-installed-'))
    const savedHome = process.env.DSH_HOME
    process.env.DSH_HOME = installedScratch
    try {
      const installedRoutes = new Map()
      const installedModule = await import(pathToFileURL(join(installed, 'lib', 'index.js')).href)
      installedModule.apply(
        {
          get: () => undefined,
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          webServer: {
            port: 0,
            register(route) {
              installedRoutes.set(route.path, route.handler)
              return () => {}
            },
          },
          interval: () => () => {},
          timeout: () => () => {},
          effect: () => () => {},
        },
        { profile: { name: '张三' }, workbook: { path: '', watch: false, sources: [] }, ui: { showFloatingWidget: false } },
      )
      if (installedRoutes.size !== localRouteCount) {
        throw new Error(`installed copy registered ${installedRoutes.size} routes, the build registers ${localRouteCount}`)
      }
    } finally {
      process.env.DSH_HOME = savedHome
      rmSync(installedScratch, { recursive: true, force: true })
    }
    return `${installed} boots with ${localRouteCount} routes`
  })
}

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} failure(s):`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('all host integration checks passed')
