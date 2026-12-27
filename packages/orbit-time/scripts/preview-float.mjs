#!/usr/bin/env node
/**
 * Render the floating card's states to an HTML/PNG sheet so its design can be
 * reviewed without the app.
 *
 * The card lives in `shell.overlay`, so it is only visible while the harness is
 * running and only in the shape the user last left it in. This script drives the
 * real `FloatingWidget` (the built client bundle, the real stylesheet) against a
 * fixture for each state, in both shapes, and writes one page:
 *
 *   node scripts/preview-float.mjs            write preview/float-states.html
 *   node scripts/preview-float.mjs --png      also rasterize with Edge/Chrome
 *
 * The states are the ones the number has to answer for: a block with nothing
 * inside it, a block with a meeting inside it (the face that used to hide the
 * meeting), nothing running, an open-ended row, a multi-day task, and idle.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readClientStyles } from './styles.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const require_ = createRequire(join(root, 'package.json'))
const React = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')

const wantPng = process.argv.includes('--png')
const onlyArg = process.argv.find((arg) => arg.startsWith('--only='))
const shapeArg = process.argv.find((arg) => arg.startsWith('--shape='))
const heightArg = process.argv.find((arg) => arg.startsWith('--height='))
const scaleArg = process.argv.find((arg) => arg.startsWith('--scale='))
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').filter(Boolean)) : null
const shapes = shapeArg && ['mini', 'expanded', 'both'].includes(shapeArg.slice('--shape='.length)) ? shapeArg.slice('--shape='.length) : 'both'
const wantedShapes = shapes === 'both' ? ['mini', 'expanded'] : [shapes]
const wantedScale = scaleArg ? scaleArg.slice('--scale='.length) : shapes === 'both' ? '1.5' : '2'
const outDir = join(root, 'preview')
mkdirSync(outDir, { recursive: true })

const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
const styles = readClientStyles(join(root, 'src', 'client'))

// ------------------------------------------------------------- browser stub

const memory = new Map([['orbit-time.float.collapsed', '1']])
const localStorageStub = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: (key) => memory.delete(key),
}
const styleTags = []
const documentStub = {
  head: { appendChild: (node) => styleTags.push(node) },
  createElement: () => ({ dataset: {}, style: {}, textContent: '', remove() {} }),
  querySelector: () => null,
}
const windowStub = {
  __ModuleLoader__: { load: (entry) => { registration = entry } },
  addEventListener() {},
  removeEventListener() {},
  localStorage: localStorageStub,
  document: documentStub,
  innerWidth: 1280,
  innerHeight: 800,
}
let registration = null

new Function('window', 'document', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch', 'React', 'require', source)(
  windowStub,
  documentStub,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  () => Promise.reject(new Error('offline')),
  React,
  (specifier) => {
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  },
)

const exports_ = registration.factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error('unexpected require: ' + specifier)
})
const app = exports_['./index.js']
const store = exports_['./store.js'].store

// ------------------------------------------------------------------ fixture
//
// One instant (14:07 on a Thursday) for every state, so the sheet reads as one
// day seen six times instead of six unrelated screenshots.
const base = new Date(2026, 11, 10, 14, 7, 0, 0).getTime()
const iso = (minutes) => new Date(base + minutes * 60_000).toISOString()
const pad = (value) => String(value).padStart(2, '0')
const hhmm = (minutes) => {
  const date = new Date(base + minutes * 60_000)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function event(spec) {
  const startMs = base + spec.start * 60_000
  const endMs = spec.end === null || spec.end === undefined ? null : base + spec.end * 60_000
  return {
    id: spec.id,
    date: '2026-12-10',
    start: hhmm(spec.start),
    end: endMs === null ? '' : hhmm(spec.end),
    title: spec.title,
    course: '',
    classroom: spec.classroom || '',
    teacher: '',
    location: spec.location || '',
    category: '',
    status: '',
    priority: '',
    notes: '',
    link: '',
    contact: '',
    owner: '张三',
    matchedBy: '张三',
    weekday: '周四',
    extras: {},
    source: { sheet: '总课表', row: 4 },
    warnings: [],
    effectiveStart: hhmm(spec.start),
    effectiveEnd: endMs === null ? '' : hhmm(spec.end),
    effectiveDate: '2026-12-10',
    effectiveTitle: spec.title,
    timeShape: spec.shape || 'span',
    edited: false,
    isOpen: false,
    startMs,
    endMs,
    phase: spec.phase,
    done: false,
    snoozedUntil: null,
    minutesUntilStart: Math.round((startMs - base) / 60_000),
    minutesUntilEnd: endMs === null ? null : Math.round((endMs - base) / 60_000),
    progress: endMs === null ? 0 : Math.min(1, Math.max(0, (base - startMs) / (endMs - startMs))),
  }
}

function snapshotWith(spec) {
  const currentEvents = spec.currents ? spec.currents.map(event) : spec.current ? [event(spec.current)] : []
  const nearEvents = spec.nears ? spec.nears.map(event) : spec.next ? [event(spec.next)] : []
  /**
   * Fill the relation the host adds to the tight cluster. Index 0 is always the
   * nearest departure; a same-start row is `same`, one that starts before the
   * previous row ends is `overlap`, and anything else in the cluster is `tight`.
   */
  nearEvents.forEach((row, index) => {
    if (row.relation) return
    if (index === 0) row.relation = 'next'
    else if (row.startMs === nearEvents[0].startMs) row.relation = 'same'
    else if (row.startMs < nearEvents[index - 1].endMs) row.relation = 'overlap'
    else row.relation = 'tight'
  })
  const current = currentEvents[0] || null
  const next = nearEvents[0] || null
  const upcoming = spec.upcoming ? spec.upcoming.map(event) : nearEvents.slice()
  const dayEvents = [...currentEvents, ...upcoming.filter((row) => !currentEvents.some((currentRow) => currentRow.id === row.id))].filter(Boolean)
  const snapshot = {
    ok: true,
    now: iso(0),
    serverTime: { iso: iso(0), dayKey: '2026-12-10', minutes: 14 * 60 + 7, label: '14:07' },
    settings: {
      profile: { name: '张三', aliases: [], timezone: '', locale: 'zh-CN' },
      workbook: { path: '', sheet: '', headerRow: 0, mapping: {}, watch: true, importHorizonDays: 30, includeUndated: false },
      reminders: { enabled: true, offsetsMinutes: [30, 10, 5, 0], respectQuietHours: true, quietHours: { from: '22:30', to: '07:00' }, snoozeMinutes: [5, 10], osToast: true, sound: true },
      pomodoro: { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, roundsBeforeLongBreak: 4, autoStartBreak: true, autoStartFocus: false, dailyGoalRounds: 8, tickingSound: false },
      ui: { showFloatingWidget: true, widgetCorner: 'bottom-right', accent: 'aurora', timelineDensity: 'comfortable', celebrateOnFinish: true },
      seedDemoData: false,
    },
    ownerNames: ['张三'],
    excel: null,
    manualCount: 0,
    readCount: 0,
    webCount: 0,
    webddl: null,
    day: {
      dayKey: '2026-12-10',
      events: dayEvents,
      stats: { dayKey: '2026-12-10', label: '周四', eventCount: dayEvents.length, totalMinutes: 0, doneMinutes: 0, remainingMinutes: 0, openCount: 0, dueCount: 0, freeSlots: [], completedRounds: 0, focusGoalRounds: 8, focusMinutesToday: 0 },
      undated: [],
    },
    currentEvent: current,
    nextEvent: next,
    currentEvents,
    nearEvents,
    // `relay` is optional in the host payload; the fixture renders the states
    // without it exactly as the older host does.
    relay: spec.relay || null,
    // A multi-day run is reported twice: `spans` is the day's band, `activeSpan`
    // is the one the cards may name. The guard states use it (the ring hands the
    // number to the next commitment, so the run moves to the 跨天 chip below).
    spans: spec.activeSpan ? [spec.activeSpan] : [],
    activeSpan: spec.activeSpan || null,
    clock: spec.clock,
    upcoming,
    week: [],
    month: { monthKey: '2026-12', title: '', grid: [], spans: [], daySpans: [], items: [] },
    timer: {
      phase: 'idle',
      running: false,
      startedAt: null,
      endsAt: null,
      remainingMs: 0,
      round: 0,
      completedToday: 0,
      dayKey: '2026-12-10',
      subject: '',
      history: [],
      config: { focusMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, roundsBeforeLongBreak: 4, autoStartBreak: true, autoStartFocus: false, dailyGoalRounds: 8, tickingSound: false },
    },
    feed: [],
    generatedAt: iso(0),
  }
  return snapshot
}

/** The 12:00–18:00 block the report was taken in. */
const block = { id: 'club', title: '示例活动甲', start: -127, end: 233, phase: 'current', classroom: '示例楼 302' }
const meeting = { id: 'meet', title: '示例例会', start: 53, end: 113, phase: 'upcoming', location: '会议室 A' }
const evening = { id: 'duty', title: '示例值班', start: 200, end: 260, phase: 'upcoming', location: '示例教室 103' }
/** The day after tomorrow, 13:00 — the quiz a five-day run used to hide. */
const quiz = { id: 'quiz', title: '第二章 示例课程测验', start: 2 * 1440 - 847 + 13 * 60, end: 2 * 1440 - 847 + 13 * 60 + 30, phase: 'upcoming', location: '示例教室 104' }
/** The day after that, 09:00. */
const lab = { id: 'lab', title: '示例实验（第三组）', start: 3 * 1440 - 847 + 9 * 60, end: 3 * 1440 - 847 + 11 * 60, phase: 'upcoming', location: '示例实验楼 201' }
const spanContext = { title: '示例活动甲', dayIndex: 1, totalDays: 6, leftDays: 5, progress: 1 / 6, last: false }
/** The run the guard states hand to the 跨天 chip instead of keeping in the ring. */
const spanFixture = {
  id: 'sp',
  title: '示例活动甲',
  effectiveTitle: '示例活动甲',
  dayIndex: 1,
  totalDays: 6,
  leftDays: 5,
  progress: 1 / 6,
  phase: 'current',
  hasWindow: false,
}
const quizSeconds = quiz.start * 60
/** The arrangement after the 12:00–18:00 block: 18:32, once the run lets out. */
const dutyAfter = { id: 'duty-after', title: '示例值班', start: 265, end: 320, phase: 'upcoming', location: '示例教室 103' }
/** 20:00 today: the row the relay names after the near rail has already named the next one. */
const afterRun = { id: 'after-run', title: '示例任务乙', start: 353, end: 413, phase: 'upcoming', location: '线上' }
/** Tomorrow's class (base is Thu 14:07, so +591 min is tomorrow 00:00). */
const tomorrowClass = { id: 'tomorrow-class', title: '示例课程甲', start: 24 * 60 + 23, end: 24 * 60 + 118, phase: 'upcoming', classroom: '示例教室 101' }
/** The evening arrangement after that run — the one the third line names. */
const tomorrowDuty = { id: 'tomorrow-duty', title: '示例签到', start: 24 * 60 + 293, end: 24 * 60 + 373, phase: 'upcoming', location: '示例区' }
/** Day four of six, for the guard state that mirrors the reported card. */
const spanFixtureGuard = {
  id: 'sp-guard',
  title: '示例活动甲',
  effectiveTitle: '示例活动甲',
  dayIndex: 4,
  totalDays: 6,
  leftDays: 2,
  progress: 4 / 6,
  phase: 'current',
  hasWindow: false,
}

/** Give a snapshot's cross-day rows the day words the host now publishes. */
function withDayLabels(snapshot, labels) {
  snapshot.upcoming = snapshot.upcoming.map((event, index) => Object.assign({}, event, { dayLabel: labels[index] || '今天' }))
  snapshot.nearEvents = snapshot.nearEvents.map((event, index) => Object.assign({}, event, { dayLabel: labels[index] || '今天' }))
  return snapshot
}

const states = [
  {
    key: 'span',
    title: '跨天任务、期间没有别的事：环是 1/6 天，数字也是 1/6',
    snapshot: snapshotWith({
      clock: {
        mode: 'span', caption: '第 1 天', title: '示例活动甲', start: '',
        text: '1/6', short: '1/6', tiny: '1/6', scale: 'day',
        seconds: 0, totalSeconds: 0, progress: 1 / 6, running: false, direction: 'none',
        days: { index: 1, total: 6, left: 5 }, span: spanContext, id: 'sp', marks: [], mark: null, block: null,
      },
    }),
  },
  {
    key: 'guard',
    title: '跨天任务里还有后天 13:00 的测验：环还是 1/6，数字改数测验',
    snapshot: withDayLabels(
      snapshotWith({
        next: quiz,
        upcoming: [quiz, lab],
        activeSpan: spanFixture,
        clock: {
          mode: 'guard', caption: '后开始', title: quiz.title, start: '13:00',
          text: '1 天 22 小时', short: '1天22时', tiny: '1天', scale: 'day',
          seconds: quizSeconds, totalSeconds: 0, progress: 1 / 6, running: false, direction: 'down',
          days: { index: 1, total: 6, left: 5 },
          span: spanContext,
          guard: { id: quiz.id, title: quiz.title, start: '13:00', when: '后天 13:00', seconds: quizSeconds, kind: 'start' },
          id: 'sp', marks: [], mark: null, block: null,
        },
      }),
      ['后天', '大后天'],
    ),
  },
  {
    key: 'wide-two',
    title: '周一的下一件与紧接同场：3天20时 后开始，宽幅里两条都读得全',
    snapshot: withDayLabels(
      snapshotWith({
        // 14:30–16:05 followed by 16:25–18:00: the same pair the wide capsule
        // is meant to keep legible without turning into a two-row billboard.
        nears: [
          { id: 'mon-class-a', title: '示例课程甲', start: 5783, end: 5878, phase: 'upcoming', classroom: '示例教室 101' },
          { id: 'mon-class-b', title: '示例课程乙', start: 5898, end: 5993, phase: 'upcoming', classroom: '示例教室 102' },
        ],
        clock: {
          mode: 'next', caption: '后开始', title: '示例课程甲', start: '14:30',
          text: '3 天 20 小时', short: '3天20时', tiny: '3天20时', scale: 'day',
          seconds: 331_200, totalSeconds: 0, progress: 0.28, running: false, direction: 'down',
          marks: [], mark: null, block: null,
        },
      }),
      ['周一', '周一'],
    ),
  },
  {
    key: 'guard-soon',
    title: '今天下午的会：数字改成 53 分，环上仍是一圈 6 天',
    snapshot: withDayLabels(
      snapshotWith({
        next: meeting,
        upcoming: [meeting, quiz, lab],
        activeSpan: spanFixture,
        clock: {
          mode: 'guard', caption: '后开始', title: '示例例会', start: '15:00',
          text: '53 分', short: '53分', tiny: '53分', scale: 'word',
          seconds: 3180, totalSeconds: 0, progress: 1 / 6, running: false, direction: 'down',
          days: { index: 1, total: 6, left: 5 },
          span: spanContext,
          guard: { id: meeting.id, title: '示例例会', start: '15:00', when: '今天 15:00', seconds: 3180, kind: 'start' },
          id: 'sp', marks: [], mark: null, block: null,
        },
      }),
      ['今天', '明天', '后天'],
    ),
  },
  {
    key: 'block',
    title: '本段没有别的事：数字数到本段结束，环是本段走过的部分',
    snapshot: snapshotWith({
      current: block,
      next: evening,
      clock: {
        mode: 'event-end', caption: '后结束', title: '示例活动甲', start: '12:00',
        text: '3 小时 52 分', short: '3时52分', tiny: '3时', scale: 'word',
        seconds: 23_200, totalSeconds: 0, progress: 0.35, running: false, direction: 'down',
        marks: [], mark: null,
        block: { title: '示例活动甲', start: '12:00', end: '18:00', leftSeconds: 23_200, progress: 0.35 },
      },
    }),
  },
  {
    key: 'relay',
    title: '本段之后还有安排：紧接的那件在轨道上，更后面的那件由 relay 第三行补上',
    snapshot: withDayLabels(
      snapshotWith({
        current: block,
        next: dutyAfter,
        upcoming: [dutyAfter, afterRun],
        relay: {
          label: '课后',
          anchorTitle: '示例活动甲',
          anchorCourse: true,
          runEnd: '18:00',
          gapMinutes: 32,
          items: [
            {
              id: dutyAfter.id,
              title: '示例值班',
              start: hhmm(dutyAfter.start),
              end: hhmm(dutyAfter.end),
              dayLabel: '今天',
              minutesUntilStart: dutyAfter.start,
              timeShape: 'span',
              phase: 'upcoming',
              origin: 'manual',
              isCourse: false,
              place: '示例教室 103',
            },
            {
              id: afterRun.id,
              title: afterRun.title,
              start: '20:00',
              end: '21:00',
              dayLabel: '今天',
              minutesUntilStart: 353,
              timeShape: 'span',
              phase: 'upcoming',
              origin: 'manual',
              isCourse: false,
              place: '线上',
            },
          ],
          line: '课后 18:32 示例值班 · 20:00 示例任务乙',
          lineShort: '课后 18:32 示例值班',
        },
        clock: {
          mode: 'event-end', caption: '后结束', title: '示例活动甲', start: '12:00',
          // The real complaint's number: `23时24分` plus `后结束` is wider than the
          // 100 px text column, so it must use the compact face and stay clear of
          // the expand button. A preview that only shows a short number cannot
          // show the fix.
          text: '23 时 24 分', short: '23时24分', tiny: '23时', scale: 'word',
          seconds: 23_200, totalSeconds: 0, progress: 0.35, running: false, direction: 'down',
          marks: [], mark: null,
          block: { title: '示例活动甲', start: '12:00', end: '18:00', leftSeconds: 23_200, progress: 0.35 },
        },
      }),
      ['今天', '今天'],
    ),
  },
  {
    key: 'relay-guard',
    title: '同一张卡：guard 数字 + 课后第三行，环里只留数字与量词（新增）',
    snapshot: withDayLabels(
      snapshotWith({
        next: tomorrowClass,
        upcoming: [tomorrowClass, tomorrowDuty],
        activeSpan: spanFixtureGuard,
        relay: {
          label: '课后',
          anchorTitle: '示例课程甲',
          anchorCourse: true,
          runEnd: '明天 18:00',
          gapMinutes: 85,
          items: [
            {
              id: tomorrowDuty.id,
              title: tomorrowDuty.title,
              start: '19:00',
              end: '20:20',
              dayLabel: '明天',
              minutesUntilStart: 24 * 60 + 293,
              timeShape: 'span',
              phase: 'upcoming',
              origin: 'manual',
              isCourse: false,
              place: '示例区',
            },
            {
              id: 'reimburse',
              title: '示例任务乙',
              start: '10:00',
              end: '11:30',
              dayLabel: '后天',
              minutesUntilStart: 2 * 24 * 60 + 233,
              timeShape: 'span',
              phase: 'upcoming',
              origin: 'manual',
              isCourse: false,
              place: '线上',
            },
          ],
          line: '课后 明天 19:00 示例签到 · 后天 10:00 示例任务乙',
          lineShort: '课后 明天 19:00 示例签到',
        },
        clock: {
          mode: 'guard', caption: '后开始', title: '示例课程甲', start: '14:30',
          text: '22 小时 28 分', short: '22时28分', tiny: '22时', scale: 'word',
          seconds: 80_880, totalSeconds: 0, progress: 4 / 6, running: false, direction: 'down',
          days: { index: 4, total: 6, left: 2 },
          span: { title: '示例活动甲', dayIndex: 4, totalDays: 6, leftDays: 2, progress: 4 / 6, last: false },
          guard: { id: tomorrowClass.id, title: '示例课程甲', start: '14:30', when: '明天 14:30', seconds: 80_880, kind: 'start' },
          marks: [], mark: null, block: null,
        },
      }),
      ['明天', '明天'],
    ),
  },
  {
    key: 'interrupt',
    title: '本段里还有 15:00 的会：数字改数到会，环上刻出会的位置',
    snapshot: snapshotWith({
      current: block,
      next: meeting,
      clock: {
        mode: 'interrupt', caption: '后开始', title: '示例例会', start: '15:00',
        text: '53 分', short: '53分', tiny: '53分', scale: 'word',
        seconds: 3180, totalSeconds: 0, progress: 0.35, running: false, direction: 'down',
        marks: [{ at: 0.5, title: '示例例会', start: '15:00', seconds: 3180, kind: 'start' }], mark: 0.5,
        block: { title: '示例活动甲', start: '12:00', end: '18:00', leftSeconds: 23_200, progress: 0.35 },
      },
    }),
  },
  {
    key: 'two',
    title: '本段里有两件：环上两个刻度，数字数到最近的那道坎',
    snapshot: snapshotWith({
      current: block,
      next: meeting,
      nears: [meeting, evening],
      upcoming: [meeting, evening],
      clock: {
        mode: 'interrupt', caption: '后开始', title: '示例例会', start: '15:00',
        text: '53 分', short: '53分', tiny: '53分', scale: 'word',
        seconds: 3180, totalSeconds: 0, progress: 0.35, running: false, direction: 'down',
        marks: [
          { at: 0.5, title: '示例例会', start: '15:00', seconds: 3180, kind: 'start' },
          { at: 0.91, title: '示例值班', start: '17:27', seconds: 12_000, kind: 'start' },
        ],
        mark: 0.5,
        block: { title: '示例活动甲', start: '12:00', end: '18:00', leftSeconds: 23_200, progress: 0.35 },
      },
    }),
  },
  {
    key: 'same-start',
    title: '另一天的 10:00：同一时刻出发的两件都在（下一件 + 同刻，均写明天 10:00），14:30 的课留在展开列表',
    snapshot: (() => {
      // Tomorrow 10:00 from the sheet's 14:07 base: +19h53. The same-start pair
      // is the reported shape; the 14:30 class after a 13:00 finish stays out of
      // the rail (a 90-minute gap is a different part of the day) but remains in upcoming.
      const first = { id: 'elec', title: '示例互评', start: 1193, end: 1373, phase: 'upcoming', location: '线上' }
      const twin = { id: 'lanqiao', title: '示例报名', start: 1193, end: 1973, phase: 'upcoming', location: '线上' }
      const later = { id: 'gravity', title: '示例课程甲', start: 1463, end: 1558, phase: 'upcoming', classroom: '示例教室 201' }
      return withDayLabels(
        snapshotWith({
          nears: [first, twin],
          upcoming: [first, twin, later],
          clock: {
            mode: 'next', caption: '后开始', title: first.title, start: '10:00',
            text: '19 小时 53 分', short: '19时53分', tiny: '19时', scale: 'word',
            seconds: 1193 * 60, totalSeconds: 0, progress: 0, running: false, direction: 'down',
            marks: [], mark: null, block: null,
          },
        }),
        ['明天', '明天', '明天'],
      )
    })(),
  },
  {
    key: 'now-next',
    title: '正在持续的示例报名没有消失，下一件仍是 14:30 的示例课程（14:07 预览；13:07 时同一张卡数 1时30分）',
    snapshot: (() => {
      const current = { id: 'lanqiao', title: '示例报名', start: -247, end: 533, phase: 'current', location: '线上' }
      const next = { id: 'gravity', title: '示例课程甲', start: 23, end: 118, phase: 'upcoming', classroom: '示例教室 201' }
      return snapshotWith({
        currents: [current],
        next,
        nears: [next],
        upcoming: [next],
        clock: {
          mode: 'interrupt', caption: '后开始', title: next.title, start: '14:30',
          text: '23 分', short: '23分', tiny: '23分', scale: 'word',
          seconds: 23 * 60, totalSeconds: 0, progress: 247 / 780, running: false, direction: 'down',
          marks: [{ at: 270 / 780, title: next.title, start: '14:30', seconds: 23 * 60, kind: 'start' }],
          mark: 270 / 780,
          block: { title: current.title, start: '10:00', end: '23:00', leftSeconds: 533 * 60, progress: 247 / 780 },
        },
      })
    })(),
  },
  {
    key: 'two-live',
    title: '同一时刻开始的两件都在进行（示例 12:00 起）：示例课程互评 + 示例报名，14:30 的课仍排在下一件',
    snapshot: (() => {
      const short = { id: 'elec', title: '示例互评', start: -127, end: 53, phase: 'current', location: '线上' }
      const long = { id: 'lanqiao', title: '示例报名', start: -127, end: 533, phase: 'current', location: '线上' }
      const next = { id: 'gravity', title: '示例课程甲', start: 23, end: 118, phase: 'upcoming', classroom: '示例教室 201' }
      return snapshotWith({
        currents: [short, long],
        next,
        nears: [next],
        upcoming: [next],
        clock: {
          mode: 'interrupt', caption: '后开始', title: next.title, start: '14:30',
          text: '23 分', short: '23分', tiny: '23分', scale: 'word',
          seconds: 23 * 60, totalSeconds: 0, progress: 127 / 180, running: false, direction: 'down',
          marks: [{ at: 150 / 180, title: next.title, start: '14:30', seconds: 23 * 60, kind: 'start' }],
          mark: 150 / 180,
          block: { title: short.title, start: '12:00', end: '15:00', leftSeconds: 53 * 60, progress: 127 / 180 },
        },
      })
    })(),
  },
  {
    key: 'tight-after-class',
    title: '课刚下又连着两件：正在 + 下一件 + 期间 + 紧接，三连跟进都进轨道',
    snapshot: (() => {
      const current = { id: 'class', title: '示例课程甲', start: -30, end: 60, phase: 'current', classroom: '示例教室 201' }
      const next = { id: 'club', title: '示例活动甲', start: 65, end: 95, phase: 'upcoming', classroom: '示例楼 302' }
      const overlap = { id: 'duty', title: '示例值班', start: 75, end: 90, phase: 'upcoming', location: '示例教室 103' }
      const far = { id: 'lab', title: '示例实验（第三组）', start: 120, end: 180, phase: 'upcoming', location: '示例实验楼 201' }
      return snapshotWith({
        current,
        next,
        nears: [next, overlap, far],
        upcoming: [next, overlap, far],
        clock: {
          mode: 'event-end', caption: '后结束', title: current.title, start: '13:37',
          text: '1 小时', short: '1时', tiny: '1时', scale: 'word',
          seconds: 60 * 60, totalSeconds: 0, progress: 0.5, running: false, direction: 'down',
          marks: [], mark: null,
          block: { title: current.title, start: '13:37', end: '15:07', leftSeconds: 60 * 60, progress: 0.5 },
        },
      })
    })(),
  },
  {
    key: 'overflow',
    title: '五件同时进行：收起态只画四条，第五条在可点的「还有 1 件 · 展开全部」里',
    snapshot: (() => {
      const many = [
        { id: 'ov1', title: '示例互评', start: -127, end: 53, phase: 'current', location: '线上' },
        { id: 'ov2', title: '示例报名', start: -127, end: 533, phase: 'current', location: '线上' },
        { id: 'ov3', title: '示例活动甲', start: -67, end: 53, phase: 'current', classroom: '示例楼 302' },
        { id: 'ov4', title: '示例交流', start: -37, end: 33, phase: 'current', location: '会议室 A' },
        { id: 'ov5', title: '示例任务甲', start: -27, end: 63, phase: 'current', location: '示例处室' },
      ]
      return snapshotWith({
        currents: many,
        nears: [],
        upcoming: [],
        clock: {
          mode: 'event-end', caption: '后结束', title: many[0].title, start: '12:00',
          text: '53 分', short: '53分', tiny: '53分', scale: 'word', seconds: 53 * 60,
          totalSeconds: 0, progress: 127 / 180, running: false, direction: 'down',
          marks: [], mark: null,
          block: { title: many[0].title, start: '12:00', end: '15:00', leftSeconds: 53 * 60, progress: 127 / 180 },
        },
      })
    })(),
  },
  {
    key: 'next',
    title: '本段之外：什么都没在走，数到下一件',
    snapshot: snapshotWith({
      next: meeting,
      clock: {
        mode: 'next', caption: '后开始', title: '示例例会', start: '15:00',
        text: '53 分', short: '53分', tiny: '53分', scale: 'word',
        seconds: 3180, totalSeconds: 0, progress: 0, running: false, direction: 'down',
        marks: [], mark: null, block: null,
      },
    }),
  },
  {
    key: 'elapsed',
    title: '开放任务：只数已经过去多久，没有假的终点',
    snapshot: snapshotWith({
      current: { id: 'open', title: '示例任务甲', start: -40, end: null, phase: 'current', shape: 'open' },
      clock: {
        mode: 'event-elapsed', caption: '已进行', title: '示例任务甲', start: '13:27',
        text: '40 分', short: '40分', tiny: '40分', scale: 'word',
        seconds: 2400, totalSeconds: 0, progress: 0, running: false, direction: 'up',
        marks: [], mark: null, block: null,
      },
    }),
  },
  {
    key: 'idle',
    title: '空闲：说空闲，不说 --:--',
    snapshot: snapshotWith({
      clock: {
        mode: 'idle', caption: '空闲', title: '', start: '',
        text: '--:--', short: '--:--', tiny: '--:--', scale: 'none',
        seconds: 0, totalSeconds: 0, progress: 0, running: false, direction: 'none',
        marks: [], mark: null, block: null,
      },
    }),
  },
]

function render(shape) {
  const cards = []
  const chosen = only === null ? states : states.filter((state) => only.has(state.key))
  for (const state of chosen) {
    memory.set('orbit-time.float.collapsed', shape === 'mini' ? '1' : '0')
    store.set({ snapshot: state.snapshot })
    const html = renderToStaticMarkup(React.createElement(app.FloatingWidget))
    const module = shape === 'mini' ? 'ot-float-mini' : 'ot-float-shell'
    if (!html.includes(module)) throw new Error(`state ${state.key} did not render the ${shape} shape`)
    cards.push(`<div class="cell"><div class="label">${state.title}</div><div class="stage ${shape}">${html}</div></div>`)
  }
  return cards.join('\n')
}

if (memory.get('orbit-time.float.collapsed') === '0') memory.set('orbit-time.float.collapsed', '1')

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<title>Orbit Time · 悬浮卡各状态</title>
<style>
  /* The harness light theme, so the sheet looks like the app the card floats over. */
  :root {
    --dsw-alias-bg-base: #f4f4f6;
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-bg-layer-2: #ececf0;
    --dsw-alias-bg-overlay: rgba(255, 255, 255, 0.92);
    --dsw-alias-border-l1: rgba(0, 0, 0, 0.09);
    --dsw-alias-border-l2: rgba(0, 0, 0, 0.16);
    --dsw-alias-brand-primary: #5b5bd6;
    --dsw-alias-label-primary: #17171c;
    --dsw-alias-label-secondary: #5c5f6b;
    --dsw-alias-state-error-primary: #d93a3a;
    --dsw-alias-state-success-primary: #1f9d63;
    --dsw-alias-state-warn-primary: #b7791f;
  }
  html, body { margin: 0; background: #e9e9ee; }
  body { font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif; }
  .sheet { width: 800px; padding: 22px 24px; box-sizing: border-box; }
  h1 { margin: 0 0 4px; font-size: 17px; color: #17171c; }
  h2 { margin: 22px 0 8px; font-size: 12px; font-weight: 600; color: #6b6f80; letter-spacing: 0.06em; }
  .cell { margin: 0 0 14px; }
  .label { font-size: 11.5px; color: #55586a; margin: 0 0 6px 2px; }
  .stage { position: relative; min-height: 74px; display: flex; align-items: center; padding-left: 2px; }
  .stage.expanded { min-height: 300px; }
  .stage > .ot-root { width: 100%; }
  /* The card is fixed to the viewport in the app; on the sheet it must sit still. */
  .stage .ot-float-mini, .stage .ot-float-shell { position: relative !important; right: auto !important; bottom: auto !important; max-height: none !important; }
  /* The resting capsule hugs its content: fit-content inside 384..448 px, with
     a 44 px ring in a 44 px header and the same 18.3 px rail rows, so two rows
     stay ~97 px tall. The sheet forces neither dimension, or it would hide the
     wide footprint the capsule is doing now. */
  .stage .ot-float-mini { width: fit-content !important; min-width: 384px; max-width: 448px; }
  .stage .ot-float-shell { width: 320px !important; }
  /* A still has to be the settled state, not a frame of the entrance animation.
     The root itself is included: .ot-float-mini and .ot-float-shell carry
     ot-pop (which starts at scale(0.98)), and disabling it only on descendants
     left every preview card 2 % small — 320 read back as 314 and the rail's
     widths were all off by the same 0.98. */
  .ot-root, .ot-root *, .ot-root *::before, .ot-root *::after {
    animation-duration: 0.001ms !important;
    animation-delay: 0s !important;
    transition-duration: 0.001ms !important;
  }
  ${styles}
</style></head>
<body><div class="sheet">
  <h1>Orbit Time · 悬浮卡：数字与环在说什么</h1>
  ${wantedShapes.includes('mini') ? '<h2>收起态 · 全景小环（宽 384–448 px，44 px 环；两行仍为 97 px）</h2>' + render('mini') : ''}
  ${wantedShapes.includes('expanded') ? '<h2>展开态 · 320 px 卡片</h2>' + render('expanded') : ''}
</div></body></html>`

const htmlPath = join(outDir, 'float-states.html')
writeFileSync(htmlPath, html, 'utf8')
console.log(`preview: wrote ${htmlPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} kB)`)

if (wantPng) {
  const browsers = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ]
  const browser = browsers.find((candidate) => existsSync(candidate))
  if (browser === undefined) {
    console.log('preview: no Edge/Chrome found, skipping the PNG')
  } else {
    const pngPath = join(outDir, 'float-states.png')
    const result = spawnSync(
      browser,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        `--force-device-scale-factor=${wantedScale}`,
        '--default-background-color=00000000',
        '--virtual-time-budget=4000',
        `--window-size=800,${heightArg ? heightArg.slice('--height='.length) : shapes === 'both' ? 9500 : shapes === 'expanded' ? 3000 : 2500}`,
        `--screenshot=${pngPath}`,
        pathToFileURL(htmlPath).href,
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 90_000 },
    )
    if (result.error) console.log(`preview: browser failed: ${result.error.message}`)
    else if (!existsSync(pngPath)) console.log(`preview: no PNG produced (exit ${result.status})\n${(result.stderr || '').slice(0, 600)}`)
    else console.log(`preview: wrote ${pngPath}`)
  }
}
