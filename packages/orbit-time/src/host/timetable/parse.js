/**
 * Orbit Time — turn a timetable page / pasted text / ICS file into a course plan.
 *
 * Timetables are the one import where "the data is already structured" is a lie:
 *
 *   - the vendor pages (强智 / 青果 / 正方) are 2005-era tables where the useful
 *     fields live in `title` attributes, `rowspan` merges the classes, and one
 *     cell can hold two courses separated by a row of dashes;
 *   - a pasted page is often *the HTML* (Ctrl+C on a table puts text/html on the
 *     clipboard), sometimes only the flattened text;
 *   - ICS files are precise about times and vague about weeks: an event has a
 *     date, a school has "第 1 周从哪天开始", and only the page or the user knows
 *     which Monday that was.
 *
 * So every reader below produces the same `plan`, and `normalisePlan` is the one
 * place that validates, dedupes, sorts and fills defaults. Nothing here imports
 * Node APIs or third-party packages: a fixture in, a plan out, `node` can run it.
 *
 * Two things this module deliberately refuses to do:
 *
 *   - **guess the term's first Monday from "today".** Being one week off moves the
 *     entire term, so only an explicit "当前第 N 周" or a dated week label is
 *     trusted; otherwise `weekOneMonday` stays empty and the UI asks;
 *   - **return an empty plan as success.** "I could not read this page" and "you
 *     have no classes" must not look the same, so a page whose tables were not
 *     recognised comes back with `ok: false` and warnings that say what was seen.
 */

// ---------------------------------------------------------------------------
// limits
// ---------------------------------------------------------------------------

/** A pasted page is capped: 4 MB is ~20 timetable pages, more is a mistake. */
const MAX_HTML_CHARS = 4 * 1024 * 1024
/** `parseWeeks` expands up to this many weeks (design 2.3). */
const MAX_WEEKS = 60
/** A term longer than this is not a term. */
const MAX_TERM_WEEKS = 30
/** No course has more than 20 periods (design 2.3). */
const MAX_SECTIONS = 20
/** Design 2.4: a term with unknown length is at least 16 weeks. */
const MIN_TERM_WEEKS = 16
const MAX_WARNINGS = 40
const MAX_SKIPPED = 40

const LAYOUTS = new Set(['grid', 'list', 'ics', 'text', 'ai'])
const WEEK_ONE_SOURCES = new Set(['options', 'page', 'ics', 'none'])

const SOURCE_LABELS = {
  html: '粘贴的网页内容',
  web: '从教务处网页读取',
  paste: '粘贴的课表文字',
  ics: 'ICS 日历文件',
  document: '导入的文档',
  manual: '手动添加',
  ai: 'AI 读取的资料',
}

/** Tags that behave like a line break when text is flattened out of the tree. */
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'ul',
])

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param',
  'source', 'track', 'wbr',
])

const NAMED_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ensp: ' ', emsp: ' ',
  middot: '·', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘',
  rsquo: '’', times: '×', divide: '÷', deg: '°', plusmn: '±', bull: '•', laquo: '«',
  raquo: '»', copy: '©', reg: '®', sup2: '²', frac12: '½',
}

/**
 * A palette keyed by course name, the same idea the client uses for one course
 * colour everywhere. Kept local so the parser can fill the contract's `color`.
 */
const COURSE_PALETTE = [
  '#5b8def', '#4fb286', '#e0813b', '#b06ab3', '#d9534f', '#2aa1af', '#c9a227', '#7f8fa6',
]

// ---------------------------------------------------------------------------
// text primitives
// ---------------------------------------------------------------------------

/**
 * Full-width digits, colons, dashes and spaces are what a Chinese site emits;
 * normalising them once means every rule below only ever sees ASCII. The wave
 * dash is folded into '-' on purpose: "1～16" and "1-16" are the same range.
 */
function normaliseText(text) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  return source
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uFF1A/g, ':')
    .replace(/\uFF0F/g, '/')
    .replace(/[\uFF0D\u2010-\u2015\u2212\u223C\u301C\uFF5E~]/g, '-')
    .replace(/\uFF0E/g, '.')
    .replace(/[\u00A0\u3000]/g, ' ')
    .replace(/\r\n?/g, '\n')
}

/** Collapse a value into one clean line, bounded in length. */
function textValue(value, limit = 200) {
  if (typeof value !== 'string') return ''
  return normaliseText(value).replace(/\s+/g, ' ').trim().slice(0, limit)
}

/** Decode the entities a timetable page actually uses (`&nbsp;`, `&#29702;`). */
function decodeEntities(text) {
  if (typeof text !== 'string' || text.indexOf('&') === -1) return text
  return text.replace(/&(#x?[0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{0,9});/g, (match, body) => {
    if (body.charAt(0) === '#') {
      const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match
      try {
        return String.fromCodePoint(code)
      } catch {
        return match
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()]
    return named === undefined ? match : named
  })
}

/** Split flattened text into trimmed, non-empty lines. */
function textLines(text) {
  if (typeof text !== 'string' || text === '') return []
  const lines = []
  for (const part of normaliseText(text).split('\n')) {
    const line = part.replace(/[ \t]+/g, ' ').trim()
    if (line !== '') lines.push(line)
  }
  return lines
}

/**
 * Lines for the *text* readers, where spacing is data: a Tab grid and a
 * "two or more spaces" table both lose their columns if runs are collapsed
 * before the split. Only the outer whitespace is trimmed here.
 */
function rawLines(text) {
  if (typeof text !== 'string' || text === '') return []
  const lines = []
  for (const part of normaliseText(text).split('\n')) {
    const line = part.trim()
    if (line !== '') lines.push(line)
  }
  return lines
}

function isBlankText(text) {
  return normaliseText(text).replace(/[\s\u00a0]+/g, '') === ''
}

/** Sorted, de-duplicated numbers inside 1..cap. */
function uniqueNumbers(values, cap) {
  const seen = new Set()
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const number = Math.round(Number(value))
    if (!Number.isFinite(number) || number < 1 || number > cap) continue
    if (seen.has(number)) continue
    seen.add(number)
    out.push(number)
  }
  out.sort((left, right) => left - right)
  return out
}

function unionNumbers(left, right) {
  return uniqueNumbers([...(Array.isArray(left) ? left : []), ...(Array.isArray(right) ? right : [])], Math.max(MAX_WEEKS, MAX_SECTIONS))
}

/** Merge two parity claims; contradictory parities mean "every week". */
function mergeParity(left, right) {
  if (left === right) return left
  if (left === 'all') return right
  if (right === 'all') return left
  return 'all'
}

function matchesParity(week, parity) {
  if (parity === 'odd') return week % 2 === 1
  if (parity === 'even') return week % 2 === 0
  return true
}

// ---------------------------------------------------------------------------
// calendar helpers (local time only — the host runs in the school's zone)
// ---------------------------------------------------------------------------

function pad2(value) {
  return String(value).padStart(2, '0')
}

function isoDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function isoDayIsValid(value) {
  return parseIsoDay(value) !== null
}

function parseIsoDay(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null
  const date = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date
}

function addDays(date, days) {
  if (!(date instanceof Date)) return null
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 0, 0, 0, 0)
}

function midnight(date) {
  if (!(date instanceof Date)) return null
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0)
}

/** 1 = Monday … 7 = Sunday, matching the contract's `weekday`. */
function weekdayOfDate(date) {
  if (!(date instanceof Date)) return 0
  return ((date.getDay() + 6) % 7) + 1
}

/** The Monday of the week a date falls in, at midnight. */
function mondayOf(date) {
  const day = midnight(date)
  if (day === null) return null
  return addDays(day, -((day.getDay() + 6) % 7))
}

function minutesOf(value) {
  const match = /^(\d{1,2})\s*:\s*(\d{2})$/.exec(String(value ?? '').trim())
  if (match === null) return -1
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!(hours >= 0 && hours <= 23) || !(minutes >= 0 && minutes <= 59)) return -1
  return hours * 60 + minutes
}

function clockText(value) {
  const match = /^(\d{1,2})\s*[:：.]\s*(\d{2})$/.exec(normaliseText(String(value ?? '')).trim())
  if (match === null) return ''
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!(hours >= 0 && hours <= 23) || !(minutes >= 0 && minutes <= 59)) return ''
  return `${pad2(hours)}:${pad2(minutes)}`
}

function addMinutesToClock(value, delta) {
  const minutes = minutesOf(value)
  if (minutes < 0) return ''
  const total = ((minutes + delta) % (24 * 60) + 24 * 60) % (24 * 60)
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`
}

// ---------------------------------------------------------------------------
// weeks and sections
// ---------------------------------------------------------------------------

/**
 * Read a week spec ("1-16周", "3-5,7-14(周)", "1-16周(单)", "单周").
 *
 * Weeks are expanded to real numbers, ascending and de-duplicated; the parity
 * flag is reported rather than applied, because `normalisePlan` is the one place
 * that knows how long the term is. Ranges written backwards ("16-1") are read
 * small-to-large instead of being rejected: a typo should not lose the course.
 */
function parseWeeksValue(text) {
  const source = normaliseText(text).trim()
  if (source === '') return { weeks: [], parity: 'all' }

  // Section hints share the line on real timetables: "1-16(周)[01-02节]".
  // They must be removed before numbers are read, or "[01-02]" becomes weeks 1-2.
  const withoutSections = source
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/(?:第\s*)?\d{1,2}\s*[-]\s*\d{1,2}\s*节/g, ' ')
    .replace(/(?:第\s*)?\d{1,2}\s*节/g, ' ')

  const hasOdd = /单/.test(withoutSections)
  const hasEven = /双/.test(withoutSections)
  // "单双周" means both, i.e. every week.
  const parity = hasOdd && hasEven ? 'all' : hasOdd ? 'odd' : hasEven ? 'even' : 'all'

  const body = withoutSections
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/周/g, ' ')

  const weeks = []
  const seen = new Set()
  const push = (week) => {
    if (!(week >= 1 && week <= MAX_WEEKS) || seen.has(week)) return
    seen.add(week)
    weeks.push(week)
  }

  for (const token of body.split(/[,，、;；/\s]+/)) {
    const value = token.trim()
    if (value === '') continue
    const range = /(\d{1,4})\s*[-]\s*(\d{1,4})/.exec(value)
    if (range !== null) {
      const first = Number(range[1])
      const second = Number(range[2])
      // A year ("2026-2027") is not a week range; both ends out of range means noise.
      if (first > MAX_WEEKS && second > MAX_WEEKS) continue
      const low = Math.max(1, Math.min(first, second))
      const high = Math.min(MAX_WEEKS, Math.max(first, second))
      for (let week = low; week <= high; week += 1) push(week)
      continue
    }
    const single = /(\d{1,4})/.exec(value)
    if (single === null) continue
    push(Number(single[1]))
  }

  weeks.sort((left, right) => left - right)
  // Design 1.1/2.3: `weeks` is the *real* week list and is filtered by the parity
  // flag (单周 = odd weeks, 双周 = even weeks); `parity` stays for display and
  // for the host's re-calculation. The host expands schedules straight from
  // `weeks`, so leaving [1..16] here would put a 单周 class on every week.
  if (parity === 'odd') return { weeks: weeks.filter((week) => week % 2 === 1), parity }
  if (parity === 'even') return { weeks: weeks.filter((week) => week % 2 === 0), parity }
  return { weeks, parity }
}

/**
 * Read a section spec ("[01-02节]", "第3-4节", "1,3,5节", "01-02", "5").
 *
 * A week line is not a section line: "1-16周" must never come back as [1,2], so
 * week expressions are stripped before numbers are read, and a line that only
 * talks about weeks returns nothing.
 */
function parseSectionsValue(text) {
  const source = normaliseText(text).trim()
  if (source === '') return []
  if (/周/.test(source) && !/节/.test(source)) return []

  // Every bracketed group that mentions 节 is a section list, and there may be
  // several of them ("[01-02节][03-04节]"). Reading only the brackets is what
  // stops the week numbers around them ("1,2,3-5,8-10,14-17,20(周)[…节]") from
  // leaking in as sections.
  const bracketed = []
  const bracketPattern = /\[([^\]]*节[^\]]*)\]/g
  let bracketMatch = bracketPattern.exec(source)
  while (bracketMatch !== null) {
    bracketed.push(bracketMatch[1])
    bracketMatch = bracketPattern.exec(source)
  }
  const target = bracketed.length > 0 ? bracketed.join(' ') : source

  // Drop the week part of a mixed line ("1-16周[01-02节]") and clock ranges
  // ("08:00-09:40" is a row hint, matched against `periods` elsewhere).
  const body = target
    .replace(/[（(]\s*(?:单|双)?\s*周\s*[)）]/g, '周')
    .replace(/(?:第\s*)?\d{1,4}\s*[-~,，、\s]*\d{0,4}\s*周/g, ' ')
    .replace(/\d{1,2}\s*[:：]\s*\d{2}/g, ' ')

  const sections = []
  const pushRange = (first, second) => {
    const low = Math.max(1, Math.min(first, second))
    const high = Math.min(MAX_SECTIONS, Math.max(first, second))
    for (let section = low; section <= high; section += 1) sections.push(section)
  }
  for (const token of body.split(/[,，、;；/\s]+/)) {
    const value = token.trim()
    if (value === '') continue
    const numbers = []
    const numberPattern = /\d{1,3}/g
    let numberMatch = numberPattern.exec(value)
    while (numberMatch !== null) {
      numbers.push(Number(numberMatch[0]))
      numberMatch = numberPattern.exec(value)
    }
    if (numbers.length === 0) continue
    if (numbers.length === 1) {
      sections.push(numbers[0])
      continue
    }
    if (numbers.length === 2) {
      // "第1-2节" / "01-02" is a range: 第 1 到 2 节.
      pushRange(numbers[0], numbers[1])
      continue
    }
    // 强智 / 青果 write a multi-period class as "01-02-03-04节": a chain of
    // two-period blocks, not the range 1..4. Read it pairwise so a
    // non-contiguous "01-02-05-06节" also survives.
    for (let index = 0; index + 1 < numbers.length; index += 2) pushRange(numbers[index], numbers[index + 1])
    if (numbers.length % 2 === 1) sections.push(numbers[numbers.length - 1])
  }
  return uniqueNumbers(sections, MAX_SECTIONS)
}

const CN_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

/** "一" -> 1, "十二" -> 12, "3" -> 3, anything else -> 0. */
function chineseNumber(text) {
  const value = normaliseText(text).trim()
  if (value === '') return 0
  if (/^\d{1,3}$/.test(value)) return Number(value)
  if (value === '十') return 10
  const tenMatch = /^十([一二三四五六七八九])$/.exec(value)
  if (tenMatch !== null) return 10 + CN_DIGITS[tenMatch[1]]
  const single = CN_DIGITS[value]
  return single === undefined ? 0 : single
}

function weekdayNumber(char) {
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
  const value = map[char]
  return value === undefined ? 0 : value
}

const WEEKDAY_ENGLISH = {
  mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7,
}

/** "星期一" / "周一" / "礼拜一" / "Mon" -> 1..7; 0 when the text names no weekday. */
function weekdayFromText(text) {
  const value = normaliseText(text)
  const named = /(?:星期|周|礼拜)\s*([一二三四五六日天])/.exec(value)
  if (named !== null) return weekdayNumber(named[1])
  const english = /(?:^|[\s(（])(mon|tue|wed|thu|fri|sat|sun)[a-z]*/i.exec(value)
  if (english !== null) {
    const index = WEEKDAY_ENGLISH[english[1].toLowerCase()]
    if (index !== undefined) return index
  }
  return 0
}

/** A *header* cell must say nothing but the weekday (bare "一" only when allowed). */
function weekdayFromHeading(text, allowBare) {
  const value = normaliseText(text).replace(/[\s\u00a0]+/g, '')
  if (value === '') return 0
  const named = /^(?:星期|周|礼拜)([一二三四五六日天])$/.exec(value)
  if (named !== null) return weekdayNumber(named[1])
  if (allowBare === true && /^[一二三四五六日天]$/.test(value)) return weekdayNumber(value)
  const loose = /(?:星期|周|礼拜)([一二三四五六日天])/.exec(value)
  if (loose !== null && value.length <= 8) return weekdayNumber(loose[1])
  return 0
}

/**
 * Sections a row covers, from its left-hand label:
 * "第1-2节", "01-02", "08:00-09:40", "第一大节", "第3节".
 */
function sectionsFromRowLabel(text, periods) {
  const value = normaliseText(text).replace(/\s+/g, ' ').trim()
  if (value === '') return []
  const big = /第\s*([一二三四五六七八九十\d]{1,2})\s*大节/.exec(value)
  if (big !== null) {
    const index = chineseNumber(big[1])
    if (index >= 1 && index <= 10) return [index * 2 - 1, index * 2]
  }
  if (/节|\[\s*\d/.test(value)) {
    const parsed = parseSectionsValue(value)
    if (parsed.length > 0) return parsed
  }
  const clock = /(\d{1,2})\s*[:：]\s*(\d{2})\s*[-~至]\s*(\d{1,2})\s*[:：]\s*(\d{2})/.exec(value)
  if (clock !== null) {
    const matched = periodsForTimeRange(
      Number(clock[1]) * 60 + Number(clock[2]),
      Number(clock[3]) * 60 + Number(clock[4]),
      periods,
    )
    if (matched.length > 0) return matched
  }
  const parsed = parseSectionsValue(value)
  if (parsed.length > 0) return parsed
  return []
}

// ---------------------------------------------------------------------------
// periods
// ---------------------------------------------------------------------------

/** The built-in bell schedule (内置口径：12 节，上午 4 / 下午 4 / 晚上 4). */
function defaultPeriodValues() {
  // 合成演示口径：上午 4 节、下午 4 节、晚上 4 节，每节 45 分钟，课间 10 分钟。
  // These are demo defaults, not any real school's bell schedule. A page that
  // carries no clock times can use them as a starting point, and the
  // confirmation card lets every period be corrected before import.
  const bells = [
    ['08:00', '08:45'],
    ['08:55', '09:40'],
    ['10:00', '10:45'],
    ['10:55', '11:40'],
    ['14:00', '14:45'],
    ['14:55', '15:40'],
    ['16:00', '16:45'],
    ['16:55', '17:40'],
    ['19:00', '19:45'],
    ['19:55', '20:40'],
    ['20:50', '21:35'],
    ['21:45', '22:30'],
  ]
  return bells.map(([start, end], index) => ({ index: index + 1, label: `第${index + 1}节`, start, end }))
}

/**
 * Validate a period table and fill the gaps.
 *
 * A caller may hand over only the rows it knows ("第1节 08:00"); the grid view
 * needs one row per section, so the gaps are filled with 45-minute periods that
 * start five minutes after the previous bell. Everything the caller did supply
 * is kept verbatim.
 */
function normalisePeriods(inputPeriods, fallbackPeriods, maxSection) {
  const requested = Array.isArray(inputPeriods) && inputPeriods.length > 0
    ? inputPeriods
    : Array.isArray(fallbackPeriods) && fallbackPeriods.length > 0
      ? fallbackPeriods
      : defaultPeriodValues()
  const byIndex = new Map()
  for (const entry of requested) {
    if (entry === null || typeof entry !== 'object') continue
    const index = Math.round(Number(entry.index))
    if (!(index >= 1 && index <= 30)) continue
    const start = clockText(entry.start)
    const end = clockText(entry.end)
    if (start === '' || end === '') continue
    if (minutesOf(end) <= minutesOf(start)) continue
    byIndex.set(index, { index, label: textValue(entry.label, 20) || `第${index}节`, start, end })
  }
  if (byIndex.size === 0) {
    for (const period of defaultPeriodValues()) byIndex.set(period.index, period)
  }
  const builtin = defaultPeriodValues()
  const target = Math.min(30, Math.max(byIndex.size === 0 ? 0 : Math.max(...byIndex.keys()), Number(maxSection) || 0))
  let previousEnd = ''
  for (let index = 1; index <= target; index += 1) {
    if (byIndex.has(index)) {
      previousEnd = byIndex.get(index).end
      continue
    }
    const builtinEntry = builtin[index - 1]
    const start = previousEnd !== '' ? addMinutesToClock(previousEnd, 5) : (builtinEntry === undefined ? '08:00' : builtinEntry.start)
    const end = addMinutesToClock(start, 45)
    byIndex.set(index, { index, label: `第${index}节`, start, end })
    previousEnd = end
  }
  return [...byIndex.values()].sort((left, right) => left.index - right.index)
}

/** Period indexes overlapping a clock window, in order. */
function periodsForTimeRange(startMinutes, endMinutes, periods) {
  const matched = []
  if (!(startMinutes >= 0) || !(endMinutes > startMinutes)) return matched
  for (const period of Array.isArray(periods) ? periods : []) {
    const periodStart = minutesOf(period.start)
    const periodEnd = minutesOf(period.end)
    if (periodStart < 0 || periodEnd < 0) continue
    const overlap = Math.min(endMinutes, periodEnd) - Math.max(startMinutes, periodStart)
    if (overlap > 0) matched.push(period.index)
  }
  return uniqueNumbers(matched, MAX_SECTIONS).slice(0, 8)
}

/** The period whose start is closest to a clock time — the honest fallback. */
function nearestPeriod(startMinutes, periods) {
  let nearest = 0
  let best = Number.POSITIVE_INFINITY
  for (const period of Array.isArray(periods) ? periods : []) {
    const periodStart = minutesOf(period.start)
    if (periodStart < 0) continue
    const delta = Math.abs(periodStart - startMinutes)
    if (delta < best) {
      best = delta
      nearest = period.index
    }
  }
  return nearest
}

// ---------------------------------------------------------------------------
// week one Monday
// ---------------------------------------------------------------------------

/** A month/day pair in the school year the page is probably talking about. */
function monthDayToYear(month, day, now) {
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null
  const base = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  let date = new Date(base.getFullYear(), month - 1, day, 0, 0, 0, 0)
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null
  const deltaDays = (date.getTime() - midnight(base).getTime()) / 86_400_000
  // A page read in January that talks about "8/31" means last August, not next.
  if (deltaDays > 183) date = new Date(date.getFullYear() - 1, month - 1, day, 0, 0, 0, 0)
  else if (deltaDays < -183) date = new Date(date.getFullYear() + 1, month - 1, day, 0, 0, 0, 0)
  return date
}

/**
 * 'YYYY-MM-DD' for the Monday of week 1, or '' when the text does not say.
 *
 * Only two kinds of evidence are trusted (design 2.4):
 *
 *   1. an explicit current-week marker — "当前第 12 周" → this Monday − 11 weeks.
 *      A *bare* "第12周" is accepted only when it is the only one on the page:
 *      a legend listing "第1周 第2周 …" must not be read as "we are in week 2",
 *      and "第1周" alone is far more often a column heading than a statement
 *      about today, so it needs the dated form below.
 *   2. the old left column, "01周 8/31-9/06" / "第1周 2026-09-07", where the
 *      label carries the date itself.
 *
 * Everything else returns '': being one week out moves the whole term.
 */
function guessWeekOneMondayValue(text, now) {
  const source = normaliseText(text)
  if (source.trim() === '') return ''
  const base = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()

  // ---- 1. dated week labels ("01周 8/31-9/06", "第1周 2026-09-07")
  const fullDate = /(?:第\s*)?(\d{1,2})\s*周\s*[|｜]?\s*(\d{4})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})/.exec(source)
  if (fullDate !== null) {
    const week = Number(fullDate[1])
    const start = parseIsoDay(`${fullDate[2]}-${pad2(Number(fullDate[3]))}-${pad2(Number(fullDate[4]))}`)
    if (start !== null && week >= 1 && week <= 30) return isoDate(addDays(start, -(week - 1) * 7))
  }
  const monthDay = /(?:第\s*)?(\d{1,2})\s*周\s*[|｜]?\s*(\d{1,2})\s*[/.]\s*(\d{1,2})(?:\s*[-~]\s*\d{1,2}\s*[/.]\s*\d{1,2})?/.exec(source)
  if (monthDay !== null) {
    const week = Number(monthDay[1])
    const month = Number(monthDay[2])
    const day = Number(monthDay[3])
    if (week >= 1 && week <= 30 && month >= 1 && month <= 12) {
      const start = monthDayToYear(month, day, base)
      if (start !== null) return isoDate(addDays(start, -(week - 1) * 7))
    }
  }

  const monday = mondayOf(base)
  if (monday === null) return ''

  // ---- 2. current-week marker ("当前第 12 周", "教学第15周", "现在是第 5 周")
  const marked = /(?:当前|本周|现在|目前|所在|教学)[^。\n]{0,12}?第?\s*(\d{1,2})\s*周/.exec(source)
  if (marked !== null) {
    const week = Number(marked[1])
    if (week >= 1 && week <= 30) return isoDate(addDays(monday, -(week - 1) * 7))
  }

  // ---- 3. a single bare "第12周" (never "第1周", never inside "1-16周")
  const bare = []
  const pattern = /第\s*(\d{1,2})\s*周/g
  let match = pattern.exec(source)
  while (match !== null) {
    const before = source.charAt(match.index - 1)
    const after = source.charAt(match.index + match[0].length)
    const insideRange = /[-~0-9]/.test(before) || /[-~]/.test(after)
    const week = Number(match[1])
    if (!insideRange && week >= 2 && week <= 30) bare.push(week)
    match = pattern.exec(source)
  }
  if (bare.length === 1) return isoDate(addDays(monday, -(bare[0] - 1) * 7))
  return ''
}

// ---------------------------------------------------------------------------
// the HTML tree
// ---------------------------------------------------------------------------

/**
 * A very small tag-tree reader. It is not a browser: no implied tags, no CSS,
 * no repair of mismatched nesting beyond "close the nearest matching ancestor".
 * That is enough to walk tables, and small enough to read.
 */
function parseHtmlTree(html) {
  const root = { type: 'root', tag: '', attrs: {}, children: [] }
  if (typeof html !== 'string' || html === '') return root
  const stack = [root]
  const source = html
  const length = source.length
  let index = 0

  const pushText = (text) => {
    if (text === '') return
    stack[stack.length - 1].children.push({ type: 'text', text: decodeEntities(text) })
  }

  while (index < length) {
    const lt = source.indexOf('<', index)
    if (lt === -1) {
      pushText(source.slice(index))
      break
    }
    if (lt > index) pushText(source.slice(index, lt))
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      index = end === -1 ? length : end + 3
      continue
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const end = source.indexOf('>', lt + 2)
      index = end === -1 ? length : end + 1
      continue
    }
    const closing = source.charAt(lt + 1) === '/'
    const nameStart = lt + (closing ? 2 : 1)
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:_-]*/.exec(source.slice(nameStart, nameStart + 48))
    if (nameMatch === null) {
      pushText('<')
      index = lt + 1
      continue
    }
    const tag = nameMatch[0].toLowerCase()
    let cursor = nameStart + nameMatch[0].length
    let quote = ''
    while (cursor < length) {
      const ch = source.charAt(cursor)
      if (quote !== '') {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '>') break
      cursor += 1
    }
    if (cursor >= length) {
      index = length
      break
    }
    if (closing) {
      for (let depth = stack.length - 1; depth >= 1; depth -= 1) {
        if (stack[depth].tag === tag) {
          stack.length = depth
          break
        }
      }
      index = cursor + 1
      continue
    }
    const rawAttrs = source.slice(nameStart + nameMatch[0].length, cursor)
    const node = { type: 'element', tag, attrs: parseAttributes(rawAttrs), children: [] }
    stack[stack.length - 1].children.push(node)
    const selfClosing = rawAttrs.trimEnd().endsWith('/') || VOID_TAGS.has(tag)
    if (!selfClosing) stack.push(node)
    index = cursor + 1
    // Script/style bodies are code, not text: skip to the matching close tag so a
    // `<` inside them cannot open a fake element.
    if (tag === 'script' || tag === 'style') {
      const closeAt = findClosingTag(source, index, tag)
      index = closeAt === -1 ? length : closeAt
    }
  }
  return root
}

function findClosingTag(source, from, tag) {
  const needle = `</${tag}`
  let cursor = from
  while (cursor < source.length) {
    const at = source.indexOf('</', cursor)
    if (at === -1) return -1
    if (source.slice(at, at + needle.length).toLowerCase() === needle) return at
    cursor = at + 2
  }
  return -1
}

function parseAttributes(text) {
  const attrs = {}
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match = pattern.exec(text)
  while (match !== null) {
    const key = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (attrs[key] === undefined) attrs[key] = decodeEntities(value)
    match = pattern.exec(text)
  }
  return attrs
}

/**
 * Flatten a node into text, with `<br>` and block tags as newlines.
 *
 * `skipTables` is what keeps an outer layout table from inheriting the weekday
 * header of the real timetable nested inside it.
 */
function textOf(node, options = {}) {
  if (node === null || typeof node !== 'object') return ''
  if (node.type === 'text') return node.text
  const parts = []
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    if (child === null || typeof child !== 'object') continue
    if (child.type === 'text') {
      parts.push(child.text)
      continue
    }
    if (child.tag === 'br') {
      parts.push('\n')
      continue
    }
    if (child.tag === 'script' || child.tag === 'style') continue
    if (options.skipTables === true && child.tag === 'table') continue
    const block = BLOCK_TAGS.has(child.tag)
    if (block) parts.push('\n')
    parts.push(textOf(child, options))
    if (block) parts.push('\n')
  }
  return parts.join('')
}

/** Text of one table cell, with nested tables left alone. */
function cellText(node) {
  return textOf(node, { skipTables: true })
}

// ---------------------------------------------------------------------------
// tables: rows, columns, rowspan/colspan
// ---------------------------------------------------------------------------

function elementChildren(node) {
  const children = node !== null && typeof node === 'object' && Array.isArray(node.children) ? node.children : []
  return children.filter((child) => child !== null && typeof child === 'object' && child.type === 'element')
}

/** Every table in the document, nested ones included (old sites wrap tables). */
function collectTables(root, out = []) {
  for (const child of elementChildren(root)) {
    if (child.tag === 'table') out.push(child)
    collectTables(child, out)
  }
  return out
}

/** Rows of *this* table; a nested table's rows belong to its own grid. */
function collectRows(table) {
  const rows = []
  const visit = (node) => {
    for (const child of elementChildren(node)) {
      if (child.tag === 'table') continue
      if (child.tag === 'tr') {
        rows.push(child)
        continue
      }
      if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') visit(child)
    }
  }
  visit(table)
  return rows
}

function collectRowCells(row) {
  return elementChildren(row).filter((child) => child.tag === 'td' || child.tag === 'th')
}

function spanValue(value, limit) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number) || number < 1) return 1
  return Math.min(limit, number)
}

/**
 * Lay a table out on a logical grid: `grid[row][column]` is either a cell anchor
 * (`anchor: true`), a cell covered by an earlier span (`anchor: false`), or null.
 * Course reading only ever looks at anchors, which is what makes a rowspan'd
 * class land on every section it covers.
 */
function buildGrid(table) {
  const rows = collectRows(table)
  if (rows.length === 0) return []
  const grid = []
  let rowIndex = 0
  for (const rowNode of rows) {
    while (grid.length <= rowIndex) grid.push([])
    const cells = collectRowCells(rowNode)
    let columnIndex = 0
    for (const cellNode of cells) {
      while (grid[rowIndex][columnIndex] !== undefined && columnIndex < 80) columnIndex += 1
      const rowspan = spanValue(cellNode.attrs.rowspan, 60)
      const colspan = spanValue(cellNode.attrs.colspan, 20)
      for (let dr = 0; dr < rowspan; dr += 1) {
        while (grid.length <= rowIndex + dr) grid.push([])
        for (let dc = 0; dc < colspan; dc += 1) {
          const index = columnIndex + dc
          if (grid[rowIndex + dr][index] !== undefined) continue
          grid[rowIndex + dr][index] = {
            node: cellNode,
            rowspan,
            colspan,
            anchor: dr === 0 && dc === 0,
          }
        }
      }
      columnIndex += colspan
    }
    rowIndex += 1
  }
  return grid.map((row) => row.map((cell) => cell ?? null))
}

/** Text of every cell in a table, used for "does this table say 星期 anywhere". */
function tableCellsText(table) {
  const parts = []
  for (const row of collectRows(table)) {
    for (const cell of collectRowCells(row)) parts.push(cellText(cell))
  }
  return parts.join('\n')
}

/** Left-hand label columns of a data row, joined. */
function rowLabelText(row, firstWeekdayColumn) {
  if (!Array.isArray(row)) return ''
  const limit = Math.max(0, firstWeekdayColumn)
  const parts = []
  for (let column = 0; column < limit; column += 1) {
    const cell = row[column]
    if (cell === null || cell === undefined || !cell.anchor) continue
    const text = cellText(cell.node).trim()
    if (text !== '') parts.push(text)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// reading one cell
// ---------------------------------------------------------------------------

const META_FIELDS = [
  [/教师|老师|任课/, 'teacher'],
  [/教室|地点|场地|上课地点/, 'location'],
  [/周次|节次/, 'schedule'],
]

function fieldForTitle(title) {
  const value = normaliseText(title).trim()
  if (value === '') return ''
  for (const [pattern, field] of META_FIELDS) {
    if (pattern.test(value)) return field
  }
  return ''
}

/**
 * Read a node into lines plus the three `title` fields the vendor hides them in.
 *
 * `<font title="教师">张三</font>` is the most reliable thing on a 强智/青果
 * page: the visible text is often reordered by CSS, but the title attribute is
 * stable. Those subtrees are taken out of the line stream so the teacher's name
 * is not later mistaken for a second course or a note.
 */
function readTextAndMeta(node) {
  const lines = []
  const meta = { teacher: '', location: '', schedule: '' }
  let buffer = ''
  const flush = () => {
    const raw = normaliseText(buffer)
    buffer = ''
    for (const part of raw.split('\n')) {
      const line = part.replace(/[ \t]+/g, ' ').trim()
      if (line !== '') lines.push(line)
    }
  }
  const walk = (current) => {
    for (const child of elementChildrenWithText(current)) {
      if (child.type === 'text') {
        buffer += child.text
        continue
      }
      if (child.tag === 'br') {
        flush()
        continue
      }
      if (child.tag === 'script' || child.tag === 'style' || child.tag === 'input' || child.tag === 'img') continue
      const title = typeof child.attrs?.title === 'string' ? child.attrs.title : ''
      const field = fieldForTitle(title)
      if (field !== '') {
        flush()
        const value = normaliseText(cellText(child)).replace(/\s+/g, ' ').trim()
        if (value !== '') meta[field] = meta[field] === '' ? value : `${meta[field]} ${value}`
        continue
      }
      const block = BLOCK_TAGS.has(child.tag)
      if (block) flush()
      walk(child)
      if (block) flush()
    }
  }
  walk(node)
  flush()
  return { lines, meta }
}

function elementChildrenWithText(node) {
  const children = node !== null && typeof node === 'object' && Array.isArray(node.children) ? node.children : []
  return children.filter((child) => child !== null && typeof child === 'object')
}

function hasMetaElement(node) {
  for (const child of elementChildren(node)) {
    if (child.tag === 'script' || child.tag === 'style') continue
    if (fieldForTitle(String(child.attrs?.title ?? '')) !== '') return true
    if (hasMetaElement(child)) return true
  }
  return false
}

/**
 * Outermost elements whose class mentions `kbcontent` — one block per course.
 *
 * 正方 V9 renders the *same* cell more than once (see `preferredKbContent`), so
 * this only finds the candidates; choosing among them is the caller's job.
 */
function collectKbContent(node) {
  const candidates = []
  const walk = (current) => {
    for (const child of elementChildren(current)) {
      if (child.tag === 'script' || child.tag === 'style') continue
      if (/kbcontent/i.test(String(child.attrs?.class ?? ''))) candidates.push(child)
      walk(child)
    }
  }
  walk(node)
  // Some pages wrap the per-course blocks in another `kbcontent` div. The
  // wrapper is a container, not a course: keep only the innermost matches.
  return candidates.filter((candidate) => !candidates.some((other) => other !== candidate && containsNode(candidate, other)))
}

/**
 * Pick the rendering of one cell that can stand alone.
 *
 * 正方 V9 writes every cell three times: `kbcontent1` is the short form (name,
 * 周次, 教室), `kbcontent` is the long form (adds 教师 / 节次 / 教学楼), and a
 * third `kbcontent` is an empty placeholder. Parsing all of them is what made a
 * real CDT timetable come back with 21 courses where there are 11: the short
 * form has no 节次, so the row's guess was used and the same class appeared both
 * with and without periods. The long form is the only one that carries every
 * field, so it wins; the short form is the fallback for pages that only ship it.
 */
function preferredKbContent(node) {
  const all = collectKbContent(node)
  if (all.length === 0) return []
  const isShort = (element) => /(^|\s)kbcontent1(\s|$)/.test(String(element.attrs?.class ?? ''))
  const nonBlank = (list) => list.filter((element) => !isBlankText(cellText(element)))
  const detail = nonBlank(all.filter((element) => !isShort(element)))
  if (detail.length > 0) return detail
  const short = nonBlank(all)
  if (short.length > 0) return short
  return all.slice(0, 1)
}

/**
 * Split one block on the `----------------------` rule the vendor uses between
 * several time slots inside a single cell.
 *
 * The cut has to keep the element nodes: the `title` attributes that name the
 * teacher and the room live on fonts *inside* the run, so flattening to text
 * first would lose them. Each run is wrapped back into a node `readTextAndMeta`
 * can read, which is also why an empty run (the dashes alone) is dropped.
 */
function splitDashRuns(node) {
  const children = elementChildrenWithText(node)
  const runs = [[]]
  const pushText = (raw) => {
    const parts = normaliseText(raw).split(/-{3,}/)
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) runs.push([])
      const part = parts[index]
      if (part.trim() !== '') runs[runs.length - 1].push({ type: 'text', text: part })
    }
  }
  for (const child of children) {
    if (child.type === 'text') pushText(child.text)
    else runs[runs.length - 1].push(child)
  }
  const meaningful = (child) => (child.type === 'text' ? String(child.text).trim() !== '' : child.tag !== 'br')
  return runs
    .filter((run) => run.some(meaningful))
    .map((run) => ({ node: { type: 'element', tag: 'div', attrs: { class: 'kbcontent' }, children: run } }))
}

function containsNode(ancestor, node) {
  for (const child of elementChildren(ancestor)) {
    if (child === node) return true
    if (containsNode(child, node)) return true
  }
  return false
}

/**
 * Split a cell into course blocks.
 *
 * Three shapes are real (design 2.2):
 *   - several `.kbcontent` elements, one per course — but 正方 also emits the
 *     same cell twice (short form + long form), so the *variant* is chosen
 *     before anything is parsed;
 *   - one block of text with several slots separated by a row of dashes;
 *   - one block, no separators.
 */
function splitCellBlocks(cell) {
  const content = preferredKbContent(cell)
  if (content.length > 0) {
    const blocks = []
    for (const node of content) blocks.push(...splitDashRuns(node))
    return blocks
  }
  if (hasMetaElement(cell)) return [{ node: cell }]
  const blocks = []
  for (const chunk of normaliseText(textOf(cell, { skipTables: true })).split(/-{3,}/)) {
    const lines = textLines(chunk)
    if (lines.length > 0) blocks.push({ lines })
  }
  return blocks
}

const NOT_TEACHER = /^(?:必修|选修|限选|任选|考查|考试|理论|实践|实验|上机|教学班|合班|单周|双周|周一|周二|周三|周四|周五|周六|周日|上午|下午|晚上|中午|备注|课表|校区|学院|专业|年级|班级|学时|学分)/
const LOCATION_HINTS = /楼|室|馆|场|机房|实验|阶梯|教[学区]|校区|号|中心|基地|栋/

/** 2–4 Chinese characters with no schedule/room/duty words: a teacher candidate. */
function isTeacherText(text) {
  const value = normaliseText(text).trim()
  if (value === '') return false
  if (!/^[\u4e00-\u9fa5·]{2,4}(?:[、,，/ ][\u4e00-\u9fa5·]{2,4})*$/.test(value)) return false
  if (NOT_TEACHER.test(value)) return false
  if (/班$/.test(value)) return false
  return true
}

/** Room-ish text: 楼/室/馆/场关键词, or a room code like A201 / A3-101 / 1201. */
function isLocationText(text) {
  const value = normaliseText(text).trim()
  if (value === '' || value.length > 40) return false
  if (LOCATION_HINTS.test(value)) return true
  if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9-]{2,14}$/.test(value)) return true
  if (/^\d{3,4}$/.test(value)) return true
  if (/^\d{1,2}-\d{2,4}$/.test(value)) return true
  return false
}

/**
 * Clean a course name: drop course codes and 必修/选修 markers, and when the
 * cell says "简称(全称)" keep the full name.
 */
function cleanCourseName(raw) {
  let name = textValue(raw, 120)
  if (name === '') return ''
  name = name
    .replace(/[（(\[]\s*[A-Za-z]{0,4}\d{3,}\s*[)）\]]/g, ' ')
    .replace(/[（(【\[]\s*(?:必修|选修|限选|任选|实践|理论|考试|考查|双语|全英|[一二三四五六七八九十\d]{1,2}\s*学分)\s*[)）】\]]/g, ' ')
    .replace(/^[-–—·•|:：,\s]+|[-–—·•|:：,\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const pair = /^([^（(]{1,12})[（(]([^）)]{3,40})[)）]$/.exec(name)
  if (pair !== null) {
    const short = pair[1].trim()
    const full = pair[2].trim()
    if (/^[\u4e00-\u9fa5]/.test(full) && full.length > short.length && !/[周节\d]/.test(full)) name = full
  }
  return name.slice(0, 60)
}

/** A line that carries schedule metadata rather than a name/teacher/room. */
function scheduleFromLine(text) {
  const value = normaliseText(text).trim()
  const result = { used: false, weeks: [], parity: 'all', sections: [], weekday: 0 }
  if (value === '') return result
  if (!/节|周|星期/.test(value)) return result
  const weeks = parseWeeksValue(value)
  const sections = parseSectionsValue(value)
  const weekday = weekdayFromText(value)
  if (weeks.weeks.length > 0 || weeks.parity !== 'all') {
    result.weeks = weeks.weeks
    result.parity = weeks.parity
    result.used = true
  }
  if (sections.length > 0) {
    result.sections = sections
    result.used = true
  }
  if (weekday > 0) {
    result.weekday = weekday
    result.used = true
  }
  return result
}

/**
 * Read one course out of one cell block.
 *
 * Order matters and is deliberate:
 *   1. `title` metadata (most reliable), then `<b class="fontcourse">`;
 *   2. the first line that is not schedule metadata is the name;
 *   3. the rest is classified week/节 → weekday → location → teacher → notes.
 *
 * Context (`weekday`, `sections`) is the grid's slot; a cell that carries its own
 * explicit 星期/节次 wins, because some vendors park a make-up class in the wrong
 * column and the text is the truth.
 */
function readCourseBlock(block, context) {
  const fallback = { teacher: '', location: '', schedule: '' }
  let lines = []
  let meta = fallback
  if (block !== null && typeof block === 'object' && block.node !== undefined) {
    const read = readTextAndMeta(block.node)
    lines = read.lines
    meta = read.meta
  } else if (block !== null && typeof block === 'object' && Array.isArray(block.lines)) {
    lines = block.lines
  }
  if (lines.length === 0 && meta.teacher === '' && meta.location === '' && meta.schedule === '') return null

  // The `<b class="fontcourse">` name is the site's own idea of the course name.
  let name = ''
  if (block !== null && typeof block === 'object' && block.node !== undefined) {
    const fontCourse = findFirstDescendant(block.node, (element) => /fontcourse/i.test(String(element.attrs?.class ?? '')))
    if (fontCourse !== null) name = cleanCourseName(textLines(cellText(fontCourse)).join(' '))
  }

  let teacher = normaliseText(meta.teacher).trim()
  let location = normaliseText(meta.location).trim()
  let weekday = 0
  let sections = []
  let weeks = []
  let parity = 'all'

  const applySchedule = (parsed) => {
    if (!parsed.used) return
    weeks = unionNumbers(weeks, parsed.weeks)
    parity = mergeParity(parity, parsed.parity)
    sections = unionNumbers(sections, parsed.sections)
    if (parsed.weekday > 0) weekday = parsed.weekday
  }

  // Metadata first: on 强智 pages it also carries the full name.
  if (meta.schedule !== '') applySchedule(scheduleFromLine(meta.schedule))

  const remaining = []
  for (const line of lines) {
    const value = line.trim()
    if (value === '') continue
    if (name !== '') {
      if (value === name) continue
      // "示例课程二A" next to a title-derived "示例课程二" is the better name.
      if (value.startsWith(name) && value.length > name.length) {
        name = cleanCourseName(value)
        continue
      }
      if (name.startsWith(value)) continue
    }
    const parsed = scheduleFromLine(value)
    if (parsed.used) {
      applySchedule(parsed)
      continue
    }
    if (name === '') {
      name = cleanCourseName(value)
      continue
    }
    remaining.push(value)
  }

  if (name === '') return null
  // Whatever is left is a note ("教学班 01", "实验课"), never a second course:
  // the cell was already split into one block per course.
  const notes = []
  for (const line of remaining) {
    // Housekeeping the vendor prints after every course: useful on the site,
    // noise on a timeline row. The class list and the form number are the two
    // that showed up on every single cell of the real 正方 page; the cumulative
    // "(实验:8)((实验:8),实验:8)" strings are the vendor repeating itself.
    if (/^(?:通知单编号|班级)[:：]/.test(line)) continue
    if (/^备注[:：]?$/.test(line)) continue
    if (/^[（(].*(?:理论|实验|上机|实践).*[)）]$/.test(line)) continue
    if (isLocationText(line) && location === '') {
      location = line
      continue
    }
    if (isTeacherText(line) && teacher === '') {
      teacher = line
      continue
    }
    notes.push(line)
  }

  const sectionsOut = sections.length > 0
    ? sections
    : (Array.isArray(context.sections) ? uniqueNumbers(context.sections, MAX_SECTIONS) : [])
  const weekdayOut = weekday > 0 ? weekday : (Number(context.weekday) || 0)
  return {
    name,
    teacher: teacher.slice(0, 40),
    location: location.slice(0, 60),
    weekday: weekdayOut,
    sections: sectionsOut,
    weeks,
    parity,
    notes: notes.join(' / ').slice(0, 200),
  }
}

function findFirstDescendant(node, predicate) {
  for (const child of elementChildren(node)) {
    if (predicate(child)) return child
    const found = findFirstDescendant(child, predicate)
    if (found !== null) return found
  }
  return null
}

// ---------------------------------------------------------------------------
// grid tables (强智 / 青果 / 正方 kbtable)
// ---------------------------------------------------------------------------

/** Locate the weekday header row and map weekday -> column. */
function findWeekdayHeader(grid, allowBare) {
  let best = null
  const limit = Math.min(3, grid.length)
  for (let rowIndex = 0; rowIndex < limit; rowIndex += 1) {
    const row = Array.isArray(grid[rowIndex]) ? grid[rowIndex] : []
    const columns = new Map()
    for (let column = 0; column < row.length; column += 1) {
      const cell = row[column]
      if (cell === null || !cell.anchor) continue
      const weekday = weekdayFromHeading(cellText(cell.node), allowBare)
      if (weekday === 0 || columns.has(weekday)) continue
      columns.set(weekday, column)
    }
    // A timetable needs most of the week; two weekend columns are not enough to
    // tell a timetable from any other table with weekdays in it.
    if (columns.size >= 4 && (best === null || columns.size > best.columns.size)) {
      best = { row: rowIndex, columns }
    }
  }
  return best
}

/**
 * Read a grid timetable.
 *
 * Returns null when the table is not a weekday grid, so the caller can try the
 * next table / the list-table reader. When it returns, `courses` is what the
 * page actually said — empty only for a timetable with no classes on it, which
 * the caller still treats as "not read" unless another table produced rows.
 */
function readGridTable(table, context) {
  const grid = buildGrid(table)
  if (grid.length < 2) return null
  const allowBareWeekday = /星期|周[一二三四五六日天]/.test(tableCellsText(table))
  const header = findWeekdayHeader(grid, allowBareWeekday)
  if (header === null) return null

  const firstWeekdayColumn = Math.min(...header.columns.values())
  const rowHints = new Map()
  const dataRows = []
  /** True when the only section source was the row order (see the warning below). */
  let inferredRows = false

  for (let rowIndex = header.row + 1; rowIndex < grid.length; rowIndex += 1) {
    const row = Array.isArray(grid[rowIndex]) ? grid[rowIndex] : []
    const hasCourse = [...header.columns.values()].some((column) => {
      const cell = row[column]
      return cell !== null && cell !== undefined && cell.anchor && !isBlankText(cellText(cell.node))
    })
    const label = rowLabelText(row, firstWeekdayColumn)
    // Some pages repeat the weekday row as a sub-header under a merged header.
    if (!hasCourse && /星期|周[一二三四五六日天]/.test(label)) continue
    const hint = sectionsFromRowLabel(label, context.periods)
    if (hint.length > 0) rowHints.set(rowIndex, hint)
    dataRows.push({ row: rowIndex, hasCourse })
  }

  if (rowHints.size === 0) {
    // Design 2.2: no 节次 column at all — infer from the number of rows. A day
    // grid with 10+ rows is one period per row; 5–6 rows is two periods per row.
    const counted = dataRows.filter((entry) => entry.hasCourse)
    const count = counted.length
    if (count === 0) return null
    counted.forEach((entry, index) => {
      if (count >= 10) rowHints.set(entry.row, [index + 1])
      else if (count >= 5) rowHints.set(entry.row, [index * 2 + 1, index * 2 + 2])
      else rowHints.set(entry.row, [index + 1])
    })
    // The rows *are* the only source here, but the cells often say
    // `[01-02节]` themselves — only warn if a course really ended up with no
    // periods, otherwise every real 正方 page gets a warning it does not deserve.
    inferredRows = true
  } else {
    // Rows without a hint are dividers or rows whose cell carries its own 节次;
    // they continue the sequence so nothing lands on 第 0 节.
    let cursor = 0
    for (const entry of dataRows) {
      const hint = rowHints.get(entry.row)
      if (hint !== undefined) {
        cursor = Math.max(cursor, hint[hint.length - 1])
        continue
      }
      if (!entry.hasCourse) continue
      rowHints.set(entry.row, [cursor + 1])
      cursor += 1
    }
  }

  const courses = []
  for (const entry of dataRows) {
    const baseSections = rowHints.get(entry.row)
    if (baseSections === undefined || baseSections.length === 0) continue
    const row = grid[entry.row]
    for (const [weekday, column] of header.columns) {
      const cell = row[column]
      if (cell === null || cell === undefined || !cell.anchor) continue
      // A cell that spans several weekday columns is a 上午/下午 divider, not a
      // class: a class belongs to exactly one weekday.
      if (cell.colspan > 1) continue
      if (cell.node.tag === 'th') continue
      const text = cellText(cell.node)
      if (isBlankText(text)) continue

      let sections = baseSections
      if (cell.rowspan > 1) {
        // rowspan is how a 2-period class covers two 1-period rows.
        const merged = []
        for (let dr = 0; dr < cell.rowspan; dr += 1) {
          const hint = rowHints.get(entry.row + dr)
          if (hint !== undefined) merged.push(...hint)
        }
        if (merged.length > 0) sections = uniqueNumbers(merged, MAX_SECTIONS)
      }

      for (const block of splitCellBlocks(cell.node)) {
        const course = readCourseBlock(block, { ...context, weekday, sections })
        if (course === null) {
          pushSkipped(context.skipped, '没有课程名', textLines(text).join(' / ').slice(0, 80))
          continue
        }
        courses.push(course)
      }
    }
  }
  if (inferredRows && courses.some((course) => !Array.isArray(course.sections) || course.sections.length === 0)) {
    context.warnings.push('课程表没有节次列，按行序推断节次')
  }
  return courses
}

// ---------------------------------------------------------------------------
// list tables (一行一门课)
// ---------------------------------------------------------------------------

const LIST_COLUMN_RULES = [
  [/^(?:课程名称|课程名|科目名称|科目|课程|名称)$/, 'name'],
  [/^(?:任课教师|授课教师|上课教师|教师|老师)$/, 'teacher'],
  [/^(?:上课地点|上课教室|地点|教室|场地)$/, 'location'],
  [/^(?:上课星期|星期|周几|上课日)$/, 'weekday'],
  [/^(?:上课节次|节次|上课节|节)$/, 'sections'],
  [/^(?:上课周次|周次|起止周|周数)$/, 'weeks'],
  [/^(?:上课时间|时间)$/, 'time'],
  [/^(?:备注|说明)$/, 'notes'],
]

const NOT_A_COURSE_COLUMN = /序号|编号|代码|学分|学时|考核|性质|类型|人数|班级|学号|姓名/

function listFieldOf(text) {
  const value = normaliseText(text).replace(/[\s\u00a0]+/g, '')
  if (value === '') return ''
  for (const [pattern, field] of LIST_COLUMN_RULES) {
    if (pattern.test(value)) return field
  }
  if (NOT_A_COURSE_COLUMN.test(value)) return ''
  // Looser second pass for headers like "课程/考试方式" or "上课时间（节次）".
  for (const [pattern, field] of LIST_COLUMN_RULES) {
    if (pattern.test(value)) return field
  }
  return ''
}

function mapListHeader(row) {
  if (!Array.isArray(row)) return null
  const fields = {}
  for (let column = 0; column < row.length; column += 1) {
    const cell = row[column]
    if (cell === null || cell === undefined || !cell.anchor) continue
    const field = listFieldOf(cellText(cell.node))
    if (field === '' || fields[field] !== undefined) continue
    fields[field] = column
  }
  if (fields.name === undefined) return null
  const supporting = ['weekday', 'sections', 'weeks', 'time'].filter((field) => fields[field] !== undefined)
  if (supporting.length < 2) return null
  return { fields, score: Object.keys(fields).length }
}

function readListTable(table, context) {
  const grid = buildGrid(table)
  if (grid.length < 2) return null
  let header = null
  for (let rowIndex = 0; rowIndex < Math.min(3, grid.length); rowIndex += 1) {
    const mapped = mapListHeader(grid[rowIndex])
    if (mapped === null) continue
    if (header === null || mapped.score > header.score) header = { row: rowIndex, ...mapped }
  }
  if (header === null) return null

  const courses = []
  for (let rowIndex = header.row + 1; rowIndex < grid.length; rowIndex += 1) {
    const row = Array.isArray(grid[rowIndex]) ? grid[rowIndex] : []
    const cellAt = (field) => {
      const column = header.fields[field]
      if (column === undefined) return ''
      const cell = row[column]
      if (cell === null || cell === undefined || !cell.anchor) return ''
      return cellText(cell.node).trim()
    }
    const name = cleanCourseName(cellAt('name'))
    if (name === '') continue

    // Only the schedule-ish columns feed week/section parsing: a room code like
    // "A201" contains the digit 2 and must never become week 2.
    const weekText = [cellAt('weeks'), cellAt('time')].join(' ')
    const sectionText = [cellAt('sections'), cellAt('time')].join(' ')
    const weekdayText = [cellAt('weekday'), cellAt('time')].join(' ')
    const parsedWeeks = parseWeeksValue(weekText)
    const sections = parseSectionsValue(sectionText)
    const weekday = weekdayFromText(weekdayText)

    if (weekday === 0) {
      pushSkipped(context.skipped, '没有星期', `${name} ${weekdayText}`.trim().slice(0, 80))
      context.warnings.push(`课程「${name}」所在行没有星期，已跳过`)
      continue
    }

    const notes = []
    const noteCell = cellAt('notes')
    if (noteCell !== '') notes.push(noteCell)
    courses.push({
      name,
      teacher: cellAt('teacher').slice(0, 40),
      location: cellAt('location').slice(0, 60),
      weekday,
      sections,
      weeks: parsedWeeks.weeks,
      parity: parsedWeeks.parity,
      notes: notes.join(' / '),
    })
  }
  return courses
}

// ---------------------------------------------------------------------------
// plain text
// ---------------------------------------------------------------------------

function splitRowCells(line) {
  const value = String(line ?? '')
  let parts
  if (value.includes('|') || value.includes('｜')) parts = value.split(/[|｜]/)
  else if (value.includes('\t')) parts = value.split(/\t+/)
  else parts = value.split(/\s{2,}/)
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

/** Tab / double-space grid keeps empty cells, because alignment carries meaning. */
function splitGridRow(line) {
  const value = String(line ?? '')
  // Split tabs one by one: a run of tabs is empty columns, and losing them
  // shifts every course one weekday to the left.
  const parts = value.includes('\t') ? value.split('\t') : value.split(/\s{2,}/)
  return parts.map((part) => part.trim())
}

function splitCellTokens(text) {
  return String(text ?? '').split(/[|｜\t]+|\s+/).map((part) => part.trim()).filter((part) => part !== '')
}

/** Build one course from a row of unrelated cells ("课程 | 周一 1-2节 | 1-16周 | 教室 | 教师"). */
function courseFromCells(cells, context) {
  let name = ''
  let teacher = ''
  let location = ''
  let weekday = 0
  let sections = []
  let weeks = []
  let parity = 'all'
  const notes = []
  for (const raw of Array.isArray(cells) ? cells : []) {
    const cell = String(raw ?? '').trim()
    if (cell === '') continue
    const schedule = scheduleFromLine(cell)
    if (schedule.used) {
      weeks = unionNumbers(weeks, schedule.weeks)
      parity = mergeParity(parity, schedule.parity)
      sections = uniqueNumbers([...sections, ...schedule.sections], MAX_SECTIONS)
      if (schedule.weekday > 0) weekday = schedule.weekday
      continue
    }
    if (name === '') {
      name = cleanCourseName(cell)
      continue
    }
    if (isLocationText(cell) && location === '') {
      location = cell
      continue
    }
    if (isTeacherText(cell) && teacher === '') {
      teacher = cell
      continue
    }
    notes.push(cell)
  }
  if (name === '') return null
  const contextSections = Array.isArray(context.sections) ? uniqueNumbers(context.sections, MAX_SECTIONS) : []
  return {
    name,
    teacher: teacher.slice(0, 40),
    location: location.slice(0, 60),
    weekday: weekday > 0 ? weekday : (Number(context.weekday) || 0),
    sections: sections.length > 0 ? sections : contextSections,
    weeks,
    parity,
    notes: notes.join(' / ').slice(0, 200),
  }
}

/** One course per line: "示例课程二 | 周一 1-2节 | 1-16周 | A201 | 张三". */
function readPipeRows(lines, settings) {
  const courses = []
  for (const line of lines) {
    const cells = splitRowCells(line)
    if (cells.length < 3) continue
    // A header row names its columns; it is not a course.
    if (/^(?:序号|节次|星期|周次|地点|教师|课程|课程名称|上课时间|时间)$/.test(cells[0])) continue
    if (cells.filter((cell) => scheduleFromLine(cell).used).length === 0) continue
    // A course has to land on a weekday; requiring one keeps the rows of a
    // Tab grid (which name their weekday in the header, not the row) from
    // being read as weekday-less courses.
    if (!cells.some((cell) => weekdayFromText(cell) > 0)) continue
    const course = courseFromCells(cells, { periods: settings.periods })
    if (course !== null) courses.push(course)
  }
  return courses
}

/** A text grid: a weekday header line, then one row per section. */
function readTextGrid(lines, settings) {
  const periods = normalisePeriods(settings.periods, [], 0)
  for (let headerIndex = 0; headerIndex < lines.length - 1; headerIndex += 1) {
    const headerCells = splitGridRow(lines[headerIndex])
    const weekdayColumns = new Map()
    headerCells.forEach((cell, column) => {
      const weekday = weekdayFromHeading(cell, true)
      if (weekday > 0 && !weekdayColumns.has(weekday)) weekdayColumns.set(weekday, column)
    })
    if (weekdayColumns.size < 3) continue
    const courses = []
    for (let rowIndex = headerIndex + 1; rowIndex < lines.length; rowIndex += 1) {
      const cells = splitGridRow(lines[rowIndex])
      if (cells.length < 2) continue
      const sections = sectionsFromRowLabel(cells[0], periods)
      for (const [weekday, column] of weekdayColumns) {
        const cell = cells[column] ?? ''
        if (cell === '') continue
        const course = courseFromCells(splitCellTokens(cell), { periods, sections })
        if (course === null) continue
        if (course.weekday === 0) course.weekday = weekday
        if (course.sections.length === 0) course.sections = sections
        courses.push(course)
      }
    }
    if (courses.length > 0) return courses
  }
  return []
}

// ---------------------------------------------------------------------------
// ICS
// ---------------------------------------------------------------------------

const ICS_WEEKDAYS = { SU: 7, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }

function unescapeIcs(text) {
  return String(text ?? '')
    .replace(/\\[nN]/g, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
}

function parseIcsDateTime(rawValue, params = {}) {
  const raw = String(rawValue ?? '').trim()
  if (raw === '') return null
  const dateOnly = String(params.VALUE ?? '').toUpperCase() === 'DATE' || /^\d{8}$/.test(raw)
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/.exec(raw)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return null
  const hasTime = match[4] !== undefined && !dateOnly
  const hours = hasTime ? Number(match[4]) : 0
  const minutes = hasTime ? Number(match[5]) : 0
  const seconds = hasTime ? Number(match[6] ?? 0) : 0
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  let date
  if (match[7] === 'Z') {
    // A "Z" timestamp is UTC; the timetable is local. Converting with the local
    // getters can move it to the next day (e.g. 23:59Z is 07:59 next day here),
    // so the calendar validity check has to run on the converted date.
    const utc = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds))
    if (Number.isNaN(utc.getTime())) return null
    date = new Date(utc.getFullYear(), utc.getMonth(), utc.getDate(), utc.getHours(), utc.getMinutes(), 0, 0)
  } else {
    date = new Date(year, month - 1, day, hours, minutes, 0, 0)
    if (date.getMonth() !== month - 1 || date.getDate() !== day) return null
  }
  if (Number.isNaN(date.getTime())) return null
  return { date, dateIso: isoDate(date), timeIso: hasTime ? `${pad2(hours)}:${pad2(minutes)}` : '', dateOnly: !hasTime }
}

function parseRRule(value) {
  const rule = { freq: '', byday: [], count: 0, until: null }
  for (const part of String(value ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim().toUpperCase()
    const raw = part.slice(eq + 1).trim()
    if (key === 'FREQ') rule.freq = raw.toUpperCase()
    else if (key === 'BYDAY') {
      for (const token of raw.split(',')) {
        const weekday = ICS_WEEKDAYS[token.trim().slice(-2).toUpperCase()]
        if (weekday !== undefined) rule.byday.push(weekday)
      }
    } else if (key === 'COUNT') rule.count = Math.max(0, Math.round(Number(raw) || 0))
    else if (key === 'UNTIL') rule.until = parseIcsDateTime(raw, {})
  }
  return rule
}

/** Unfold continuation lines and collect VEVENT blocks (design 2.5). */
function parseIcsCalendar(text) {
  const unfolded = normaliseText(text).replace(/\n[ \t]+/g, '')
  const lines = unfolded.split('\n')
  const events = []
  let calendarName = ''
  let current = null
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^BEGIN:VEVENT$/i.test(trimmed)) {
      current = []
      continue
    }
    if (/^END:VEVENT$/i.test(trimmed)) {
      if (current !== null) events.push(current)
      current = null
      continue
    }
    if (current !== null) {
      current.push(trimmed)
      continue
    }
    if (/^X-WR-CALNAME:/i.test(trimmed)) calendarName = unescapeIcs(trimmed.slice(trimmed.indexOf(':') + 1)).trim()
  }
  return { events: events.map(parseIcsEventLines).filter((event) => event !== null), calendarName }
}

function parseIcsEventLines(lines) {
  const event = {
    dtstart: null,
    dtend: null,
    summary: '',
    location: '',
    description: '',
    rrule: null,
    exdates: [],
  }
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const left = line.slice(0, colon)
    const rawValue = line.slice(colon + 1)
    const segments = left.split(';')
    const name = segments[0].trim().toUpperCase()
    const params = {}
    for (const segment of segments.slice(1)) {
      const eq = segment.indexOf('=')
      if (eq <= 0) continue
      params[segment.slice(0, eq).trim().toUpperCase()] = segment.slice(eq + 1).trim()
    }
    if (name === 'DTSTART') event.dtstart = parseIcsDateTime(rawValue, params)
    else if (name === 'DTEND') event.dtend = parseIcsDateTime(rawValue, params)
    else if (name === 'SUMMARY') event.summary = unescapeIcs(rawValue).trim()
    else if (name === 'LOCATION') event.location = unescapeIcs(rawValue).trim()
    else if (name === 'DESCRIPTION') event.description = unescapeIcs(rawValue).trim()
    else if (name === 'RRULE') event.rrule = parseRRule(rawValue)
    else if (name === 'EXDATE') {
      for (const part of rawValue.split(',')) {
        const parsed = parseIcsDateTime(part.trim(), params)
        if (parsed !== null) event.exdates.push(parsed)
      }
    }
  }
  return event.dtstart === null ? null : event
}

/**
 * Occurrence dates of one VEVENT.
 *
 * Only WEEKLY + BYDAY is expanded (that is what a class is); anything else is
 * treated as a single dated event rather than inventing a recurrence rule.
 */
function icsOccurrences(event, warnings) {
  const start = event.dtstart
  const rule = event.rrule
  if (rule === null || rule.freq === '') return [{ date: start.date, dateIso: start.dateIso }]
  if (rule.freq !== 'WEEKLY') {
    pushWarning(warnings, `不定期重复的日程「${event.summary}」只导入第一次`)
    return [{ date: start.date, dateIso: start.dateIso }]
  }
  const weekdays = rule.byday.length > 0 ? rule.byday : [weekdayOfDate(start.date)]
  const weekStart = mondayOf(start.date)
  if (weekStart === null) return []
  // Compare whole days: DTSTART carries a clock, the generated occurrence date is
  // midnight, and comparing the two timestamps drops the *first* class of every
  // weekly series (which is exactly the one the term's week 1 is derived from).
  const startDay = midnight(start.date)
  const untilIso = rule.until !== null ? rule.until.dateIso : ''
  const occurrences = []
  let emitted = 0
  for (let week = 0; week < MAX_WEEKS; week += 1) {
    for (const weekday of weekdays) {
      const date = addDays(weekStart, week * 7 + (weekday - 1))
      if (date === null) continue
      if (date.getTime() < startDay.getTime()) continue
      const dateIso = isoDate(date)
      if (untilIso !== '' && dateIso > untilIso) return occurrences
      if (rule.count > 0 && emitted >= rule.count) return occurrences
      occurrences.push({ date, dateIso })
      emitted += 1
    }
  }
  return occurrences
}

function teacherFromDescription(description) {
  const match = /(?:教师|老师|任课教师|授课教师)\s*[:：]\s*([^\s;；,，\n]{2,20})/.exec(normaliseText(description))
  return match === null ? '' : match[1]
}

function sectionsForIcsTimes(start, end, periods) {
  if (start === null || start.timeIso === '' || start.dateOnly) return { sections: [], note: '' }
  const startMinutes = minutesOf(start.timeIso)
  let endMinutes = end !== null && end.timeIso !== '' ? minutesOf(end.timeIso) : -1
  const endLabel = endMinutes > startMinutes ? (end !== null ? end.timeIso : '') : ''
  if (!(endMinutes > startMinutes)) endMinutes = startMinutes + 45
  const matched = periodsForTimeRange(startMinutes, endMinutes, periods)
  if (matched.length > 0) return { sections: matched, note: '' }
  // Nothing lines up with the bell schedule: keep one honest period and say why.
  const nearest = nearestPeriod(startMinutes, periods)
  const original = endLabel === '' ? start.timeIso : `${start.timeIso}-${endLabel}`
  return { sections: nearest > 0 ? [nearest] : [], note: `原时间 ${original}` }
}

function icsWeekNumber(date, weekOneMonday) {
  const monday = parseIsoDay(weekOneMonday)
  if (monday === null || !(date instanceof Date)) return 0
  const days = Math.round((midnight(date).getTime() - monday.getTime()) / 86_400_000)
  return Math.floor(days / 7) + 1
}

// ---------------------------------------------------------------------------
// small shared helpers
// ---------------------------------------------------------------------------

function pushWarning(warnings, message) {
  if (!Array.isArray(warnings) || warnings.length >= MAX_WARNINGS) return
  const value = textValue(message, 200)
  if (value === '' || warnings.includes(value)) return
  warnings.push(value)
}

function pushSkipped(skipped, reason, sample) {
  if (!Array.isArray(skipped) || skipped.length >= MAX_SKIPPED) return
  const entry = { reason: textValue(reason, 40), sample: textValue(sample, 80) }
  if (skipped.some((item) => item.reason === entry.reason && item.sample === entry.sample)) return
  skipped.push(entry)
}

function dedupeStrings(values, limit) {
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const text = textValue(value, 200)
    if (text === '' || out.includes(text)) continue
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

function normaliseOptions(options) {
  const source = options !== null && typeof options === 'object' ? options : {}
  const totalWeeks = Number(source.totalWeeks)
  return {
    now: source.now instanceof Date && !Number.isNaN(source.now.getTime()) ? source.now : new Date(),
    weekOneMonday: typeof source.weekOneMonday === 'string' && isoDayIsValid(source.weekOneMonday) ? source.weekOneMonday : '',
    totalWeeks: Number.isFinite(totalWeeks) && totalWeeks > 0 ? Math.min(MAX_TERM_WEEKS, Math.max(1, Math.round(totalWeeks))) : 0,
    periods: Array.isArray(source.periods) ? source.periods : [],
    kind: typeof source.kind === 'string' ? source.kind : '',
    sourceLabel: typeof source.sourceLabel === 'string' ? source.sourceLabel : '',
    sourceUrl: typeof source.sourceUrl === 'string' ? source.sourceUrl : '',
    termName: typeof source.term?.name === 'string' ? source.term.name : (typeof source.termName === 'string' ? source.termName : ''),
  }
}

function normaliseWeekday(value) {
  const number = Math.round(Number(value))
  if (Number.isFinite(number) && number >= 1 && number <= 7) return number
  if (typeof value === 'string') return weekdayFromText(value)
  return 0
}

function normaliseTermName(text) {
  const source = normaliseText(text)
  const full = /(20\d{2})\s*[-–]\s*(20\d{2})\s*学年\s*第?\s*([一二三四1-4])\s*学期/.exec(source)
  if (full !== null) {
    const ordinal = chineseNumber(full[3])
    const label = ordinal >= 1 && ordinal <= 4 ? ['第一', '第二', '第三', '第四'][ordinal - 1] : '第一'
    return `${full[1]}-${full[2]} 学年${label}学期`
  }
  const season = /(20\d{2})\s*年\s*(秋|春)季?学期?/.exec(source)
  if (season !== null) return `${season[1]} 年${season[2]}季学期`
  return ''
}

function totalWeeksFromText(text) {
  const source = normaliseText(text)
  const explicit = /共\s*(\d{1,2})\s*周/.exec(source)
  if (explicit !== null) {
    const value = Number(explicit[1])
    if (value >= 1 && value <= MAX_TERM_WEEKS) return value
  }
  const range = /(?:第\s*)?1\s*[-~]\s*(\d{1,2})\s*周/.exec(source)
  if (range !== null) {
    const value = Number(range[1])
    if (value >= 1 && value <= MAX_TERM_WEEKS) return value
  }
  return 0
}

/** FNV-1a over the fields that identify a course, as `crs_<base36>`. */
function courseIdValue(course) {
  const value = course !== null && typeof course === 'object' ? course : {}
  const sections = Array.isArray(value.sections) ? value.sections.join('-') : ''
  const weeks = Array.isArray(value.weeks) ? value.weeks.join(',') : ''
  const seed = [
    normaliseText(value.name ?? '').trim(),
    normaliseText(value.teacher ?? '').trim(),
    String(Math.round(Number(value.weekday)) || 0),
    sections,
    weeks,
  ].join('|')
  let hash = 2166136261
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `crs_${(hash >>> 0).toString(36)}`
}

function colorForName(name) {
  const seed = normaliseText(name).trim()
  let hash = 0
  for (let index = 0; index < seed.length; index += 1) hash = (hash * 31 + seed.charCodeAt(index)) % 1_000_003
  return COURSE_PALETTE[hash % COURSE_PALETTE.length]
}

function normaliseColor(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return /^#[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : ''
}

// ---------------------------------------------------------------------------
// plan assembly
// ---------------------------------------------------------------------------

function normaliseSource(inputSource, layout, settings) {
  const source = inputSource !== null && typeof inputSource === 'object' ? inputSource : {}
  let kind = textValue(source.kind, 20)
  if (kind === '') kind = settings.kind !== '' ? settings.kind : layout === 'ics' ? 'ics' : layout === 'text' ? 'paste' : 'html'
  const label = textValue(source.label, 60) || settings.sourceLabel || SOURCE_LABELS[kind] || ''
  const url = textValue(source.url, 400) || settings.sourceUrl
  return { kind, label, url }
}

/** One course into the contract shape; null when it cannot be placed. */
function normaliseCourse(entry, settings, warnings, skipped) {
  if (entry === null || typeof entry !== 'object') return null
  const name = cleanCourseName(entry.name)
  if (name === '') {
    pushSkipped(skipped, '没有课程名', safeSample(entry))
    return null
  }
  const weekday = normaliseWeekday(entry.weekday)
  if (weekday === 0) {
    pushSkipped(skipped, '没有星期', name)
    pushWarning(warnings, `课程「${name}」没有星期，已跳过`)
    return null
  }
  let sections = []
  if (Array.isArray(entry.sections)) sections = uniqueNumbers(entry.sections, MAX_SECTIONS)
  else if (typeof entry.sections === 'string') sections = parseSectionsValue(entry.sections)
  let weeks = []
  if (Array.isArray(entry.weeks)) weeks = uniqueNumbers(entry.weeks, MAX_TERM_WEEKS)
  else if (typeof entry.weeks === 'string') weeks = parseWeeksValue(entry.weeks).weeks
  if (Array.isArray(entry.weeks) && weeks.length < uniqueNumbers(entry.weeks, MAX_WEEKS).length) {
    pushWarning(warnings, `课程「${name}」有超过 ${MAX_TERM_WEEKS} 的周次，已截断`)
  }
  const rawParity = entry.parity
  const parity = rawParity === 'odd' || rawParity === 'even' ? rawParity : 'all'
  return {
    id: '',
    name,
    teacher: textValue(entry.teacher, 40),
    location: textValue(entry.location, 60),
    weekday,
    sections,
    weeks,
    parity,
    color: normaliseColor(entry.color) || colorForName(name),
    notes: textValue(entry.notes, 200),
  }
}

function safeSample(value) {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text === undefined ? '' : text.slice(0, 80)
  } catch {
    return ''
  }
}

function buildTerm(inputTerm, courses, settings, warnings) {
  const term = inputTerm !== null && typeof inputTerm === 'object' ? inputTerm : {}
  let weekOneMonday = ''
  let weekOneMondaySource = 'none'
  if (settings.weekOneMonday !== '') {
    weekOneMonday = settings.weekOneMonday
    weekOneMondaySource = 'options'
  } else if (typeof term.weekOneMonday === 'string' && isoDayIsValid(term.weekOneMonday)) {
    weekOneMonday = term.weekOneMonday
    const declared = textValue(term.weekOneMondaySource, 20)
    weekOneMondaySource = WEEK_ONE_SOURCES.has(declared) && declared !== 'none' ? declared : 'page'
  }

  let maxWeek = 0
  for (const course of courses) {
    const last = course.weeks[course.weeks.length - 1]
    if (Number.isFinite(last)) maxWeek = Math.max(maxWeek, last)
  }

  const declaredTotal = Math.round(Number(term.totalWeeks))
  let totalWeeks = settings.totalWeeks > 0 ? settings.totalWeeks : (Number.isFinite(declaredTotal) && declaredTotal > 0 ? declaredTotal : 0)
  if (totalWeeks === 0) totalWeeks = Math.max(MIN_TERM_WEEKS, maxWeek)
  if (totalWeeks < maxWeek) {
    pushWarning(warnings, `总周数 ${totalWeeks} 小于课程里的最大周次 ${maxWeek}，已按 ${maxWeek} 周计算`)
    totalWeeks = maxWeek
  }
  totalWeeks = Math.min(MAX_TERM_WEEKS, Math.max(1, totalWeeks))
  const name = textValue(term.name, 60) || settings.termName
  return { name, weekOneMonday, weekOneMondaySource, totalWeeks }
}

function dedupeCourses(courses) {
  const out = []
  const byKey = new Map()
  for (const course of courses) {
    const key = [course.name, course.weekday, course.sections.join('-'), course.weeks.join(','), course.parity].join('|')
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, course)
      out.push(course)
      continue
    }
    if (existing.teacher === '') existing.teacher = course.teacher
    if (existing.location === '') existing.location = course.location
    if (course.notes !== '' && !existing.notes.includes(course.notes)) {
      existing.notes = existing.notes === '' ? course.notes : `${existing.notes} / ${course.notes}`.slice(0, 200)
    }
  }
  return out
}

/**
 * Put the split leftovers of one class back together.
 *
 * 正方 lists the same class once per time slot (week 6 in one room, weeks
 * 8/10/12 in another) and once more per teacher when a course swaps lecturer
 * mid-term. Left alone, one class becomes three rows in the confirmation card
 * ("示例课程" ×3) although the grid would still draw one block per week.
 *
 * Runs merge only when the **location** matches: a class that really moves rooms
 * must stay two records, or the weeks in the second room would claim the first
 * room. Weeks are unioned and the teachers joined, which is exactly what "the
 * same class, at these weeks, with these teachers" means.
 */
function mergeCourseRuns(courses) {
  const out = []
  const byKey = new Map()
  for (const course of courses) {
    const location = normaliseText(course.location).replace(/\s+/g, '').toLowerCase()
    const key = [course.name, course.weekday, course.sections.join('-'), location].join('|')
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, course)
      out.push(course)
      continue
    }
    existing.weeks = unionNumbers(existing.weeks, course.weeks, MAX_WEEKS)
    existing.parity = mergeParity(existing.parity, course.parity)
    for (const part of normaliseText(course.teacher).split(/[\s、,，/]+/)) {
      const name = part.trim()
      if (name !== '' && !existing.teacher.includes(name)) {
        existing.teacher = existing.teacher === '' ? name : `${existing.teacher}、${name}`.slice(0, 40)
      }
    }
    if (existing.notes === '') existing.notes = course.notes
    if (course.location !== '' && existing.location === '') existing.location = course.location
  }
  return out
}

function sortCourses(courses) {
  return [...courses].sort((left, right) => {
    if (left.weekday !== right.weekday) return left.weekday - right.weekday
    const leftSection = left.sections.length > 0 ? left.sections[0] : 99
    const rightSection = right.sections.length > 0 ? right.sections[0] : 99
    if (leftSection !== rightSection) return leftSection - rightSection
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })
}

function safePeriods(inputPeriods, settings, maxSection) {
  try {
    return normalisePeriods(inputPeriods, settings.periods, maxSection)
  } catch {
    return defaultPeriodValues()
  }
}

function fallbackPlan(settings, message) {
  return {
    ok: false,
    layout: '',
    source: normaliseSource(null, '', settings),
    term: {
      name: settings.termName,
      weekOneMonday: settings.weekOneMonday,
      weekOneMondaySource: settings.weekOneMonday !== '' ? 'options' : 'none',
      totalWeeks: settings.totalWeeks > 0 ? settings.totalWeeks : MIN_TERM_WEEKS,
    },
    periods: safePeriods(settings.periods, settings, 0),
    courses: [],
    warnings: [textValue(message, 200) || '解析时出现内部错误'],
    skipped: [],
    stats: { courseCount: 0, sessionCount: 0, weekdayCount: 0, tableCount: 0 },
    evidence: { layout: '', tableId: '', htmlLength: 0, usedAi: false },
  }
}

// ---------------------------------------------------------------------------
// the public reader: HTML
// ---------------------------------------------------------------------------

function htmlTermContext(pageText, settings, warnings) {
  const weekOneMondayFromPage = guessWeekOneMondayValue(pageText, settings.now)
  let weekOneMonday = ''
  let weekOneMondaySource = 'none'
  if (settings.weekOneMonday !== '') {
    weekOneMonday = settings.weekOneMonday
    weekOneMondaySource = 'options'
  } else if (weekOneMondayFromPage !== '') {
    weekOneMonday = weekOneMondayFromPage
    weekOneMondaySource = 'page'
  }
  const totalWeeks = settings.totalWeeks > 0 ? settings.totalWeeks : totalWeeksFromText(pageText)
  if (weekOneMonday === '') {
    pushWarning(warnings, '页面里没有能确定第一周周一的日期，导入时需要你确认')
  }
  return {
    name: normaliseTermName(pageText) || settings.termName,
    weekOneMonday,
    weekOneMondaySource,
    totalWeeks,
  }
}

function readOptionsForHtml(settings, warnings, skipped, tableCount) {
  return {
    periods: safePeriods(settings.periods, settings, 0),
    warnings,
    skipped,
    tableCount,
    totalWeeks: settings.totalWeeks > 0 ? settings.totalWeeks : 0,
    now: settings.now,
  }
}

/**
 * Read a timetable out of HTML.
 *
 * Table recognition is ordered (design 2.2): a weekday grid is trusted first, a
 * course list second. When neither matches, the answer is `ok: false` plus what
 * was actually seen — the host decides whether to hand the page to a model.
 */
function parseTimetableHtmlValue(html, options = {}) {
  const settings = normaliseOptions(options)
  const warnings = []
  const skipped = []
  try {
    if (typeof html !== 'string' || html.trim() === '') {
      return normalisePlan({ ok: false, layout: '', warnings: ['没有可解析的 HTML 内容'] }, options)
    }
    let source = html
    if (source.length > MAX_HTML_CHARS) {
      source = source.slice(0, MAX_HTML_CHARS)
      pushWarning(warnings, 'HTML 超过 4MB，已截断后再解析')
    }
    const tree = parseHtmlTree(source)
    const pageText = textLines(textOf(tree)).join('\n')
    const tables = collectTables(tree)
    const context = readOptionsForHtml(settings, warnings, skipped, tables.length)
    const term = htmlTermContext(pageText, settings, warnings)

    let gridCourses = []
    let listCourses = []
    let tableId = ''
    for (let index = 0; index < tables.length; index += 1) {
      const table = tables[index]
      let courses = null
      try {
        courses = readGridTable(table, context)
      } catch {
        courses = null
      }
      if (courses !== null && courses.length > gridCourses.length) {
        gridCourses = courses
        tableId = textValue(table.attrs?.id, 40) || textValue(table.attrs?.class, 40) || `table-${index + 1}`
      }
    }
    // Only fall back to the list reader when no grid table produced courses: a
    // grid is the more specific shape and reading both would double the classes.
    if (gridCourses.length === 0) {
      for (let index = 0; index < tables.length; index += 1) {
        const table = tables[index]
        let courses = null
        try {
          courses = readListTable(table, context)
        } catch {
          courses = null
        }
        if (courses !== null && courses.length > listCourses.length) {
          listCourses = courses
          tableId = textValue(table.attrs?.id, 40) || textValue(table.attrs?.class, 40) || `table-${index + 1}`
        }
      }
    }

    const layout = gridCourses.length > 0 ? 'grid' : listCourses.length > 0 ? 'list' : ''
    const courses = gridCourses.length > 0 ? gridCourses : listCourses
    if (layout === '') {
      // Say what *was* seen: "0 classes" is not the same as "unrecognised page".
      pushWarning(warnings, tables.length === 0
        ? '页面里没有表格，认不出课表结构'
        : `页面里有 ${tables.length} 个表格，但表头既不是星期几，也不是课程列表`)
      return normalisePlan({
        ok: false,
        layout: '',
        term,
        warnings,
        skipped,
        evidence: { layout: '', tableCount: tables.length, htmlLength: source.length, tableId: '', usedAi: false },
      }, options)
    }

    return normalisePlan({
      ok: true,
      layout,
      source: { kind: 'html', label: SOURCE_LABELS.html, url: settings.sourceUrl },
      term,
      periods: context.periods,
      courses,
      warnings,
      skipped,
      evidence: { layout, tableId, tableCount: tables.length, htmlLength: source.length, usedAi: false },
    }, options)
  } catch (error) {
    return normalisePlan({ ok: false, layout: '', warnings: [`读取 HTML 时出错：${textValue(String(error?.message ?? error), 120)}`] }, options)
  }
}

// ---------------------------------------------------------------------------
// the public reader: text
// ---------------------------------------------------------------------------

function parseTimetableTextValue(text, options = {}) {
  const settings = normaliseOptions(options)
  const warnings = []
  try {
    if (typeof text !== 'string' || text.trim() === '') {
      return normalisePlan({ ok: false, layout: '', warnings: ['没有可解析的文字'] }, options)
    }
    let source = text
    if (source.length > MAX_HTML_CHARS) {
      source = source.slice(0, MAX_HTML_CHARS)
      pushWarning(warnings, '文字超过 4MB，已截断后再解析')
    }
    // A pasted browser selection carries the real table markup — that path is
    // strictly better than reading its flattened text.
    if (/<(?:table|tbody|thead|tr|td|th)\b/i.test(source) || /kbcontent/i.test(source)) {
      return parseTimetableHtmlValue(source, options)
    }
    // Spacing is data here: Tab- and two-space-separated tables must keep their
    // separators, so the text readers get raw lines rather than collapsed ones.
    const lines = rawLines(source)
    const term = {
      name: normaliseTermName(source) || settings.termName,
      weekOneMonday: settings.weekOneMonday !== '' ? settings.weekOneMonday : guessWeekOneMondayValue(source, settings.now),
      weekOneMondaySource: settings.weekOneMonday !== '' ? 'options' : guessWeekOneMondayValue(source, settings.now) !== '' ? 'page' : 'none',
      totalWeeks: settings.totalWeeks > 0 ? settings.totalWeeks : totalWeeksFromText(source),
    }
    const periods = safePeriods(settings.periods, settings, 0)

    const courses = readPipeRows(lines, { periods })
    const layoutCourses = courses.length > 0 ? courses : readTextGrid(lines, { periods })
    if (layoutCourses.length === 0) {
      pushWarning(warnings, '没有认出课表结构：每行写成「课程 | 周一 1-2节 | 1-16周 | 教室 | 教师」，或者直接粘贴网页源码')
      if (!/星期|周[一二三四五六日天]/.test(source)) pushWarning(warnings, '这段文字里连「星期一」都没有出现，可能不是课表')
      return normalisePlan({ ok: false, layout: '', term, warnings, evidence: { layout: '', tableCount: 0, htmlLength: source.length, usedAi: false } }, options)
    }
    return normalisePlan({
      ok: true,
      layout: 'text',
      source: { kind: 'paste', label: SOURCE_LABELS.paste, url: settings.sourceUrl },
      term,
      periods,
      courses: layoutCourses,
      warnings,
      evidence: { layout: 'text', tableId: '', tableCount: 0, htmlLength: source.length, usedAi: false },
    }, options)
  } catch (error) {
    return normalisePlan({ ok: false, layout: '', warnings: [`读取文字时出错：${textValue(String(error?.message ?? error), 120)}`] }, options)
  }
}

// ---------------------------------------------------------------------------
// the public reader: ICS
// ---------------------------------------------------------------------------

function parseTimetableIcsValue(text, options = {}) {
  const settings = normaliseOptions(options)
  const warnings = []
  const skipped = []
  try {
    if (typeof text !== 'string' || text.trim() === '') {
      return normalisePlan({ ok: false, layout: '', warnings: ['没有 ICS 内容'] }, options)
    }
    let source = text
    if (source.length > MAX_HTML_CHARS) {
      source = source.slice(0, MAX_HTML_CHARS)
      pushWarning(warnings, 'ICS 超过 4MB，已截断后再解析')
    }
    const calendar = parseIcsCalendar(source)
    if (calendar.events.length === 0) {
      return normalisePlan({ ok: false, layout: '', warnings: ['ICS 里没有 VEVENT，可能只导出了日程容器'] }, options)
    }
    const periods = safePeriods(settings.periods, settings, 0)

    // Week one Monday: the caller's word wins; otherwise the first class's week
    // is week 1 (design 2.5). The ICS file itself never says "第 1 周".
    let weekOneMonday = settings.weekOneMonday
    let weekOneMondaySource = weekOneMonday !== '' ? 'options' : ''
    if (weekOneMonday === '') {
      let earliest = null
      for (const event of calendar.events) {
        const date = event.dtstart.date
        if (earliest === null || date.getTime() < earliest.getTime()) earliest = date
      }
      const monday = earliest === null ? null : mondayOf(earliest)
      if (monday !== null) {
        weekOneMonday = isoDate(monday)
        weekOneMondaySource = 'ics'
      }
    }

    const byKey = new Map()
    for (const event of calendar.events) {
      const name = cleanCourseName(event.summary)
      if (name === '') {
        pushSkipped(skipped, '没有课程名', event.summary)
        continue
      }
      const timeline = sectionsForIcsTimes(event.dtstart, event.dtend, periods)
      let notes = ''
      if (event.dtstart.dateOnly) {
        notes = '全天（ICS 只给了日期，没有节次）'
      } else if (timeline.note !== '') {
        notes = timeline.note
      }
      if (event.description !== '') {
        const description = textValue(event.description.replace(/\n+/g, ' '), 120)
        notes = notes === '' ? description : `${notes} · ${description}`
      }
      const teacher = teacherFromDescription(event.description)
      const location = textValue(event.location, 60)
      const excluded = new Set(event.exdates.map((entry) => entry.dateIso))
      const occurrences = icsOccurrences(event, warnings)

      const byWeekday = new Map()
      for (const occurrence of occurrences) {
        // EXDATE removes exactly that occurrence, so its week never appears.
        if (excluded.has(occurrence.dateIso)) continue
        const weekday = weekdayOfDate(occurrence.date)
        const week = weekOneMonday === '' ? 0 : icsWeekNumber(occurrence.date, weekOneMonday)
        if (weekOneMonday !== '' && (week < 1 || week > MAX_TERM_WEEKS)) continue
        if (!byWeekday.has(weekday)) byWeekday.set(weekday, new Set())
        if (week >= 1) byWeekday.get(weekday).add(week)
      }

      for (const [weekday, weekSet] of byWeekday) {
        const weeks = [...weekSet].sort((left, right) => left - right)
        if (weeks.length === 0) continue
        // Same class, several VEVENTs (one per week for some exporters).
        const key = `${name}|${location}|${weekday}`
        const existing = byKey.get(key)
        if (existing === undefined) {
          byKey.set(key, {
            name,
            teacher,
            location,
            weekday,
            sections: timeline.sections,
            weeks,
            parity: 'all',
            notes,
          })
          continue
        }
        existing.weeks = unionNumbers(existing.weeks, weeks).filter((week) => week <= MAX_TERM_WEEKS)
        existing.sections = unionNumbers(existing.sections, timeline.sections).filter((section) => section <= MAX_SECTIONS)
        if (existing.teacher === '') existing.teacher = teacher
        if (existing.location === '') existing.location = location
        if (notes !== '' && !existing.notes.includes(notes)) existing.notes = existing.notes === '' ? notes : `${existing.notes} / ${notes}`
      }
    }

    const courses = [...byKey.values()]
    if (courses.length === 0) pushWarning(warnings, 'ICS 里的日程没有一条能落进课表（缺课程名或被 EXDATE 排除）')
    return normalisePlan({
      ok: courses.length > 0,
      layout: 'ics',
      source: { kind: 'ics', label: SOURCE_LABELS.ics, url: settings.sourceUrl },
      term: {
        name: calendar.calendarName || settings.termName,
        weekOneMonday,
        weekOneMondaySource: weekOneMondaySource,
        totalWeeks: settings.totalWeeks,
      },
      periods,
      courses,
      warnings,
      skipped,
      evidence: { layout: 'ics', tableId: '', tableCount: 0, htmlLength: source.length, usedAi: false },
    }, options)
  } catch (error) {
    return normalisePlan({ ok: false, layout: '', warnings: [`读取 ICS 时出错：${textValue(String(error?.message ?? error), 120)}`] }, options)
  }
}

// ---------------------------------------------------------------------------
// the public reader: JSON
// ---------------------------------------------------------------------------

const JSON_FIELD_RULES = {
  name: [/^(?:name|courseName|course|courseTitle|title|课程名称|课程名|课程)$/i],
  teacher: [/^(?:teacher|teacherName|instructor|教师|任课教师|老师)$/i],
  location: [/^(?:location|classroom|room|place|地点|教室|上课地点|场地)$/i],
  weekday: [/^(?:weekday|dayOfWeek|weekDay|day|星期|上课星期)$/i],
  sections: [/^(?:sections|periods|section|节次|上课节次|节)$/i],
  weeks: [/^(?:weeks|weekList|week|周次|上课周次)$/i],
  start: [/^(?:start|startTime|beginTime|开始时间)$/i],
  end: [/^(?:end|endTime|结束时间)$/i],
  time: [/^(?:time|timeRange|上课时间)$/i],
  notes: [/^(?:notes|note|remark|memo|备注)$/i],
}

function pickJsonField(record, field) {
  const patterns = JSON_FIELD_RULES[field] ?? []
  for (const [key, value] of Object.entries(record)) {
    for (const pattern of patterns) {
      if (pattern.test(key)) return value
    }
  }
  return undefined
}

function looksLikeCourseRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false
  const name = pickJsonField(record, 'name')
  if (typeof name !== 'string' || name.trim() === '') return false
  const scheduleKeys = ['weekday', 'sections', 'weeks', 'start', 'end', 'time']
  return scheduleKeys.some((field) => pickJsonField(record, field) !== undefined)
}

/** Walk a decoded payload for arrays of course-like objects. */
function collectCourseRecords(node, out, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > 8) return out
  if (Array.isArray(node)) {
    for (const entry of node) {
      if (looksLikeCourseRecord(entry)) out.push(entry)
      else collectCourseRecords(entry, out, depth + 1)
    }
    return out
  }
  if (looksLikeCourseRecord(node)) {
    out.push(node)
    return out
  }
  for (const value of Object.values(node)) collectCourseRecords(value, out, depth + 1)
  return out
}

function courseFromJsonRecord(record) {
  const name = cleanCourseName(typeof pickJsonField(record, 'name') === 'string' ? pickJsonField(record, 'name') : '')
  if (name === '') return null
  const weekdayRaw = pickJsonField(record, 'weekday')
  const sectionsRaw = pickJsonField(record, 'sections')
  const weeksRaw = pickJsonField(record, 'weeks')
  const timeRaw = pickJsonField(record, 'time')
  const startRaw = pickJsonField(record, 'start')
  const endRaw = pickJsonField(record, 'end')
  const timeText = [
    typeof timeRaw === 'string' ? timeRaw : '',
    typeof weekdayRaw === 'string' ? weekdayRaw : '',
  ].join(' ')
  let sections = []
  if (Array.isArray(sectionsRaw)) sections = uniqueNumbers(sectionsRaw, MAX_SECTIONS)
  else if (typeof sectionsRaw === 'string') sections = parseSectionsValue(sectionsRaw)
  let weeks = []
  if (Array.isArray(weeksRaw)) weeks = uniqueNumbers(weeksRaw, MAX_TERM_WEEKS)
  else if (typeof weeksRaw === 'string') {
    const parsed = parseWeeksValue(weeksRaw)
    weeks = parsed.weeks.filter((week) => week <= MAX_TERM_WEEKS)
  }
  return {
    name,
    teacher: textValue(typeof pickJsonField(record, 'teacher') === 'string' ? pickJsonField(record, 'teacher') : '', 40),
    location: textValue(typeof pickJsonField(record, 'location') === 'string' ? pickJsonField(record, 'location') : '', 60),
    weekday: normaliseWeekday(weekdayRaw) || weekdayFromText(timeText),
    sections,
    weeks,
    parity: 'all',
    notes: textValue(
      [typeof pickJsonField(record, 'notes') === 'string' ? pickJsonField(record, 'notes') : '',
        typeof startRaw === 'string' && typeof endRaw === 'string' ? `${startRaw}-${endRaw}` : ''].filter(Boolean).join(' '),
      200,
    ),
  }
}

function parseTimetableJsonValue(value, options = {}) {
  const settings = normaliseOptions(options)
  const warnings = []
  const skipped = []
  try {
    let decoded = value
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed === '') return normalisePlan({ ok: false, layout: '', warnings: ['没有 JSON 内容'] }, options)
      try {
        decoded = JSON.parse(trimmed)
      } catch {
        return normalisePlan({ ok: false, layout: '', warnings: ['不是合法的 JSON'] }, options)
      }
    }
    const records = collectCourseRecords(decoded, [])
    if (records.length === 0) {
      return normalisePlan({ ok: false, layout: '', warnings: ['JSON 里没有找到课程数组（需要有课程名和星期/节次字段）'] }, options)
    }
    const courses = []
    for (const record of records) {
      const course = courseFromJsonRecord(record)
      if (course === null) {
        pushSkipped(skipped, '没有课程名', safeSample(record))
        continue
      }
      courses.push(course)
    }
    return normalisePlan({
      ok: courses.length > 0,
      layout: 'list',
      source: { kind: settings.kind || 'paste', label: settings.sourceLabel || SOURCE_LABELS.paste, url: settings.sourceUrl },
      term: { name: settings.termName, weekOneMonday: settings.weekOneMonday, weekOneMondaySource: settings.weekOneMonday !== '' ? 'options' : 'none', totalWeeks: settings.totalWeeks },
      periods: safePeriods(settings.periods, settings, 0),
      courses,
      warnings,
      skipped,
      evidence: { layout: 'list', tableId: '', tableCount: 0, usedAi: false },
    }, options)
  } catch (error) {
    return normalisePlan({ ok: false, layout: '', warnings: [`读取 JSON 时出错：${textValue(String(error?.message ?? error), 120)}`] }, options)
  }
}

// ---------------------------------------------------------------------------
// normalisePlan — the one place every reader is funnelled through
// ---------------------------------------------------------------------------

/**
 * Validate, merge, sort and complete a plan.
 *
 * This is the only function the host should trust: whatever a reader produced
 * (or a future AI-produced plan), what comes out has the contract's fields, real
 * week numbers, a bell schedule with no gaps, sorted courses and honest stats.
 * It never throws — a broken input comes back as `ok: false` with a warning.
 */
function normalisePlanValue(raw, options = {}) {
  const settings = normaliseOptions(options)
  try {
    const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const warnings = []
    const skipped = []

    for (const warning of Array.isArray(input.warnings) ? input.warnings : []) pushWarning(warnings, warning)
    for (const entry of Array.isArray(input.skipped) ? input.skipped : []) {
      if (entry === null || typeof entry !== 'object') continue
      pushSkipped(skipped, entry.reason, entry.sample)
    }

    const layout = textValue(input.layout, 20)
    const lessons = []
    for (const entry of Array.isArray(input.courses) ? input.courses : []) {
      const course = normaliseCourse(entry, settings, warnings, skipped)
      if (course !== null) lessons.push(course)
    }

    const term = buildTerm(input.term, lessons, settings, warnings)

    // Weeks are validated against the term *after* the term is known, so an
    // empty week list becomes 1..totalWeeks instead of silently dropping a class.
    for (const course of lessons) {
      if (course.weeks.length === 0) {
        const fill = []
        for (let week = 1; week <= term.totalWeeks; week += 1) if (matchesParity(week, course.parity)) fill.push(week)
        course.weeks = fill
        if (fill.length > 0) {
          pushWarning(warnings, course.parity === 'all'
            ? `课程「${course.name}」没有周次信息，按 1-${term.totalWeeks} 周处理`
            : `课程「${course.name}」只有单双周标记，按${course.parity === 'odd' ? '单' : '双'}周 1-${term.totalWeeks} 周处理`)
        }
        continue
      }
      const filtered = course.weeks.filter((week) => matchesParity(week, course.parity))
      if (filtered.length > 0) {
        course.weeks = filtered
        continue
      }
      const fill = []
      for (let week = 1; week <= term.totalWeeks; week += 1) if (matchesParity(week, course.parity)) fill.push(week)
      course.weeks = fill
      pushWarning(warnings, `课程「${course.name}」的周次与单双周标记对不上，已按${course.parity === 'odd' ? '单' : '双'}周重算`)
    }

    const merged = dedupeCourses(mergeCourseRuns(lessons))
    const sorted = sortCourses(merged)
    for (const course of sorted) {
      course.id = courseIdValue(course)
      if (course.color === '') course.color = colorForName(course.name)
    }

    const maxSection = sorted.reduce((max, course) => {
      const last = course.sections[course.sections.length - 1]
      return Number.isFinite(last) ? Math.max(max, last) : max
    }, 0)
    const periods = safePeriods(input.periods, settings, maxSection)

    const evidenceIn = input.evidence !== null && typeof input.evidence === 'object' ? input.evidence : {}
    const declaredTableCount = Number(evidenceIn.tableCount ?? input.stats?.tableCount)
    const tableCount = Number.isFinite(declaredTableCount) && declaredTableCount >= 0 ? Math.round(declaredTableCount) : 0

    const ok = input.ok !== false && sorted.length > 0
    if (sorted.length === 0 && input.ok !== false) pushWarning(warnings, '没有读到可以入库的课程')

    const weekdayCount = new Set(sorted.map((course) => course.weekday)).size
    const sessionCount = sorted.reduce((sum, course) => sum + course.weeks.length, 0)

    return {
      ok,
      layout: LAYOUTS.has(layout) ? layout : '',
      source: normaliseSource(input.source, LAYOUTS.has(layout) ? layout : '', settings),
      term,
      periods,
      courses: sorted,
      warnings: dedupeStrings(warnings, MAX_WARNINGS),
      skipped: skipped.slice(0, MAX_SKIPPED),
      stats: {
        courseCount: sorted.length,
        sessionCount,
        weekdayCount,
        tableCount,
      },
      evidence: {
        layout: LAYOUTS.has(layout) ? layout : '',
        tableId: textValue(evidenceIn.tableId, 40),
        htmlLength: Number.isFinite(Number(evidenceIn.htmlLength)) ? Math.max(0, Math.round(Number(evidenceIn.htmlLength))) : 0,
        usedAi: evidenceIn.usedAi === true,
      },
    }
  } catch (error) {
    return fallbackPlan(settings, `解析结果整理时出错：${textValue(String(error?.message ?? error), 120)}`)
  }
}

// ---------------------------------------------------------------------------
// exports
// ---------------------------------------------------------------------------

/**
 * Read a timetable out of an HTML page (pasted source or a captured page).
 *
 * @param {string} html page source, up to 4 MB.
 * @param {object} [options] `{ now, weekOneMonday, totalWeeks, periods, sourceUrl }`.
 * @returns {object} a plan (design 2.1); `ok: false` with warnings when the page
 *   is not a timetable, never an exception.
 */
export function parseTimetableHtml(html, options = {}) {
  return parseTimetableHtmlValue(html, options)
}

/**
 * Read a timetable out of pasted text: HTML first, then "课程 | 周一 1-2节 | …"
 * rows, then a header + Tab-separated grid.
 *
 * @param {string} text pasted content.
 * @param {object} [options] same as `parseTimetableHtml`.
 * @returns {object} plan
 */
export function parseTimetableText(text, options = {}) {
  return parseTimetableTextValue(text, options)
}

/**
 * Read a timetable out of an ICS calendar (VEVENT + weekly RRULE + EXDATE).
 *
 * An event with only a date (`VALUE=DATE`) becomes a course with `sections: []`
 * — the grid shows it on the "未排节次" row and the notes say so; inventing a
 * period for it would be worse than admitting the file does not have one.
 *
 * @param {string} text ICS content.
 * @param {object} [options] same as `parseTimetableHtml`; `weekOneMonday` wins
 *   over the file's first class.
 * @returns {object} plan
 */
export function parseTimetableIcs(text, options = {}) {
  return parseTimetableIcsValue(text, options)
}

/**
 * Read a timetable out of a JSON payload: any array of course-like objects
 * (English or Chinese field names) found anywhere in the tree.
 *
 * @param {object|string} value decoded JSON, or the JSON text.
 * @param {object} [options] same as `parseTimetableHtml`.
 * @returns {object} plan
 */
export function parseTimetableJson(value, options = {}) {
  return parseTimetableJsonValue(value, options)
}

/**
 * The single funnel every reader goes through: validate, merge duplicates, sort,
 * fill periods/weeks/term defaults, compute stats. Never throws.
 *
 * @param {object} raw a plan-shaped object (possibly partial or broken).
 * @param {object} [options] same as `parseTimetableHtml`.
 * @returns {object} a plan with the complete contract shape.
 */
export function normalisePlan(raw, options = {}) {
  return normalisePlanValue(raw, options)
}

/** Built-in bell schedule, 12 periods (a fresh copy each call). */
export function defaultPeriods() {
  return defaultPeriodValues()
}

/** Stable id for one course: re-importing the same page keeps the same id. */
export function courseIdOf(course) {
  return courseIdValue(course)
}

/**
 * 'YYYY-MM-DD' of the Monday of week 1, or '' when the text does not prove it.
 * See `guessWeekOneMondayValue` for what counts as proof.
 */
export function guessWeekOneMonday(text, now) {
  return guessWeekOneMondayValue(text, now)
}

/** { weeks: number[], parity: 'all'|'odd'|'even' } for a week spec. */
export function parseWeeks(text) {
  return parseWeeksValue(text)
}

/** Ascending, de-duplicated section numbers for a section spec. */
export function parseSections(text) {
  return parseSectionsValue(text)
}

/**
 * The semesters the page itself offers, plus the one it has selected.
 *
 * Both vendors put a `<select id="xnxq01id">` in front of the same table and the
 * server picks the active term by the `selected` attribute. Reading that list is
 * what lets the reader (a) say which term it just read, and (b) stay honest when
 * the page's default differs from the term the caller asked for. The list is
 * used for display/confirmation only — every value still goes back through the
 * same request path and parser.
 */
export function parseSemesterSelection(html) {
  const source = String(html ?? '')
  const semesters = []
  let selected = ''
  const pattern = /<option\b([^>]*)>([^<]*)<\/option>/gi
  let match = pattern.exec(source)
  while (match !== null) {
    const attrs = match[1] ?? ''
    const value = /value\s*=\s*["']\s*(\d{4}-\d{4}-[12])\s*["']/i.exec(attrs)?.[1] ?? ''
    const text = match[2].trim()
    const term = value !== '' ? value : (/^\d{4}-\d{4}-[12]$/.test(text) ? text : '')
    if (term !== '' && !semesters.includes(term)) semesters.push(term)
    if (term !== '' && selected === '' && /\bselected\b/i.test(attrs)) selected = term
    match = pattern.exec(source)
  }
  return { semesters: semesters.slice(0, 40), selected }
}
