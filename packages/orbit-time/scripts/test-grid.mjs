#!/usr/bin/env node
/**
 * Headless tests for the timetable grid's non-course overlay.
 *
 * The two layers are tested separately because they fail differently:
 *
 *   - `eventRowRange` / `gridEventSlots` are pure clock-to-period mappings.
 *     Asserting on the period numbers catches a wrong rule that markup would
 *     only show as a block in the wrong place.
 *   - `TimetableGrid` and `TimetableBoard` rendered with `react-dom/server`
 *     catch the wiring: the overlay drawn, course rows not duplicated, the rail
 *     on a collision, the toolbar toggle and its count.
 *
 * The bundle is loaded the same way `scripts/smoke-client.mjs` loads it: the
 * generated `lib/client.js` registers itself on a stubbed module loader, then
 * its factory is materialized with the real React. So this test exercises the
 * built artifact, not the sources.
 *
 * Run: node scripts/build-client.mjs && node scripts/test-grid.mjs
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

// ------------------------------------------------------------------ harness

let passed = 0
const failures = []

/** Run one synchronous check; a throw is a failure, not a crash. */
function check(label, fn) {
  try {
    const value = fn()
    passed += 1
    console.log(`  ok   ${label}${value === undefined ? '' : ' — ' + value}`)
    return value
  } catch (error) {
    failures.push(`${label}: ${error && error.stack ? error.stack.split('\n').slice(0, 5).join('\n      ') : error}`)
    console.log(`  FAIL ${label}: ${error && error.message ? error.message : error}`)
    return undefined
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** Same contract as `check`, for bodies that await a promise. */
async function checkAsync(label, fn) {
  try {
    const value = await fn()
    passed += 1
    console.log(`  ok   ${label}${value === undefined ? '' : ' — ' + value}`)
    return value
  } catch (error) {
    failures.push(`${label}: ${error && error.stack ? error.stack.split('\n').slice(0, 5).join('\n      ') : error}`)
    console.log(`  FAIL ${label}: ${error && error.message ? error.message : error}`)
    return undefined
  }
}

// -------------------------------------------------------------- browser stub

const styleTags = []
const documentStub = {
  head: {
    appendChild(node) {
      styleTags.push(node)
    },
  },
  createElement() {
    return { dataset: {}, textContent: '', remove() {} }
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

// -------------------------------------------------------------- load bundle

const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
console.log('orbit-time timetable grid overlay test')
console.log(`  bundle: ${(Buffer.byteLength(source, 'utf8') / 1024).toFixed(1)} kB`)

/**
 * The bundle closes over the `fetch` seat, so the seat is a dispatcher: the
 * offline default is swapped per check, and the last request is recorded so a
 * check can assert the exact URL the overlay asked for.
 */
let fetchImpl = () => Promise.reject(new Error('offline in grid test'))
let lastRequest = null
const dispatchFetch = (url, init) => {
  lastRequest = { url: String(url), init }
  return fetchImpl(url, init)
}

const runner = new Function(
  'window',
  'document',
  'console',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'fetch',
  'React',
  'require',
  source,
)

check('bundle executes and registers', () => {
  runner(
    windowStub,
    documentStub,
    console,
    setTimeout,
    clearTimeout,
      setInterval,
      clearInterval,
    dispatchFetch,
    React,
    (specifier) => {
      if (specifier === 'react') return React
      throw new Error('unexpected require: ' + specifier)
    },
  )
  if (registration === null) throw new Error('nothing registered')
  return registration.id
})

const exports_ = registration === null ? null : check('factory materializes', () =>
  registration.factory((specifier) => {
    if (specifier === 'react') return React
    throw new Error('unexpected require: ' + specifier)
  }),
)

if (exports_ === undefined || exports_ === null) {
  console.error('\ngrid test aborted: bundle did not materialize')
  process.exit(1)
}

const timetable = exports_['./timetable.js']
check('the overlay helpers are exported', () => {
  for (const name of ['eventRowRange', 'gridEventSlots', 'visibleWeekdaysFor', 'weekCoveredBy', 'fetchWeekItems', 'overlayDaysFor']) {
    if (typeof timetable[name] !== 'function') throw new Error(`${name} is not exported`)
  }
  if (typeof timetable.TimetableGrid !== 'function') throw new Error('TimetableGrid is not exported')
  if (typeof timetable.TimetableBoard !== 'function') throw new Error('TimetableBoard is not exported')
  return 'eventRowRange, gridEventSlots, otherItemsCount, visibleWeekdaysFor, weekCoveredBy, fetchWeekItems, overlayDaysFor'
})

// ------------------------------------------------------------------ fixtures

/** A realistic 12-period day: morning 1–4, afternoon 5–8, evening 9–12. */
const PERIODS = [
  { index: 1, label: '第1节', start: '08:00', end: '08:45' },
  { index: 2, label: '第2节', start: '08:55', end: '09:40' },
  { index: 3, label: '第3节', start: '10:00', end: '10:45' },
  { index: 4, label: '第4节', start: '10:55', end: '11:40' },
  { index: 5, label: '第5节', start: '14:00', end: '14:45' },
  { index: 6, label: '第6节', start: '14:55', end: '15:40' },
  { index: 7, label: '第7节', start: '16:00', end: '16:45' },
  { index: 8, label: '第8节', start: '16:55', end: '17:40' },
  { index: 9, label: '第9节', start: '19:00', end: '19:45' },
  { index: 10, label: '第10节', start: '19:55', end: '20:40' },
  { index: 11, label: '第11节', start: '20:50', end: '21:35' },
  { index: 12, label: '第12节', start: '21:45', end: '22:30' },
]

/** 1..n, the way a real course's `weeks` array arrives expanded. */
function weekRange(from, to) {
  const out = []
  for (let week = from; week <= to; week += 1) out.push(week)
  return out
}

/** The current term: week 1's Monday is 2026-03-02, so week 1 = that week. */
const timetableFixture = {
  version: 1,
  importedAt: '2026-03-01T09:00:00.000Z',
  source: 'web',
  sourceLabel: '从教务处网页读取',
  sourceUrl: 'https://jw.example.edu.cn/jsxsd/xskb/xskb_list.do',
  term: { name: '2025-2026 学年第二学期', weekOneMonday: '2026-03-02', totalWeeks: 18 },
  periods: PERIODS,
  courses: [
    // Monday morning: the cell the Monday 08:30 meeting has to share.
    { id: 'crs_math', name: '示例课程二', teacher: '李老师', location: 'A201', weekday: 1, sections: [1, 2], weeks: weekRange(1, 18), parity: 'all', color: '#5b8def', notes: '' },
    // Wednesday morning: an unrelated class, drawn to prove course blocks survive.
    { id: 'crs_phys', name: '示例课程四', teacher: '王老师', location: 'A103', weekday: 3, sections: [3, 4], weeks: weekRange(1, 18), parity: 'all', color: '#a970ff', notes: '' },
  ],
  skips: [],
  warnings: [],
}

/**
 * The day strip the host now sends with `snapshot.week`. The course-origin row
 * is the duplicate the overlay has to ignore: 示例课程二 is already a course block.
 */
const courseItem = {
  id: 'crs_math',
  title: '示例课程二',
  start: '08:00',
  end: '09:40',
  timeShape: 'span',
  phase: 'past',
  origin: 'course',
  isCourse: true,
  place: 'A201',
  course: '示例课程二',
}

const socialItem = {
  id: 'evt_social',
  title: '示例活动甲',
  start: '19:10',
  end: '21:00',
  timeShape: 'span',
  phase: 'upcoming',
  origin: 'manual',
  isCourse: false,
  place: '示例活动中心',
  course: '',
}

const meetingItem = {
  id: 'evt_meeting',
  title: '示例面谈',
  start: '08:30',
  end: '09:00',
  timeShape: 'span',
  phase: 'upcoming',
  origin: 'ai',
  isCourse: false,
  place: '',
  course: '',
}

const deadlineItem = {
  id: 'evt_deadline',
  title: '线代作业截止',
  start: '22:00',
  end: '',
  timeShape: 'due',
  phase: 'upcoming',
  origin: 'web',
  isCourse: false,
  place: '',
  course: '',
}

const weekDays = [
  { dayKey: '2026-03-02', items: [courseItem, socialItem, meetingItem] },
  { dayKey: '2026-03-03', items: [] },
  { dayKey: '2026-03-04', items: [deadlineItem] },
]

// ------------------------------------------------------- eventRowRange units

check('eventRowRange maps clock times onto a real 12-period day', () => {
  const cases = [
    // [description, start, end, expected as "from-to" period numbers]
    ['an evening span covers every period it overlaps', '19:10', '21:00', '9-11'],
    ['a class-shaped span covers both periods', '08:00', '09:40', '1-2'],
    ['an end that equals the period end stays on one row', '08:00', '08:45', '1-1'],
    ['an end inside a gap stops at the last overlapping row', '19:30', '20:00', '9-10'],
    ['an open-ended row is one row', '19:10', '', '9-9'],
    ['a due row is one row', '19:10', '', '9-9'],
    ['a start in the period gap belongs to the next period', '19:45', '', '10-10'],
    ['a morning start in the gap belongs to the next period', '08:50', '09:10', '2-2'],
    ['a start before the grid clamps to the first row', '07:00', '07:30', '1-1'],
    ['a start after the grid clamps to the last row', '23:00', '', '12-12'],
    ['an end past the last period stops at the grid end', '21:50', '23:30', '12-12'],
    ['an event wholly inside a gap is pinned to the next period', '19:46', '19:50', '10-10'],
  ]
  const results = []
  for (const [label, start, end, expected] of cases) {
    const range = timetable.eventRowRange(PERIODS, start, end)
    const text = range === null ? 'null' : `${range.start}-${range.end}`
    if (text !== expected) throw new Error(`${label}: expected ${expected}, got ${text}`)
    results.push(text)
  }
  return `${cases.length} cases`
})

check('eventRowRange treats an unreadable end as one row', () => {
  // Only the last period has a start; the earlier rows cannot be located.
  const partial = [
    { index: 1, label: '第1节', start: '', end: '' },
    { index: 2, label: '第2节', start: '19:00', end: '' },
    { index: 3, label: '第3节', start: '19:55', end: '' },
    { index: 4, label: '第4节', start: '20:50', end: '' },
  ]
  // 19:30 is inside the second row, whose end is unknown: it must not swallow
  // the rest of the evening through a guessed end.
  const range = timetable.eventRowRange(partial, '19:30', '19:50')
  assert(range !== null && range.start === 2 && range.end === 2, `expected 2-2, got ${JSON.stringify(range)}`)
  // A start in row 2 with an end past row 3's start spans rows 2–3.
  const span = timetable.eventRowRange(partial, '19:30', '20:10')
  assert(span !== null && span.start === 2 && span.end === 3, `expected 2-3, got ${JSON.stringify(span)}`)
  // Rows without a start are skipped, not counted as placeable.
  const skipped = timetable.eventRowRange(partial, '18:00', '')
  assert(skipped !== null && skipped.start === 2, `expected the 19:00 row, got ${JSON.stringify(skipped)}`)
  return 'unknown ends bounded by the next start'
})

check('eventRowRange refuses a timetable without clock times', () => {
  const timeless = PERIODS.map((period) => ({ index: period.index, label: period.label, start: '', end: '' }))
  assert(timetable.eventRowRange(timeless, '19:10', '21:00') === null, 'a timeless timetable must not place anything')
  assert(timetable.eventRowRange([], '19:10', '') === null, 'an empty period list must not place anything')
  assert(timetable.eventRowRange(PERIODS, '', '') === null, 'an all-day row has no honest row')
  assert(timetable.eventRowRange(PERIODS, '25:10', '') === null, 'an unparsable start must not be guessed')
  return 'null for no rows / no start'
})

// ------------------------------------------------------ gridEventSlots units

check('gridEventSlots keeps non-course rows and drops course duplicates', () => {
  const slots = timetable.gridEventSlots(PERIODS, weekDays[0].items, [])
  assert(slots.length === 2, `expected 2 slots, got ${slots.length}`)
  const titles = slots.map((slot) => slot.title).join(', ')
  assert(titles === '示例活动甲, 示例面谈', `wrong slots: ${titles}`)
  assert(slots[0].rowStart === 9 && slots[0].rowEnd === 11, `示例活动甲 rows: ${slots[0].rowStart}-${slots[0].rowEnd}`)
  assert(slots[1].rowStart === 1 && slots[1].rowEnd === 2, `示例面谈 rows: ${slots[1].rowStart}-${slots[1].rowEnd}`)
  assert(slots[0].timeText === '19:10–21:00', `time line: ${slots[0].timeText}`)
  assert(slots[0].titleText === '19:10 示例活动甲 · 示例活动中心', `tooltip: ${slots[0].titleText}`)
  assert(slots[0].origin === 'manual' && slots[1].origin === 'ai', 'origins must travel')
  return '2 slots, course row filtered'
})

check('gridEventSlots keeps a web-DDL row that carries a course name', () => {
  // An old host marked anything with `course` non-empty as `isCourse: true`;
  // 第三章 示例课程测验 is a web-DDL row whose course is 示例课程, not a
  // timetable block. The client now trusts `origin: 'course'` (or the bare flag
  // only when the host sends no origin at all), so the quiz stays in 其他安排.
  const items = [
    {
      id: 'wd_quiz',
      title: '第三章 示例课程测验',
      start: '14:00',
      end: '14:30',
      timeShape: 'span',
      phase: 'upcoming',
      origin: 'manual',
      isCourse: true,
      course: '示例课程',
      place: '',
    },
    { id: 'legacy_course', title: '旧接口课程', start: '09:00', end: '09:45', timeShape: 'span', phase: 'upcoming', origin: 'course', isCourse: true, course: '旧接口课程', place: '' },
    { id: 'no_origin_course', title: '无来源课程', start: '09:50', end: '10:00', timeShape: 'span', phase: 'upcoming', isCourse: true, place: '' },
  ]
  const slots = timetable.gridEventSlots(PERIODS, items, [])
  assert(slots.length === 1, `expected only the web-DDL quiz, got ${slots.map((slot) => slot.title).join(', ')}`)
  assert(slots[0].title === '第三章 示例课程测验', `wrong slot: ${slots[0].title}`)
  assert(slots[0].origin === 'manual' && slots[0].rowStart === 5 && slots[0].rowEnd === 5, `quiz placement: ${JSON.stringify(slots[0])}`)
  return 'quiz kept, course-origin rows still filtered'
})

check('gridEventSlots marks a course collision as tight rail', () => {
  // Monday's course group is periods 1–2, exactly where the 08:30 meeting sits.
  const groups = [{ start: 1, end: 2, items: [] }]
  const slots = timetable.gridEventSlots(PERIODS, weekDays[0].items, groups)
  const meeting = slots.find((slot) => slot.title === '示例面谈')
  const social = slots.find((slot) => slot.title === '示例活动甲')
  assert(meeting !== undefined && meeting.tight === true, 'the colliding event must be tight')
  assert(social !== undefined && social.tight === false, 'the evening event must not be tight')
  // The compact rail keeps the start and drops the range; the tooltip is whole.
  assert(meeting.timeText === '08:30', `rail time line: ${meeting.timeText}`)
  assert(meeting.titleText === '08:30 示例面谈', `rail tooltip: ${meeting.titleText}`)
  return 'tight only where the rows overlap'
})

check('gridEventSlots reads shapes and origins defensively', () => {
  const items = [
    { id: 'a', title: '交材料', start: '19:10', end: '', timeShape: 'due', phase: 'upcoming', place: '' },
    { id: 'b', title: '写报告', start: '20:00', end: '', timeShape: 'open', phase: 'current', place: '图书馆' },
    { id: 'c', title: '旧数据', start: '21:00', end: '22:00', timeShape: 'span', phase: '', manual: true, place: '' },
    { id: 'd', title: '无来源', start: '21:30', end: '', timeShape: 'span', phase: '', place: '' },
  ]
  const slots = timetable.gridEventSlots(PERIODS, items, [])
  assert(slots.length === 4, `expected 4 slots, got ${slots.length}`)
  assert(slots[0].timeText === '19:10 截止', `due wording: ${slots[0].timeText}`)
  assert(slots[1].timeText === '20:00 起', `open wording: ${slots[1].timeText}`)
  assert(slots[0].origin === 'import', `a missing origin reads as import: ${slots[0].origin}`)
  assert(slots[2].origin === 'manual', `manual:true must win: ${slots[2].origin}`)
  assert(slots[3].phase === '', 'a missing phase must stay empty for the CSS')
  return 'due/open/legacy items'
})

check('gridEventSlots is empty without usable period times', () => {
  const timeless = PERIODS.map((period) => ({ index: period.index, label: period.label, start: '', end: '' }))
  assert(timetable.gridEventSlots(timeless, weekDays[0].items, []).length === 0, 'a timeless timetable must draw no overlay')
  assert(timetable.gridEventSlots(PERIODS, [], []).length === 0, 'an empty day must draw no overlay')
  return '[]'
})

// ------------------------------------------------------------- grid render

const gridProps = {
  timetable: timetableFixture,
  week: 1,
  todayKey: '2026-03-02',
  settings: {},
  selectedCourseId: '',
  onSelect() {},
  weekDays,
  onPickDay() {},
}

/** The rendered event buttons, as raw markup chunks. */
function eventButtons(html) {
  return html
    .split('<button')
    .slice(1)
    .map((chunk) => '<button' + chunk.split('</button>')[0])
    .filter((chunk) => chunk.includes('ot-tt-event'))
}

let gridHtml = ''
check('TimetableGrid renders with a snapshot day strip', () => {
  gridHtml = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, gridProps))
  assert(gridHtml.includes('ot-tt-grid'), 'the grid did not render')
  assert(gridHtml.includes('第12节'), 'the realistic 12-period day did not render')
  return `${gridHtml.length} chars`
})

check('a non-course event is drawn at its real clock time', () => {
  assert(gridHtml.includes('19:10 示例活动甲'), 'the 19:10 示例活动甲 block is missing')
  assert(gridHtml.includes('19:10–21:00'), 'the time range is missing from the block')
  assert(gridHtml.includes('示例活动中心'), 'the place line is missing')
  assert(gridHtml.includes('data-phase="upcoming"'), 'the phase attribute is missing')
  assert(gridHtml.includes('data-origin="manual"'), 'the manual origin is missing')
  return '19:10 示例活动甲'
})

check('the course-origin row is not drawn twice', () => {
  assert(!gridHtml.includes('data-origin="course"'), 'a course-origin item leaked into the overlay')
  const buttons = eventButtons(gridHtml)
  assert(buttons.length === 3, `expected 3 event blocks, got ${buttons.length}`)
  for (const button of buttons) {
    assert(!button.includes('示例课程二'), 'the course duplicate rendered as an event block')
  }
  // The class itself is still there, as a solid course block.
  assert(gridHtml.includes('ot-tt-block') && gridHtml.includes('示例课程二'), 'the course block disappeared')
  return '3 events, class kept as a course block'
})

check('a colliding event becomes the right-half rail', () => {
  const buttons = eventButtons(gridHtml)
  const rail = buttons.filter((button) => button.includes('ot-tt-event-rail'))
  assert(rail.length === 1, `expected exactly one rail, got ${rail.length}`)
  assert(rail[0].includes('示例面谈'), 'the rail is not the colliding 示例面谈 event')
  assert(rail[0].includes('data-tight="true"'), 'the rail lost data-tight')
  const social = buttons.filter((button) => button.includes('示例活动甲'))
  assert(social.length === 1 && !social[0].includes('ot-tt-event-rail'), 'the evening event must not be a rail')
  assert(social[0].includes('data-tight="false"'), 'the evening event must say it is not tight')
  return 'ot-tt-event-rail on 示例面谈'
})

check('event blocks carry their grid placement', () => {
  const buttons = eventButtons(gridHtml)
  const social = buttons.filter((button) => button.includes('示例活动甲'))[0]
  assert(/grid-column:2/.test(social), `wrong column: ${social.slice(0, 120)}`)
  assert(/grid-row:10 \/ span 3/.test(social), `wrong row span: ${social.slice(0, 160)}`)
  const deadline = buttons.filter((button) => button.includes('线代作业截止'))[0]
  assert(/grid-column:4/.test(deadline), `the due item is not in Wednesday's column: ${deadline.slice(0, 120)}`)
  assert(/grid-row:13 \/ span 1/.test(deadline), `the 22:00 due row did not clamp to the last period: ${deadline.slice(0, 160)}`)
  return 'grid-column/grid-row use period numbers'
})

check('a day with no items draws no event block', () => {
  // Same timetable, but every weekday's items list is empty.
  const empty = [
    { dayKey: '2026-03-02', items: [] },
    { dayKey: '2026-03-03', items: [] },
    { dayKey: '2026-03-04', items: [] },
  ]
  const html = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, { ...gridProps, weekDays: empty }))
  assert(eventButtons(html).length === 0, 'an empty day strip drew event blocks')
  assert(html.includes('示例课程二'), 'the course block disappeared with the overlay')
  // A host that predates the overlay sends no `items` at all.
  const legacy = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, { ...gridProps, weekDays: undefined }))
  assert(eventButtons(legacy).length === 0, 'a missing day strip drew event blocks')
  return 'no items, no blocks'
})

check('a timetable without period times draws no overlay', () => {
  const timeless = { ...timetableFixture, periods: [] }
  const html = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, { ...gridProps, timetable: timeless }))
  assert(eventButtons(html).length === 0, 'events were placed on a timetable with no clock times')
  return 'no times, no overlay'
})

check('the board toggle hides the overlay without touching the courses', () => {
  const html = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, { ...gridProps, showEvents: false }))
  assert(eventButtons(html).length === 0, 'showEvents:false still drew events')
  assert(html.includes('示例课程二'), 'hiding the overlay removed the course blocks')
  return 'overlay off, courses on'
})

check('clicking an event asks the board for that day', () => {
  const picked = []
  // TimetableGrid is presentational and hook-free, so calling it directly gives
  // the element tree the page would render — the cheapest way to fire a click.
  const tree = timetable.TimetableGrid({ ...gridProps, onPickDay: (dayKey) => picked.push(dayKey) })
  const buttons = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (typeof node !== 'object') return
    const className = typeof node.props.className === 'string' ? node.props.className.split(' ') : []
    if (node.type === 'button' && className.indexOf('ot-tt-event') >= 0) {
      buttons.push(node)
    }
    walk(node.props.children)
  }
  walk(tree)
  assert(buttons.length === 3, `expected 3 clickable events, got ${buttons.length}`)
  buttons.forEach((button) => button.props.onClick())
  assert(picked.join(',') === '2026-03-02,2026-03-02,2026-03-04', `wrong jump targets: ${picked.join(',')}`)
  return picked.join(', ')
})

// ---------------------------------------------------------- weekend columns

const saturdayItem = {
  id: 'evt_sat',
  title: '示例招新',
  start: '10:00',
  end: '11:30',
  timeShape: 'span',
  phase: 'upcoming',
  origin: 'manual',
  isCourse: false,
  place: '二食堂门口',
  course: '',
}

/** Week 1 (2026-03-02 … 03-08) with a Saturday arrangement, no weekend class. */
const weekWithSaturday = weekDays.concat([{ dayKey: '2026-03-07', items: [saturdayItem] }])

check('a weekend arrangement widens the weekday columns', () => {
  assert(
    timetable.visibleWeekdaysFor(timetableFixture, {}, 1, weekDays).join(',') === '1,2,3,4,5',
    'a week with no weekend item must keep five columns',
  )
  const days = timetable.visibleWeekdaysFor(timetableFixture, {}, 1, weekWithSaturday)
  assert(days.join(',') === '1,2,3,4,5,6,7', `expected the weekend to widen, got ${days.join(',')}`)
  // `always` was already seven columns and stays that way.
  assert(timetable.visibleWeekdaysFor(timetableFixture, { showWeekends: 'always' }, 1, weekDays).length === 7, 'always must keep seven columns')
  return 'auto widens for a Saturday arrangement'
})

check('a Saturday arrangement is drawn and counted', () => {
  const html = renderToStaticMarkup(React.createElement(timetable.TimetableGrid, { ...gridProps, weekDays: weekWithSaturday }))
  assert(html.includes('周六') && html.includes('周日'), 'the weekend columns are missing')
  assert(/repeat\(7,/.test(html), 'the grid was not laid out with seven columns')
  assert(html.includes('示例招新'), 'the Saturday arrangement is missing')
  assert(html.includes('10:00–11:30'), 'the Saturday time range is missing')
  const buttons = eventButtons(html)
  assert(buttons.length === 4, `expected 4 drawn blocks, got ${buttons.length}`)
  const count = timetable.otherItemsCount(timetableFixture, 1, {}, weekWithSaturday)
  assert(count === 4, `expected 4 counted items, got ${count}`)
  assert(count === buttons.length, 'the count and the drawn blocks disagree')
  return '4 blocks drawn, 4 counted'
})

check("showWeekends:'never' keeps the weekend hidden", () => {
  const settings = { showWeekends: 'never' }
  const days = timetable.visibleWeekdaysFor(timetableFixture, settings, 1, weekWithSaturday)
  assert(days.join(',') === '1,2,3,4,5', `never must stay weekdays only, got ${days.join(',')}`)
  const html = renderToStaticMarkup(
    React.createElement(timetable.TimetableGrid, { ...gridProps, settings, weekDays: weekWithSaturday }),
  )
  assert(!html.includes('周六'), 'a never setting drew a Saturday column')
  assert(!html.includes('示例招新'), 'a never setting drew the Saturday arrangement')
  assert(/repeat\(5,/.test(html), 'the grid should keep five columns')
  const count = timetable.otherItemsCount(timetableFixture, 1, settings, weekWithSaturday)
  assert(count === 3, `never must not count the hidden Saturday, got ${count}`)
  assert(count === eventButtons(html).length, 'the count and the drawn blocks disagree')
  return 'never hides the column, the block and the count'
})

// ------------------------------------------------------------ count + board

check('otherItemsCount counts the visible week only', () => {
  const monday = timetable.otherItemsCount(timetableFixture, 1, {}, weekDays)
  assert(monday === 3, `expected 3 non-course items, got ${monday}`)
  // `auto` widens the week for that Saturday, so its arrangement is counted;
  // only an explicit `never` keeps the weekend out.
  assert(timetable.otherItemsCount(timetableFixture, 1, {}, weekWithSaturday) === 4, 'a widened weekend must be counted')
  assert(timetable.otherItemsCount(timetableFixture, 1, { showWeekends: 'never' }, weekWithSaturday) === 3, 'never must not count the hidden weekend')
  assert(timetable.otherItemsCount(timetableFixture, 1, { showWeekends: 'always' }, weekWithSaturday) === 4, 'always must count the weekend')
  const onlyCourses = [{ dayKey: '2026-03-02', items: [courseItem] }]
  assert(timetable.otherItemsCount(timetableFixture, 1, {}, onlyCourses) === 0, 'course rows must not be counted')
  // An untimed arrangement still exists on its day, even without a grid row.
  const untimed = [{ dayKey: '2026-03-02', items: [{ ...socialItem, id: 'all-day', start: '' }] }]
  assert(timetable.otherItemsCount(timetableFixture, 1, {}, untimed) === 1, 'an untimed arrangement must still be counted')
  return '3 in week 1; auto widens, never stays authoritative'
})

const boardState = {
  loaded: true,
  loading: false,
  error: '',
  step: 'idle',
  busy: '',
  message: '',
  level: 'ok',
  plan: null,
  browser: null,
  weekOverride: null,
  selectedCourseId: '',
  data: { ok: true, timetable: timetableFixture, defaults: { showWeekends: 'auto', browserUrl: '', schools: [] } },
  account: { loaded: true, loading: false, error: '', accounts: [], selectedSchoolId: '', canQuick: false, busy: '' },
}

const boardSnapshot = {
  serverTime: { dayKey: '2026-03-02' },
  settings: { timetable: {} },
  week: weekDays,
}

const boardStore = {
  get() {
    return { snapshot: boardSnapshot, day: '2026-03-02', timetable: boardState }
  },
  setDay() {
    return Promise.resolve(boardSnapshot)
  },
  timetableSetWeek() {},
  timetableSelectCourse() {},
  timetableLoad() {
    return Promise.resolve(null)
  },
  timetableAccountLoad() {
    return Promise.resolve(null)
  },
  timetableStopPolling() {},
  timetableResumePolling() {},
}

/** The tab surface is the public way in; it renders the board when a grid exists. */
function renderBoard() {
  return renderToStaticMarkup(
    React.createElement(timetable.TimetableView, { store: boardStore, state: boardState, snapshot: boardSnapshot }),
  )
}

check('the timetable page offers the 其他安排 toggle and the count', () => {
  const html = renderBoard()
  assert(html.includes('其他安排'), 'the toolbar toggle is missing')
  assert(html.includes('· 其他 3 条'), 'the count span does not mention the other arrangements')
  assert(html.includes('虚线块是课程之外的其他安排'), 'the hint line does not explain the dashed blocks')
  const buttons = html.split('<button').slice(1).map((chunk) => '<button' + chunk.split('</button>')[0])
  const toggle = buttons.filter((button) => button.includes('其他安排'))
  assert(toggle.length === 1, `expected one toggle button, got ${toggle.length}`)
  assert(toggle[0].includes('ot-btn-primary'), 'the default-ON toggle is not primary')
  assert(!toggle[0].includes('disabled'), 'the toggle must be enabled')
  return '其他安排 (primary) · 其他 3 条'
})

check('the board renders the same overlay the grid does', () => {
  const html = renderBoard()
  assert(eventButtons(html).length === 3, `expected 3 board events, got ${eventButtons(html).length}`)
  assert(html.includes('19:10 示例活动甲'), 'the board lost the evening arrangement')
 assert(html.includes('ot-tt-event-rail'), 'the board lost the collision rail')
  return '3 events, rail on the collision'
})

// ------------------------------------------------------- paged week overlay

/**
 * Week 2 (2026-03-09 … 03-15), the shape `GET /week-items?monday=…` returns:
 * seven days, up to 16 compact items each.
 */
const pagedMonday = '2026-03-09'
const pagedDays = [
  { dayKey: '2026-03-09', items: [] },
  { dayKey: '2026-03-10', items: [socialItem] },
  { dayKey: '2026-03-11', items: [] },
  { dayKey: '2026-03-12', items: [] },
  { dayKey: '2026-03-13', items: [] },
  { dayKey: '2026-03-14', items: [] },
  { dayKey: '2026-03-15', items: [] },
]

/** The stub answers the real route shape and records calls via `lastRequest`. */
function weekItemsStub(url) {
  const match = /\/week-items\?monday=(\d{4}-\d{2}-\d{2})$/.exec(String(url))
  if (match === null) return Promise.reject(new Error('unexpected fetch: ' + url))
  const days = match[1] === pagedMonday ? pagedDays : []
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ ok: true, monday: match[1], days }),
  })
}

/**
 * A shallow hook harness for the board.
 *
 * `react-dom/server` never runs effects and no test renderer is installed, so
 * the board's own `useState`/`useEffect` slots are driven through the same
 * dispatcher contract the real renderer uses. Only the board itself is called
 * this way — its returned element tree is rendered by the real server renderer,
 * so the grid and its children still go through React.
 */
function mountBoard(props) {
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
  if (!internals || !internals.ReactCurrentDispatcher) {
    throw new Error('the shallow hook harness needs React 18 internals; no test renderer is installed')
  }
  const slots = []
  const effects = []
  let index = 0
  const hooks = {
    useState(initial) {
      const at = index
      index += 1
      if (!(at in slots)) slots[at] = typeof initial === 'function' ? initial() : initial
      return [
        slots[at],
        (next) => {
          slots[at] = typeof next === 'function' ? next(slots[at]) : next
        },
      ]
    },
    useEffect(fn) {
      effects.push(fn)
    },
    useLayoutEffect(fn) {
      effects.push(fn)
    },
    useDebugValue() {},
  }
  function render() {
    index = 0
    const previous = internals.ReactCurrentDispatcher.current
    internals.ReactCurrentDispatcher.current = hooks
    try {
      return timetable.TimetableBoard(props)
    } finally {
      internals.ReactCurrentDispatcher.current = previous
    }
  }
  return {
    render,
    takeEffects() {
      const taken = effects.slice()
      effects.length = 0
      return taken
    },
  }
}

await checkAsync('a paged week is fetched from /week-items and drawn', async () => {
  fetchImpl = weekItemsStub
  lastRequest = null
  const days = await timetable.fetchWeekItems(pagedMonday)
  assert(lastRequest !== null, 'the week-items route was never called')
  assert(lastRequest.url === '/api/orbit-time/week-items?monday=2026-03-09', `wrong URL: ${lastRequest.url}`)
  assert(lastRequest.init && lastRequest.init.method === 'GET', 'the week read must be a GET')
  assert(days.length === 7, `expected 7 days, got ${days.length}`)
  const html = renderToStaticMarkup(
    React.createElement(timetable.TimetableGrid, { ...gridProps, week: 2, weekDays: days }),
  )
  assert(html.includes('19:10 示例活动甲'), 'the fetched week overlay is missing')
  assert(/grid-column:3/.test(html), "the fetched Tuesday event is not in Tuesday's column")
  assert(html.includes('3/10'), 'the fetched week dates are not on the grid')
  assert(!html.includes('周六'), 'a weekday-only fetched week must not add the weekend')
  const count = timetable.otherItemsCount(timetableFixture, 2, {}, days)
  assert(count === 1, `expected the fetched week to count 1, got ${count}`)
  assert(count === eventButtons(html).length, 'the count and the drawn blocks disagree on the fetched week')
  return '7 days fetched, Tuesday event drawn and counted'
})

await checkAsync('the board fetches a paged week and repaints its overlay', async () => {
  fetchImpl = weekItemsStub
  lastRequest = null
  const pagedState = { ...boardState, weekOverride: 2 }
  const board = mountBoard({ store: boardStore, state: pagedState, snapshot: boardSnapshot, onImport() {} })
  const loading = board.render()
  // The loading frame: the snapshot is for another week, so it must not place
  // rows; only the courses are on the grid.
  assert(eventButtons(renderToStaticMarkup(loading)).length === 0, 'the loading frame borrowed rows from another week')

  const effects = board.takeEffects()
  assert(effects.length === 1, `the board registered ${effects.length} effects, expected the one week read`)
  effects.forEach((fn) => fn())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert(lastRequest !== null, 'the board never asked for the paged week')
  assert(lastRequest.url === '/api/orbit-time/week-items?monday=2026-03-09', `wrong URL: ${lastRequest.url}`)

  const loaded = renderToStaticMarkup(board.render())
  assert(loaded.includes('19:10 示例活动甲'), 'the fetched overlay is missing after the read landed')
  assert(/grid-column:3/.test(loaded), "the fetched event is not in Tuesday's column")
  assert(loaded.includes('· 其他 1 条'), 'the count did not follow the fetched week')
  assert(eventButtons(loaded).length === 1, `expected 1 drawn block after the read, got ${eventButtons(loaded).length}`)
  return 'one week-items request, Tuesday event drawn, count 1'
})

await checkAsync('fetchWeekItems ignores an unusable Monday', async () => {
  lastRequest = null
  const days = await timetable.fetchWeekItems('开学第一周')
  assert(Array.isArray(days) && days.length === 0, 'an invalid Monday must resolve to no days')
  assert(lastRequest === null, 'an invalid Monday must not hit the wire')
  return 'no request'
})

await checkAsync('a failed week read is silent and leaves the courses', async () => {
  let failingCalls = 0
  fetchImpl = () => {
    failingCalls += 1
    return Promise.reject(new Error('week-items 404'))
  }
  const pagedState = { ...boardState, weekOverride: 2 }
  const board = mountBoard({ store: boardStore, state: pagedState, snapshot: boardSnapshot, onImport() {} })
  board.render()
  board.takeEffects().forEach((fn) => fn())
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert(failingCalls === 1, `expected one week read, got ${failingCalls}`)
  const html = renderToStaticMarkup(board.render())
  assert(html.includes('示例课程四'), 'the paged board lost its course blocks after a failed read')
  assert(eventButtons(html).length === 0, 'a failed read must not invent overlay rows')
  assert(!html.includes('week-items'), 'the failed read must not surface its error text')
  return 'rejected silently, courses kept'
})

await checkAsync('fetchWeekItems rejects so the board can fall back', async () => {
  fetchImpl = () => Promise.reject(new Error('host is old'))
  let message = ''
  try {
    await timetable.fetchWeekItems(pagedMonday)
  } catch (error) {
    message = String((error && error.message) || error)
  }
  assert(message !== '', 'the failure must reach the caller so the board can stay quiet')
  // The board turns that failure into `days: null`, which selects the fallback.
  const fallback = timetable.overlayDaysFor(weekDays, pagedMonday, true, { monday: pagedMonday, days: null })
  assert(fallback === weekDays, 'a failed fetch must fall back to snapshot.week')
  return 'rejects, board falls back'
})

check('overlayDaysFor prefers the fetched week only when it matches', () => {
  const snapshotDays = [{ dayKey: '2026-03-02', items: [] }]
  const fetched = [{ dayKey: '2026-03-09', items: [] }]
  assert(
    timetable.overlayDaysFor(snapshotDays, pagedMonday, true, { monday: pagedMonday, days: fetched }) === fetched,
    'the fetched week must win for the shown paged week',
  )
  assert(
    timetable.overlayDaysFor(snapshotDays, pagedMonday, true, { monday: '2026-03-02', days: fetched }) === snapshotDays,
    'a response for another week must not repaint this one',
  )
  assert(
    timetable.overlayDaysFor(snapshotDays, pagedMonday, false, { monday: pagedMonday, days: fetched }) === snapshotDays,
    'a covered week must use the instant snapshot',
  )
  // A successful answer with zero days is the honest "this week has none": no
  // overlay, rather than rows borrowed from a week the user is not looking at.
  const empty = timetable.overlayDaysFor(snapshotDays, pagedMonday, true, { monday: pagedMonday, days: [] })
  assert(Array.isArray(empty) && empty.length === 0, 'an empty fetched week must draw no overlay')
  return 'fetched only for the shown, uncovered week'
})

check('the snapshot covers the current week, not a paged one', () => {
  const fullWeek = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08'].map(
    (dayKey) => ({ dayKey, items: [] }),
  )
  assert(timetable.weekCoveredBy(fullWeek, timetableFixture, 1) === true, 'a full strip must cover week 1')
  assert(timetable.weekCoveredBy(weekDays, timetableFixture, 1) === false, 'a three-day strip must not count as covered')
  assert(timetable.weekCoveredBy(fullWeek, timetableFixture, 2) === false, 'week 1 days cannot cover week 2')
  const noTerm = { ...timetableFixture, term: null }
  assert(timetable.weekCoveredBy(fullWeek, noTerm, 1) === false, 'a timetable without a term anchor cannot be covered')
  return 'only the shown week with all seven days'
})

check('a paged board paints fallback rows until the week read lands', () => {
  const pagedState = { ...boardState, weekOverride: 2 }
  const html = renderToStaticMarkup(
    React.createElement(timetable.TimetableView, { store: boardStore, state: pagedState, snapshot: boardSnapshot }),
  )
  assert(html.includes('示例课程四'), 'the paged board lost its course blocks')
  // SSR never runs the effect, which is exactly the "still loading" frame: the
  // snapshot is for another week, so it must not pretend to place rows here.
  assert(eventButtons(html).length === 0, 'the snapshot must not pretend to know a week it does not cover')
  return 'courses drawn, overlay waits for the fetch'
})

// -------------------------------------------------------------------- report

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed:`)
  for (const failure of failures) console.error('  - ' + failure)
  console.error(`\n${passed} passed, ${failures.length} failed`)
  process.exitCode = 1
} else {
  console.log(`all checks passed (${passed} checks)`)
}
