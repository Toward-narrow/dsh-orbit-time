#!/usr/bin/env node
/**
 * Headless smoke test for the built client bundle.
 *
 * Runs `lib/client.js` against the real React in a stubbed browser shell, then
 * renders the registered components with a representative host snapshot. This
 * catches the mistakes that are otherwise only visible inside a page: a missing
 * module in the wrapper, a typo in a module path, a bad hook call, or a
 * component that throws on real data shapes.
 *
 * Run: node scripts/smoke-client.mjs
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const require_ = createRequire(join(root, 'package.json'))

const React = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')

// ------------------------------------------------------------------ browser stub

const styleTags = []
const documentStub = {
  head: {
    appendChild(node) {
      styleTags.push(node)
    },
  },
  createElement(tag) {
    return { tagName: tag, dataset: {}, textContent: '', style: {}, appendChild() {}, remove() {} }
  },
  querySelector() {
    return null
  },
}

let registration = null
const windowStub = {
  __ModuleLoader__: {
    load(entry) {
      if (registration !== null) throw new Error('bundle registered twice: ' + entry.id)
      registration = entry
    },
  },
  document: documentStub,
  addEventListener() {},
  removeEventListener() {},
}

const failures = []

/**
 * Run one check. Most are synchronous and their value is used directly by the
 * next line, so this stays a normal function that happens to return a promise
 * for an async body: `check('…', async () => …)` can be awaited, and a resolved
 * value is reported like any other. Leaving the promise unresolved printed
 * `[object Promise]` — a log that says nothing and hides whether the body ran.
 */
function check(label, fn) {
  try {
    const value = fn()
    if (value !== null && typeof value === 'object' && typeof value.then === 'function') {
      return value.then(
        (settled) => finish(label, settled),
        (error) => failed(label, error),
      )
    }
    return finish(label, value)
  } catch (error) {
    return failed(label, error)
  }
}

function finish(label, value) {
  console.log(`  ok   ${label}${value === undefined ? '' : ' — ' + value}`)
  return value
}

function failed(label, error) {
  failures.push(`${label}: ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n      ') : error}`)
  console.log(`  FAIL ${label}: ${error && error.message ? error.message : error}`)
  return undefined
}

// ------------------------------------------------------------------ load bundle

const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
console.log('orbit-time client smoke test')
console.log(`  bundle: ${(Buffer.byteLength(source, 'utf8') / 1024).toFixed(1)} kB`)

class StyleElement {
  constructor() {
    this.dataset = {}
    this.textContent = ''
  }
  remove() {}
}

const realDocument = {
  head: { appendChild: (node) => styleTags.push(node) },
  createElement: () => new StyleElement(),
  querySelector: () => null,
}

/**
 * The bundle captures `fetch` as a sandbox parameter, so the seat is a dispatcher
 * rather than a fixed stub: a check further down swaps in a recording one to
 * assert what the store actually puts on the wire when the calendar pages.
 */
let fetchImpl = () => Promise.reject(new Error('offline in smoke test'))
const dispatchFetch = (...args) => fetchImpl(...args)

const sandbox = {
  window: {
    ...windowStub,
    document: realDocument,
    fetch: dispatchFetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    location: { href: 'http://127.0.0.1:19387/' },
    screen: { availWidth: 1920, availHeight: 1040 },
  },
  document: realDocument,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: dispatchFetch,
  EventSource: undefined,
}

const runner = new Function('window', 'document', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'React', 'require', source)
check('bundle executes and registers', () => {
  runner(
    sandbox.window,
    realDocument,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    sandbox.fetch,
    React,
    (specifier) => {
      if (specifier === 'react') return React
      if (specifier === 'react/jsx-runtime') return require_('react/jsx-runtime')
      throw new Error('unexpected require: ' + specifier)
    },
  )
  if (registration === null) throw new Error('nothing registered')
  return registration.id
})

const factory = registration.factory
const exports_ = check('factory materializes', () => factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error('unexpected require: ' + specifier)
}))

if (exports_ === undefined) {
  console.error('\nsmoke test aborted: bundle did not materialize')
  process.exit(1)
}

check('exports apply + inject', () => {
  if (typeof exports_.apply !== 'function') throw new Error('apply is not a function')
  if (!Array.isArray(exports_.inject)) throw new Error('inject is not an array')
  return exports_.inject.join(', ')
})

/** Styles are inserted lazily on the first apply, so this runs after the seats. */
function checkStylesLater() {
  check('styles were inserted on apply', () => {
    if (styleTags.length === 0) throw new Error('no style tag inserted')
    const css = styleTags.map((tag) => tag.textContent).join('')
    if (!css.includes('.ot-root')) throw new Error('css missing .ot-root')
    return `${(Buffer.byteLength(css, 'utf8') / 1024).toFixed(1)} kB css`
  })

  /**
   * The split that keeps a prompt from becoming a full-window sheet.
   *
   * `.ot-root` is carried by every root this plugin draws — the panel, and also the
   * reminder layer and the floating cards, which live in the harness overlay. It
   * used to set `height: 100%` and `background: var(--ot-bg)` as well, and the
   * reminder layer is `position: fixed; inset: 0`: every reminder therefore
   * painted the app's base colour across the whole window, and the conversation,
   * the sidebar and the settings page disappeared behind a blank sheet until the
   * card timed out. Only `.ot-panel` may own the surface; `.ot-root` is tokens and
   * type.
   */
  check('only a panel owns the surface an overlay root could inherit', () => {
    const css = styleTags.map((tag) => tag.textContent).join('')
    const blockOf = (selector) => {
      const at = css.indexOf(`\n${selector} {`)
      if (at === -1) throw new Error(`css missing ${selector}`)
      return css.slice(at, css.indexOf('}', at))
    }
    const root = blockOf('.ot-root')
    for (const property of ['background', 'height', 'position', 'display', 'overflow']) {
      if (new RegExp(`(^|[\\s;{])${property}\\s*:`, 'm').test(root)) {
        throw new Error(`.ot-root declares ${property}; an overlay root inherits it and paints over the app`)
      }
    }
    const panel = blockOf('.ot-panel')
    for (const property of ['background', 'height']) {
      if (!new RegExp(`(^|[\\s;{])${property}\\s*:`).test(panel)) {
        throw new Error(`.ot-panel lost ${property}; the panel would have no surface`)
      }
    }
    // The layer itself must not reintroduce one either.
    if (!/background:\s*none/.test(blockOf('.ot-notices'))) {
      throw new Error('.ot-notices must state that it paints nothing')
    }
    return '.ot-root = tokens + type, .ot-panel = surface, .ot-notices = none'
  })

  /**
   * The relay sheet ships with the bundle.
   *
   * The stylesheet is split by surface now (`styles.css` + one file per feature),
   * and a split that the build forgets to concatenate is a feature that renders
   * as unstyled text. These are the selectors the two cards cannot work without,
   * so their presence in the *bundle's* CSS is the contract, not their presence
   * on disk.
   */
  check('the relay sheet is part of the bundle', () => {
    const css = styleTags.map((tag) => tag.textContent).join('')
    for (const selector of [
      '.ot-float-mini-relay',
      '.ot-float-list-mark',
      '.ot-float-row[data-relay="true"]',
      // The in-capsule quick-complete control: hit area, pill, and the row-level
      // hook the smoke check below asserts on.
      '.ot-float-done-pill',
      '.ot-float-agenda-hit',
      '.ot-float-row-hit',
      '.ot-next-relay',
      // These three classes existed in the markup with no rule behind them, which
      // is why `示例活动甲剩余 233 分` ran together as one string.
      '.ot-float-now-line',
      '.ot-float-now-dot',
      '.ot-float-now-title',
    ]) {
      if (!css.includes(selector)) throw new Error(`the bundle's css is missing ${selector}`)
    }
    return 'relay sheet inlined'
  })

  /**
   * The wide-orbit pass grows the capsule sideways, not taller.
   *
   * These are the exact vertical budgets the layout depends on. A row-less
   * capsule spends 7 px top/bottom padding + a 44 px header band = 60 px. With
   * an agenda rail the padding tightens to 5 px: 5 + 44 + 3 + 2 x 18.3 + 1 px
   * still equals the old 96.6 px. Each rail row keeps its old 18.3 px height as
   * 2 px + a 14.3 px line box + 2 px, even though its type grew from 11 to 12 px.
   * Pinning the numbers here means a future width or type tweak cannot silently
   * restart growing the capsule taller.
   */
  check('the wide capsule grows sideways only and keeps its vertical rhythm', () => {
    const css = styleTags.map((tag) => tag.textContent).join('')
    const blockOf = (selector) => {
      // `.ot-float-mini` has two top-level rules (pointer-events, then the grid);
      // the layout assertions want the grid one.
      let at = css.indexOf('\n' + selector + ' {')
      while (at !== -1) {
        const block = css.slice(at + 1, css.indexOf('}', at) + 1)
        if (selector !== '.ot-float-mini' || block.includes('display: grid;')) return block
        at = css.indexOf('\n' + selector + ' {', at + 1)
      }
      throw new Error(`css missing ${selector} { ... }`)
    }
    const blocks = {
      '.ot-float-mini': [
        'grid-template-columns: 30px 44px minmax(0, 1fr) auto;',
        'padding: 7px 8px 7px 6px;',
        'min-height: 60px;',
      ],
      '.ot-float-mini.has-agenda': ['padding-top: 5px;', 'padding-bottom: 5px;'],
      '.ot-float-mini .ot-grip': ['height: 44px;'],
      '.ot-float-mini > .ot-float-mini-railwrap': ['gap: 2px;', 'margin-top: 3px;'],
      '.ot-float-mini-actions .ot-btn': ['height: 30px;', 'min-width: 32px;', 'padding: 0 5px;'],
      '.ot-float-mini-ring': ['width: 44px;', 'height: 44px;'],
      '.ot-float-mini-headline': ['line-height: 1.1;'],
      '.ot-float-mini-time': ['font-size: 24px;', 'line-height: 1.05;'],
      '.ot-float-mini .ot-float-agenda': ['gap: 1px;', 'margin-top: 0;'],
      '.ot-float-mini .ot-float-agenda-row': [
        'grid-template-columns: 10px auto minmax(0, 1fr) minmax(46px, auto);',
        'padding: 2px 3px 2px 2px;',
        'font-size: 12px;',
        'line-height: 14.3px;',
      ],
      '.ot-float-mini .ot-float-agenda::before': ['left: 6.5px;', 'top: 9px;', 'bottom: 9px;'],
    }
    const missing = []
    for (const [selector, declarations] of Object.entries(blocks)) {
      const block = blockOf(selector)
      for (const declaration of declarations) {
        if (!block.includes(declaration)) missing.push(`${selector} -> ${declaration}`)
      }
    }
    if (missing.length > 0) throw new Error(`the capsule grew back: ${missing.join('; ')}`)
    return '44 px ring in a 44 px header, 18.3 px rail rows; two rows stay 96.6 px tall'
  })
}

// ------------------------------------------------------------------ slot wiring

const registered = []
const ctxStub = {
  effect() {
    return () => {}
  },
  slots: {
    inject(slot, callback) {
      callback()
    },
    register(options, component) {
      registered.push({ slot: options.name, options, component })
      return () => {}
    },
  },
  layout: { selectPanel() {} },
  remote: {},
}

check('apply() registers all three seats', () => {
  exports_.apply(ctxStub)
  const slots = registered.map((entry) => entry.options.name)
  for (const expected of ['main', 'sidebar.panellist', 'shell.overlay']) {
    if (!slots.includes(expected)) throw new Error(`missing slot ${expected} (got ${slots.join(', ')})`)
  }
  const main = registered.find((entry) => entry.options.name === 'main')
  if (main.options.key !== 'orbit-time') throw new Error(`main panel key mismatch: ${main.options.key}`)
  const sidebar = registered.find((entry) => entry.options.name === 'sidebar.panellist')
  if (sidebar.options.id !== 'orbit-time') throw new Error(`sidebar panel id mismatch: ${sidebar.options.id}`)
  return slots.join(', ')
})

checkStylesLater()

// ------------------------------------------------------------------ fixtures

const now = Date.now()
function iso(offsetMinutes) {
  return new Date(now + offsetMinutes * 60_000).toISOString()
}

function event(overrides) {
  return {
    id: 'ev_' + (overrides.id || Math.random().toString(36).slice(2)),
    date: '2026-03-02',
    start: '09:00',
    end: '10:30',
    title: '示例课程二 A',
    course: '数学',
    classroom: '示例教室 101',
    teacher: '李老师',
    location: '',
    category: '课程',
    status: '',
    priority: '',
    notes: '带上上次的作业',
    link: '',
    contact: '',
    owner: '张三',
    matchedBy: '张三',
    weekday: '周一',
    extras: {},
    source: { sheet: 'Sheet1', row: 3 },
    warnings: [],
    effectiveStart: '09:00',
    effectiveEnd: '10:30',
    effectiveDate: '2026-03-02',
    effectiveTitle: overrides && overrides.title ? overrides.title : '示例课程二 A',
    timeShape: 'span',
    edited: false,
    isOpen: false,
    startMs: now + 12 * 60_000,
    endMs: now + 102 * 60_000,
    phase: 'upcoming',
    done: false,
    snoozedUntil: null,
    minutesUntilStart: 12,
    minutesUntilEnd: 102,
    progress: 0,
    ...overrides,
  }
}

const currentEvent = event({ id: 'now', title: '项目例会', phase: 'current', startMs: now - 20 * 60_000, endMs: now + 25 * 60_000, minutesUntilStart: -20, minutesUntilEnd: 25, progress: 0.44, start: '13:00', end: '14:00' })
const pastEvent = event({ id: 'past', title: '示例课程十二', phase: 'past', startMs: now - 200 * 60_000, endMs: now - 120 * 60_000, minutesUntilStart: -200, minutesUntilEnd: -120, progress: 1, start: '07:00', end: '08:00' })
const nextEvent = event({ id: 'next', title: '示例课程三实验', phase: 'upcoming', minutesUntilStart: 12, startMs: now + 12 * 60_000, endMs: now + 95 * 60_000 })

/**
 * The two rows after the class run — what the relay names.
 *
 * They are ordinary day rows and they travel in `upcoming` like any other: the
 * expanded card places its divider by id, so a relay row and the row under the
 * divider cannot disagree about which appointment is being announced. The second
 * one is tomorrow on purpose — `19:10 示例` and `明天 09:00 示例实验` are two
 * different evenings, and the glance surface has to say which is which.
 */
const clubEvent = event({
  id: 'club',
  title: '示例活动甲',
  start: '19:10',
  end: '20:40',
  effectiveStart: '19:10',
  effectiveEnd: '20:40',
  classroom: '示例楼 302',
  startMs: now + 460 * 60_000,
  endMs: now + 550 * 60_000,
  minutesUntilStart: 460,
  minutesUntilEnd: 550,
})
const labEvent = event({
  id: 'lab',
  title: '示例实验（第三组）',
  date: '2026-03-03',
  effectiveDate: '2026-03-03',
  dayLabel: '明天',
  start: '09:00',
  end: '11:00',
  effectiveStart: '09:00',
  effectiveEnd: '11:00',
  classroom: '示例实验楼 201',
  course: '示例实验',
  startMs: now + 1290 * 60_000,
  endMs: now + 1410 * 60_000,
  minutesUntilStart: 1290,
  minutesUntilEnd: 1410,
})

/**
 * The row from the screenshot: a task with no end, running for 40 minutes.
 *
 * It exists in the fixture set because it is the case that used to break the whole
 * page — it took the "next up" card hostage for the hour its fabricated end
 * lasted, and everything after it was unreachable.
 */
const openEvent = event({
  id: 'open',
  title: '示例任务丙',
  phase: 'current',
  timeShape: 'open',
  isOpen: true,
  start: '10:00',
  end: '',
  effectiveStart: '10:00',
  effectiveEnd: '',
  startMs: now - 40 * 60_000,
  endMs: null,
  minutesUntilStart: -40,
  minutesUntilEnd: null,
  progress: 1,
  source: { sheet: '手动添加', row: null },
})

const dueEvent = event({
  id: 'due',
  title: '课程项目提交截止',
  phase: 'upcoming',
  timeShape: 'due',
  start: '23:59',
  end: '',
  effectiveStart: '23:59',
  effectiveEnd: '',
  startMs: now + 300 * 60_000,
  endMs: null,
  minutesUntilStart: 300,
  minutesUntilEnd: null,
})

/**
 * A multi-day task, mid-run.
 *
 * 2026-02-28 → 2026-03-04 is five days, and the fixture's "today" is 03-02, so it
 * is day three of five: the number the ring, the band and the timeline row all
 * have to agree about. It also crosses a week boundary in the March grid, which
 * is what makes the calendar band's caps testable at all.
 */
const spanFixture = {
  id: 'sp_demo',
  title: '示例任务',
  startDate: '2026-02-28',
  endDate: '2026-03-04',
  // A run that also keeps a clock: two hours every day it covers. Without this
  // the span books nothing, and the timeline has nothing to draw at 09:00.
  start: '09:00',
  end: '11:00',
  windowStart: '09:00',
  windowEnd: '11:00',
  windowMinutes: 120,
  hasWindow: true,
  notes: '',
  location: '',
  done: false,
  source: { sheet: '手动添加', path: '', row: null },
  createdAt: new Date(now).toISOString(),
  updatedAt: null,
  effectiveTitle: '示例任务',
  phase: 'current',
  isCurrent: true,
  dayIndex: 3,
  totalDays: 5,
  leftDays: 2,
  startsInDays: 0,
  progress: 0.6,
}

/** The clock face the host publishes while a multi-day task owns the ring. */
const spanClock = {
  mode: 'span',
  caption: '第 3 天',
  text: '3/5',
  seconds: 0,
  totalSeconds: 0,
  progress: 0.6,
  running: false,
  direction: 'none',
  days: { index: 3, total: 5, left: 2 },
  title: '示例任务',
  id: 'sp_demo',
}

/**
 * The month payload the calendar draws: a Monday-first grid wide enough for the
 * whole month, matching what the host builds. March 2026 starts on a Sunday, so
 * the grid has to open with the last week of February — the boundary a
 * wrong-offset implementation gets wrong.
 */
function buildMonth() {
  const weekLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const onDay = {
    '2026-03-02': [
      { id: 'now', title: '项目例会', start: '13:00', end: '14:00', place: '示例教室 101', done: false },
      { id: 'past', title: '示例课程十二', start: '07:00', end: '08:00', place: '示例语音室', done: true },
    ],
    '2026-03-17': [{ id: 'duty', title: '示例签到', start: '19:00', end: '20:20', place: 'A101', done: false }],
  }
  const grid = []
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(2026, 1, 23 + index)
    const dayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const items = onDay[dayKey] || []
    grid.push({
      dayKey,
      label: weekLabels[date.getDay()],
      dayOfMonth: date.getDate(),
      isToday: dayKey === '2026-03-02',
      count: items.filter((item) => !item.done).length,
      hasEvents: items.length > 0,
      firstStart: items.length > 0 ? items[0].start : '',
      titles: items.map((item) => item.title),
      inMonth: dayKey.startsWith('2026-03'),
      monthDay: date.getDate(),
    })
  }
  return {
    monthKey: '2026-03',
    year: 2026,
    month: 3,
    title: '2026 年 3 月',
    prevMonth: '2026-02',
    nextMonth: '2026-04',
    grid,
    dayCount: 2,
    eventCount: 3,
    // Multi-day bands travel separately from the day rows: the band is clipped
    // per week on screen, but its real ends are what decide a rounded cap.
    spans: [{ id: 'sp_demo', title: '示例任务', startDate: '2026-02-28', endDate: '2026-03-04', done: false }],
    daySpans: [spanFixture],
    // The open day's rows travel with the month; the grid carries only counts.
    items: onDay['2026-03-02'],
  }
}

const snapshot = {
  ok: true,
  now: new Date(now).toISOString(),
  serverTime: { iso: new Date(now).toISOString(), dayKey: '2026-03-02', minutes: 690, label: '11:30' },
  settings: {
    profile: { name: '张三', aliases: ['张老师'], timezone: '', locale: 'zh-CN' },
    workbook: { path: 'C:\\Users\\User\\Desktop\\日程.xlsx', sheet: '', headerRow: 0, mapping: {}, watch: true, importHorizonDays: 30, includeUndated: false },
    reminders: { enabled: true, offsetsMinutes: [30, 10, 5, 0], respectQuietHours: true, quietHours: { from: '22:30', to: '07:00' }, snoozeMinutes: [5, 10], osToast: true, sound: true },
    pomodoro: { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, roundsBeforeLongBreak: 4, autoStartBreak: true, autoStartFocus: false, dailyGoalRounds: 8, tickingSound: false },
    ui: { showFloatingWidget: true, widgetCorner: 'bottom-right', accent: 'aurora', timelineDensity: 'comfortable', celebrateOnFinish: true },
    seedDemoData: false,
  },
  ownerNames: ['张三', '张老师'],
  excel: {
    path: 'C:\\Users\\User\\Desktop\\日程.xlsx',
    sheet: '总课表',
    sheets: ['总课表', 'Sheet2'],
    headerRow: 2,
    mapping: { date: '日期', start: '开始时间', person: '姓名', title: '事项' },
    unmapped: ['备注2'],
    headers: [
      { index: 0, text: '日期', field: 'date' },
      { index: 1, text: '开始时间', field: 'start' },
      { index: 2, text: '结束时间', field: 'end' },
      { index: 3, text: '事项', field: 'title' },
      { index: 4, text: '姓名', field: 'person' },
      { index: 5, text: '地点', field: 'location' },
    ],
    rowCount: 42,
    importedCount: 3,
    matchedCount: 5,
    filteredCount: 37,
    pastCount: 2,
    droppedRows: [],
    warnings: ['姓名来源列：姓名'],
    importedAt: iso(-6),
    mtimeMs: now,
    size: 4096,
    lastError: null,
    lastErrorAt: null,
  },
  day: {
    dayKey: '2026-03-02',
    // The open-ended row and the deadline travel with the day: they are the two
    // shapes the panel used to render as fake spans, so every render check below
    // exercises them rather than a fixture that only has tidy rows.
    events: [pastEvent, openEvent, currentEvent, event({ id: 'a' }), nextEvent, dueEvent],
    stats: {
      dayKey: '2026-03-02',
      label: '周一',
      eventCount: 6,
      totalMinutes: 330,
      doneMinutes: 140,
      remainingMinutes: 190,
      openCount: 1,
      dueCount: 1,
      freeSlots: [{ from: '11:45', to: '13:00', minutes: 75 }],
      completedRounds: 3,
      focusGoalRounds: 8,
      focusMinutesToday: 75,
    },
    undated: [event({ id: 'u', date: '', start: '', end: '', phase: 'undated', effectiveStart: '', effectiveEnd: '', startMs: null, endMs: null, minutesUntilStart: null, minutesUntilEnd: null, title: '待定：补交材料' })],
  },
  /**
   * Both answers, as the host now sends them. The open row is "current" and the
   * appointment after it is "next" — the pair one `nextEvent` could not express
   * at the same time, which is what hid everything after a long block.
   */
  currentEvent: openEvent,
  nextEvent,
  /**
   * The host's answer for "what should the big number be". The fixture has an
   * open-ended row in progress, so the face is the elapsed clock — the one that
   * used to read `00:00` because it was really the idle pomodoro.
   */
  spans: [spanFixture],
  activeSpan: spanFixture,
  clock: { mode: 'event-elapsed', caption: '已进行', text: '40:00', seconds: 2400, totalSeconds: 0, progress: 0, running: false, direction: 'up' },
  /**
   * What comes after the run: the class is followed by the evening review, and
   * then by tomorrow's lab. The host words `line`/`lineShort` for the surfaces
   * with no room to compose a sentence (the desktop capsule), while the in-page
   * card and the next-up card build the same two rows from `items` — both read
   * one field, so they cannot name different evenings.
   *
   * `items` stays ordered and complete (`id` is the join key with `upcoming`):
   * the divider is placed by id, not by title, so a renamed row cannot silently
   * lose its marker.
   */
  relay: {
    label: '课后',
    anchorTitle: nextEvent.title,
    anchorCourse: true,
    runEnd: '18:00',
    gapMinutes: 70,
    items: [
      { id: clubEvent.id, title: clubEvent.title, start: '19:10', end: '20:40', dayLabel: '今天', minutesUntilStart: 460, timeShape: 'span', phase: 'upcoming', origin: 'manual', isCourse: false, place: '示例楼 302' },
      { id: labEvent.id, title: labEvent.title, start: '09:00', end: '11:00', dayLabel: '明天', minutesUntilStart: 1290, timeShape: 'span', phase: 'upcoming', origin: 'course', isCourse: true, place: '示例实验楼 201' },
    ],
    line: '课后 19:10 示例活动甲 · 明天 09:00 示例实验（第三组）',
    lineShort: '课后 19:10 示例',
  },
  upcoming: [nextEvent, clubEvent, dueEvent, labEvent],
  week: [
    { dayKey: '2026-02-28', label: '周六', dayOfMonth: 28, isToday: false, count: 0, firstStart: '', titles: [], items: [] },
    {
      dayKey: '2026-03-02',
      label: '周一',
      dayOfMonth: 2,
      isToday: true,
      count: 4,
      firstStart: '07:00',
      titles: ['示例课程十二', '示例课程二 A'],
      // The week grid draws these beside its course blocks; one row is enough for
      // the panel fixture. The grid's own tests carry the shapes it has to draw.
      items: [
        { id: 'wk-1', title: '示例课程二 A', start: '09:00', end: '10:30', timeShape: 'span', phase: 'upcoming', origin: 'import', isCourse: false, place: '示例教室 101', course: '' },
      ],
    },
    { dayKey: '2026-03-03', label: '周二', dayOfMonth: 3, isToday: false, count: 2, firstStart: '09:00', titles: ['示例课程九'], items: [] },
  ],
  month: buildMonth(),
  timer: {
    phase: 'focus',
    running: true,
    startedAt: now - 8 * 60_000,
    endsAt: now + 17 * 60_000,
    remainingMs: 17 * 60_000,
    round: 2,
    completedToday: 3,
    dayKey: '2026-03-02',
    subject: '示例复习',
    history: [],
    config: { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, roundsBeforeLongBreak: 4, autoStartBreak: true, autoStartFocus: false, dailyGoalRounds: 8, tickingSound: false },
  },
  feed: [
    { seq: 3, at: iso(-3), kind: 'reminder', level: 'urgent', title: '⏰ 5 分钟后开始 · 项目例会', body: '13:00 · 示例教室 101', eventId: 'now', offsetMinutes: 5, actions: ['snooze', 'done'] },
    { seq: 2, at: iso(-40), kind: 'import', level: 'info', title: '日程已更新', body: '抓取 3 条与你相关的日程' },
  ],
  generatedAt: new Date(now).toISOString(),
}

const storeStub = {
  get() {
    return {
      ready: true,
      loading: false,
      error: null,
      snapshot,
      day: '2026-03-02',
      lastFetchAt: now,
      stale: false,
      importState: {
        status: 'preview',
        message: '识别到工作表「总课表」，表头在第 2 行，共 42 行数据。',
        preview: {
          file: 'C:\\Users\\User\\Desktop\\日程.xlsx',
          sheets: ['总课表', 'Sheet2'],
          sheet: '总课表',
          headerRow: 2,
          rowCount: 42,
          headers: snapshot.excel.headers,
          mapping: snapshot.excel.mapping,
          unmapped: ['备注2'],
          warnings: ['姓名来源列：姓名'],
          ownerNames: ['张三'],
          matchedInPreview: 1,
          sample: [
            { row: 3, date: '2026-03-02', start: '09:00', end: '10:30', title: '示例课程二 A', person: '张三', location: '示例教室 101', match: true, warnings: [], extras: {} },
            { row: 4, date: '2026-03-02', start: '14:00', end: '15:30', title: '示例课程四', person: '李四', location: '示例教室 106', match: false, warnings: ['日期沿用上一行'], extras: { 备注2: 'x' } },
          ],
        },
        error: null,
      },
      // Reminders only: the floating stack stopped carrying click results.
      notices: [
        { id: 'n1', level: 'urgent', title: '⏰ 5 分钟后开始 · 项目例会', body: '13:00 · 示例教室 101', eventId: 'now' },
        { id: 'n2', level: 'info', title: '🔔 30 分钟后开始 · 项目例会', body: '13:00 · 示例教室 101', eventId: 'next' },
      ],
      floatOpen: false,
      companion: {
        messages: [
          { id: 'welcome', role: 'ai', speak: '我是 Orbyt。', detail: '我可以帮你抓日程、提醒、跑番茄。', chips: ['生成今日简报', '分析我的空档'] },
          { id: 'u1', role: 'user', text: '今天最该先做什么？' },
          { id: 'a1', role: 'ai', speak: '先做示例课程三实验。', detail: '12 分钟后开始，建议先收尾手头的事。', chips: ['准备下一个日程'] },
          { id: 'b', role: 'ai', speak: '正在读你的日程…' },
        ],
        busy: true,
      },
    }
  },
  subscribe() {
    return () => {}
  },
  set() {},
  request() {
    return Promise.resolve({ ok: true, running: false })
  },
  refresh() {
    return Promise.resolve(snapshot)
  },
  setDay() {
    return Promise.resolve(snapshot)
  },
  saveSettings() {
    return Promise.resolve(snapshot.settings)
  },
  previewWorkbook() {
    return Promise.resolve({})
  },
  runImport() {
    return Promise.resolve({ importedCount: 3, filteredCount: 37 })
  },
  eventAction() {
    return Promise.resolve({})
  },
  timerAction() {
    return Promise.resolve({})
  },
  askCompanion() {
    return Promise.resolve({})
  },
  pushReminder() {},
  dismissNotice() {},
  clearFeed() {
    return Promise.resolve()
  },
  openFloatWindow() {
    return Promise.resolve({ ok: true, running: true })
  },
  stopFloatWindow() {
    return Promise.resolve({ ok: true })
  },
  hudStatus() {
    return Promise.resolve({ ok: true, running: false })
  },
  bootstrap() {},
  shutdown() {},
  currentTimer() {
    return {
      phase: 'focus',
      running: true,
      remainingMs: 17 * 60_000,
      totalMs: 25 * 60_000,
      progress: 0.32,
      round: 2,
      completedToday: 3,
      subject: '示例复习',
      config: snapshot.timer.config,
    }
  },
  ACTION_LABELS: { brief: '生成今日简报' },
}

// ------------------------------------------------------------------ render

function render(label, element) {
  check(`render ${label}`, () => {
    const html = renderToStaticMarkup(element)
    if (typeof html !== 'string' || html.length === 0) throw new Error('empty markup')
    return `${html.length} chars`
  })
}

const h = React.createElement

// Public exports are per-module namespaces; the dashboard components live on the
// index namespace of the authoring graph.
const app = exports_['./index.js'] || exports_
const realStore = exports_['./store.js'].store
check('index namespace exposes components', () => {
  for (const name of ['Dashboard', 'Notices', 'FloatingWidget', 'SettingsView', 'OrbitGlyph']) {
    if (typeof app[name] !== 'function') throw new Error(`${name} is ${typeof app[name]}`)
  }
  return 'Dashboard, Notices, FloatingWidget, SettingsView, OrbitGlyph'
})

// Drive the REAL store rather than a stub: seeding it exercises the same
// subscription path the page uses, so an idle-looking render cannot pass.
realStore.set({
  snapshot,
  day: snapshot.day.dayKey,
  // The fixture is dated 2026-03 while the smoke test runs whenever it runs, so
  // the calendar's month has to be seeded the way a real fetch would seed it.
  month: snapshot.day.dayKey.slice(0, 7),
  ready: true,
  loading: false,
  error: null,
  importState: {
    status: 'preview',
    message: '识别到工作表「总课表」，表头在第 2 行，共 42 行数据。',
    preview: {
      file: snapshot.excel.path,
      sheets: snapshot.excel.sheets,
      sheet: snapshot.excel.sheet,
      headerRow: snapshot.excel.headerRow,
      rowCount: snapshot.excel.rowCount,
      headers: snapshot.excel.headers,
      mapping: snapshot.excel.mapping,
      unmapped: ['备注2'],
      warnings: ['姓名来源列：姓名'],
      ownerNames: ['张三'],
      matchedInPreview: 1,
      sample: [
        { row: 3, date: '2026-03-02', start: '09:00', end: '10:30', title: '示例课程二 A', person: '张三', location: '示例教室 101', match: true, warnings: [], extras: {} },
        { row: 4, date: '2026-03-02', start: '14:00', end: '15:30', title: '示例课程四', person: '李四', location: '示例教室 106', match: false, warnings: ['日期沿用上一行'], extras: { 备注2: 'x' } },
      ],
    },
    error: null,
  },
  notices: [
    { id: 'n1', level: 'urgent', title: '⏰ 5 分钟后开始 · 项目例会', body: '13:00 · 示例教室 101', eventId: 'now' },
    { id: 'n2', level: 'info', title: '🔔 30 分钟后开始 · 项目例会', body: '13:00 · 示例教室 101', eventId: 'next' },
  ],
  companion: {
    messages: [
      { id: 'welcome', role: 'ai', greeting: true, speak: '我是 Orbyt。', detail: '我可以帮你抓日程、提醒、跑番茄。', chips: ['生成今日简报', '分析我的空档'] },
      { id: 'u1', role: 'user', text: '今天最该先做什么？' },
      { id: 'a1', role: 'ai', speak: '先做示例课程三实验。', detail: '12 分钟后开始。', chips: ['准备下一个日程'], mode: 'model', fallback: null },
      { id: 'a2', role: 'ai', speak: '模型这会儿不可用，我先按规则说。', mode: 'local', fallback: { reason: 'model-error', detail: 'rate limited' } },
    ],
    busy: false,
  },
  assistant: { mode: 'model', reason: 'ready', detail: 'demo-provider · demo-model' },
})

render('Dashboard', h(app.Dashboard))
render('Notices', h(app.Notices))
render('FloatingWidget', h(app.FloatingWidget))
render('SettingsView', h(app.SettingsView, { store: realStore, snapshot }))
render('OrbitGlyph', h(app.OrbitGlyph, { size: 18 }))

/**
 * The same split, seen from the markup side.
 *
 * A root mounted in `shell.overlay` must be a token carrier only. If it also
 * carries `ot-panel` it claims the column's height and repaints the app
 * background, which is the sheet the CSS check above exists to prevent — this one
 * catches a component that picks the surface class back up.
 */
check('overlay roots carry tokens, never the panel surface', () => {
  const roots = [
    ['notices', renderToStaticMarkup(h(app.Notices))],
    ['floating widget', renderToStaticMarkup(h(app.FloatingWidget))],
  ]
  for (const [label, html] of roots) {
    if (!/class="[^"]*\bot-root\b/.test(html)) throw new Error(`${label} lost the token root`)
    if (/class="[^"]*\bot-panel\b/.test(html)) {
      throw new Error(`${label} is mounted as a panel surface and would paint the app background over the window`)
    }
  }
  const panel = renderToStaticMarkup(h(app.Dashboard))
  if (!/class="[^"]*\bot-panel\b/.test(panel)) throw new Error('the panel lost its surface and now has no background')
  return 'notices/widget = tokens only, dashboard = surface'
})

// The confirmation step lives in the panel, not in a corner toast. This pins the
// shape of it: a sticky bar with the file name, what will be imported, what will
// be skipped, and one primary action — and no "AI 已读完…" toast on the side.
check('the import confirmation is an in-panel bar with the real import counts', () => {
  const utils = exports_['./util.js']
  const saved = utils.safeArray(realStore.get().notices)
  realStore.set({
    notices: [],
    importState: {
      status: 'ready',
      message: '这份表是值班网格表。',
      error: null,
      modelNote: '',
      preview: {
        file: 'C:\\Users\\x\\Desktop\\示例部门晚间活动排班表.xlsx',
        sheet: 'Sheet1',
        headerRow: 1,
        rowCount: 120,
        headers: [],
        mapping: {},
        unmapped: [],
        warnings: [],
        plan: { rows: 120, matched: 7, importable: 4, past: 2, beyondHorizon: 1, undated: 0, firstDate: '2026-11-04', lastDate: '2026-12-16', horizonDays: 60, ownerNames: ['张三'] },
      },
      analysis: { mode: 'local', confidence: 0.78, summary: '网格表', hints: [], timeRules: [{ match: ['晚间活动'], start: '19:00', end: '20:20' }], mapping: {}, missing: [] },
    },
  })
  const html = renderToStaticMarkup(h(app.SettingsView, { store: realStore, snapshot }))
  const needed = ['ot-confirm', '确认并导入', '将导入 4 条', '2026-11-04', '不导入：2 条在今天之前、1 条超过 60 天', '看看读表细节']
  for (const needle of needed) {
    if (!html.includes(needle)) throw new Error(`the confirmation bar is missing ${needle}`)
  }
  if (html.includes('AI 已读完')) throw new Error('the old toast copy is still in the panel')
  // Restore the seeded state for the checks that follow.
  realStore.set({ notices: saved })
  const noticeHtml = renderToStaticMarkup(h(app.Notices))
  if (!noticeHtml.includes('ot-notice-stack')) throw new Error('the notice stack has no inner container, so it cannot be clamped into the overlay')
  return 'sticky confirm bar, plan counts, no toast'
})

// Click results do not float. The corner stack is reminders-only now, and the
// one line that still reports a click result is a block in the page body — the
// fallback for actions with no card of their own.
check('a click result is a line in the page, not a card in the corner', () => {
  if (typeof realStore.pushNotice === 'function') {
    throw new Error('the toast API is still exported, so any action can still push a floating card')
  }
  if (typeof realStore.pushReminder !== 'function') throw new Error('reminders have no channel left')
  const before = realStore.get().notices
  realStore.set({ actionReport: { id: 'r1', level: 'error', title: '悬浮窗没能打开', body: '宿主没有回应。' } })
  const html = renderToStaticMarkup(h(app.Dashboard))
  if (!html.includes('ot-inline-report')) throw new Error('the in-page result line did not render')
  if (!html.includes('悬浮窗没能打开')) throw new Error('the result line lost its reason')
  realStore.set({ actionReport: null, notices: before })
  return 'inline result line, reminder-only stack'
})

// The other half of the import page: a document or a picture is read into event
// drafts, not into a column mapping. The bar has to say what will be added, the
// rows have to be editable, and an unticked row must stay out of the count.
check('a reading shows its proposed events, editable, before anything is written', () => {
  realStore.set({
    importState: { status: 'idle', message: '', preview: null, analysis: null, error: null, modelNote: '' },
    extractState: {
      status: 'ready',
      message: '一份值班通知。',
      source: { kind: 'docx', type: 'Word 文档', file: '示例值班通知.docx', path: 'C:\\Users\\x\\Desktop\\示例值班通知.docx', chars: 120, pages: 0, imageCount: 0, notes: ['文档里有 1 张表格'] },
      analysis: {
        mode: 'model',
        model: { provider: 'demo-provider', model: 'demo-model' },
        events: [
          { date: '2026-11-04', start: '08:00', end: '08:30', title: '示例值班甲', location: '示例楼大厅', notes: '带上签到表', confidence: 0.86 },
          { date: '2026-11-04', start: '19:00', end: '20:20', title: '示例签到', location: '', notes: '', confidence: 0.6 },
        ],
        excluded: [{ title: '李四交材料', reason: '是 李四 的事，不是你的' }],
        summary: '读了两次值班，其中一条是别人的。',
        hints: ['晨间活动在门口签到'],
        confidence: 0.72,
        modelNote: 'AI 读的',
      },
      plan: { rows: 1, matched: 1, importable: 1, past: 0, beyondHorizon: 0, undated: 0, firstDate: '2026-11-04', lastDate: '2026-11-04', horizonDays: 60, ownerNames: ['张三'] },
      draft: [
        { key: 'x0', date: '2026-11-04', start: '08:00', end: '08:30', title: '示例值班甲', location: '示例楼大厅', notes: '带上签到表', confidence: 0.86, include: true },
        { key: 'x1', date: '2026-11-04', start: '19:00', end: '20:20', title: '示例签到', location: '', notes: '', confidence: 0.6, include: false },
      ],
      error: null,
    },
  })
  const html = renderToStaticMarkup(h(app.SettingsView, { store: realStore, snapshot }))
  const needed = [
    'ot-confirm',
    '读完了「示例值班通知.docx」',
    '加入日程（1 条）',
    'AI 读出来的日程',
    'ot-extract-row',
    '示例值班甲',
    '示例签到',
    '全不选',
    '不属于你',
  ]
  for (const needle of needed) {
    if (!html.includes(needle)) throw new Error(`the reading view is missing ${needle}`)
  }
  if (html.includes('加入日程（2 条）')) throw new Error('an unticked row was counted')
  // The file picker must offer the new formats, or the feature is unreachable
  // from the one control people actually click.
  for (const extension of ['.pdf', '.docx', '.png']) {
    if (!html.includes(extension)) throw new Error(`the picker does not accept ${extension}`)
  }
  realStore.set({ extractState: { status: 'idle', message: '', source: null, analysis: null, plan: null, draft: [], error: null } })
  return 'reading bar, editable rows, unticked rows excluded'
})

// A reading can propose a run of days, and that row is edited with two dates —
// the shape the panel shows has to match the shape the host will store.
check('a reading can propose a multi-day task, edited as two dates', () => {
  realStore.set({
    importState: { status: 'idle', message: '', preview: null, analysis: null, error: null, modelNote: '' },
    extractState: {
      status: 'ready',
      message: '一份通知。',
      source: { kind: 'txt', type: '文本', file: '通知.txt', path: 'C:\\Users\\x\\通知.txt', chars: 80, pages: 0, imageCount: 0, notes: [] },
      analysis: {
        mode: 'local',
        events: [{ kind: 'span', startDate: '2026-03-10', endDate: '2026-03-14', start: '09:00', end: '11:00', title: '示例任务', confidence: 0.5 }],
        excluded: [],
        summary: '本机读的。',
        hints: [],
        confidence: 0.5,
        modelNote: '本机读的',
      },
      plan: { rows: 1, matched: 1, importable: 1, past: 0, beyondHorizon: 0, undated: 0, spanRows: 1, eventRows: 0, firstDate: '2026-03-10', lastDate: '2026-03-14', horizonDays: 60, ownerNames: ['张三'] },
      draft: [
        { key: 'x0', kind: 'span', startDate: '2026-03-10', endDate: '2026-03-14', start: '09:00', end: '11:00', title: '示例任务', confidence: 0.5, include: true },
      ],
      error: null,
    },
  })
  const html = renderToStaticMarkup(h(app.SettingsView, { store: realStore, snapshot }))
  for (const needle of ['data-kind="span"', '跨天', '2026-03-10', '2026-03-14', '其中 1 条跨天任务', '每天']) {
    if (!html.includes(needle)) throw new Error(`the span reading is missing ${needle}`)
  }
  realStore.set({ extractState: { status: 'idle', message: '', source: null, analysis: null, plan: null, draft: [], error: null } })
  return 'range row with two dates, counted apart from day rows'
})

await check('committing a reading sends day rows and runs as two lists', async () => {
  const eventDraft = { key: 'x0', kind: 'event', date: '2026-03-10', start: '14:00', end: '15:00', title: '示例答辩', confidence: 0.8, include: true }
  const spanDraft = { key: 'x1', kind: 'span', startDate: '2026-03-11', endDate: '2026-03-13', start: '09:00', end: '11:00', title: '示例任务', confidence: 0.7, include: true }
  realStore.set({
    extractState: {
      status: 'ready',
      message: '',
      source: { file: '通知.txt', path: '' },
      analysis: null,
      plan: null,
      draft: [eventDraft, spanDraft],
      error: null,
    },
  })
  const sent = []
  fetchImpl = (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ ok: true, added: 1, addedSpans: 1, skipped: [], snapshot })),
    })
  }
  try {
    await realStore.commitExtraction()
  } finally {
    fetchImpl = () => Promise.reject(new Error('offline in smoke test'))
  }
  const commit = sent.find((entry) => entry.url.includes('/extract/commit'))
  if (commit === undefined) throw new Error('no commit request was sent')
  if (commit.body.events.length !== 1) throw new Error(`events=${commit.body.events.length}`)
  if (commit.body.spans.length !== 1) throw new Error(`spans=${commit.body.spans.length}`)
  if (commit.body.spans[0].startDate !== '2026-03-11') throw new Error('the span lost its start date')
  const message = String(realStore.get().extractState.message)
  if (!message.includes('跨天任务')) throw new Error(`the confirmation does not mention the run: ${message}`)
  // Committing opens the first day it writes; put the fixture's day back so the
  // calendar checks that follow start where they expect to.
  realStore.set({
    day: snapshot.day.dayKey,
    month: snapshot.day.dayKey.slice(0, 7),
    extractState: { status: 'idle', message: '', source: null, analysis: null, plan: null, draft: [], error: null },
  })
  return 'events + spans in one commit, counted separately'
})

check('a new row can be made to repeat, and the rule is not a time shape', () => {
  const form = exports_['./manual.js']
  const html = renderToStaticMarkup(h(form.ManualEventForm, { store: realStore, day: '2026-03-02', now, onCancel: () => {}, onSaved: () => {} }))
  for (const needle of ['重复', '不重复', '每天', '每周', 'ot-add-repeat']) {
    if (!html.includes(needle)) throw new Error(`the repeat control is missing ${needle}`)
  }
  // The three shape buttons stay about when *this* row happens; "每天/每周" are a
  // separate question and belong below the fields.
  const shapesBlock = html.slice(html.indexOf('ot-add-shapes'), html.indexOf('ot-add-repeat'))
  if (shapesBlock.includes('每周')) throw new Error('repeat leaked into the shape picker')
  return 'repeat modes below the fields'
})

check('a repeated row wears its rule, and one occurrence can stop the series', () => {
  const form = exports_['./manual.js']
  const seriesEvent = event({
    id: 'sr_1',
    title: '示例课程二',
    date: '2026-03-02',
    effectiveDate: '2026-03-02',
    source: { sheet: '重复日程', row: null },
    seriesId: 'se_1',
    extras: { seriesId: 'se_1', seriesSummary: '每周一、三 09:00–10:30 · 到 2026-06-01' },
  })
  const timelineHtml = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: '2026-03-02',
      events: [seriesEvent],
      stats: snapshot.day.stats,
      undated: [],
      now,
      onFocus: () => {},
    }),
  )
  if (!timelineHtml.includes('↻ 重复')) throw new Error('the repeated row has no badge')
  if (!timelineHtml.includes('每周一、三')) throw new Error('the badge does not name the rule')
  const editHtml = renderToStaticMarkup(
    h(form.ManualEventForm, { store: realStore, day: '2026-03-02', now, event: seriesEvent, onCancel: () => {}, onSaved: () => {}, onReset: () => {} }),
  )
  for (const needle of ['重复日程的一次', '停掉整个重复', '每周一、三']) {
    if (!editHtml.includes(needle)) throw new Error(`the occurrence editor is missing ${needle}`)
  }
  return 'badge + per-occurrence editor with a series stop'
})


// A page refresh updates this bundle but not the host module, and the symptom —
// "importing a second roster still drops the first" — looks exactly like a fix
// that did nothing. The panel has to say which half is stale.
check('an older host half is called out instead of silently misbehaving', () => {
  realStore.set({ hostStale: true })
  const stale = renderToStaticMarkup(h(app.SettingsView, { store: realStore, snapshot }))
  if (!stale.includes('宿主半还是旧版本')) throw new Error('the stale-host banner is missing')
  if (!stale.includes('托盘退出')) throw new Error('the banner does not say how to fix it')
  realStore.set({ hostStale: false })
  const fresh = renderToStaticMarkup(h(app.SettingsView, { store: realStore, snapshot }))
  if (fresh.includes('宿主半还是旧版本')) throw new Error('the banner is shown on a matching host')
  return 'warns on a stale host, quiet otherwise'
})

check('Dashboard renders live data, not the loading state', () => {
  const html = renderToStaticMarkup(h(app.Dashboard))
  for (const needle of ['示例课程二', 'ot-stat', 'ot-daychip', '示例课程三实验']) {
    if (!html.includes(needle)) throw new Error(`dashboard markup is missing ${needle}`)
  }
  if (html.includes('正在连接 Orbit Time')) throw new Error('dashboard is stuck in its loading state')
  return `${html.length} chars`
})

check('the timeline offers the month calendar, and it is closed by default', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: snapshot.day.undated,
      now,
      onFocus: () => {},
    }),
  )
  if (!html.includes('日历')) throw new Error('the day bar has no calendar toggle')
  // Closed on mount: the strip is the default view, and a month grid that opens
  // itself would push the day's schedule off the first screen.
  if (html.includes('ot-cal-grid')) throw new Error('the calendar rendered without being opened')
  return `${html.length} chars`
})

check('the month calendar marks days that have schedules, and lists the picked day', () => {
  const html = renderToStaticMarkup(
    h(exports_['./calendar.js'].CalendarView, {
      snapshot,
      day: snapshot.day.dayKey,
      onPickDay: () => {},
      onMonth: () => {},
      onClose: () => {},
    }),
  )
  for (const needle of [
    '2026 年 3 月',
    'ot-cal-grid',
    'ot-cal-cell',
    'data-marked="true"',
    '示例签到',
    '2 天有日程 · 共 3 条',
  ]) {
    if (!html.includes(needle)) throw new Error(`calendar markup is missing ${needle}`)
  }
  // 42 cells in a Monday-first grid; March 2026 opens on a Sunday, so the first
  // row belongs to February. A wrong offset shows up here as a missing 23.
  const cells = html.split('ot-cal-cell').length - 1
  if (cells !== 42) throw new Error(`the grid has ${cells} cells, expected 42`)
  if (html.indexOf('>23<') === -1) throw new Error('the leading week of the previous month is missing')
  if (!html.includes('data-outside="true"')) throw new Error('days outside the month are not marked as such')

  // The cells' own labels have to advance one day at a time from the first one.
  // Everything else about a calendar can look right while the day each schedule
  // is filed under is off by a fortnight.
  const labels = html.match(/title="(\d+) 月 (\d+) 日 (周.)/g) || []
  if (labels.length !== 42) throw new Error(`only ${labels.length} cells carry a date label`)
  let previous = null
  for (const label of labels) {
    const [, month, day, weekday] = /title="(\d+) 月 (\d+) 日 (周.)/.exec(label)
    const date = new Date(2026, Number(month) - 1, Number(day))
    if (previous !== null && date.getTime() - previous.getTime() !== 86_400_000) {
      throw new Error(`the grid jumps from ${previous.toDateString()} to ${date.toDateString()}`)
    }
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
    if (weekdays[date.getDay()] !== weekday) {
      throw new Error(`${date.toDateString()} is labelled ${weekday}, should be ${weekdays[date.getDay()]}`)
    }
    previous = date
  }
  const first = new Date(2026, 1, 23)
  if (previous === null || previous.getTime() - first.getTime() !== 41 * 86_400_000) {
    throw new Error('the grid does not end 41 days after 2026-02-23')
  }
  return `${html.length} chars, ${cells} cells, 2026-02-23 → 2026-04-05`
})

check('a multi-day task is pinned above the day, counted in days', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: snapshot.day.undated,
      now,
      onFocus: () => {},
    }),
  )
  for (const needle of ['ot-span-main', '示例任务', '第 3/5 天', '还剩 2 天', '完成整段', '改一下', '每天 09:00–11:00']) {
    if (!html.includes(needle)) throw new Error(`the span row is missing ${needle}`)
  }
  // Two days are behind it, today is the third: two filled beads and one halo.
  if ((html.match(/ot-span-dot-done/g) || []).length !== 2) throw new Error('the bead row does not show two finished days')
  if ((html.match(/ot-span-dot-now/g) || []).length !== 1) throw new Error('today is not marked in the bead row')
  // Its daily window is booked time, so it is drawn where its hours fall.
  if (!html.includes('ot-ev-span')) throw new Error('the daily window is not drawn in the hour list')
  return 'band row + day beads + window block'
})

check('a multi-day task that lost the ring to a pomodoro still gets one line', () => {
  // The fixture clock is `event-elapsed` (an open row is running), so the ring is
  // not the span's. The card must still say the span exists — "it vanished
  // because something else had the number" is how a feature stops being trusted.
  const html = renderToStaticMarkup(h(app.FloatingWidget))
  if (!html.includes('ot-float-span')) throw new Error('the span line is missing when the ring is taken')
  if (!html.includes('第 3/5 天')) throw new Error('the span line does not say which day it is')
  return 'span line beside the running row'
})

check('the day ring counts days instead of sweeping a clock', () => {
  const saved = realStore.get().snapshot
  realStore.set({ snapshot: Object.assign({}, snapshot, { clock: spanClock }) })
  const html = renderToStaticMarkup(h(app.FloatingWidget))
  realStore.set({ snapshot: saved })
  // Five cells for five days, `3/5` in the middle, and the task's name under it.
  if ((html.match(/class="ot-ring-seg /g) || []).length !== 5) throw new Error('the ring does not have one cell per day')
  if ((html.match(/ot-ring-seg-done/g) || []).length !== 2) throw new Error('the finished days are not filled')
  if ((html.match(/ot-ring-seg-now/g) || []).length !== 1) throw new Error('today is not marked on the ring')
  if (!html.includes('>3/5<')) throw new Error('the ring centre does not say 3/5')
  if (!html.includes('第 3 天')) throw new Error('the ring caption lost the day')
  if (!html.includes('还剩 2 天')) throw new Error('the ring subject lost the remaining days')
  return '5 cells, 2 done, 1 current, 3/5'
})

check('a commitment inside a multi-day run owns the number, and the ring keeps the days', () => {
  // The reported defect: a five-day run held the big number for five days, so a
  // quiz inside the run had nowhere to appear — "小环里看不到这个期间要干的事".
  // The run keeps the ring (the cells are its progress) and the number counts to
  // the commitment. The run's name moves to the 跨天 chip below the ring: in guard
  // mode the number is a whole duration, and a third line inside the circle reached
  // the track and read as text pinned against it.
  const saved = realStore.get().snapshot
  const quizEvent = event({
    id: 'quiz',
    title: '第二章 测验',
    phase: 'upcoming',
    start: '13:00',
    end: '13:30',
    effectiveStart: '13:00',
    effectiveEnd: '13:30',
    startMs: now + 46 * 3_600_000,
    endMs: now + 46 * 3_600_000 + 30 * 60_000,
    minutesUntilStart: 46 * 60,
    minutesUntilEnd: 46 * 60 + 30,
  })
  quizEvent.dayLabel = '后天'
  const guardFace = {
    mode: 'guard',
    caption: '后开始',
    title: '第二章 测验',
    start: '13:00',
    text: '1 天 22 小时',
    short: '1天22时',
    tiny: '1天',
    scale: 'day',
    seconds: 46 * 3_600,
    totalSeconds: 0,
    progress: 0.6,
    running: false,
    direction: 'down',
    days: { index: 3, total: 5, left: 2 },
    span: { title: '示例任务', dayIndex: 3, totalDays: 5, leftDays: 2, progress: 0.6, last: false },
    guard: { id: 'quiz', title: '第二章 测验', start: '13:00', when: '后天 13:00', seconds: 46 * 3_600, kind: 'start' },
    marks: [],
  }
  const withGuard = JSON.parse(JSON.stringify(snapshot))
  withGuard.clock = guardFace
  withGuard.currentEvent = null
  withGuard.nextEvent = quizEvent
  withGuard.activeSpan = Object.assign({}, snapshot.activeSpan, { id: 'sp' })
  withGuard.upcoming = [quizEvent]
  realStore.set({ snapshot: withGuard })
  const html = renderToStaticMarkup(h(app.FloatingWidget))
  realStore.set({ snapshot: saved })
  if ((html.match(/class="ot-ring-seg /g) || []).length !== 5) throw new Error('the ring lost its one cell per day')
  if (!html.includes('1 天 22 小时')) throw new Error(`the number is not the commitment's distance: ${html.slice(0, 500)}`)
  if (!html.includes('>1天22时<')) throw new Error('the ring centre did not switch the duration to its one-line form')
  if (!html.includes('后开始')) throw new Error('the number does not say what it counts')
  if (html.includes('ot-ring-subject')) throw new Error('guard mode still draws the run against the ring')
  if (!html.includes('ot-float-span')) throw new Error('the run has no line below the ring')
  if (!html.includes('示例任务')) throw new Error('the run lost its name')
  if (!html.includes('第 3/5 天')) throw new Error('the run line lost the day count')
  if (!html.includes('第二章 测验')) throw new Error('the commitment is not named')
  if (!html.includes('后天 13:00')) throw new Error('the list does not say which day the commitment is on')
  return 'guard face + day cells + named commitment'
})

check('a countdown days away is a phrase on the card, not a 2-digit hour count', () => {
  // The reported defect: the capsule said `86:42` for a row three and a half days
  // out — a true number that answers nothing. The expanded card has the room, so
  // it gets the whole sentence, and the size steps down to keep it inside the
  // ring instead of clipping it mid-word.
  const saved = realStore.get().snapshot
  const farClock = {
    mode: 'next',
    caption: '后开始',
    text: '3 天 14 小时',
    short: '3天14时',
    tiny: '3天',
    scale: 'day',
    seconds: 3 * 86_400 + 14 * 3600,
    totalSeconds: 0,
    progress: 0,
    running: false,
    direction: 'down',
  }
  realStore.set({ snapshot: Object.assign({}, snapshot, { clock: farClock }) })
  const html = renderToStaticMarkup(h(app.FloatingWidget))
  realStore.set({ snapshot: saved })
  if (!html.includes('3 天 14 小时')) throw new Error(`the card does not say the distance in days: ${html.slice(0, 500)}`)
  if (/86:42/.test(html)) throw new Error(`the card still counts hours past a day: ${html.slice(0, 500)}`)
  if (!html.includes('ot-ring-time-day')) throw new Error('the phrase kept the clock size and would clip in the ring')
  if (!html.includes('后开始')) throw new Error('the card does not say what the number counts')
  // A clock-scale face keeps the clock size: the step-down must not apply to it.
  const savedHtml = renderToStaticMarkup(h(app.FloatingWidget))
  if (savedHtml.includes('ot-ring-time-day')) throw new Error('a clock-scale countdown was sized as a day-scale one')
  return '3 天 14 小时 + a stepped-down size'
})

check('the calendar draws a multi-day task as one band across the week', () => {
  const html = renderToStaticMarkup(
    h(exports_['./calendar.js'].CalendarView, {
      snapshot,
      day: snapshot.day.dayKey,
      onPickDay: () => {},
      onMonth: () => {},
      onClose: () => {},
    }),
  )
  if (!html.includes('ot-cal-band')) throw new Error('the calendar drew no band')
  // 02-28 → 03-04 crosses the week break, so exactly one edge of each week's
  // segment is a real end: one rounded start and one rounded finish, not four.
  if ((html.match(/ot-cal-band-start/g) || []).length !== 1) throw new Error('the band starts more than once')
  if ((html.match(/ot-cal-band-end/g) || []).length !== 1) throw new Error('the band ends more than once')
  if (!/grid-column:6 \/ span 2/.test(html)) throw new Error('the first week segment is not 02-28 → 03-01')
  if (!/grid-column:1 \/ span 3/.test(html)) throw new Error('the second week segment is not 03-02 → 03-04')
  if (!html.includes('共 5 天 · 第 3/5 天')) throw new Error('the band tooltip does not state the range and the day')
  return 'one band, split at the week, one cap per real end'
})

check('the sidebar orbit shows how far into a multi-day task we are', () => {
  const saved = realStore.get().snapshot
  realStore.set({ snapshot })
  const running = renderToStaticMarkup(h(app.OrbitGlyph, { size: 16 }))
  realStore.set({ snapshot: Object.assign({}, snapshot, { activeSpan: null }) })
  const idle = renderToStaticMarkup(h(app.OrbitGlyph, { size: 16 }))
  realStore.set({ snapshot: saved })
  if (!running.includes('ot-orbit-progress')) throw new Error('the orbit did not draw the elapsed arc')
  if (!/第 3\/5 天/.test(running)) throw new Error('the orbit tooltip does not say which day it is')
  // Idle keeps the mark it always had: no progress arc, satellite intact.
  if (idle.includes('ot-orbit-progress')) throw new Error('the idle orbit drew a progress arc for nothing')
  if (!/r="1.7"/.test(idle)) throw new Error('the idle orbit lost its satellite')
  return 'orbit + elapsed arc while a run is live'
})

check('the add form offers 连续多天 with two dates and a derived length', () => {
  const form = exports_['./manual.js']
  const html = renderToStaticMarkup(
    h(form.ManualEventForm, { store: realStore, day: '2026-03-02', now, span: spanFixture, onCancel: () => {}, onSaved: () => {} }),
  )
  for (const needle of ['连续多天', '开始日期', '结束日期', '5 天 · 完成一次', '保存这段', '不按天打卡', '每天时段', '留空 = 整天都在']) {
    if (!html.includes(needle)) throw new Error(`the span form is missing ${needle}`)
  }
  // The run itself has no clock; only the optional daily window does — two time
  // inputs, both of them the window's, never a "start of the task" field.
  if ((html.match(/type="time"/g) || []).length !== 2) throw new Error('the span form should offer exactly the two window times')
  if (!html.includes('ot-add-window-time')) throw new Error('the window inputs are not marked as the window')
  return 'two dates, length derived, optional daily window'
})

check('a day whose only schedule is finished still reads as a day, not as an empty one', () => {
  // The grid and the summary have to agree: a day whose only item was ticked off
  // still draws a marker, so a summary reading "共 0 条" over it must say why.
  const month = buildMonth()
  const dayKey = '2026-03-05'
  const cell = month.grid.find((entry) => entry.dayKey === dayKey)
  if (cell === undefined) throw new Error(`${dayKey} is not in the fixture grid`)
  cell.count = 0
  cell.titles = ['补交材料']
  cell.hasEvents = true
  // The whole month is finished, which is the state the summary has to explain
  // rather than flatten into "这个月没有日程".
  month.eventCount = 0
  month.dayCount = month.grid.filter((entry) => entry.inMonth && entry.hasEvents === true).length
  month.items = [{ id: 'done-only', title: '补交材料', start: '10:00', end: '10:30', place: '', done: true }]
  const html = renderToStaticMarkup(
    h(exports_['./calendar.js'].CalendarView, {
      snapshot: Object.assign({}, snapshot, { month }),
      day: dayKey,
      onPickDay: () => {},
      onMonth: () => {},
      onClose: () => {},
    }),
  )
  if (!/data-marked="true"/.test(html)) throw new Error('the finished-only day is not marked on the grid')
  if (!html.includes('其余已完成')) {
    throw new Error('the summary claims nothing is on over a dotted day: ' + html.slice(html.indexOf('ot-cal-summary'), html.indexOf('ot-cal-summary') + 300))
  }
  if (!html.includes('已完成 1 条')) throw new Error('the day list does not admit the item is still there')
  if (!/data-done="true"/.test(html)) throw new Error('the finished item is not flagged as done')
  return '1 marked day, 0 outstanding, 1 finished'
})

check('the calendar pages months through the store, not the open day', () => {
  if (typeof realStore.setMonth !== 'function') throw new Error('store.setMonth is missing')
  // The smoke fixture is dated 2026-03; the store's own month default is
  // whatever today is, so assert the relationship rather than a literal.
  const expected = snapshot.day.dayKey.slice(0, 7)
  if (realStore.get().month !== expected) throw new Error(`store month is ${realStore.get().month}, expected ${expected}`)
  realStore.set({ month: '2026-04' })
  if (realStore.get().month !== '2026-04') throw new Error('set() did not carry the month')
  if (realStore.get().day !== snapshot.day.dayKey) throw new Error('paging months moved the open day')
  realStore.set({ month: expected })
  if (realStore.get().month !== expected) throw new Error('the month could not be put back')
  return 'month is independent state'
})

// The grid is only as good as the request that fills it: the month the user is
// browsing has to be on the wire, not inferred by the host from the open day.
const calendarRequests = []
fetchImpl = (url) => {
  calendarRequests.push(String(url))
  return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(snapshot)) })
}
await check('the calendar puts the month it is browsing on the wire', async () => {
  realStore.set({ month: snapshot.day.dayKey.slice(0, 7) })
  await realStore.setMonth('2026-04')
  if (!calendarRequests.some((url) => url.includes('month=2026-04'))) {
    throw new Error(`setMonth sent ${JSON.stringify(calendarRequests)}`)
  }
  if (!calendarRequests.some((url) => url.includes('month=2026-04') && url.includes('day=' + snapshot.day.dayKey))) {
    throw new Error('paging months dropped the open day from the request')
  }
  await realStore.setDay('2026-04-17')
  const last = calendarRequests[calendarRequests.length - 1]
  if (!last.includes('day=2026-04-17') || !last.includes('month=2026-04')) {
    throw new Error(`picking a date sent ${last}`)
  }
  await realStore.setDay(snapshot.day.dayKey)
  return `${calendarRequests.length} requests, day and month together`
})

// A countdown has to speak in the unit its horizon deserves. A minutes:seconds
// clock is right for "23 分钟后" and nonsense for "5 天后": the seconds tick for
// days and nothing anybody can act on changes with them.
check('a countdown speaks in the unit its horizon deserves', () => {
  const u = exports_['./util.js']
  const cases = [
    [5 * 86_400_000 + 3 * 3_600_000, '5 天 3 小时'],
    [86_400_000, '1 天'],
    [23 * 3_600_000 + 59 * 60_000 + 59_000, '23:59:59'],
    [59 * 60_000 + 30_000, '59:30'],
  ]
  for (const [ms, expected] of cases) {
    const actual = u.formatCountdown(ms)
    if (actual !== expected) throw new Error(`formatCountdown(${ms}) = ${actual}, expected ${expected}`)
  }
  const short = u.formatCountdownShort(5 * 86_400_000 + 3 * 3_600_000)
  if (short !== '5天3时') throw new Error(`the mini card form is ${short}`)
  const relative = u.formatRelative(5 * 1440 + 21 * 60)
  if (relative !== '5 天 21 小时后') throw new Error(`relative time still counts hours past a day: ${relative}`)
  // And the panel really uses it rather than its own clock.
  if (!('formatCountdown' in u) || !('formatCountdownShort' in u)) throw new Error('the countdown helpers are not exported')
  return 'days above a day, clock below it'
})

check('the add-event form renders, and adding one sends the date it was opened on', async () => {
  const formModule = exports_['./manual.js']
  // `now` is the panel's millisecond clock, exactly as the timeline passes it.
  // Handing the form a Date here once hid a crash: `now.getHours is not a
  // function` threw inside its first render and took the whole page blank, since
  // a render error has no boundary to land in. The value has to match the app's,
  // not be convenient for the test.
  const openAt = new Date(2026, 2, 17, 14, 37).getTime()
  const html = renderToStaticMarkup(
    h(formModule.ManualEventForm, {
      store: realStore,
      day: '2026-03-17',
      now: openAt,
      onCancel: () => {},
      onSaved: () => {},
    }),
  )
  for (const needle of ['ot-add-grid', '要做什么', '加进日程', 'type="date"', 'type="time"']) {
    if (!html.includes(needle)) throw new Error(`the form is missing ${needle}`)
  }
  // The date field defaults to the day the form was opened on, and the time to
  // the next full hour — a blank form should already be usable.
  if (!html.includes('value="2026-03-17"')) throw new Error('the date field does not default to the open day')
  if (!html.includes('value="15:00"')) throw new Error(`the start time is not the next full hour: ${html.match(/type="time" value="[^"]*"/g)}`)

  // The same timeline the user clicks in, so a crash inside the form's first
  // render is caught by the check that claims to cover the form.
  const timelineHtml = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: snapshot.day.undated,
      now: Date.now(),
      onFocus: () => {},
    }),
  )
  if (!timelineHtml.includes('ot-daybar')) throw new Error('the timeline did not render')
  if (!timelineHtml.includes('加一条')) throw new Error('the timeline offers no way to add an event')

  const sent = []
  fetchImpl = (url, init) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')))
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(snapshot)) })
  }
  const day = await realStore.addEvent({ date: '2026-03-19', start: '08:00', end: '09:00', title: '示例任务庚', manual: true })
  const body = sent.find((entry) => entry.action === 'add')
  if (body === undefined) throw new Error(`no add request was sent: ${JSON.stringify(sent)}`)
  if (body.event.date !== '2026-03-19' || body.event.title !== '示例任务庚') {
    throw new Error(`the add request carried ${JSON.stringify(body.event)}`)
  }
  if (body.event.manual !== true) throw new Error('the row was not marked as hand-added')
  if (day !== '2026-03-19') throw new Error(`adding for the 19th left the panel on ${day}`)
  await realStore.setDay(snapshot.day.dayKey)
  return 'fields, defaults, request shape, and the day it opens'
})

check('a client-side failure is written where it can be read afterwards', async () => {
  // A blank window leaves nothing behind: no console, no stack, just "it was
  // white". The diagnostics route is the only durable record, so the reporting
  // path itself is worth a test — silently broken diagnostics look exactly like
  // a page that never failed.
  const app = exports_['./index.js'] || exports_
  if (typeof app.reportClientError !== 'function') throw new Error('reportClientError is not exported')

  const sent = []
  fetchImpl = (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ ok: true })) })
  }
  app.reportClientError('render', 'Objects are not valid as a React child', 'Error: boom\n    at note')
  await new Promise((done) => setTimeout(done, 30))
  const first = sent.filter((entry) => String(entry.url).includes('/debug/client'))
  if (first.length !== 1) throw new Error(`the failure was reported ${first.length} times`)
  const payload = first[0].body
  if (payload.kind !== 'event') throw new Error(`kind=${payload.kind}`)
  if (!String(payload.name).startsWith('crash:render:')) throw new Error(`name=${payload.name}`)
  if (!String(payload.card && payload.card.stack).includes('at note')) throw new Error('the stack was dropped')

  // The same failure twice must not flush the record: a render loop throws on
  // every frame, and forty copies of one message push out the interesting one.
  app.reportClientError('render', 'Objects are not valid as a React child', 'Error: boom')
  await new Promise((done) => setTimeout(done, 30))
  const again = sent.filter((entry) => String(entry.url).includes('/debug/client'))
  if (again.length !== 1) throw new Error(`a duplicate was reported: ${again.length} requests`)
  return 'one report, deduped'
})

check('the in-page card shows the schedule clock, not the idle pomodoro', () => {
  // The page card and the desktop capsule are two renderings of one rule. The card
  // used to draw the pomodoro's `00:00` whenever no focus session ran, next to a
  // live schedule — the same defect the capsule had.
  const panel = exports_['./panel.js']
  const html = renderToStaticMarkup(h(panel.FloatingWidget))
  if (!html.includes('40:00')) throw new Error(`the card does not show the clock face: ${html.slice(0, 400)}`)
  if (!html.includes('已进行')) throw new Error('the card does not say what the number counts')
  if (html.includes('>00:00<')) throw new Error('the card still draws the idle pomodoro clock')

  // Without the field — an older host half that has not been restarted — it must
  // fall back instead of rendering nothing.
  const legacy = JSON.parse(JSON.stringify(snapshot))
  delete legacy.clock
  realStore.set({ snapshot: legacy })
  const fallback = renderToStaticMarkup(h(panel.FloatingWidget))
  if (fallback.length < 200) throw new Error('the card collapsed against an older host')
  realStore.set({ snapshot })
  return 'schedule clock + legacy fallback'
})

check('the dot capsule says what its number counts, too', () => {
  // The dot is the third rendering of one rule, and it was the last one still
  // doing its own arithmetic: `formatCountdownShort(next.startMs - now)`, clamped
  // at zero. So the instant that row started, the number pinned at `00:00` beside
  // a title that was already happening — exactly the defect the expanded card and
  // the desktop capsule shed when the host took over the clock. It reads the host
  // field now, and names the row the number is counting.
  const panel = exports_['./panel.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const memory = new Map([['orbit-time.float.collapsed', '1']])
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  const renderDot = () => {
    const html = renderToStaticMarkup(h(panel.FloatingWidget))
    if (!html.includes('ot-float-mini')) throw new Error(`the dot shape did not render: ${html.slice(0, 300)}`)
    return html
  }
  try {
    let html = renderDot()
    if (!html.includes('40:00')) throw new Error(`the dot does not show the host clock face: ${html.slice(0, 400)}`)
    if (!html.includes('已进行')) throw new Error('the dot does not say what its number counts')
    // The open row is the one the clock is inside, so the title has to name it.
    if (!html.includes('示例任务丙')) throw new Error(`the dot titles the wrong row: ${html.slice(0, 400)}`)
    if (html.includes('00:00')) throw new Error(`the dot still draws a clamped countdown: ${html.slice(0, 400)}`)

    // A row days away is a day count, not an hour count. The host publishes a
    // width for each surface — `text` for the expanded card, `short` for this card
    // and the desktop capsule, `tiny` for the 34 px ring — so the dot says
    // `8天18时`, never `86:42`, and never the floating card's sentence.
    const far = event({
      id: 'far',
      title: '示例值班甲',
      phase: 'upcoming',
      start: '08:00',
      end: '08:30',
      startMs: now + 8 * 86_400_000 + 18 * 3_600_000,
      endMs: now + 8 * 86_400_000 + 18 * 3_600_000 + 30 * 60_000,
      minutesUntilStart: 8 * 1440 + 18 * 60,
    })
    const farSnapshot = JSON.parse(JSON.stringify(snapshot))
    farSnapshot.clock = {
      mode: 'next',
      caption: '后开始',
      text: '8 天 18 小时',
      short: '8天18时',
      tiny: '8天',
      scale: 'day',
      seconds: 8 * 86_400 + 18 * 3600,
      totalSeconds: 0,
      progress: 0,
      running: false,
      direction: 'down',
    }
    farSnapshot.nextEvent = far
    farSnapshot.currentEvent = null
    farSnapshot.day.events = [far]
    realStore.set({ snapshot: farSnapshot })
    html = renderDot()
    if (html.includes('--:--')) throw new Error(`the dot answered a far-away row with --:--: ${html.slice(0, 400)}`)
    // The dot takes the compact day form, and no clock at all.
    if (!html.includes('8天18时')) throw new Error(`the dot does not say days and hours: ${html.slice(0, 400)}`)
    if (/86:42|8:18/.test(html)) throw new Error(`the dot counted hours at a three-day distance: ${html.slice(0, 400)}`)
    if (html.includes('8 天 18 小时')) {
      throw new Error(`the dot took the sentence width meant for the expanded card: ${html.slice(0, 400)}`)
    }
    // The caption belongs beside the number now — it is the number's unit, not
    // the second line's prefix. `8天18时 后开始` reads as one sentence; the line
    // below spends itself on the row's name.
    if (!/class="ot-float-mini-caption">后开始</.test(html)) {
      throw new Error(`the dot lost the caption that explains its number: ${html.slice(0, 400)}`)
    }
    if (html.includes('后开始 · 示例值班甲')) {
      throw new Error('the caption is still repeated on the second line')
    }
    if (!html.includes('示例值班甲')) throw new Error(`the dot does not name the row: ${html.slice(0, 400)}`)

    // An older host publishes one width and no scale: the dot falls back to it
    // rather than showing nothing, and `--:--` still becomes the day count.
    const legacyFar = JSON.parse(JSON.stringify(farSnapshot))
    legacyFar.clock = { mode: 'next', caption: '后开始', text: '--:--', seconds: 0, totalSeconds: 0, progress: 0, running: false, direction: 'down' }
    realStore.set({ snapshot: legacyFar })
    html = renderDot()
    if (html.includes('--:--')) throw new Error(`the dot shows dashes instead of the day count: ${html.slice(0, 400)}`)
    if (!html.includes('天')) throw new Error(`the legacy dot fallback lost its unit: ${html.slice(0, 400)}`)

    // Nothing at all: say that, rather than the same dashes.
    const idleSnapshot = JSON.parse(JSON.stringify(snapshot))
    idleSnapshot.clock = { mode: 'idle', caption: '空闲', text: '--:--', short: '--:--', tiny: '--:--', scale: 'none', seconds: 0, totalSeconds: 0, progress: 0, running: false, direction: 'none' }
    idleSnapshot.nextEvent = null
    idleSnapshot.currentEvent = null
    idleSnapshot.day.events = []
    realStore.set({ snapshot: idleSnapshot })
    html = renderDot()
    if (html.includes('--:--')) throw new Error(`the dot shows dashes when there is nothing at all: ${html.slice(0, 400)}`)
    if (!html.includes('空闲')) throw new Error(`the idle dot does not say it is idle: ${html.slice(0, 400)}`)
    if (!html.includes('今天没有日程')) throw new Error('the idle dot does not say the day is empty')
  } finally {
    realStore.set({ snapshot })
    seat.localStorage = previousStorage
  }
  return 'host clock, day-scale fallback, and an idle that says so'
})

check('a row starting inside the block owns the number, and the ring marks where', () => {
  // The reported defect: a 12:00–18:00 block held the whole capsule, so the
  // 15:00 meeting inside it was invisible — the number counted to 18:00 and the
  // ring only knew about the block. The host now sends `interrupt`, and the ring
  // carries a mark at the meeting's fraction of the block.
  const panel = exports_['./panel.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const memory = new Map([['orbit-time.float.collapsed', '1']])
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  try {
    const block = event({
      id: 'block',
      title: '示例活动甲',
      phase: 'current',
      start: '12:00',
      end: '18:00',
      effectiveStart: '12:00',
      effectiveEnd: '18:00',
      startMs: now - 127 * 60_000,
      endMs: now + 233 * 60_000,
      minutesUntilStart: -127,
      minutesUntilEnd: 233,
      progress: 0.35,
    })
    const meeting = event({
      id: 'meeting',
      title: '示例例会',
      phase: 'upcoming',
      start: '15:00',
      end: '16:00',
      effectiveStart: '15:00',
      effectiveEnd: '16:00',
      startMs: now + 53 * 60_000,
      endMs: now + 113 * 60_000,
      minutesUntilStart: 53,
      minutesUntilEnd: 113,
    })
    const interrupt = JSON.parse(JSON.stringify(snapshot))
    interrupt.clock = {
      mode: 'interrupt',
      caption: '后开始',
      title: '示例例会',
      start: '15:00',
      text: '53 分',
      short: '53分',
      tiny: '53分',
      scale: 'word',
      seconds: 3180,
      totalSeconds: 0,
      progress: 0.35,
      running: false,
      direction: 'down',
      marks: [{ at: 0.5, title: '示例例会', start: '15:00', seconds: 3180, kind: 'start' }],
      mark: 0.5,
      block: { title: '示例活动甲', start: '12:00', end: '18:00', leftSeconds: 23_200, progress: 0.35 },
    }
    interrupt.currentEvent = block
    interrupt.nextEvent = meeting
    interrupt.day.events = [block, meeting]
    realStore.set({ snapshot: interrupt })
    const html = renderToStaticMarkup(h(panel.FloatingWidget))
    if (!html.includes('ot-float-mini')) throw new Error(`the dot shape did not render: ${html.slice(0, 300)}`)
    // The number is a duration with units, and the caption sits beside it.
    if (!html.includes('53分')) throw new Error(`the dot does not show the time until the meeting: ${html.slice(0, 400)}`)
    if (!/class="ot-float-mini-caption">后开始</.test(html)) throw new Error('the number does not say what it counts')
    // The agenda rail names the meeting and its clock time as two facts: the
    // title in the title column, the start in the time column. The old combined
    // `15:00 示例例会` string is gone because tags now own the status word.
    if (!/class="ot-float-agenda-title">示例例会</.test(html) || !/class="ot-float-agenda-time">15:00</.test(html)) {
      const at = html.indexOf('示例例会')
      throw new Error(`the dot does not name the meeting and its clock time: ${at < 0 ? html.slice(0, 700) : html.slice(Math.max(0, at - 400), at + 500)}`)
    }
    // The ring keeps the block — its progress — and puts a notch where the
    // meeting starts, which is the part that used to be invisible.
    if (!html.includes('ot-ring-mark')) throw new Error('the ring has no mark for the row inside the block')
    if (!/class="ot-ring-arc"[^>]*stroke-dashoffset/.test(html)) throw new Error('the ring lost the block progress')
    if (!html.includes('stroke-dashoffset')) throw new Error('the ring lost its progress arc')
  } finally {
    realStore.set({ snapshot })
    seat.localStorage = previousStorage
  }
  return 'interrupt face + ring mark'
})

check('the in-page card names what comes after the class run', () => {
  // The complaint behind the relay: during a full afternoon of classes the card
  // says only the next class, so the evening arrangement after the last one is
  // invisible exactly when the panel cannot be opened. The host publishes one
  // `relay`; the expanded card splits its list at that point, and the dot grows a
  // third line for it.
  const panel = exports_['./panel.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const renderCard = () => renderToStaticMarkup(h(panel.FloatingWidget))

  // Expanded card: the divider sits inside the list, immediately before the first
  // row the relay names, and every such row carries the accent marker.
  let html = renderCard()
  if (!html.includes('ot-float-list')) throw new Error(`the expanded card did not render: ${html.slice(0, 300)}`)
  if (!html.includes('<div class="ot-float-list-mark">课后 · 18:00 之后</div>')) {
    throw new Error(`the expanded card has no relay divider: ${html.slice(0, 600)}`)
  }
  if (!/<div class="ot-float-list-mark">[^<]*<\/div><div class="ot-float-row"[^>]*>/.test(html)) {
    throw new Error('the divider is not immediately before a list row')
  }
  if (html.indexOf('ot-float-list-mark') > html.indexOf(clubEvent.title)) {
    throw new Error('the divider comes after the row it announces')
  }
  const markedRows = html.match(/<div class="ot-float-row"[^>]*data-relay="true"[^>]*>[\s\S]*?<\/div>/g) ?? []
  if (markedRows.length !== 2) throw new Error(`the relay rows are marked ${markedRows.length} times, expected 2`)
  if (!markedRows.some((row) => row.includes(clubEvent.title))) throw new Error('the 19:10 row lost its marker')
  if (!markedRows.some((row) => row.includes(labEvent.title))) throw new Error('the tomorrow row lost its marker')
  if (!markedRows.some((row) => row.includes('明天 09:00'))) throw new Error('a relay row after midnight does not say which day it is')

  // An older host has no field at all: the list renders exactly as it used to.
  const legacy = JSON.parse(JSON.stringify(snapshot))
  delete legacy.relay
  realStore.set({ snapshot: legacy })
  html = renderCard()
  if (html.includes('ot-float-list-mark') || html.includes('data-relay')) {
    throw new Error('a host with no relay grew a divider anyway')
  }
  realStore.set({ snapshot })

  // The dot capsule — the surface the user actually stares at — grows a third
  // line: the label as a tag and up to two rows as one ellipsised sentence.
  const memory = new Map([['orbit-time.float.collapsed', '1']])
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  const renderDot = () => {
    const dot = renderCard()
    if (!dot.includes('ot-float-mini')) throw new Error(`the dot did not render: ${dot.slice(0, 300)}`)
    return dot
  }
  try {
    html = renderDot()
    if (!html.includes('ot-float-mini has-relay')) throw new Error('the dot did not grow for its third line')
    if (!/class="ot-float-mini-relay-tag">课后</.test(html)) throw new Error(`the dot lost the relay label: ${html.slice(0, 600)}`)
    if (!html.includes('19:10 示例活动甲 · 明天 09:00 示例实验（第三组）')) {
      throw new Error(`the dot does not name the rows after the class: ${html.slice(0, 900)}`)
    }
    // The day word belongs to rows that are not today — and `今天` is dropped,
    // because a card about today saying so is a word of no information.
    if (html.includes('今天 19:10')) throw new Error('the dot prefixed a today row with 今天')
    if (!html.includes('title="课后 19:10 示例活动甲 · 明天 09:00 示例实验（第三组）"')) {
      throw new Error('the full relay list is not in the tooltip')
    }

    // `relay: null` and no field both keep the resting 60 px pill.
    const nullRelay = JSON.parse(JSON.stringify(snapshot))
    nullRelay.relay = null
    realStore.set({ snapshot: nullRelay })
    html = renderDot()
    if (html.includes('ot-float-mini-relay') || html.includes('has-relay')) throw new Error('a null relay still grew a third line')
    realStore.set({ snapshot: legacy })
    html = renderDot()
    if (html.includes('ot-float-mini-relay') || html.includes('has-relay')) throw new Error('an older host still grew a third line')
  } finally {
    realStore.set({ snapshot })
    seat.localStorage = previousStorage
  }
  return 'divider in the list, third line on the dot, untouched without a relay'
})

check('the next-up card carries the relay under its lanes', () => {
  const timeline = exports_['./timeline.js']
  const render = (props) => renderToStaticMarkup(h(timeline.NextCard, Object.assign({ next: nextEvent, current: openEvent, now }, props)))
  const html = render({ relay: snapshot.relay })
  if (!html.includes('ot-next-lanes')) throw new Error('the lanes are no longer their own column')
  if (!html.includes('ot-next-relay')) throw new Error(`the card dropped the relay: ${html.slice(0, 700)}`)
  if (!/class="ot-next-relay-tag">课后</.test(html)) throw new Error('the relay is not labelled')
  if (!html.includes('19:10 示例活动甲 · 明天 09:00 示例实验（第三组）')) throw new Error('the card does not name the rows after the run')
  if (!html.includes('title="课后 19:10 示例活动甲 · 明天 09:00')) throw new Error('the full relay list is not in the tooltip')
  // Under the lanes, not between them: the strip comes after the last lane.
  const relayAt = html.indexOf('ot-next-relay')
  const lastLaneAt = html.lastIndexOf('ot-next-lane')
  if (lastLaneAt === -1 || relayAt < lastLaneAt) throw new Error('the relay is not under the lanes')

  // Exported and rendered directly in tests, so `undefined` and `null` must both
  // render exactly the card that existed before the field did.
  for (const props of [{}, { relay: null }, { relay: undefined }, { relay: {} }]) {
    const before = render(props)
    if (before.includes('ot-next-relay')) throw new Error(`relay ${JSON.stringify(props.relay)} still drew a strip`)
  }

  // TimelineView feeds the card from the snapshot, so no caller has to plumb it.
  const view = renderToStaticMarkup(
    h(timeline.TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: snapshot.day.undated,
      now,
      onFocus: () => {},
    }),
  )
  if (!view.includes('ot-next-relay')) throw new Error('the timeline dropped the relay on its way to the card')
  return 'one strip under both lanes, gone when the field is'
})

check('the mini capsule draws every live row and the tight upcoming neighbours', () => {
  const panel = exports_['./panel.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const memory = new Map([['orbit-time.float.collapsed', '1']])
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  const render = () => {
    const html = renderToStaticMarkup(h(panel.FloatingWidget))
    if (!html.includes('ot-float-mini')) throw new Error(`the capsule did not render: ${html.slice(0, 300)}`)
    return html
  }
  try {
    const shortLive = event({
      id: 'live-short', title: '示例互评', phase: 'current',
      start: '10:00', end: '13:00', effectiveStart: '10:00', effectiveEnd: '13:00',
      startMs: now - 127 * 60_000, endMs: now + 53 * 60_000, minutesUntilStart: -127, minutesUntilEnd: 53, progress: 0.7,
    })
    const longLive = event({
      id: 'live-long', title: '示例报名', phase: 'current',
      start: '10:00', end: '23:00', effectiveStart: '10:00', effectiveEnd: '23:00',
      startMs: now - 127 * 60_000, endMs: now + 533 * 60_000, minutesUntilStart: -127, minutesUntilEnd: 533, progress: 0.2,
    })
    const next = event({
      id: 'next-class', title: '示例课程甲', phase: 'upcoming',
      start: '14:30', end: '16:05', effectiveStart: '14:30', effectiveEnd: '16:05',
      startMs: now + 23 * 60_000, endMs: now + 118 * 60_000, minutesUntilStart: 23, minutesUntilEnd: 118,
    })
    const neighbour = event({
      id: 'near-meeting', title: '示例例会', phase: 'upcoming',
      start: '15:20', end: '16:00', effectiveStart: '15:20', effectiveEnd: '16:00',
      startMs: now + 73 * 60_000, endMs: now + 113 * 60_000, minutesUntilStart: 73, minutesUntilEnd: 113,
    })
    const far = event({
      id: 'far', title: '示例值班', phase: 'upcoming', dayLabel: '今天',
      start: '19:00', end: '20:00', effectiveStart: '19:00', effectiveEnd: '20:00',
      startMs: now + 300 * 60_000, endMs: now + 360 * 60_000, minutesUntilStart: 300, minutesUntilEnd: 360,
    })
    const withAgenda = JSON.parse(JSON.stringify(snapshot))
    withAgenda.currentEvent = shortLive
    withAgenda.currentEvents = [shortLive, longLive]
    withAgenda.nextEvent = next
    withAgenda.nearEvents = [
      Object.assign({}, next, { relation: 'next', dayLabel: '今天' }),
      Object.assign({}, neighbour, { relation: 'overlap', dayLabel: '今天' }),
    ]
    withAgenda.upcoming = [next, neighbour, far]
    withAgenda.relay = null
    withAgenda.clock = {
      mode: 'interrupt', caption: '后开始', title: next.title, start: '14:30',
      text: '23 分', short: '23分', tiny: '23分', scale: 'word', seconds: 1380,
      totalSeconds: 0, progress: 0.7, running: false, direction: 'down', marks: [], mark: null,
    }
    realStore.set({ snapshot: withAgenda })
    let html = render()

    const rows = html.match(/class="ot-float-agenda-row"/g) ?? []
    if (rows.length !== 4) throw new Error(`the rail has ${rows.length} rows, expected 2 live + 2 near: ${html.slice(0, 900)}`)
    for (const title of ['示例互评', '示例报名', next.title, neighbour.title]) {
      if (!html.includes(`class="ot-float-agenda-title">${title}</`)) throw new Error(`the rail lost 「${title}」`)
    }
    if ((html.match(/class="ot-float-agenda-tag">正在</g) ?? []).length !== 2) {
      throw new Error('the live rows do not each carry a 正在 tag')
    }
    for (const tag of ['下一件', '期间']) {
      if (!html.includes(`class="ot-float-agenda-tag">${tag}<`)) throw new Error(`the rail lost the ${tag} tag`)
    }
    if (!html.includes('class="ot-float-agenda-time">至 13:00<') || !html.includes('class="ot-float-agenda-time">至 23:00<')) {
      throw new Error('the live rows do not say when they end')
    }
    if (!html.includes('class="ot-float-agenda-time">14:30<') || !html.includes('class="ot-float-agenda-time">15:20<')) {
      throw new Error('the upcoming rows do not carry their start times')
    }
    // The rail is a full-width second row, not squeezed into the narrow column
    // beside the ring; that is what keeps a long class title unbroken.
    if (!html.includes('ot-float-mini-railwrap')) throw new Error('the rail did not get its own full-width row')
    if (html.includes('ot-float-mini-relay')) throw new Error('a null relay still drew a line')

    // Same-start rows on another day both appear, and both say 明天.
    const twelveA = event({
      id: 'twelve-a', title: '示例互评', phase: 'upcoming',
      start: '10:00', end: '13:00', effectiveStart: '10:00', effectiveEnd: '13:00',
      startMs: now + 1193 * 60_000, endMs: now + 1373 * 60_000, minutesUntilStart: 1193, minutesUntilEnd: 1373,
    })
    const twelveB = event({
      id: 'twelve-b', title: '示例报名', phase: 'upcoming',
      start: '10:00', end: '23:00', effectiveStart: '10:00', effectiveEnd: '23:00',
      startMs: now + 1193 * 60_000, endMs: now + 1973 * 60_000, minutesUntilStart: 1193, minutesUntilEnd: 1973,
    })
    const sameStart = JSON.parse(JSON.stringify(snapshot))
    sameStart.currentEvent = null
    sameStart.currentEvents = []
    sameStart.nextEvent = twelveA
    sameStart.nearEvents = [
      Object.assign({}, twelveA, { relation: 'next', dayLabel: '明天' }),
      Object.assign({}, twelveB, { relation: 'same', dayLabel: '明天' }),
    ]
    sameStart.upcoming = [twelveA, twelveB]
    sameStart.relay = null
    sameStart.clock = { ...snapshot.clock, mode: 'next', caption: '后开始', short: '19时53分', text: '19 小时 53 分', tiny: '19时', title: twelveA.title, start: '10:00', progress: 0, marks: [], mark: null }
    realStore.set({ snapshot: sameStart })
    html = render()
    if (!html.includes('class="ot-float-agenda-tag">同刻<')) throw new Error('the second 10:00 row is not marked 同刻')
    if ((html.match(/class="ot-float-agenda-time">明天 10:00</g) ?? []).length !== 2) {
      throw new Error('both 10:00 rows should say 明天 10:00')
    }
    if (!html.includes('class="ot-float-agenda-title">示例互评<') || !html.includes('class="ot-float-agenda-title">示例报名<')) {
      throw new Error('one of the same-start rows disappeared')
    }

    // Five live rows: four fit, and the fifth is named on a real expand button
    // instead of being silently dropped.
    const many = Array.from({ length: 5 }, (_, index) =>
      event({
        id: 'many-' + index, title: '并行任务 ' + (index + 1), phase: 'current',
        start: '13:00', end: '15:00', effectiveStart: '13:00', effectiveEnd: '15:00',
        startMs: now - 67 * 60_000, endMs: now + 53 * 60_000, minutesUntilStart: -67, minutesUntilEnd: 53, progress: 0.5,
      }),
    )
    const overflow = JSON.parse(JSON.stringify(snapshot))
    overflow.currentEvent = many[0]
    overflow.currentEvents = many
    overflow.nextEvent = null
    overflow.nearEvents = []
    overflow.upcoming = []
    overflow.relay = null
    overflow.clock = { ...snapshot.clock, mode: 'event-end', caption: '后结束', short: '53分', text: '53 分', tiny: '53分', title: many[0].title, start: '13:00', marks: [], mark: null }
    realStore.set({ snapshot: overflow })
    html = render()
    if ((html.match(/class="ot-float-agenda-row"/g) ?? []).length !== 4) {
      throw new Error('the capsule did not cap at four resting rows')
    }
    if (!/<button type="button" class="ot-float-mini-more"[^>]*>还有 1 件 · 展开全部<\/button>/.test(html)) {
      throw new Error(`the overflow note is not an expand button: ${html.slice(0, 700)}`)
    }

    // A row already named in the rail is not repeated as a relay line. Only the
    // genuinely later row survives, and the rebuilt relay sentence names it once.
    const withRelay = JSON.parse(JSON.stringify(withAgenda))
    withRelay.nearEvents = withRelay.nearEvents.slice(0, 1)
    withRelay.upcoming = [next, far]
    withRelay.relay = {
      label: '之后', anchorTitle: next.title, runEnd: '16:05', gapMinutes: 20,
      items: [
        { id: next.id, title: next.title, start: '14:30', end: '16:05', dayLabel: '今天', minutesUntilStart: 23, timeShape: 'span', phase: 'upcoming' },
        { id: far.id, title: far.title, start: '19:00', end: '20:00', dayLabel: '今天', minutesUntilStart: 300, timeShape: 'span', phase: 'upcoming' },
      ],
    }
    realStore.set({ snapshot: withRelay })
    html = render()
    const relayAt = html.indexOf('ot-float-mini-relay')
    if (relayAt === -1) throw new Error('the relay line vanished although a later row exists')
    const relayPart = html.slice(relayAt)
    if (!relayPart.includes('示例值班')) throw new Error('the relay line lost the later row')
    if (relayPart.includes(next.title)) throw new Error('the relay line repeated the row already in the rail')

    // A running pomodoro still owns the big number, and the rail still shows the
    // live schedule; the focus subject moves to its own compact line so "what am
    // I focusing on" does not vanish just because rows exist.
    const focus = JSON.parse(JSON.stringify(withAgenda))
    focus.timer = { ...focus.timer, phase: 'focus', running: true, subject: '示例复习', remainingMs: 18 * 60 * 1000, totalMs: 25 * 60 * 1000 }
    focus.clock = { ...focus.clock, mode: 'timer', caption: '专注', title: '示例复习', short: null, text: null, tiny: null, scale: 'time', seconds: 1080, totalSeconds: 1500 }
    realStore.set({ snapshot: focus })
    html = render()
    if (!html.includes('class="ot-float-mini-focus" title="示例复习">专注 · 示例复习<')) {
      throw new Error('the focus subject vanished while schedule rows exist')
    }
    if (!html.includes('class="ot-float-agenda-title">示例报名<')) throw new Error('the timer replaced the live schedule rail')

    // No new arrays at all (an older host): the singular pair still becomes a
    // readable rail rather than an empty card.
    const legacy = JSON.parse(JSON.stringify(snapshot))
    delete legacy.currentEvents
    delete legacy.nearEvents
    realStore.set({ snapshot: legacy })
    html = render()
    if (!html.includes(legacy.currentEvent.title) || !html.includes(legacy.nextEvent.title)) {
      throw new Error('the older-host fallback lost one of its two rows')
    }
  } finally {
    realStore.set({ snapshot })
    seat.localStorage = previousStorage
  }
  return 'live rows + near cluster + same-start pair + overflow button + deduped relay + old-host fallback'
})

check('the expanded card and next-up card carry all live rows and the near cluster', () => {
  const panel = exports_['./panel.js']
  const timeline = exports_['./timeline.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const memory = new Map([['orbit-time.float.collapsed', '0']])
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  try {
    const a = event({ id: 'ex-a', title: '示例互评', phase: 'current', start: '10:00', end: '13:00', effectiveStart: '10:00', effectiveEnd: '13:00', startMs: now - 127 * 60_000, endMs: now + 53 * 60_000, minutesUntilStart: -127, minutesUntilEnd: 53, progress: 0.7 })
    const b = event({ id: 'ex-b', title: '示例报名', phase: 'current', start: '10:00', end: '23:00', effectiveStart: '10:00', effectiveEnd: '23:00', startMs: now - 127 * 60_000, endMs: now + 533 * 60_000, minutesUntilStart: -127, minutesUntilEnd: 533, progress: 0.2 })
    const c = event({ id: 'ex-c', title: '示例课程甲', phase: 'upcoming', start: '14:30', end: '16:05', effectiveStart: '14:30', effectiveEnd: '16:05', startMs: now + 23 * 60_000, endMs: now + 118 * 60_000, minutesUntilStart: 23, minutesUntilEnd: 118 })
    const d = event({ id: 'ex-d', title: '示例例会', phase: 'upcoming', start: '15:20', end: '16:00', effectiveStart: '15:20', effectiveEnd: '16:00', startMs: now + 73 * 60_000, endMs: now + 113 * 60_000, minutesUntilStart: 73, minutesUntilEnd: 113 })
    const custom = JSON.parse(JSON.stringify(snapshot))
    custom.currentEvent = a
    custom.currentEvents = [a, b]
    custom.nextEvent = c
    custom.nearEvents = [Object.assign({}, c, { relation: 'next', dayLabel: '今天' }), Object.assign({}, d, { relation: 'overlap', dayLabel: '今天' })]
    custom.upcoming = [c, d]
    custom.relay = null
    custom.clock = { ...custom.clock, mode: 'interrupt', caption: '后开始', short: '23分', text: '23 分', tiny: '23分', scale: 'word', title: c.title, start: '14:30', seconds: 1380, marks: [], mark: null }
    realStore.set({ snapshot: custom })
    const html = renderToStaticMarkup(h(panel.FloatingWidget))
    if (!html.includes('ot-float-agenda-expanded')) throw new Error('the expanded card has no live rail')
    if (!html.includes(`class="ot-float-agenda-title">${a.title}<`) || !html.includes(`class="ot-float-agenda-title">${b.title}<`)) {
      throw new Error('the expanded card lost a live row')
    }
    // The nearest row is the top "next" block now; the list starts after it, so
    // only the overlapping neighbour carries the near marker there.
    if ((html.match(/data-near="true"/g) ?? []).length !== 1) throw new Error('the expanded list did not mark the overlapping neighbour')
    if (!html.includes('class="ot-float-row-near-tag" data-relation="overlap">期间<')) {
      throw new Error('the expanded list did not explain the overlapping neighbour')
    }

    const card = renderToStaticMarkup(h(timeline.NextCard, { current: a, next: c, currentEvents: [a, b], nearEvents: [Object.assign({}, c, { relation: 'next', dayLabel: '今天' }), Object.assign({}, d, { relation: 'overlap', dayLabel: '今天' })], now }))
    if (!card.includes('ot-next-alsonow') || !card.includes('也在进行')) throw new Error('the next-up card hid the second live row')
    if (!card.includes(b.title)) throw new Error('the next-up card lost 示例报名')
    if (!card.includes('ot-next-cluster') || !card.includes(d.title) || !card.includes('>期间<')) {
      throw new Error('the next-up card lost its near cluster: cluster=' + card.includes('ot-next-cluster') + ' d=' + card.includes(d.title) + ' tag=' + card.includes('>期间<') + ' html=' + card.slice(card.indexOf('ot-next-lanes'), card.indexOf('ot-next-lanes') + 1800))
    }
    if (!/<div class="ot-next-divide"><span>下一件<\/span><\/div>/.test(card)) {
      throw new Error('an overlapping next row was still called 然后')
    }
    if (card.includes('然后')) throw new Error('the word 然后 survived an overlap')

    // When the next row genuinely follows the last live one, the divider keeps
    // its original 然后 meaning.
    const after = event({ id: 'after', title: '示例活动甲', phase: 'upcoming', start: '15:30', end: '16:30', effectiveStart: '15:30', effectiveEnd: '16:30', startMs: now + 83 * 60_000, endMs: now + 143 * 60_000, minutesUntilStart: 83, minutesUntilEnd: 143 })
    const afterCard = renderToStaticMarkup(h(timeline.NextCard, { current: a, next: after, currentEvents: [a], nearEvents: [Object.assign({}, after, { relation: 'next', dayLabel: '今天' })], now }))
    if (!/<div class="ot-next-divide"><span>然后<\/span><\/div>/.test(afterCard)) throw new Error('a truly sequential next row lost 然后')

    const later = event({ id: 'later', title: '示例值班', phase: 'upcoming', start: '20:00', end: '21:00', effectiveStart: '20:00', effectiveEnd: '21:00', startMs: now + 353 * 60_000, endMs: now + 413 * 60_000, minutesUntilStart: 353, minutesUntilEnd: 413 })
    const relayed = renderToStaticMarkup(
      h(timeline.NextCard, {
        current: a,
        next: c,
        currentEvents: [a],
        nearEvents: [Object.assign({}, c, { relation: 'next', dayLabel: '今天' })],
        relay: {
          label: '之后', anchorTitle: a.title, runEnd: '13:00', gapMinutes: 90,
          items: [
            { id: c.id, title: c.title, start: '14:30', end: '16:05', dayLabel: '今天', minutesUntilStart: 23, timeShape: 'span', phase: 'upcoming' },
            { id: later.id, title: later.title, start: '20:00', end: '21:00', dayLabel: '今天', minutesUntilStart: 353, timeShape: 'span', phase: 'upcoming' },
          ],
        },
        now,
      }),
    )
    const relayAt = relayed.indexOf('ot-next-relay')
    if (relayAt === -1 || !relayed.slice(relayAt).includes(later.title)) throw new Error('the NextCard relay lost its genuinely later row')
    if (relayed.slice(relayAt).includes(c.title)) throw new Error('the NextCard relay repeated the row already shown as next')
    return 'expanded live rail + near tags + NextCard extra lanes + accurate divider'
  } finally {
    realStore.set({ snapshot })
    seat.localStorage = previousStorage
  }
})

check('the capsule hugs its content within the wide 384–448 px rails and every agenda row can be completed in place', () => {
  // The reported capsule was 348 px, then 320 px while still called too wide.
  // It now has a wide-orbit floor: inline `width: fit-content` inside the
  // 384–448 px rails (the `min-width` / `max-width` are inline too), so every
  // state has a deliberate landscape presence and a long title ellipsises only
  // past 448. Height is unchanged (see the vertical-budget check above).
  // This also pins the per-row completion button in the rail's existing
  // right-hand column, and the fourth-row budget / relay line, unchanged. The
  // click path is the same `eventAction('done')` call the panel already uses;
  // the button is a real <button> with the row's id, so keyboard Enter/Space and
  // a click anywhere on the row are native.
  const panel = exports_['./panel.js']
  const seat = sandbox.window
  const previousStorage = seat.localStorage
  const memory = new Map()
  seat.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  }
  const render = (collapsed) => {
    memory.set('orbit-time.float.collapsed', collapsed ? '1' : '0')
    return renderToStaticMarkup(h(panel.FloatingWidget))
  }
  const countOf = (html, pattern) => (html.match(pattern) ?? []).length
  const styleOf = (html, cls) => {
    const tag = html.match(new RegExp(`<div class="[^"]*${cls}[^"]*"[^>]*>`))
    if (tag === null) throw new Error(`no .${cls} in the markup: ${html.slice(0, 400)}`)
    return (tag[0].match(/style="([^"]*)"/) ?? [])[1] || ''
  }
  const widthOf = (html, cls) => {
    const style = styleOf(html, cls)
    const width = style.match(/(?:^|;)\s*width:\s*([0-9.]+)px/)
    if (width === null) throw new Error(`.${cls} has no inline px width: ${style}`)
    return Number(width[1])
  }
  const expectFitWidth = (html, cls) => {
    const style = styleOf(html, cls)
    if (!/(?:^|;)\s*width:\s*fit-content(?:;|$)/.test(style)) throw new Error(`.${cls} is not content-fit: ${style}`)
    if (!/(?:^|;)\s*min-width:\s*384px(?:;|$)/.test(style) || !/(?:^|;)\s*max-width:\s*448px(?:;|$)/.test(style)) {
      throw new Error(`.${cls} lost its 384–448 px rails: ${style}`)
    }
    if (/(?:^|;)\s*width:\s*\d+(?:\.\d+)?px(?:;|$)/.test(style)) throw new Error(`.${cls} still pins a fixed width: ${style}`)
  }
  try {
    const live = event({
      id: 'qc-live', title: '示例报名', phase: 'current',
      start: '10:00', end: '23:00', effectiveStart: '10:00', effectiveEnd: '23:00',
      startMs: now - 247 * 60_000, endMs: now + 533 * 60_000, minutesUntilStart: -247, minutesUntilEnd: 533, progress: 0.3,
    })
    const anon = event({
      id: 'qc-anon', title: '没有编号的临时事项', phase: 'current',
      start: '10:00', end: '23:00', effectiveStart: '10:00', effectiveEnd: '23:00',
      startMs: now - 200 * 60_000, endMs: now + 400 * 60_000, minutesUntilStart: -200, minutesUntilEnd: 400, progress: 0.3,
    })
    // Rows without an id (an older host, a hand-made fixture) must stay inert.
    anon.id = ''
    const soon = event({
      id: 'qc-next', title: '示例课程甲', phase: 'upcoming',
      start: '14:30', end: '16:05', effectiveStart: '14:30', effectiveEnd: '16:05',
      startMs: now + 23 * 60_000, endMs: now + 118 * 60_000, minutesUntilStart: 23, minutesUntilEnd: 118,
    })
    const later = event({
      id: 'qc-later', title: '示例活动甲', phase: 'upcoming',
      start: '20:00', end: '21:00', effectiveStart: '20:00', effectiveEnd: '21:00',
      startMs: now + 353 * 60_000, endMs: now + 413 * 60_000, minutesUntilStart: 353, minutesUntilEnd: 413,
    })
    const rows = JSON.parse(JSON.stringify(snapshot))
    rows.currentEvent = live
    rows.currentEvents = [live, anon]
    rows.nextEvent = soon
    rows.nearEvents = [Object.assign({}, soon, { relation: 'next', dayLabel: '今天' })]
    rows.upcoming = [soon, later]
    rows.relay = null
    rows.activeSpan = null
    rows.spans = []
    rows.clock = {
      mode: 'event-end', caption: '后结束', title: live.title, start: '10:00',
      text: '23 时 24 分', short: '23时24分', tiny: '23时', scale: 'word',
      seconds: 23_200, totalSeconds: 0, progress: 0.3, running: false, direction: 'down',
      marks: [], mark: null,
    }
    realStore.set({ snapshot: rows, timer: { phase: 'idle', running: false, remainingMs: 0, totalMs: 0, round: 0, completedToday: 0, subject: '', config: snapshot.timer.config } })

    let html = render(true)
    expectFitWidth(html, 'ot-float-mini')
    if (!/<div class="ot-ring ot-float-mini-ring" style="width:44px;height:44px">/.test(html)) {
      throw new Error('the resting capsule is not using its wide 44 px ring')
    }
    if (countOf(html, /class="ot-float-agenda-row"/g) !== 3) throw new Error('the rail lost one of its three rows')
    if (countOf(html, /data-ot-done="/g) !== 2) throw new Error('only the two rows with ids may expose a completion button')
    if (countOf(html, /data-actionable="true"/g) !== 2) throw new Error('a row without an id was marked actionable')
    if (!html.includes('没有编号的临时事项')) throw new Error('the row without an id was dropped instead of staying inert')
    if (!/<button type="button" class="ot-float-agenda-hit" data-ot-done="qc-live" aria-label="完成「示例报名」"/.test(html)) {
      throw new Error(`the live row lost its completion button: ${html.slice(html.indexOf('示例报名') - 200, html.indexOf('示例报名') + 500)}`)
    }
    if (!html.includes('data-ot-done="qc-next"') || !html.includes('aria-label="完成「示例课程甲」"')) {
      throw new Error('the next row lost its completion button')
    }
    if (!html.includes('title="完成「示例报名」 · 完成后不再关注"')) throw new Error('the completion tooltip does not say it stops following the row')
    if (countOf(html, /class="ot-float-done-pill"/g) !== 2) throw new Error('the ✓ 完成 pill is missing from one of the rows')
    if (!html.includes('</svg>完成</span>')) throw new Error('the completion pill lost its label')
    if (countOf(html, /class="ot-float-live"/g) !== 1 || !html.includes('aria-live="polite"')) {
      throw new Error('the floating card has no live region for the completion sentence')
    }
    // The 384 px floor fits the full 24 px clock beside its caption:
    // 23时24分 后结束 must NOT fall back to the compact face.
    if (!html.includes('class="ot-float-mini-time">23时24分<')) throw new Error(`the full clock face was lost: ${html.slice(0, 600)}`)
    if (html.includes('ot-float-mini-time-compact') || html.includes('ot-float-mini-headline-compact')) {
      throw new Error('a normal long clock dropped to the compact face')
    }

    // Relay line: still there, still labelled, and it is not a completion row.
    const withRelay = JSON.parse(JSON.stringify(rows))
    withRelay.relay = snapshot.relay
    realStore.set({ snapshot: withRelay })
    html = render(true)
    if (!html.includes('ot-float-mini has-relay has-agenda')) throw new Error('the relay no longer marks the capsule')
    if (!html.includes('ot-float-mini-relay') || !html.includes('class="ot-float-mini-relay-tag">课后<')) {
      throw new Error('the relay third line disappeared')
    }
    if (countOf(html, /data-ot-done="/g) !== 2) throw new Error('the relay line was turned into a completion row')

    // Five live rows: the four-row cap and the explicit overflow button still hold,
    // and every one of the four visible rows is completable.
    const many = Array.from({ length: 5 }, (_, index) =>
      event({
        id: 'qc-many-' + index, title: '并行任务 ' + (index + 1), phase: 'current',
        start: '13:00', end: '15:00', effectiveStart: '13:00', effectiveEnd: '15:00',
        startMs: now - 67 * 60_000, endMs: now + 53 * 60_000, minutesUntilStart: -67, minutesUntilEnd: 53, progress: 0.5,
      }),
    )
    const overflow = JSON.parse(JSON.stringify(rows))
    overflow.currentEvent = many[0]
    overflow.currentEvents = many
    overflow.nextEvent = null
    overflow.nearEvents = []
    overflow.upcoming = []
    overflow.relay = null
    realStore.set({ snapshot: overflow })
    html = render(true)
    expectFitWidth(html, 'ot-float-mini')
    if (countOf(html, /class="ot-float-agenda-row"/g) !== 4) throw new Error('the capsule did not keep its four-row resting budget')
    if (countOf(html, /data-ot-done="/g) !== 4) throw new Error('the four visible rows should each be completable')
    if (!/<button type="button" class="ot-float-mini-more"[^>]*>还有 1 件 · 展开全部<\/button>/.test(html)) {
      throw new Error('the overflow button disappeared')
    }

    // A row-less card is content-fit too (inside the same rails) and has no
    // completion surface at all.
    const empty = JSON.parse(JSON.stringify(snapshot))
    empty.currentEvent = null
    empty.nextEvent = null
    empty.currentEvents = []
    empty.nearEvents = []
    empty.upcoming = []
    empty.relay = null
    empty.activeSpan = null
    empty.spans = []
    empty.clock = { mode: 'idle', caption: '空闲', title: '', start: '', text: '--:--', short: '--:--', tiny: '--:--', scale: 'none', seconds: 0, totalSeconds: 0, progress: 0, running: false, direction: 'none' }
    realStore.set({ snapshot: empty })
    html = render(true)
    expectFitWidth(html, 'ot-float-mini')
    if (html.includes('data-ot-done') || html.includes('ot-float-done-pill') || html.includes('ot-float-agenda-row')) {
      throw new Error('a card with no rows grew a completion control')
    }

    // Expanded card: 320 unchanged, the live rail and the upcoming list both expose
    // the same button (and the anonymous live row still has none).
    realStore.set({ snapshot: rows })
    html = render(false)
    if (widthOf(html, 'ot-float-shell') !== 320) throw new Error(`the expanded card is ${widthOf(html, 'ot-float-shell')} px, expected 320`)
    if (!html.includes('ot-float-agenda-expanded')) throw new Error('the expanded card lost its live rail')
    if (!/<button type="button" class="ot-float-row-hit" data-ot-done="qc-later" aria-label="完成「示例活动甲」"/.test(html)) {
      throw new Error('the expanded upcoming list has no completion button for the later row')
    }
    if (!/<div class="ot-float-row"[^>]*data-actionable="true"[^>]*>/.test(html)) throw new Error('the expanded list row is not marked actionable')
    if (countOf(html, /data-ot-done="/g) !== 2) throw new Error('expanded should expose exactly live + later completion buttons (the anonymous row has none)')
    if (!html.includes('aria-label="完成「示例报名」"')) throw new Error('the expanded live rail lost its completion button')
  } finally {
    realStore.set({ snapshot, timer: snapshot.timer })
    seat.localStorage = previousStorage
  }
  return 'fit-content 384–448, 2 of 3 rows completable (no-id inert), overflow and relay intact, expanded rail + list buttons, full 24 px clock'
})

/* ------------------------------------------- the blank page, as a test */

/* ------------------------------------------- the countdown that stopped */

/**
 * The live-update contract.
 *
 * The reported defect: the mini card's number froze and only a full app restart
 * put it right. The card and the panel are different surfaces with different
 * lifetimes — the card is in `shell.overlay` for the whole page load, the panel
 * exists only while its slot is selected — and both asked the store for the same
 * page-level poller. `shutdown()` from whichever unmounted first stopped it for
 * both, so leaving the Orbit Time panel to read the chat froze the card.
 *
 * This drives the real store (no React), because what broke was the store's
 * ownership of the loop, not any component's markup. The poll interval is passed
 * in so a frame arrives in milliseconds rather than in four real seconds.
 */
await check('leaving the panel does not stop the floating card refreshing', async () => {
  if (typeof realStore.pollingState !== 'function') throw new Error('the store does not report its polling state')
  const before = realStore.pollingState()
  if (before.polling !== false) throw new Error(`a loop was already running: ${JSON.stringify(before)}`)

  const snapshotRequests = []
  const previousFetch = fetchImpl
  fetchImpl = (url) => {
    const href = String(url)
    if (href.includes('/snapshot')) snapshotRequests.push(href)
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: () => Promise.resolve(JSON.stringify(href.includes('/snapshot') ? snapshot : { ok: true })),
    })
  }
  try {
    // Both surfaces mount, as the page does: the card first, then the panel.
    realStore.bootstrap({ intervalMs: 40 })
    realStore.bootstrap()
    const both = realStore.pollingState()
    if (both.subscribers !== 2) throw new Error(`two surfaces registered as ${both.subscribers}`)
    if (both.intervalMs !== 40) throw new Error(`the interval was not applied: ${both.intervalMs}`)

    // The user leaves the panel. The card is still on screen and must keep
    // polling — this is the exact moment that used to freeze it.
    realStore.shutdown()
    const cardOnly = realStore.pollingState()
    if (cardOnly.subscribers !== 1) throw new Error(`leaving the panel left ${cardOnly.subscribers} subscriber(s)`)
    if (cardOnly.polling !== true) throw new Error('leaving the panel stopped the card\'s refresh loop')

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && snapshotRequests.length < 3) {
      await new Promise((done) => setTimeout(done, 10))
    }
    if (snapshotRequests.length < 3) {
      throw new Error(
        `the card stopped refreshing: ${snapshotRequests.length} snapshot fetch(es) after the panel left; ` +
          `state=${JSON.stringify(realStore.pollingState())}`,
      )
    }

    // The card leaves too. Now the loop must genuinely stop: a page that keeps a
    // timer running after its last surface is gone leaks for the window's life.
    realStore.shutdown()
    const countAfter = snapshotRequests.length
    await new Promise((done) => setTimeout(done, 200))
    const nothing = realStore.pollingState()
    if (nothing.polling !== false || nothing.subscribers !== 0) {
      throw new Error(`the loop outlived its last subscriber: ${JSON.stringify(nothing)}`)
    }
    if (snapshotRequests.length !== countAfter) {
      throw new Error(`fetches continued after teardown: ${snapshotRequests.length - countAfter} more`)
    }
    return `2 -> 1 -> 0 subscribers, ${countAfter} fetches kept the card live`
  } finally {
    fetchImpl = previousFetch
    realStore.shutdown()
    realStore.shutdown()
  }
})

check('a helper used as a component survives React\'s second argument', () => {
  const ui = exports_['./ui.js']
  // The bug that blanked the page: React calls a function component as
  // `Component(props, legacyContext)` and passes `{}` as the second argument.
  // `note(props, children)` treated that object as the message and rendered it,
  // and React answers an object child by unmounting the tree.
  const asComponent = renderToStaticMarkup(h(ui.note, { variant: 'warn' }, '宿主没有月份数据'))
  if (!asComponent.includes('宿主没有月份数据')) throw new Error(`the message was lost: ${asComponent}`)
  if (asComponent.includes('object')) throw new Error(`the context object leaked into the markup: ${asComponent}`)
  // Both call shapes have to keep working — this is the whole reason `note` takes
  // a positional argument in the first place.
  const positional = renderToStaticMarkup(ui.note({ variant: 'error' }, '直接调用'))
  if (!positional.includes('直接调用')) throw new Error(`the positional shape broke: ${positional}`)
  const propsShape = renderToStaticMarkup(ui.note({ variant: 'ok', children: 'props 形状' }))
  if (!propsShape.includes('props 形状')) throw new Error(`the props shape broke: ${propsShape}`)
  return 'component + positional + props'
})

check('the calendar explains a missing month instead of taking the panel down', () => {
  // This is the state a page is in for a second after a host restart, or when a
  // stale host answers without a month. It must be a sentence, not a crash.
  const calendar = exports_['./calendar.js']
  const snapshots = [
    { month: undefined, serverTime: { dayKey: '2026-03-02' } },
    { month: null, serverTime: { dayKey: '2026-03-02' } },
    { month: { monthKey: '2026-03', grid: [] }, serverTime: { dayKey: '2026-03-02' } },
  ]
  for (const partial of snapshots) {
    const html = renderToStaticMarkup(
      h(calendar.CalendarView, {
        snapshot: partial,
        day: '2026-03-02',
        onPickDay: () => {},
        onMonth: () => {},
        onAdd: () => {},
        onClose: () => {},
      }),
    )
    if (!html.includes('ot-note')) throw new Error(`no explanation rendered for ${JSON.stringify(partial.month)}`)
  }
  return 'three degenerate months, three explanations'
})

check('the dashboard renders against a host that predates the current fields', () => {
  // A page reload after a host-half change talks to the OLD host for as long as
  // the app has not been restarted. The panel has to survive a snapshot that has
  // none of the newer keys — every optional value is read through a guard, and
  // this is the test that notices when one of them stops being one.
  const old = JSON.parse(JSON.stringify(snapshot))
  delete old.currentEvent
  delete old.month
  for (const item of old.day.events) {
    delete item.timeShape
    delete item.effectiveTitle
    delete item.effectiveDate
    delete item.edited
  }
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot: old,
      day: old.day.dayKey,
      events: old.day.events,
      stats: old.day.stats,
      undated: old.day.undated,
      now: Date.now(),
      onFocus: () => {},
    }),
  )
  if (!html.includes('ot-tl')) throw new Error('the timeline did not render for an older host')
  return `${html.length} chars against a pre-change host`
})

/* ------------------------------------------------ the two complaints, as markup */

check('the next-up card shows the running row and the next row at the same time', () => {
  const html = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: nextEvent, current: openEvent, now }))
  // Both lanes, in one card. This is the whole fix for "看不到之后的状态": before
  // it, the card held one row and `nextEvent` could only be one of them.
  if (!html.includes('ot-next-both')) throw new Error('the card rendered a single lane')
  if (!html.includes(openEvent.title)) throw new Error('the running row is not on the card')
  if (!html.includes(nextEvent.title)) throw new Error('the row after it is not on the card')
  // An open row must state that it has no end instead of a number it made up.
  if (!html.includes('没有结束时间')) throw new Error('the open row does not say it has no end')
  return 'current + next, with the open row labelled'
})

check('a card with only one answer renders one lane, not an empty slot', () => {
  const onlyNext = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: nextEvent, current: null, now }))
  if (onlyNext.includes('ot-next-both')) throw new Error('a single answer produced two lanes')
  if (!onlyNext.includes(nextEvent.title)) throw new Error('the next row is missing')
  if (onlyNext.includes('然后')) throw new Error('the divider rendered with nothing to divide')
  const neither = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: null, current: null, now }))
  if (!neither.includes('接下来没有日程了')) throw new Error('the empty card lost its message')
  return 'one lane or none'
})

check('the card states the countdown once, not three times', () => {
  // The reported bug: `15:30 → 17:00 1 天 5 小时后` in the header, then `1 天 5 小时`
  // again as the big number. Same fact, two sizes, one card — it read as a layout
  // accident. The countdown keeps the big number and the header keeps the clock.
  const far = event({
    id: 'far',
    title: '示例交流',
    start: '15:30',
    end: '17:00',
    effectiveStart: '15:30',
    effectiveEnd: '17:00',
    startMs: now + (29 * 60 + 40) * 60_000,
    minutesUntilStart: 29 * 60 + 40,
  })
  const html = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: far, current: null, now }))
  const countdowns = (html.match(/1 天 5 小时/g) ?? []).length
  if (countdowns !== 1) throw new Error(`the countdown is stated ${countdowns} times`)
  // The clock range survives: it is the one thing the number cannot say.
  if (!html.includes('15:30') || !html.includes('17:00')) throw new Error('the clock range was dropped')
  // And it is not repeated in the place line either.
  const meta = html.match(/class="ot-next-meta"[^>]*>([^<]*)</)
  if (meta !== null && /15:30|17:00/.test(meta[1])) throw new Error(`the range is repeated in the place line: ${meta[1]}`)
  return 'one countdown, one range'
})

check('a long countdown gets its own size and a fixed column', () => {
  const far = event({
    id: 'far2',
    title: '示例交流',
    start: '15:30',
    end: '17:00',
    effectiveStart: '15:30',
    effectiveEnd: '17:00',
    startMs: now + (29 * 60 + 40) * 60_000,
    minutesUntilStart: 29 * 60 + 40,
  })
  const html = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: far, current: null, now }))
  // A day-scale phrase needs its own class: at the clock's 26 px it outshouted the
  // event title and pushed it into an ellipsis.
  if (!html.includes('ot-countdown-long')) throw new Error('the day-scale countdown kept the clock size')
  const short = event({ id: 'short', title: '项目例会', start: '13:00', end: '14:00', startMs: now + 25 * 60_000, minutesUntilStart: 25 })
  const shortHtml = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: short, current: null, now }))
  if (shortHtml.includes('ot-countdown-long')) throw new Error('a minutes-scale countdown was sized as a day-scale one')
  return 'day-scale steps down, clock-scale does not'
})

check('a bar is only drawn where it measures something', () => {
  // 0% for a row that has not begun is a permanently empty track, which reads as
  // a broken element on a card this sparse.
  const upcoming = event({ id: 'u1', title: '还没开始', startMs: now + 30 * 60_000, minutesUntilStart: 30, progress: 0 })
  const upcomingHtml = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: upcoming, current: null, now }))
  if (upcomingHtml.includes('ot-progress')) throw new Error('a not-yet-started row drew a progress bar')
  const running = event({ id: 'r1', title: '正在进行', phase: 'current', startMs: now - 10 * 60_000, endMs: now + 20 * 60_000, minutesUntilStart: -10, minutesUntilEnd: 20, progress: 0.33 })
  const runningHtml = renderToStaticMarkup(h(exports_['./timeline.js'].NextCard, { next: null, current: running, now }))
  if (!runningHtml.includes('ot-progress')) throw new Error('a running row lost its progress bar')
  return 'running yes, upcoming no'
})

check('an open-ended row reports elapsed time, not a countdown to a fake end', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].EventRow, { event: openEvent, store: realStore, day: '2026-03-02', now, onFocus: () => {} }),
  )
  if (!html.includes('data-shape="open"')) throw new Error('the row does not carry its shape')
  if (!html.includes('已进行')) throw new Error('the running row does not say how long it has been going')
  if (!html.includes('没设结束')) throw new Error('the row does not say it has no end')
  if (html.includes('剩余 0 分')) throw new Error('the row still counts down to a fabricated end')
  return 'elapsed + "no end"'
})

check('a deadline row is drawn as an instant, not a span', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].EventRow, { event: dueEvent, store: realStore, day: '2026-03-02', now, onFocus: () => {} }),
  )
  if (!html.includes('data-shape="due"')) throw new Error('the row does not carry its shape')
  if (!html.includes('截止')) throw new Error('the deadline is not labelled')
  // A deadline has no duration, so printing an end time would invent one.
  if (html.includes('–')) throw new Error('the deadline was rendered as a range')
  return 'dashed instant'
})

check('the row marker doubles as a one-click finish control', () => {
  const open = event({ id: 'quick-done', title: '第三章 示例课程测验', course: '示例课程' })
  const openHtml = renderToStaticMarkup(
    h(exports_['./timeline.js'].EventRow, { event: open, store: realStore, day: '2026-03-02', now, onFocus: () => {} }),
  )
  // The control sits over the status node: no extra column, no extra row. It has
  // to name the row and both directions so keyboard and screen-reader users see
  // the same affordance the hover state shows.
  if (!openHtml.includes('class="ot-ev-check"')) throw new Error('the row marker has no quick-finish button')
  if (!openHtml.includes('data-quick-done="done"')) throw new Error('the quick-finish control does not say what it does')
  if (!openHtml.includes('aria-label="标记完成：第三章 示例课程测验"')) {
    throw new Error(`the quick-finish button has no row-specific label: ${openHtml.slice(0, 500)}`)
  }
  if (!openHtml.includes('小环不再关注')) throw new Error('the quick-finish tooltip does not say the HUD stops following')
  // A done row keeps the check visible and the same button becomes "undo": the
  // gesture that removes a row from the HUD is the gesture that can bring it back.
  const done = event({ id: 'quick-undo', title: '已完成的事', done: true, phase: 'past' })
  const doneHtml = renderToStaticMarkup(
    h(exports_['./timeline.js'].EventRow, { event: done, store: realStore, day: '2026-03-02', now, onFocus: () => {} }),
  )
  if (!doneHtml.includes('data-quick-done="undo"')) throw new Error('a done row does not offer undo on the same control')
  if (!doneHtml.includes('aria-label="取消完成：已完成的事"')) throw new Error('the undo label is missing')
  return 'marker button: 标记完成 / 取消完成'
})

check('every row offers a way to be corrected', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: snapshot.day.undated,
      now,
      onFocus: () => {},
    }),
  )
  const rows = (html.match(/data-event-id="/g) ?? []).length
  // A multi-day task is editable too, from its own pinned row.
  const spanRows = (html.match(/ot-span-main/g) ?? []).length
  const editors = (html.match(/改一下/g) ?? []).length
  if (rows === 0) throw new Error('the timeline rendered no rows')
  if (editors !== rows + spanRows) throw new Error(`${rows} rows and ${spanRows} spans but ${editors} edit buttons`)
  // Imported rows are editable too: the file owns the roster, not the user's day.
  const imported = snapshot.day.events.filter((item) => item.source.sheet !== '手动添加')
  if (imported.length === 0) throw new Error('the fixture has no imported row to check')
  return `${editors} edit affordances across imported, typed and multi-day rows`
})

check('the edit form opens on the row values and sends only what changed', async () => {
  const form = exports_['./manual.js']
  const target = event({ id: 'edit-me', title: '项目例会', start: '13:00', end: '14:00', effectiveStart: '14:15', effectiveEnd: '15:15' })
  const draft = form.draftFromEvent(target)
  // Opens on the *effective* values, so saving again cannot silently revert an
  // earlier correction back to what the roster said.
  if (draft.start !== '14:15' || draft.end !== '15:15') throw new Error(`the form opened on ${draft.start}-${draft.end}`)
  if (draft.timeShape !== 'span') throw new Error(`the shape came through as ${draft.timeShape}`)

  const rewritten = form.draftFromEvent(event({ id: 'o2', title: '开着的活', start: '10:00', end: '', timeShape: 'open', effectiveStart: '10:00', effectiveEnd: '', minutesUntilEnd: null }))
  if (rewritten.timeShape !== 'open') throw new Error('an open row reopened as a span')
  if (rewritten.end !== '') throw new Error(`an open row came back with an end: ${rewritten.end}`)

  const sent = []
  fetchImpl = (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(snapshot)) })
  }
  await realStore.updateEvent('edit-me', { title: '项目例会（改）' })
  const edit = sent.find((entry) => entry.body.action === 'edit')
  if (edit === undefined) throw new Error(`no edit request was sent: ${JSON.stringify(sent)}`)
  if (edit.body.id !== 'edit-me') throw new Error(`the edit targeted ${edit.body.id}`)
  if (edit.body.patch.title !== '项目例会（改）') throw new Error(`the patch carried ${JSON.stringify(edit.body.patch)}`)
  // The patch is a patch: an untouched field must not travel, or correcting the
  // time would also pin the title to whatever the panel happened to show.
  if ('start' in edit.body.patch || 'end' in edit.body.patch) {
    throw new Error(`the patch rewrote untouched fields: ${JSON.stringify(edit.body.patch)}`)
  }
  return 'effective values in, changed fields out'
})

check('the shape picker offers every answer to "when does it end"', () => {
  const form = exports_['./manual.js']
  const html = renderToStaticMarkup(h(form.ManualEventForm, { store: realStore, day: '2026-03-17', now: Date.parse('2026-03-17T14:37:00'), onCancel: () => {}, onSaved: () => {} }))
  for (const needle of ['有起止时间', '只有开始', '只要截止', '连续多天', 'ot-add-shapes']) {
    if (!html.includes(needle)) throw new Error(`the shape picker is missing ${needle}`)
  }
  if (!html.includes('再加一条') && !html.includes('直接加一条')) throw new Error('the add form lost its heading')
  return form.SHAPES.map((shape) => shape.key).join(' / ')
})

check('companion view renders the transcript', () => {
  const html = renderToStaticMarkup(
    h(exports_['./companion.js'].CompanionView, {
      store: realStore,
      companion: realStore.get().companion,
      assistant: realStore.get().assistant,
      snapshot,
      settings: snapshot.settings,
      ownerNames: snapshot.ownerNames,
    }),
  )
  for (const needle of ['Orbyt', '生成今日简报', '先做示例课程三实验']) {
    if (!html.includes(needle)) throw new Error(`companion markup is missing ${needle}`)
  }
  return `${html.length} chars`
})

check('the companion shows which brain answered each reply', () => {
  const html = renderToStaticMarkup(
    h(exports_['./companion.js'].CompanionView, {
      store: realStore,
      companion: realStore.get().companion,
      assistant: realStore.get().assistant,
      snapshot,
      settings: snapshot.settings,
      ownerNames: snapshot.ownerNames,
    }),
  )
  for (const needle of ['模型在线', 'demo-provider · demo-model', '内置规则回答', '模型返回错误']) {
    if (!html.includes(needle)) throw new Error(`companion markup is missing ${needle}`)
  }
  return 'mode chip + per-reply trace'
})

check('conversation history mirrors the transcript, minus the greeting', () => {
  const history = realStore.conversationHistory()
  // The client is a faithful mirror; enforcing turn alternation is the host's
  // job (see test-host's history-shaping check). This fixture ends with two
  // assistant turns precisely so the split of responsibilities is visible.
  if (history.length !== 3) throw new Error(`history has ${history.length} turns: ${JSON.stringify(history)}`)
  if (history[0].role !== 'user') throw new Error(`first turn is ${history[0].role}`)
  for (const turn of history) {
    if (typeof turn.text !== 'string' || turn.text.trim() === '') throw new Error(`empty turn: ${JSON.stringify(turn)}`)
  }
  if (JSON.stringify(history).includes('日程副驾') || JSON.stringify(history).includes('我是 Orbyt')) {
    throw new Error('the greeting was sent back as a model turn')
  }
  return history.map((turn) => `${turn.role}:${turn.text.slice(0, 8)}`).join(' -> ')
})

check('pomodoro view renders the ring and controls', () => {  const html = renderToStaticMarkup(
    h(exports_['./pomodoro.js'].PomodoroView, {
      store: realStore,
      timer: realStore.currentTimer(Date.now()),
      settings: snapshot.settings,
      now: Date.now(),
      nextTitle: snapshot.nextEvent.title,
      nextRelative: '12 分钟后',
    }),
  )
  for (const needle of ['ot-ring-arc', '示例复习', '番茄钟设置']) {
    if (!html.includes(needle)) throw new Error(`pomodoro markup is missing ${needle}`)
  }
  return `${html.length} chars`
})

/* ---------------------------------------------------------- network deadlines */

const netddlFixture = {
  platform: 'icourse163',
  status: {
    ok: true,
    browser: { found: true, label: 'Edge', running: false, headless: false },
    profileDir: 'C:\\Users\\User\\.dsh\\storages\\orbit-time\\webddl\\browser',
    credentials: [{ id: 'icourse163', username: 'demo@example.com' }],
    count: 1,
    sessions: [],
  },
  busy: '',
  message: '找到 2 门课。',
  error: '',
  courses: [
    { id: 'a', name: '示例课程三', url: 'https://www.icourse163.org/learn/SCHOOL-1000000001?tid=1000000001', checked: true },
    { id: 'b', name: '示例课程十一', url: '', checked: true },
  ],
  items: [
    { key: 'wd_1', course: '示例课程三', title: '第一章 单元测验', kind: '测验', dueDate: '2026-11-20', dueTime: '23:30', confidence: 0.92, url: 'https://www.icourse163.org/learn/SCHOOL-1000000001', include: true },
    { key: 'wd_2', course: '示例课程十一', title: '进程调度实验报告', kind: '作业', dueDate: '2026-12-05', dueTime: '22:00', confidence: 0.9, include: true },
  ],
  notes: ['示例课程十一：页面上没读到截止时间'],
  page: null,
}

check('the network tab shows the login card, the courses, and the rows to confirm', () => {
  realStore.set({ netddl: netddlFixture })
  const html = renderToStaticMarkup(h(exports_['./netddl.js'].NetDdlView, { store: realStore, netddl: realStore.get().netddl }))
  for (const needle of ['中国大学MOOC', '任意网页', 'type="password"', '示例课程三', '第一章 单元测验', '2026-11-20', '加进日程（2 条）', 'demo@example.com']) {
    if (!html.includes(needle)) throw new Error(`network tab markup is missing ${needle}`)
  }
  if (html.includes('选中的密码') || html.includes('value="secret"')) throw new Error('the password leaked into markup')
  return `${html.length} chars`
})

check('an unticked deadline is excluded from the commit count', () => {
  const fixture = JSON.parse(JSON.stringify(netddlFixture))
  fixture.items[1].include = false
  realStore.set({ netddl: fixture })
  const html = renderToStaticMarkup(h(exports_['./netddl.js'].NetDdlView, { store: realStore, netddl: realStore.get().netddl }))
  if (!html.includes('加进日程（1 条）')) throw new Error('the count did not follow the ticks')
  if (!html.includes('ot-net-row-off')) throw new Error('the unticked row is not marked as off')
  return '1 条'
})

check('the any-page mode asks for a URL instead of listing courses', () => {
  const fixture = JSON.parse(JSON.stringify(netddlFixture))
  fixture.platform = 'generic'
  fixture.courses = []
  realStore.set({ netddl: fixture })
  const html = renderToStaticMarkup(h(exports_['./netddl.js'].NetDdlView, { store: realStore, netddl: realStore.get().netddl }))
  if (!html.includes('抓这个页面')) throw new Error('no URL form in the generic mode')
  if (html.includes('读我的课程')) throw new Error('the course card leaked into the generic mode')
  if (!html.includes('页面地址')) throw new Error('the URL field is missing')
  return 'url form only'
})

/* ------------------------------------------------------------------ timetable */

/** 1..n, the way a real course's `weeks` array arrives expanded. */
function weekRange(from, to) {
  const out = []
  for (let week = from; week <= to; week += 1) out.push(week)
  return out
}

const timetableFixture = {
  version: 1,
  importedAt: '2026-03-01T09:00:00.000Z',
  source: 'web',
  sourceLabel: '从教务处网页读取',
  sourceUrl: 'https://jw.example.edu.cn/jsxsd/xskb/xskb_list.do',
  term: { name: '2025-2026 学年第二学期', weekOneMonday: '2026-02-23', totalWeeks: 18 },
  periods: [
    { index: 1, label: '第1节', start: '08:10', end: '08:55' },
    { index: 2, label: '第2节', start: '09:00', end: '09:45' },
    { index: 3, label: '第3节', start: '10:05', end: '10:50' },
    { index: 4, label: '第4节', start: '10:55', end: '11:40' },
  ],
  courses: [
    { id: 'crs_math', name: '示例课程二', teacher: '李老师', location: 'A201', weekday: 1, sections: [1, 2], weeks: weekRange(1, 18), parity: 'all', color: '#5b8def', notes: '' },
    { id: 'crs_phys', name: '示例课程四', teacher: '李老师', location: 'A103', weekday: 3, sections: [3, 4], weeks: weekRange(1, 18), parity: 'all', color: '#a970ff', notes: '' },
    // An ICS that only carried a date: no periods, so it lives below the grid.
    { id: 'crs_ics', name: '示例课程十', teacher: '', location: '', weekday: 5, sections: [], weeks: weekRange(1, 16), parity: 'all', color: '#38d6c4', notes: 'ICS 只有日期' },
  ],
  skips: [],
  warnings: [],
}

const timetableState = {
  loaded: true,
  loading: false,
  error: '',
  data: { ok: true, timetable: timetableFixture, summary: { courseCount: 3, thisWeekCount: 3 }, stale: false },
  step: 'idle',
  busy: '',
  message: '',
  level: 'ok',
  plan: null,
  browser: null,
  weekOverride: null,
  selectedCourseId: '',
}

const emptyTimetableState = {
  ...timetableState,
  data: { ok: true, timetable: null, summary: null, stale: false },
}

/**
 * The tab's actions only run from clicks, and SSR never clicks: this stub is
 * enough for a render, and it keeps the timetable checks from having to stand up
 * a real host.
 */
const timetableStore = {
  get() {
    return { snapshot, day: snapshot.day.dayKey, timetable: timetableState }
  },
  setDay() {
    return Promise.resolve(snapshot)
  },
  timetableLoad() {
    return Promise.resolve(null)
  },
  timetableSetStep() {},
  timetableSetWeek() {},
  timetableSelectCourse() {},
  timetableOpenBrowser() {
    return Promise.resolve({})
  },
  timetableCloseBrowser() {
    return Promise.resolve({})
  },
  timetableCapture() {
    return Promise.resolve(null)
  },
  timetableAnalyze() {
    return Promise.resolve(null)
  },
  timetableCommit() {
    return Promise.resolve({ ok: true })
  },
  timetableAddCourse() {
    return Promise.resolve({})
  },
  timetableUpdateCourse() {
    return Promise.resolve({})
  },
  timetableRemoveCourse() {
    return Promise.resolve({})
  },
  timetableStopPolling() {},
  timetableResumePolling() {},
}

check('an empty timetable surface offers the four sources and a manual form', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state: emptyTimetableState, snapshot }),
  )
  for (const needle of ['导入课表', '从教务网站读取', '粘贴网页源码 / 课表文本', '导入 ICS 日历文件', '截图 / 文档', '手动加一门课', '插件不碰密码']) {
    if (!html.includes(needle)) throw new Error(`the empty timetable tab is missing ${needle}`)
  }
  if (!html.includes('ot-tt-source')) throw new Error('the source cards are missing their class')
  return `${html.length} chars`
})

check('the web step opens on the address the host remembers', () => {
  const state = {
    ...emptyTimetableState,
    step: 'web',
    browser: { running: true, url: 'https://jw.example.edu/xskb', title: '我的课表' },
    data: {
      ok: true,
      timetable: null,
      summary: null,
      defaults: { browserUrl: 'https://jw.example.edu/xskb', weekOneMonday: '2026-09-07', totalWeeks: 18, showWeekends: 'auto' },
    },
  }
  const html = renderToStaticMarkup(h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state, snapshot }))
  for (const needle of ['https://jw.example.edu/xskb', '打开浏览器窗口', '我已登录，读取课表', '插件不会碰密码', '关闭窗口', '读取窗口正在运行', '我的课表']) {
    if (!html.includes(needle)) throw new Error(`the web step is missing ${needle}`)
  }
  return 'remembered URL and both actions'
})

check('the web step offers the school adapters the host publishes', () => {
  const schoolState = {
    ...emptyTimetableState,
    step: 'web',
    browser: { running: true, url: 'https://jw.example.edu.cn/x', title: '示例大学教务系统', school: { id: 'demo', name: '示例大学' } },
    data: {
      ok: true,
      timetable: null,
      summary: null,
      defaults: {
        browserUrl: 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx',
        weekOneMonday: '',
        totalWeeks: 18,
        showWeekends: 'auto',
        schools: [
          { id: 'demo', name: '示例大学', mainUrl: 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx' },
          { id: 'demo-custom', name: '示例大学（自定义）', mainUrl: 'https://jw.demo.edu.cn/main', custom: true },
        ],
      },
    },
  }
  const html = renderToStaticMarkup(h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state: schoolState, snapshot }))
  for (const needle of ['学校适配器', '示例大学', '示例大学（自定义）', '已识别：示例大学']) {
    if (!html.includes(needle)) throw new Error(`the school picker is missing ${needle}`)
  }
  // With only the built-in preset there is no select, but the way to add a
  // school is still stated, so "other schools" is discoverable from the panel.
  const builtinOnly = renderToStaticMarkup(
    h(exports_['./timetable.js'].TimetableView, {
      store: timetableStore,
      state: { ...schoolState, browser: { running: false }, data: { ...schoolState.data, defaults: { ...schoolState.data.defaults, schools: [{ id: 'demo', name: '示例大学', mainUrl: 'https://jw.example.edu.cn/x' }] } } },
      snapshot,
    }),
  )
  for (const needle of ['内置学校适配器：示例大学', 'timetable.schools', '粘贴网页源码']) {
    if (!builtinOnly.includes(needle)) throw new Error(`the built-in school hint is missing ${needle}`)
  }
  return 'school select + custom-adapter hint'
})

check('the web step offers the optional account login, off by default', () => {
  const TimetableView = exports_['./timetable.js'].TimetableView
  const accountDefaults = {
    browserUrl: 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx',
    weekOneMonday: '2026-02-23',
    totalWeeks: 18,
    showWeekends: 'auto',
    termId: '2025-2026-2',
    schools: [
      // `login: true` is what unlocks the direct path; the custom adapter below
      // has no recipe and must keep the window.
      { id: 'demo', name: '示例大学', mainUrl: 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx', login: true },
      { id: 'demo-custom', name: '示例大学（自定义）', mainUrl: 'https://jw.demo.edu.cn/main', custom: true, login: false },
    ],
  }
  const webState = {
    ...emptyTimetableState,
    step: 'web',
    data: { ok: true, timetable: null, summary: null, defaults: accountDefaults },
  }
  // No account slice at all: an older host, or a page that has not asked yet.
  const html = renderToStaticMarkup(h(TimetableView, { store: timetableStore, state: webState, snapshot }))
  for (const needle of ['账号直连', '可选', '记住账号', '登录并读取', 'DPAPI', '默认不保存', '需要验证码']) {
    if (!html.includes(needle)) throw new Error(`the optional account card is missing ${needle}`)
  }
  // Nothing is remembered yet: no saved row, no clear button, and the remember
  // switch starts unticked — saving a password is opt-in.
  if (html.includes('已记住')) throw new Error('a saved account was claimed with an empty account list')
  if (html.includes('清除账号')) throw new Error('the clear button is offered without a saved account')
  if (html.includes('checked=""')) throw new Error('remember starts ticked')

  const savedState = {
    ...webState,
    account: {
      loaded: true,
      loading: false,
      error: '',
      accounts: [
        {
          schoolId: 'demo',
          schoolName: '示例大学',
          username: '2023123456',
          savedAt: new Date(Date.now() - 3 * 86400000).toISOString(),
          canDirectLogin: true,
        },
      ],
      selectedSchoolId: 'demo',
      canQuick: true,
      busy: '',
    },
  }
  const remembered = renderToStaticMarkup(h(TimetableView, { store: timetableStore, state: savedState, snapshot }))
  for (const needle of ['已记住：2023123456', '保存于', '天前', '清除账号', '登录并读取']) {
    if (!remembered.includes(needle)) throw new Error(`the saved-account row is missing ${needle}`)
  }

  // A school whose adapter has no login recipe gets the window explained, never
  // a password form that the host would refuse.
  const noLoginState = {
    ...webState,
    data: {
      ...webState.data,
      defaults: { ...accountDefaults, schools: [{ id: 'demo-custom', name: '示例大学（自定义）', mainUrl: 'https://jw.demo.edu.cn/main', custom: true, login: false }] },
    },
  }
  const noLogin = renderToStaticMarkup(h(TimetableView, { store: timetableStore, state: noLoginState, snapshot }))
  if (!noLogin.includes('没有直连登录')) throw new Error('a custom adapter without a login recipe does not say to use the window')
  if (noLogin.includes('登录并读取')) throw new Error('a password form is offered for an adapter that cannot log in')
  return 'opt-in form + remembered row + window fallback'
})

check('the board offers one-click update only when the host says it can', () => {
  const TimetableView = exports_['./timetable.js'].TimetableView
  const account = {
    loaded: true,
    loading: false,
    error: '',
    accounts: [{ schoolId: 'demo', schoolName: '示例大学', username: '2023123456', savedAt: '2026-03-01T00:00:00.000Z', canDirectLogin: true }],
    selectedSchoolId: 'demo',
    canQuick: true,
    busy: '',
  }
  const html = renderToStaticMarkup(h(TimetableView, { store: timetableStore, state: { ...timetableState, account }, snapshot }))
  for (const needle of ['一键更新', '用记住的账号重新登录并同步本学期课表']) {
    if (!html.includes(needle)) throw new Error(`the board is missing ${needle}`)
  }
  // An account without a confirmed term anchor cannot be updated in one click:
  // the host says so through `canQuick`, and the button must follow.
  const noAnchor = renderToStaticMarkup(
    h(TimetableView, { store: timetableStore, state: { ...timetableState, account: { ...account, canQuick: false } }, snapshot }),
  )
  if (noAnchor.includes('一键更新')) throw new Error('the one-click button ignored canQuick=false')
  // An older store has no account slice at all; the board must behave as before.
  const noSlice = renderToStaticMarkup(h(TimetableView, { store: timetableStore, state: timetableState, snapshot }))
  if (noSlice.includes('一键更新')) throw new Error('the one-click button appeared without an account slice')
  return 'one-click update gated by canQuick'
})

check('the first hand-added course collects the term anchor it needs', () => {
  const form = exports_['./timetable.js'].CourseForm
  const empty = renderToStaticMarkup(
    h(form, { store: timetableStore, needsTerm: true, defaultTerm: { weekOneMonday: '', totalWeeks: 18 }, onCancel: () => {}, onSaved: () => {} }),
  )
  for (const needle of ['第 1 周周一', '总周数', '还没有课表', '加进课表']) {
    if (!empty.includes(needle)) throw new Error(`the first-course form is missing ${needle}`)
  }
  // Without a Monday there is no date to generate, so the button must be off.
  if (!empty.includes('disabled=""')) throw new Error('the add button is enabled without a first Monday')
  const ready = renderToStaticMarkup(
    h(form, { store: timetableStore, needsTerm: true, defaultTerm: { weekOneMonday: '2026-02-23', totalWeeks: 18 }, onCancel: () => {}, onSaved: () => {} }),
  )
  if (ready.includes('disabled=""')) throw new Error('a valid Monday still disables the add button')
  const tuesday = renderToStaticMarkup(
    h(form, { store: timetableStore, needsTerm: true, defaultTerm: { weekOneMonday: '2026-02-24', totalWeeks: 18 }, onCancel: () => {}, onSaved: () => {} }),
  )
  if (!tuesday.includes('第 1 周周一要选周一')) throw new Error('a Tuesday is accepted as the term anchor')
  // With a timetable already imported the anchor is not asked for again: the
  // courses' dates come from the term that was confirmed once.
  const board = renderToStaticMarkup(
    h(form, { store: timetableStore, defaultTerm: { weekOneMonday: '2026-02-23', totalWeeks: 18 }, onCancel: () => {}, onSaved: () => {} }),
  )
  if (board.includes('第 1 周周一')) throw new Error('the anchor is asked for although a timetable exists')
  return 'term anchor required for the first manual course'
})

await check('adding the first course sends the term anchor with it', async () => {
  const saved = JSON.parse(JSON.stringify(realStore.get().timetable))
  const previousFetch = fetchImpl
  const sent = []
  fetchImpl = (url, init) => {
    const text = String(url)
    if (text.includes('/timetable/course')) {
      sent.push({ url: text, body: JSON.parse(String(init?.body ?? '{}')) })
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              ok: true,
              timetable: timetableFixture,
              summary: { courseCount: 3 },
              defaults: {},
              // A real host sends the rebuilt projection back; returning the
              // current one keeps this check from scheduling a refresh fetch.
              snapshot: realStore.get().snapshot,
            }),
          ),
      })
    }
    return previousFetch(url, init)
  }
  try {
    await realStore.timetableAddCourse(
      { name: '体育', teacher: '', location: '体育场', weekday: 4, sections: [5], weeks: [1, 2], parity: 'all' },
      { weekOneMonday: '2026-02-23', totalWeeks: 18 },
    )
  } finally {
    fetchImpl = previousFetch
    realStore.set({ timetable: saved })
  }
  const call = sent.find((entry) => entry.url.includes('/timetable/course'))
  if (call === undefined) throw new Error('no course request was sent')
  if (!call.body.term || call.body.term.weekOneMonday !== '2026-02-23') throw new Error('the term anchor did not travel with the course')
  if (call.body.term.totalWeeks !== 18) throw new Error('the term weeks did not travel with the course')
  return 'term anchor sent with the first course'
})

await check('the one-click update posts to /timetable/quick and paints the new term', async () => {
  const previousFetch = fetchImpl
  const sent = []
  const nextTimetable = {
    ...timetableFixture,
    importedAt: '2026-03-08T09:00:00.000Z',
    term: { name: '2026-2027 学年第一学期', weekOneMonday: '2026-02-23', totalWeeks: 18 },
  }
  const note = '已用记住的账号更新：3 门课 · 96 节（2026-2027-1）。'
  fetchImpl = (url, init) => {
    const text = String(url)
    if (text.includes('/timetable/quick')) {
      sent.push({ url: text, method: String(init?.method ?? ''), body: JSON.parse(String(init?.body ?? '{}')) })
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              ok: true,
              timetable: nextTimetable,
              summary: { courseCount: 3, thisWeekCount: 3 },
              added: 96,
              defaults: { weekOneMonday: '2026-02-23', totalWeeks: 18, termId: '2026-2027-1', schools: [] },
              account: {
                accounts: [
                  { schoolId: 'demo', schoolName: '示例大学', username: '2023123456', savedAt: '2026-03-01T00:00:00.000Z', canDirectLogin: true },
                ],
                selectedSchoolId: 'demo',
                canQuick: true,
                termId: '2026-2027-1',
              },
              note,
              // A real host sends the rebuilt projection back; returning the
              // current one keeps this check from scheduling a refresh fetch.
              snapshot: realStore.get().snapshot,
            }),
          ),
      })
    }
    return previousFetch(url, init)
  }
  const before = JSON.parse(JSON.stringify(realStore.get().timetable))
  try {
    const result = await realStore.timetableQuickUpdate()
    if (result === null) throw new Error('the one-click update reported failure on a successful host reply')
    const slice = realStore.get().timetable
    const call = sent.find((entry) => entry.url.includes('/timetable/quick'))
    if (call === undefined) throw new Error('no /timetable/quick request was sent')
    if (call.method !== 'POST') throw new Error('the one-click update was not a POST')
    if (JSON.stringify(call.body) !== '{}') throw new Error('the one-click update sent a body the host does not expect')
    if (slice.message !== note) throw new Error(`the host's note did not reach the panel: ${slice.message}`)
    if (slice.busy !== '') throw new Error('the one-click update stayed busy')
    if (slice.error !== '') throw new Error('a successful update left an error behind')
    if (!slice.data || !slice.data.timetable) throw new Error('the updated timetable was not painted')
    if (slice.data.timetable.term.name !== '2026-2027 学年第一学期') throw new Error('the painted timetable is not the one the host sent')
    if (!slice.data.defaults || slice.data.defaults.termId !== '2026-2027-1') throw new Error('the refreshed import defaults were dropped')
    if (slice.account.canQuick !== true) throw new Error('the refreshed account slice was not merged')
    if (slice.account.accounts.length !== 1) throw new Error('the saved-account list was lost')
    if (slice.account.busy !== '') throw new Error('the account slice stayed busy')
    return 'POST /timetable/quick → data + defaults + account + note'
  } finally {
    fetchImpl = previousFetch
    realStore.set({ timetable: before })
  }
})

check('the timetable surface draws the week grid, the course blocks and the week controls', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state: timetableState, snapshot }),
  )
  for (const needle of [
    '示例课程二',
    '示例课程四',
    '第1节',
    '第3节',
    '周一',
    '周三',
    '第 2 周 / 共 18 周',
    '课表 3 门 · 本周 3 节',
    '导入 / 更新课表',
    '上一周',
    '下一周',
    '未排节次',
    'A201',
  ]) {
    if (!html.includes(needle)) throw new Error(`the timetable grid is missing ${needle}`)
  }
  // One column per weekday it is actually used: the fixture has no weekend
  // classes, so 周六/周日 are not drawn.
  if (html.includes('周六')) throw new Error('the empty weekend column was drawn anyway')
  if (!html.includes('ot-tt-grid')) throw new Error('the grid container is missing')
  return `${html.length} chars`
})

check('the timeline page carries the timetable as a section, not a second tab', () => {
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: [],
      now,
      onFocus: () => {},
      timetableState,
    }),
  )
  for (const needle of ['ot-tt-embed', '导入 / 更新课表', '示例课程二', '第 2 周 / 共 18 周']) {
    if (!html.includes(needle)) throw new Error(`the unified timeline page is missing ${needle}`)
  }
  // The day strip is still there: the grid is additive, not a replacement.
  if (!html.includes('ot-daybar')) throw new Error('the day bar disappeared when the timetable was embedded')
  // With no timetable the toolbar offers the way in, and the grid is not drawn.
  const empty = renderToStaticMarkup(
    h(exports_['./timeline.js'].TimelineView, {
      store: realStore,
      snapshot,
      day: snapshot.day.dayKey,
      events: snapshot.day.events,
      stats: snapshot.day.stats,
      undated: [],
      now,
      onFocus: () => {},
      timetableState: emptyTimetableState,
    }),
  )
  if (!empty.includes('导入课表')) throw new Error('the empty timeline has no timetable entry')
  if (empty.includes('ot-tt-grid')) throw new Error('a grid was drawn without a timetable')
  return 'day + week on one page'
})

check('a selected course opens its detail card with the timeline jump', () => {
  const state = { ...timetableState, selectedCourseId: 'crs_math' }
  const html = renderToStaticMarkup(h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state, snapshot }))
  for (const needle of ['去这一天的时间轴', '李老师', 'A201', '1-18周', '第1-2节', '改一下', '删掉这门课']) {
    if (!html.includes(needle)) throw new Error(`the course detail is missing ${needle}`)
  }
  return `${html.length} chars`
})

const timetablePlan = {
  ok: true,
  layout: 'html',
  source: { kind: 'html', label: '粘贴的网页内容', url: '' },
  term: { name: '2026-2027 学年第一学期', weekOneMonday: '', weekOneMondaySource: 'none', totalWeeks: 16 },
  periods: [
    { index: 1, label: '第1节', start: '08:10', end: '08:55' },
    { index: 2, label: '第2节', start: '09:00', end: '09:45' },
  ],
  courses: [
    { id: 'crs_lin', name: '示例课程九', teacher: '赵老师', location: 'A201', weekday: 2, sections: [1, 2], weeks: weekRange(1, 16), parity: 'all', color: '#5b8def' },
    { id: 'crs_pe', name: '体育', teacher: '', location: '体育场', weekday: 4, sections: [3, 4], weeks: weekRange(1, 16), parity: 'all', color: '#a970ff' },
  ],
  warnings: ['第 2 个格子里的教师名字没读出来'],
  skipped: [{ reason: '没有课程名', sample: '——' }],
  stats: { courseCount: 2, sessionCount: 32, weekdayCount: 2 },
}

check('the preview step counts what was read and keeps the term editable', () => {
  const state = { ...emptyTimetableState, step: 'preview', plan: timetablePlan }
  const html = renderToStaticMarkup(h(exports_['./timetable.js'].TimetableView, { store: timetableStore, state, snapshot }))
  for (const needle of [
    '读到 2 门课',
    '4 节 / 周',
    '第 1 周周一',
    '示例课程九',
    '体育',
    '第1节 08:10–08:55',
    '全选',
    '全不选',
    '解析时有这些提示',
    '导入 2 门课',
    '返回重选',
  ]) {
    if (!html.includes(needle)) throw new Error(`the preview step is missing ${needle}`)
  }
  // A missing first Monday must block the commit: guessing it would move the
  // whole semester by one week.
  if (!html.includes('第一周周一是空的')) throw new Error('the missing first-Monday note is not on screen')
  return `${html.length} chars`
})

await check('a host half without the timetable routes says to restart instead of showing 404', async () => {
  const previousFetch = fetchImpl
  // Only the timetable route 404s: another check's request may still be in
  // flight, and swapping the whole dispatcher would break it mid-flight.
  fetchImpl = (url, init) => {
    if (String(url).includes('/timetable')) {
      return Promise.resolve({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: () => Promise.resolve(JSON.stringify({ error: 'not found' })),
      })
    }
    return previousFetch(url, init)
  }
  const before = JSON.parse(JSON.stringify(realStore.get().timetable))
  try {
    await realStore.timetableLoad()
  } finally {
    fetchImpl = previousFetch
  }
  const slice = realStore.get().timetable
  // A missing route is a warning about the host half, not an error about the
  // imported timetable: the tab says so in `message` while `error` stays empty.
  const hint = String(slice.message || '')
  if (!hint.includes('重启')) throw new Error(`the 404 is not translated: ${slice.message || slice.error}`)
  if (slice.error !== '') throw new Error('a missing route was reported as a data error')
  if (!hint.includes('lib/index.js')) throw new Error('the 404 does not name the host half')
  const html = renderToStaticMarkup(h(exports_['./timetable.js'].TimetableView, { store: realStore, state: slice, snapshot }))
  if (!html.includes('宿主半')) throw new Error('the tab does not show the restart hint')
  // The tab can stay open across the restart: the note has to offer the retry,
  // not ask for a page reload that would lose the panel's state.
  if (!html.includes('重新读取')) throw new Error('the restart hint has no retry button')
  realStore.set({ timetable: before })
  return '404 → restart hint'
})

check('a class row wears its course colour and can be skipped from the timeline', () => {
  const classEvent = event({
    id: 'class_1',
    title: '示例课程二',
    course: '示例课程二',
    classroom: 'A201',
    teacher: '李老师',
    source: { sheet: '课程表', path: '', row: null },
    extras: { courseId: 'crs_math', courseColor: '#5b8def', weeksLabel: '1-18周' },
  })
  const html = renderToStaticMarkup(
    h(exports_['./timeline.js'].EventRow, { event: classEvent, store: realStore, day: '2026-03-02', now, onFocus: () => {} }),
  )
  for (const needle of ['课程表', '#5b8def', '跳过这一次课（重新导入课表也不会复活）', '删除']) {
    if (!html.includes(needle)) throw new Error(`the class row is missing ${needle}`)
  }
  return 'course tag + colour + delete'
})

check('the dashboard has one timeline tab, with the timetable section inside it', () => {
  const panel = exports_['./panel.js']
  if (panel.TABS.some((entry) => entry.id === 'timetable')) throw new Error('the separate 课表 tab still exists')
  if (!panel.TABS.some((entry) => entry.id === 'timeline')) throw new Error('the timeline tab is missing')
  const before = JSON.parse(JSON.stringify(realStore.get().timetable))
  const withTimetable = Object.assign({}, snapshot, { timetable: { courseCount: 3, thisWeekCount: 2 } })
  realStore.set({ snapshot: withTimetable, timetable: timetableState })
  try {
    const html = renderToStaticMarkup(h(app.Dashboard))
    if (!html.includes('课表 3 门 · 本周 2 节')) throw new Error('the timetable chip is missing')
    // A tab button would render as `aria-selected=…>课表`; the section's own
    // toolbar controls are buttons too, so this checks the nav specifically.
    if (/aria-selected="(true|false)">(?:<span[^>]*>)?课表</.test(html)) throw new Error('a separate 课表 tab is still rendered')
    if (!html.includes('ot-tt-embed')) throw new Error('the timeline page does not embed the timetable')
    if (!html.includes('示例课程二')) throw new Error('the embedded grid has no courses')
    if (!html.includes('ot-daybar')) throw new Error('the day bar disappeared')
  } finally {
    realStore.set({ snapshot, timetable: before })
  }
  return 'tab + chip + embedded grid'
})

check('a render failure shows a card instead of taking the page down', () => {
  // The failure this pins down: `now.getHours()` on a number threw inside the
  // add form's first render, React unmounted the whole tree, and the user was
  // left with a blank window and no way back. The panel registers through this
  // boundary, so a render error has to end up on screen.
  const Catch = app.Catch
  if (typeof Catch !== 'function') throw new Error(`Catch is ${typeof Catch}`)
  const instance = new Catch({ children: null })
  instance.state = { error: new TypeError('date.getHours is not a function') }
  const html = renderToStaticMarkup(instance.render())
  for (const needle of ['ot-crash-card', 'date.getHours is not a function', '重新加载页面']) {
    if (!html.includes(needle)) throw new Error(`the crash card is missing ${needle}`)
  }
  // And the guarded component it wraps has to still render normally.
  const main = registered.filter((entry) => entry.options && entry.options.name === 'main').pop()
  const markup = renderToStaticMarkup(h(main.component))
  if (markup.includes('ot-crash-card')) throw new Error('the guarded panel rendered its crash card for no reason')
  return 'crash card on failure, panel untouched otherwise'
})

// The seats are registered with live component references; render each one the
// way its owner would, so a broken registration fails here rather than in a page.
for (const entry of registered) {
  if (!entry.options || typeof entry.options !== 'object') continue
  const label = String(entry.options.name) + (entry.options.key ? '#' + entry.options.key : '') + (entry.options.id ? '@' + entry.options.id : '')
  if (typeof entry.component === 'function') {
    render(`slot ${label}`, h(entry.component, { size: 16, active: false }))
  }
}

check('overlay component renders notices + widget', () => {
  const overlay = registered.find((entry) => entry.options && entry.options.name === 'shell.overlay')
  if (overlay === undefined) throw new Error('shell.overlay not registered')
  if (typeof overlay.component !== 'function') throw new Error('shell.overlay has no component')
  const html = renderToStaticMarkup(h(overlay.component))
  for (const needle of ['ot-notice', '5 分钟后开始']) {
    if (!html.includes(needle)) throw new Error(`overlay markup is missing ${needle}`)
  }
  return `${html.length} chars`
})

check('apply() is idempotent across reloads', () => {
  const before = registered.length
  exports_.apply(ctxStub)
  if (registered.length <= before) throw new Error('second apply registered nothing')
  const main = registered.filter((entry) => entry.options && entry.options.name === 'main').pop()
  if (typeof main.component !== 'function') throw new Error('second apply produced no component')
  const html = renderToStaticMarkup(h(main.component))
  if (!html.includes('示例课程二')) throw new Error('re-materialized dashboard lost its data')
  return 're-materialized graph renders'
})

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} failure(s):`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('all smoke checks passed')
