/**
 * Timetable orchestration for the host half.
 *
 * Three jobs live here, and none of them is "guess a layout":
 *
 *   read        hand a page / a pasted table / an ICS file to the parser, and
 *               fall back to the model only when the deterministic readers found
 *               nothing. The model is the last tier, not the first, because a
 *               course table is regular data and a wrong guess costs a semester.
 *   store       one shape for a timetable, healed on every load so a state file
 *               written by an older build cannot make the panel throw.
 *   materialise turn courses into ordinary day rows, exactly the way a repeating
 *               rule does: each class is one appointment with its own completion,
 *               its own reminder ladder, and its own "skip this one".
 *
 * The role split matters for testing: `parse.js` is pure, this file is pure
 * except for the browser it borrows from `capture.js`, and the plugin half keeps
 * only the state and the routes.
 */
import {
  parseTimetableHtml,
  parseTimetableText,
  parseTimetableIcs,
  parseTimetableJson,
  normalisePlan,
  defaultPeriods,
  parseWeeks,
  parseSections,
  guessWeekOneMonday,
} from './parse.js'
import { createCapture, termIdCandidates } from './capture.js'

/** The fifth "self-made" sheet marker — see the host's `isSelfMadeSheet`. */
export const COURSE_SHEET = '课程表'

const DAY_MS = 86_400_000
const MAX_SESSIONS = 1500
const MAX_SKIPS = 600
const AI_TEXT_BUDGET = 24_000

/** Is this stored event a class written by the timetable? */
export function isCourseRow(event) {
  return event?.source?.sheet === COURSE_SHEET || event?.extras?.timetable === true
}

/** A week column is 1..7 (Monday-first); everything else is not a weekday. */
function weekdayOf(value) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 7 ? n : 0
}

/** `2026-09-07` + 2 weeks + Wednesday → `2026-09-23`. */
function dateOf(weekOneMonday, week, weekday) {
  const base = new Date(`${weekOneMonday}T00:00:00`)
  if (Number.isNaN(base.getTime())) return ''
  const date = new Date(base.getTime() + ((Number(week) - 1) * 7 + (Number(weekday) - 1)) * DAY_MS)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Whole days from one date key to another, rounded across DST. */
function dayIndexFrom(startDay, endDay) {
  const from = new Date(`${startDay}T00:00:00`).getTime()
  const to = new Date(`${endDay}T00:00:00`).getTime()
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0
  return Math.round((to - from) / DAY_MS)
}

/** A short deterministic id, so re-materialising an unchanged timetable is a no-op. */
function hashId(prefix, seed) {
  let hash = 0x811c9dc5
  const text = String(seed)
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return prefix + '_' + (hash >>> 0).toString(36)
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function localDayKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** "1-16周" / "1-9单周" / "1,3,5,7-15周" — for chips, not for parsing. */
export function weeksLabelOf(course) {
  const weeks = Array.isArray(course?.weeks) ? course.weeks.filter((week) => Number.isInteger(week) && week > 0) : []
  if (weeks.length === 0) return '未定周次'
  const parity = course?.parity === 'odd' ? '（单）' : course?.parity === 'even' ? '（双）' : ''
  const ranges = []
  let start = weeks[0]
  let previous = weeks[0]
  for (const week of weeks.slice(1)) {
    if (week === previous + 1) {
      previous = week
      continue
    }
    ranges.push(start === previous ? String(start) : `${start}-${previous}`)
    start = week
    previous = week
  }
  ranges.push(start === previous ? String(start) : `${start}-${previous}`)
  return ranges.join(',') + '周' + parity
}

/**
 * The stored timetable, read back through the same gate a fresh import uses.
 *
 * Called on every load, not just on import: a state file written before a field
 * existed (or with a half-written course) must not be able to break the panel at
 * startup. Returns `null` rather than an empty timetable when there is nothing
 * usable, because "no timetable" and "a timetable with no courses" are different
 * things to show.
 */
export function normaliseTimetable(raw, options = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const courses = Array.isArray(raw.courses) ? raw.courses : []
  const periods = Array.isArray(raw.periods) ? raw.periods : []
  const term = raw.term && typeof raw.term === 'object' ? raw.term : {}
  const plan = normalisePlan(
    {
      layout: 'grid',
      source: { kind: typeof raw.source === 'string' ? raw.source : 'stored', label: String(raw.sourceLabel ?? ''), url: String(raw.sourceUrl ?? '') },
      term: {
        name: String(term.name ?? ''),
        weekOneMonday: String(term.weekOneMonday ?? ''),
        totalWeeks: Number(term.totalWeeks) || 18,
      },
      periods,
      courses,
      warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    },
    {
      now: options.now instanceof Date ? options.now : new Date(),
      weekOneMonday: String(term.weekOneMonday ?? ''),
      totalWeeks: Number(term.totalWeeks) || undefined,
      periods,
    },
  )
  if (!plan || plan.ok === false || !Array.isArray(plan.courses) || plan.courses.length === 0) return null
  const skips = Array.isArray(raw.skips)
    ? raw.skips.map((value) => String(value ?? '')).filter((value) => /^[A-Za-z0-9_-]+\|\d{4}-\d{2}-\d{2}$/.test(value)).slice(0, MAX_SKIPS)
    : []
  return {
    version: 1,
    importedAt: typeof raw.importedAt === 'string' && raw.importedAt !== '' ? raw.importedAt : new Date().toISOString(),
    source: typeof raw.source === 'string' ? raw.source : 'stored',
    sourceLabel: String(raw.sourceLabel ?? ''),
    sourceUrl: String(raw.sourceUrl ?? ''),
    term: plan.term,
    periods: plan.periods,
    courses: plan.courses,
    skips,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.map((value) => String(value ?? '')).filter((value) => value !== '').slice(0, 40) : [],
  }
}

/**
 * One course typed in by hand.
 *
 * The manual form exists for the case every parser eventually meets: the page
 * had five courses and the sixth was in a layout nobody wrote code for. It
 * accepts both shapes a form can produce — expanded arrays or the human text
 * (`1-16`, `1-16单`, `第3-4节`) — so the client does not have to duplicate the
 * week/section parser. Colours and the id come from `normalisePlan`, which means
 * a hand-added course looks and behaves exactly like an imported one.
 */
export function courseFromInput(raw, options = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const name = String(source.name ?? source.title ?? '').trim()
  if (name === '') return null
  const weekdayText = String(source.weekdayText ?? '')
  const weekdayMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
  const weekday =
    weekdayOf(source.weekday) ||
    weekdayMap[(/星期([一二三四五六日天])|周([一二三四五六日天])/.exec(weekdayText) ?? [])[1] ?? (/星期([一二三四五六日天])|周([一二三四五六日天])/.exec(weekdayText) ?? [])[2]] ||
    0
  if (weekday === 0) return null
  const sectionsFromArray = Array.isArray(source.sections)
    ? source.sections.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 1 && value <= 20)
    : []
  const sections = sectionsFromArray.length > 0 ? sectionsFromArray : parseSections(String(source.sectionsText ?? source.sections ?? ''))
  if (sections.length === 0) return null
  const weeksFromArray = Array.isArray(source.weeks)
    ? source.weeks.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 1 && value <= 60)
    : []
  const parsedWeeks = weeksFromArray.length > 0
    ? { weeks: weeksFromArray, parity: source.parity === 'odd' || source.parity === 'even' ? source.parity : 'all' }
    : parseWeeks(String(source.weeksText ?? source.weeks ?? ''))
  if (parsedWeeks.weeks.length === 0) return null
  const plan = normalisePlan(
    {
      layout: 'grid',
      term: {
        name: String(options.termName ?? ''),
        weekOneMonday: String(options.weekOneMonday ?? ''),
        totalWeeks: Number(options.totalWeeks) || 18,
      },
      periods: Array.isArray(options.periods) ? options.periods : [],
      courses: [
        {
          name,
          teacher: String(source.teacher ?? ''),
          location: String(source.location ?? source.classroom ?? ''),
          weekday,
          sections,
          weeks: parsedWeeks.weeks,
          parity: parsedWeeks.parity,
          notes: String(source.notes ?? ''),
        },
      ],
    },
    { weekOneMonday: String(options.weekOneMonday ?? ''), totalWeeks: Number(options.totalWeeks) || undefined, periods: options.periods },
  )
  if (!plan || !Array.isArray(plan.courses) || plan.courses.length === 0) return null
  return plan.courses[0]
}

/**
 * Add, correct or drop one course, and hand back a rebuilt timetable.
 *
 * The whole list goes through `normaliseTimetable` again rather than patching the
 * stored object: an edited course has to be re-validated (weeks within the term,
 * sections on the clock) and the rows another view is drawing must agree with
 * the courses. Throws with a readable reason when the result would be empty —
 * "remove the last course" means clearing the timetable, not leaving a broken one.
 */
export function changeTimetableCourses(timetable, change, options = {}) {
  const action = String(change?.action ?? '')
  const base = timetable !== null && typeof timetable === 'object' ? timetable : null
  if (base === null && action !== 'add') throw new Error('还没有课表可以修改。')
  const courses = base !== null && Array.isArray(base.courses) ? base.courses.slice() : []
  const courseInput = change?.course !== null && typeof change.course === 'object' ? change.course : {}
  const targetId = String(change?.id ?? courseInput.id ?? '')
  const term = {
    name: String(change?.term?.name ?? base?.term?.name ?? ''),
    weekOneMonday: String(change?.term?.weekOneMonday ?? base?.term?.weekOneMonday ?? options.weekOneMonday ?? ''),
    totalWeeks: Number(change?.term?.totalWeeks ?? base?.term?.totalWeeks ?? options.totalWeeks) || 18,
  }
  const periods = Array.isArray(change?.periods) ? change.periods : Array.isArray(base?.periods) ? base.periods : defaultPeriods()
  if (action === 'remove') {
    const index = courses.findIndex((course) => course.id === targetId)
    if (index < 0) throw new Error('没有找到这门课。')
    courses.splice(index, 1)
    if (courses.length === 0) return null
  } else if (action === 'update') {
    const index = courses.findIndex((course) => course.id === targetId)
    if (index < 0) throw new Error('没有找到这门课。')
    const merged = courseFromInput({ ...courses[index], ...courseInput }, { ...term, periods })
    if (merged === null) throw new Error('课程信息不完整：至少要有课名、星期、节次和周次。')
    courses[index] = merged
  } else if (action === 'add') {
    const merged = courseFromInput(courseInput, { ...term, periods })
    if (merged === null) throw new Error('课程信息不完整：至少要有课名、星期、节次和周次。')
    courses.push(merged)
  } else {
    throw new Error('未知的课程操作：' + action)
  }
  const oldSkips = Array.isArray(base?.skips) ? base.skips : []
  const keptSkips = oldSkips.filter((key) => courses.some((course) => key.startsWith(course.id + '|')))
  return normaliseTimetable(
    {
      version: 1,
      importedAt: base?.importedAt ?? new Date().toISOString(),
      source: base?.source ?? 'manual',
      sourceLabel: base?.sourceLabel ?? '手动添加',
      sourceUrl: base?.sourceUrl ?? '',
      term,
      periods,
      courses,
      skips: keptSkips,
      warnings: [],
    },
    options,
  )
}

/** The clock window a course occupies: first section's start, last one's end. */
function windowOf(course, periods) {
  const sections = Array.isArray(course.sections) ? course.sections.filter((value) => Number.isInteger(value) && value > 0) : []
  if (sections.length === 0) return { start: '', end: '' }
  const byIndex = new Map()
  for (const period of Array.isArray(periods) ? periods : []) {
    const index = Number(period?.index)
    if (Number.isInteger(index)) byIndex.set(index, period)
  }
  const first = byIndex.get(Math.min(...sections))
  const last = byIndex.get(Math.max(...sections))
  return {
    start: typeof first?.start === 'string' ? first.start : '',
    end: typeof last?.end === 'string' ? last.end : '',
  }
}

/**
 * The day rows a timetable owns.
 *
 * Deterministic ids and a full rebuild is the same contract the repeating rules
 * use: re-materialising an unchanged timetable replaces every row with an equal
 * one, so `done` / corrected time / snooze — which all live in `overrides` keyed
 * by id — still apply afterwards. `skips` is the one thing a rebuild must not
 * resurrect: it holds the classes the user deleted by hand.
 */
export function buildTimetableSessions(timetable, options = {}) {
  if (timetable === null || typeof timetable !== 'object') return []
  const weekOneMonday = String(timetable.term?.weekOneMonday ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekOneMonday)) return []
  const periods = Array.isArray(timetable.periods) ? timetable.periods : defaultPeriods()
  const totalWeeks = Math.max(1, Math.min(60, Number(timetable.term?.totalWeeks) || 18))
  const skipKeys = new Set(Array.isArray(timetable.skips) ? timetable.skips : [])
  const rows = []
  const now = options.now instanceof Date ? options.now : new Date()
  const todayKey = localDayKey(now)
  const includePast = options.includePast === true
  for (const course of Array.isArray(timetable.courses) ? timetable.courses : []) {
    const weekday = weekdayOf(course.weekday)
    if (weekday === 0) continue
    const weeks = Array.isArray(course.weeks) ? course.weeks : []
    const sections = Array.isArray(course.sections) ? course.sections : []
    const window = windowOf(course, periods)
    const label = weeksLabelOf(course)
    for (const week of weeks) {
      if (!Number.isInteger(week) || week < 1 || week > totalWeeks) continue
      const date = dateOf(weekOneMonday, week, weekday)
      if (date === '') continue
      // The materialised schedule is a plan for the future: importing mid-term
      // must not fill the calendar behind the user with rows they never agreed
      // to and can never act on. The grid still draws past weeks from `courses`.
      if (!includePast && date < todayKey) continue
      const skipKey = `${course.id}|${date}`
      if (skipKeys.has(skipKey)) continue
      rows.push({
        id: hashId('cs', `${course.id}|${date}|${window.start}`),
        date,
        start: window.start,
        end: window.end,
        timeShape: 'span',
        title: course.name,
        course: course.name,
        classroom: course.location ?? '',
        teacher: course.teacher ?? '',
        location: course.location ?? '',
        category: '',
        status: '',
        priority: '',
        notes: String(course.notes ?? ''),
        link: typeof timetable.sourceUrl === 'string' ? timetable.sourceUrl : '',
        contact: '',
        owner: '',
        matchedBy: 'timetable',
        weekday: '',
        courseId: course.id,
        extras: {
          courseId: course.id,
          courseColor: course.color ?? '',
          courseWeekday: weekday,
          courseSections: sections,
          weekIndex: week,
          weeksLabel: label,
          timetable: true,
        },
        source: { sheet: COURSE_SHEET, path: '', row: null },
        warnings: [],
      })
      if (rows.length >= MAX_SESSIONS) return rows
    }
  }
  return rows.sort((left, right) => (left.date + left.start).localeCompare(right.date + right.start))
}

/**
 * What the panel, the header and the AI companion ask about a timetable.
 *
 * One function, three consumers: the panel's chip, the timetable tab's toolbar,
 * and the assistant's context. Computed here so they cannot each count
 * "this week" differently.
 */
export function timetableSummary(timetable, nowInput) {
  const now = nowInput instanceof Date ? nowInput : new Date()
  if (timetable === null || typeof timetable !== 'object' || !Array.isArray(timetable.courses) || timetable.courses.length === 0) {
    return {
      hasTimetable: false,
      courseCount: 0,
      sessionCount: 0,
      thisWeekCount: 0,
      todayCount: 0,
      totalWeeks: 0,
      currentWeek: 0,
      weekOneMonday: '',
      termName: '',
      sourceLabel: '',
      importedAt: '',
    }
  }
  const weekOneMonday = String(timetable.term?.weekOneMonday ?? '')
  const totalWeeks = Math.max(1, Math.min(60, Number(timetable.term?.totalWeeks) || 18))
  const todayKey = localDayKey(now)
  const currentWeek = /^\d{4}-\d{2}-\d{2}$/.test(weekOneMonday)
    ? Math.max(0, Math.min(totalWeeks, Math.floor(dayIndexFrom(weekOneMonday, todayKey) / 7) + 1))
    : 0
  const todayWeekday = ((now.getDay() + 6) % 7) + 1
  let sessionCount = 0
  let thisWeekCount = 0
  let todayCount = 0
  const todaySessions = []
  for (const course of timetable.courses) {
    const weeks = Array.isArray(course.weeks) ? course.weeks : []
    sessionCount += weeks.length
    const inWeek = currentWeek >= 1 && weeks.includes(currentWeek)
    if (inWeek) thisWeekCount += 1
    if (inWeek && weekdayOf(course.weekday) === todayWeekday) {
      todayCount += 1
      const window = windowOf(course, timetable.periods)
      todaySessions.push({
        courseId: course.id,
        name: course.name,
        start: window.start,
        end: window.end,
        location: course.location ?? '',
      })
    }
  }
  todaySessions.sort((left, right) => left.start.localeCompare(right.start))
  return {
    hasTimetable: true,
    courseCount: timetable.courses.length,
    sessionCount,
    thisWeekCount,
    todayCount,
    todaySessions,
    totalWeeks,
    currentWeek,
    weekOneMonday,
    termName: String(timetable.term?.name ?? ''),
    source: typeof timetable.source === 'string' ? timetable.source : '',
    sourceLabel: String(timetable.sourceLabel ?? ''),
    importedAt: String(timetable.importedAt ?? ''),
    currentWeekday: todayWeekday,
  }
}

// ---------------------------------------------------------------------------
// AI: the last tier
// ---------------------------------------------------------------------------

const AI_SYSTEM = [
  '你是一个教务课表解析器。输入是一所大学课表页面的文字（可能很乱），你要提取课程。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释。',
  'JSON 形状：',
  '{"termName":"2026-2027学年第一学期","weekOneMonday":"2026-09-07","totalWeeks":18,',
  ' "periods":[{"index":1,"start":"08:00","end":"08:45"}],',
  ' "courses":[{"name":"示例课程二","teacher":"张三","location":"A201",',
  ' "weekday":1,"sections":[1,2],"weeks":[1,2,3,4,5,6,7,8],"parity":"all"}],',
  ' "warnings":[]}',
  '规则：',
  '- weekday 用 1=周一 … 7=周日。',
  '- weeks 必须是展开后的正整数数组（1-16周 要展开成 1..16；单周只留奇数周，双周只留偶数周）。',
  '- sections 是节次编号（第3-4节 → [3,4]）。',
  '- 没写周次的课，不要编；warnings 里说一句，weeks 留空数组。',
  '- 第一周周一只在页面明确出现「当前第 N 周」或开学日期时才填，否则留空字符串。',
  '- 不要把学期名、教师名当成课程名；没有的字段用空字符串/空数组。',
].join('\n')

function extractJsonObject(text) {
  const source = String(text ?? '')
  const start = source.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/** A text view of a page, for the model tier and for diagnostics. */
export function htmlToText(html) {
  let source = String(html ?? '')
  if (source === '') return ''
  source = source.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  source = source.replace(/<!--[\s\S]*?-->/g, ' ')
  source = source.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6]|table|section|article)>/gi, '\n')
  source = source.replace(/<[^>]+>/g, ' ')
  for (const [entity, value] of Object.entries(ENTITIES)) {
    source = source.split(entity).join(value)
  }
  source = source.replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code) || 32))
  return source.replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim()
}

function looksLikeHtml(text) {
  return /<(table|tr|td|th|font|div|html|body)\b/i.test(String(text ?? ''))
}

function planFromModelJson(raw, options) {
  const json = raw && typeof raw === 'object' ? raw : {}
  const courses = Array.isArray(json.courses) ? json.courses : []
  const plan = normalisePlan(
    {
      layout: 'ai',
      term: {
        name: String(json.termName ?? ''),
        weekOneMonday: String(json.weekOneMonday ?? ''),
        totalWeeks: Number(json.totalWeeks) || undefined,
      },
      periods: Array.isArray(json.periods) ? json.periods : [],
      courses,
      warnings: Array.isArray(json.warnings) ? json.warnings.map((value) => String(value)) : [],
    },
    options,
  )
  if (plan && Array.isArray(plan.courses) && plan.courses.length > 0 && plan.term && plan.term.weekOneMondaySource === 'none') {
    plan.term.weekOneMondaySource = plan.term.weekOneMonday === '' ? 'none' : 'ai'
  }
  return plan
}

/**
 * One reader for every source.
 *
 * `ask` is the harness's model seam; when it is missing or fails, the local
 * tiers still work and the plan says which one produced it. That is deliberate:
 * a school whose page happens to match a known grid must not require a model,
 * and a school whose page does not must not silently produce an empty timetable.
 */
export function createTimetableReader(options = {}) {
  const now = () => (typeof options.now === 'function' ? options.now() : new Date())
  const logger = options.logger
  const ask = typeof options.ask === 'function' ? options.ask : null
  const ai = options.ai !== false && ask !== null
  const aiMaxTokens = Number(options.aiMaxTokens) > 0 ? Number(options.aiMaxTokens) : 4096
  const aiTimeoutMs = Number(options.aiTimeoutMs) > 0 ? Number(options.aiTimeoutMs) : 120_000
  const readDocument = typeof options.readDocument === 'function' ? options.readDocument : null
  const capture = createCapture({
    stateDir: options.stateDir,
    logger,
    browserExe: options.browserExe,
    idleCloseMs: options.idleCloseMs,
    schools: Array.isArray(options.schools) ? options.schools : [],
  })

  function baseOptions(payload) {
    const periods = Array.isArray(payload?.periods) ? payload.periods : undefined
    const weekOneMonday = String(payload?.weekOneMonday ?? payload?.term?.weekOneMonday ?? '')
    return {
      now: now(),
      weekOneMonday: /^\d{4}-\d{2}-\d{2}$/.test(weekOneMonday) ? weekOneMonday : '',
      totalWeeks: Number(payload?.term?.totalWeeks) > 0 ? Number(payload.term.totalWeeks) : undefined,
      periods,
    }
  }

  function chooseParser(payload) {
    const html = typeof payload?.html === 'string' ? payload.html : ''
    const text = typeof payload?.text === 'string' ? payload.text : ''
    const ics = typeof payload?.ics === 'string' ? payload.ics : ''
    if (ics !== '' && /BEGIN:VCALENDAR/i.test(ics)) return { parser: parseTimetableIcs, input: ics, layout: 'ics' }
    if (html !== '' && looksLikeHtml(html)) return { parser: parseTimetableHtml, input: html, layout: 'grid' }
    if (payload?.json !== undefined) return { parser: parseTimetableJson, input: payload.json, layout: 'json' }
    if (text !== '' && looksLikeHtml(text)) return { parser: parseTimetableHtml, input: text, layout: 'grid' }
    if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(text)
        return { parser: parseTimetableJson, input: parsed, layout: 'json' }
      } catch {
        /* a pasted JSON fragment that does not parse is just text */
      }
    }
    return { parser: parseTimetableText, input: text, layout: 'text' }
  }

  async function askPlan({ text, images = [], label = '', pageText = '' }) {
    if (ask === null) return { ok: false, reason: 'model-off', detail: '模型不可用（assistant.useModel 关掉或没有配置模型）' }
    const body = (pageText !== '' ? pageText : text).slice(0, AI_TEXT_BUDGET)
    if (body.trim() === '' && images.length === 0) return { ok: false, reason: 'empty', detail: '没有可读的文字或图片' }
    const question = [
      '下面是' + (label !== '' ? `「${label}」里的` : '') + '课表内容，请按要求提取课程并只返回 JSON。',
      '',
      body,
    ].join('\n')
    let answer = null
    try {
      answer = await ask({ system: AI_SYSTEM, prompt: question, maxTokens: aiMaxTokens, timeoutMs: aiTimeoutMs, images })
    } catch (error) {
      return { ok: false, reason: 'threw', detail: String(error?.message ?? error) }
    }
    if (!answer || answer.ok !== true) {
      return { ok: false, reason: answer?.reason ?? 'model-failed', detail: answer?.detail ?? '模型调用失败', noVision: answer?.reason === 'no-vision' }
    }
    const json = extractJsonObject(answer.text)
    if (json === null) return { ok: false, reason: 'unparsable', detail: '模型没有按要求返回 JSON', modelText: String(answer.text ?? '').slice(0, 400) }
    const plan = planFromModelJson(json, baseOptions({}))
    if (!plan || !Array.isArray(plan.courses) || plan.courses.length === 0) {
      return { ok: false, reason: 'no-courses', detail: '模型返回了 JSON，但里面没有可用的课程' }
    }
    return { ok: true, plan, model: { provider: answer.provider ?? '', model: answer.model ?? '' } }
  }

  /**
   * Run the deterministic tiers, then the model only if they came back empty.
   *
   * The model sees the page's *text*, not its HTML: a timetable's structure is
   * mostly repeated tags, and the grid that is visible to a person is exactly
   * what `innerText` preserves. Attachments (a screenshot of a timetable) ride
   * along as image blocks when the caller has them.
   */
  async function analyze(payload = {}) {
    const hasHtml = typeof payload.html === 'string' && payload.html.trim() !== ''
    const hasText = typeof payload.text === 'string' && payload.text.trim() !== ''
    const hasIcs = typeof payload.ics === 'string' && payload.ics.trim() !== ''
    if (!hasHtml && !hasText && !hasIcs && payload.json === undefined) {
      return {
        ok: false,
        layout: 'text',
        courses: [],
        term: {},
        periods: [],
        warnings: ['没有收到课表内容：可以粘贴课表页面的源码（浏览器里 Ctrl+U / Ctrl+S），或者用截图导入。'],
        skipped: [],
        stats: { courseCount: 0, sessionCount: 0 },
        evidence: { usedAi: false },
      }
    }
    const picked = chooseParser(payload)
    const parseOptions = baseOptions(payload)
    let plan = null
    try {
      plan = picked.parser(picked.input, parseOptions)
    } catch (error) {
      logger?.warn?.('[orbit-time] timetable parse threw: ' + (error?.message ?? error))
      plan = { ok: false, layout: picked.layout, courses: [], warnings: ['解析时出错了：' + (error?.message ?? String(error))], skipped: [], stats: {} }
    }
    const sourceKind = typeof payload.kind === 'string' && payload.kind !== '' ? payload.kind : picked.layout === 'ics' ? 'ics' : picked.layout === 'text' ? 'paste' : 'html'
    plan.source = {
      kind: sourceKind,
      label: typeof payload.label === 'string' && payload.label !== '' ? payload.label : '',
      url: typeof payload.url === 'string' ? payload.url : '',
    }
    const found = Array.isArray(plan.courses) ? plan.courses.length : 0
    const pageText = typeof payload.text === 'string' && payload.text !== '' ? payload.text : looksLikeHtml(payload.html) ? htmlToText(payload.html) : ''
    if (found === 0 && ai && pageText.trim() !== '') {
      const answer = await askPlan({ text: pageText, label: plan.source.label, pageText })
      if (answer.ok) {
        const aiPlan = answer.plan
        aiPlan.source = plan.source
        aiPlan.evidence = { ...(aiPlan.evidence ?? {}), usedAi: true, model: answer.model }
        aiPlan.warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : []), ...(Array.isArray(aiPlan.warnings) ? aiPlan.warnings : [])]
        return aiPlan
      }
      plan.warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : []), `本地没认出课表，模型也没读出来（${answer.detail}）。可以试试「粘贴网页源码」。`]
      plan.evidence = { ...(plan.evidence ?? {}), usedAi: false, aiReason: answer.reason }
    } else if (found === 0) {
      plan.warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : []), '本地没认出课表。把课表页面的网页源码（Ctrl+U 或 Ctrl+S）粘进来，通常能读出来。']
    }
    return plan
  }

  /** Capture from the browser and pick the payload that actually contains a grid. */
  async function analyzeCapture(captured, payload = {}) {
    if (captured === null || typeof captured !== 'object') throw new Error('浏览器没有返回内容。')
    if (captured.loginWall === true) {
      return {
        ok: false,
        layout: 'grid',
        courses: [],
        term: {},
        periods: [],
        warnings: Array.isArray(captured.notes) && captured.notes.length > 0 ? captured.notes : ['窗口里还是登录页。'],
        skipped: [],
        stats: { courseCount: 0, sessionCount: 0 },
        evidence: { usedAi: false, attempts: [] },
        page: captured.page ?? null,
      }
    }
    const pages = Array.isArray(captured.pages) ? captured.pages : []
    /**
     * The week marker usually is not on the timetable fragment.
     *
     * On the 正方 / 强智 shells the timetable is one fragment while "教学第15周"
     * is painted by another page in the same window (here: the main frame). Each
     * page is asked separately: concatenating them would put the page's "第1周…
     * 第30周" legend next to the real marker and the guesser would (correctly)
     * refuse to choose.
     */
    let weekHint = String(payload?.weekOneMonday ?? '')
    if (weekHint === '') {
      for (const page of pages) {
        const text = typeof page.text === 'string' && page.text !== '' ? page.text : htmlToText(page.html)
        const guess = guessWeekOneMonday(text, now())
        if (guess !== '') {
          weekHint = guess
          break
        }
      }
    }
    // A saved anchor is a *fallback*, never an override: after a term rollover
    // the page's "教学第 N 周" must win, or the new semester would inherit last
    // term's first Monday. Only when no page proves the week do we reuse what the
    // user confirmed for the previous import.
    if (weekHint === '') weekHint = String(payload?.fallbackWeekOneMonday ?? '')
    const parseOptions = baseOptions({ ...payload, weekOneMonday: weekHint })
    let best = null
    const notes = []
    for (const page of pages) {
      let plan = null
      try {
        plan = parseTimetableHtml(page.html, parseOptions)
      } catch (error) {
        notes.push('解析「' + String(page.title ?? page.url ?? '页面') + '」失败：' + (error?.message ?? error))
        continue
      }
      const count = Array.isArray(plan.courses) ? plan.courses.length : 0
      if (plan.ok !== false && count > 0 && (best === null || count > best.count)) best = { plan, count, page }
    }
    if (best !== null) {
      const plan = best.plan
      const school = captured.school ?? null
      plan.source = {
        kind: 'web',
        label: school && school.name ? `从教务网页读取 · ${school.name}` : `从教务网页读取（${String(best.page.via ?? 'document')}）`,
        url: String(best.page.url ?? captured.page?.url ?? ''),
      }
      // The page's own term list is worth keeping: it is the only statement of
      // "which term did I just import", and the server selected one of them.
      if (plan.term && plan.term.name === '' && captured.termUsed) plan.term.name = captured.termUsed
      plan.evidence = {
        ...(plan.evidence ?? {}),
        usedAi: false,
        page: captured.page ?? null,
        school,
        semesters: Array.isArray(captured.semesters) ? captured.semesters.slice(0, 40) : [],
        termUsed: captured.termUsed ?? '',
        attempts: Array.isArray(captured.attempts) ? captured.attempts : [],
        capturedAt: new Date().toISOString(),
      }
      const attempts = Array.isArray(captured.attempts) ? captured.attempts.filter((entry) => entry && entry.used !== true) : []
      if (attempts.length > 0) plan.warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : []), `另外试了 ${attempts.length} 个地址/学期，没有课表。`]
      return plan
    }
    // Nothing parsed. Give the model the page text before saying "no".
    const text = pages.map((page) => (typeof page.text === 'string' ? page.text : htmlToText(page.html))).join('\n\n').slice(0, AI_TEXT_BUDGET)
    if (ai && text.trim() !== '') {
      const answer = await askPlan({ text, label: '教务网页', pageText: text })
      if (answer.ok) {
        const plan = answer.plan
        plan.source = { kind: 'web', label: 'AI 从教务网页读出', url: String(captured.page?.url ?? '') }
        plan.evidence = { ...(plan.evidence ?? {}), usedAi: true, model: answer.model, page: captured.page ?? null }
        return plan
      }
      notes.push('模型也没读出来（' + answer.detail + '）')
    }
    return {
      ok: false,
      layout: 'grid',
      courses: [],
      term: {},
      periods: [],
      warnings: [
        '没在这几个页面里找到课程表格。' + (captured.page ? `当前页：${captured.page.title || captured.page.url}` : ''),
        ...notes,
        '可以手动打开教务系统的课表页面，再点一次「读取课表」。',
      ],
      skipped: [],
      stats: { courseCount: 0, sessionCount: 0 },
      evidence: { usedAi: false, attempts: Array.isArray(captured.attempts) ? captured.attempts : [] },
      page: captured.page ?? null,
    }
  }

  /** A screenshot / PDF / Word timetable: read the file, then let the model see it. */
  async function analyzeDocument(payload = {}) {
    if (readDocument === null) throw new Error('这个安装没有配置文档读取。')
    if (!ai) {
      return {
        ok: false,
        layout: 'ai',
        courses: [],
        warnings: ['模型不可用，读不了图片/文档。可以改用「粘贴网页源码」，或在设置里打开模型。'],
        skipped: [],
        stats: { courseCount: 0 },
        evidence: { usedAi: false },
      }
    }
    const resource = await readDocument(payload)
    const text = typeof resource?.text === 'string' ? resource.text : ''
    const images = Array.isArray(resource?.images) ? resource.images.map((path) => ({ path })) : []
    if (text.trim() === '' && images.length === 0) {
      return { ok: false, layout: 'ai', courses: [], warnings: ['这个文件里没有读出文字或图片。'], skipped: [], stats: { courseCount: 0 }, evidence: { usedAi: false } }
    }
    // A document that already contains a real table (a saved HTML page, a text
    // export) does not need the model at all.
    if (looksLikeHtml(text)) {
      const local = await analyze({ html: text, htmlPages: undefined, kind: 'document', label: String(payload?.label ?? payload?.fileName ?? '文档'), text })
      if (Array.isArray(local.courses) && local.courses.length > 0) {
        local.source = { kind: 'document', label: String(payload?.fileName ?? '文档'), url: '' }
        return local
      }
    }
    const answer = await askPlan({ text, images, label: String(payload?.fileName ?? '课表文档'), pageText: text })
    if (!answer.ok) {
      return {
        ok: false,
        layout: 'ai',
        courses: [],
        warnings: [`模型读不了这份文件（${answer.detail}）。` + (answer.noVision ? '换一个支持看图的模型，或者把课表另存为网页/PDF 文字版。' : '')],
        skipped: [],
        stats: { courseCount: 0 },
        evidence: { usedAi: false },
      }
    }
    const plan = answer.plan
    plan.source = { kind: 'document', label: String(payload?.fileName ?? '文档'), url: '' }
    plan.evidence = { ...(plan.evidence ?? {}), usedAi: true, model: answer.model, images: images.length }
    return plan
  }

  return {
    analyze,
    analyzeCapture,
    analyzeDocument,
    browser: capture,
    /** For tests and for the panel's hint. */
    termIdCandidates,
    dispose: () => capture.dispose(),
  }
}

export { defaultPeriods }
export { listSchools, isTermId } from './schools.js'
