/** Orbit Time client — the timetable tab: weekly grid, import wizard, course details.
 *
 * A timetable is not a list of events. Its unit is "week N, weekday X, periods
 * a–b", repeated, and people read it as a *grid* — so the tab draws a grid and
 * keeps the import as a wizard beside it. Both halves answer the same question
 * ("what does my week look like"), which is why they live in one tab instead of
 * opening a dialog over the timeline.
 *
 * Reading never writes to the schedule: a browser read, a pasted page source or
 * a screenshot all end in a *plan* that the user has to confirm — the same rule
 * the Excel, document and network-DDL flows follow. Only after `导入` does the
 * host materialise the courses into ordinary events, and from then on this tab
 * is only a view of them.
 *
 * The host half may not be running the new routes yet (a page refresh updates
 * this bundle, while the host module was imported when DeepSeek Harness
 * started). Every failed read therefore ends as a sentence in the page, with
 * "宿主半需要重启" spelled out, instead of a raw 404.
 */

var util = require('./util.js')
var ui = require('./ui.js')
var React = util.React
var h = util.h

var WEEK_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

/** Shown when neither the settings nor a previous read gave the user a URL. */
var DEFAULT_BROWSER_URL = 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx'

/** File kinds the host's document reader accepts, by extension. */
var DOCUMENT_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'pdf', 'doc', 'docx']

/**
 * Course colours come from the host (hashed from the course name), so this list
 * only covers courses added by hand before a reload assigns them a colour.
 */
var COURSE_COLORS = ['#5b8def', '#a970ff', '#38d6c4', '#f0a83c', '#ff6b9a', '#57c7ff', '#8fd14f', '#ff8f6b']

/** The four sources the picker offers; the two paste kinds share one screen. */
var SOURCES = [
  {
    id: 'web',
    step: 'web',
    icon: 'orbit',
    title: '从教务网站读取',
    desc: '开一个真实浏览器窗口，你登录后由插件读课表页',
  },
  {
    id: 'paste',
    step: 'paste',
    icon: 'file',
    title: '粘贴网页源码 / 课表文本',
    desc: '从浏览器整页复制最可靠，也认「课程｜周一 1-2节｜1-16周」这样的行',
  },
  {
    id: 'ics',
    step: 'paste',
    icon: 'calendar',
    title: '导入 ICS 日历文件',
    desc: '课表能导出 .ics 时最省事，重复规则会一起读进来',
  },
  {
    id: 'document',
    step: 'document',
    icon: 'image',
    title: '截图 / 文档',
    desc: 'png / jpg / pdf / docx，交给 AI 读成课程，再逐门确认',
  },
]

/* ------------------------------------------------------------------ helpers */

function emptySlice() {
  return {
    loaded: false,
    loading: false,
    error: '',
    data: null,
    step: 'idle',
    busy: '',
    message: '',
    level: 'ok',
    plan: null,
    browser: null,
    weekOverride: null,
    selectedCourseId: '',
    // Mirrors the store's initial shape; an older store simply leaves it
    // undefined, and every reader below treats that as "no account switch".
    account: { loaded: false, loading: false, error: '', accounts: [], selectedSchoolId: '', canQuick: false, busy: '' },
  }
}

/** The slice, for a caller that hands the component only a store. */
function readTimetable(store) {
  var state = store && typeof store.get === 'function' ? store.get() : null
  return (state && state.timetable) || emptySlice()
}

function readSnapshot(store) {
  var state = store && typeof store.get === 'function' ? store.get() : null
  return (state && state.snapshot) || {}
}

function timetableOf(slice) {
  return slice && slice.data && slice.data.timetable ? slice.data.timetable : null
}

function coursesOf(timetable) {
  return util.safeArray(timetable && timetable.courses)
}

function courseKey(course, index) {
  if (course && typeof course.id === 'string' && course.id !== '') return course.id
  return 'crs_' + String(index)
}

function courseColor(course) {
  var given = course && typeof course.color === 'string' ? course.color : ''
  if (given !== '') return given
  var name = String((course && course.name) || '')
  var hash = 0
  for (var i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) % 997
  return COURSE_COLORS[hash % COURSE_COLORS.length]
}

function weekdayName(weekday) {
  var value = Number(weekday)
  return Number.isFinite(value) && value >= 1 && value <= 7 ? WEEK_LABELS[value - 1] : '未定'
}

function validWeeks(course) {
  return util.safeArray(course && course.weeks)
    .map(Number)
    .filter(function (week) {
      return Number.isFinite(week) && week > 0
    })
    .sort(function (left, right) {
      return left - right
    })
}

/** `[1,2,3,5,7]` → `1-3,5,7`. The compact form is what the grid tooltips show. */
function weeksToText(weeks) {
  var list = util.safeArray(weeks)
    .map(Number)
    .filter(function (week) {
      return Number.isFinite(week) && week > 0
    })
    .sort(function (left, right) {
      return left - right
    })
  if (list.length === 0) return ''
  var parts = []
  var start = list[0]
  var previous = list[0]
  for (var i = 1; i < list.length; i += 1) {
    if (list[i] === previous + 1) {
      previous = list[i]
      continue
    }
    parts.push(start === previous ? String(start) : start + '-' + previous)
    start = list[i]
    previous = list[i]
  }
  parts.push(start === previous ? String(start) : start + '-' + previous)
  return parts.join(',')
}

function formatWeeks(course) {
  var text = weeksToText(course && course.weeks)
  if (text === '') return '未标周次'
  var parity = course && course.parity === 'odd' ? '（单周）' : course && course.parity === 'even' ? '（双周）' : ''
  return text + '周' + parity
}

function sectionsOf(course) {
  return util.safeArray(course && course.sections)
    .map(Number)
    .filter(function (section) {
      return Number.isFinite(section) && section >= 1
    })
    .sort(function (left, right) {
      return left - right
    })
}

function sectionsLabel(course) {
  var sections = sectionsOf(course)
  if (sections.length === 0) return '未排节次'
  if (sections.length === 1) return '第' + sections[0] + '节'
  return '第' + sections[0] + '-' + sections[sections.length - 1] + '节'
}

/**
 * The grid's rows: one per period, with a label and clock time when known.
 *
 * A timetable without `periods` still gets rows — the courses' own section
 * numbers say how many there must be — because "第 5-6 节" on an empty grid is
 * missing information, not a reason to draw nothing.
 */
function periodsOf(timetable) {
  var given = util.safeArray(timetable && timetable.periods)
  var byIndex = {}
  var maxIndex = 0
  for (var i = 0; i < given.length; i += 1) {
    var index = Number(given[i] && given[i].index)
    if (!Number.isFinite(index) || index < 1) continue
    byIndex[index] = given[i]
    if (index > maxIndex) maxIndex = index
  }
  var courses = coursesOf(timetable)
  for (var c = 0; c < courses.length; c += 1) {
    var sections = sectionsOf(courses[c])
    for (var s = 0; s < sections.length; s += 1) {
      if (sections[s] > maxIndex) maxIndex = sections[s]
    }
  }
  if (maxIndex === 0) maxIndex = 12
  maxIndex = Math.min(maxIndex, 20)
  var rows = []
  for (var position = 1; position <= maxIndex; position += 1) {
    var period = byIndex[position] || {}
    rows.push({
      index: position,
      label: typeof period.label === 'string' && period.label !== '' ? period.label : '第' + position + '节',
      start: typeof period.start === 'string' ? period.start : '',
      end: typeof period.end === 'string' ? period.end : '',
    })
  }
  return rows
}

function timeLabelOf(course, rows) {
  var sections = sectionsOf(course)
  if (sections.length === 0) return ''
  var first = null
  var last = null
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].index === sections[0]) first = rows[i]
    if (rows[i].index === sections[sections.length - 1]) last = rows[i]
  }
  var start = first && first.start ? first.start : ''
  var end = last && last.end ? last.end : ''
  if (start !== '' && end !== '') return start + '–' + end
  return start
}

function weekOneMondayOf(timetable) {
  var monday = timetable && timetable.term && timetable.term.weekOneMonday
  return typeof monday === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(monday) ? monday : ''
}

function totalWeeksOf(timetable) {
  var given = Number(timetable && timetable.term && timetable.term.totalWeeks)
  if (Number.isFinite(given) && given > 0) return Math.min(60, Math.round(given))
  var max = 0
  var courses = coursesOf(timetable)
  for (var i = 0; i < courses.length; i += 1) {
    var weeks = validWeeks(courses[i])
    if (weeks.length > 0 && weeks[weeks.length - 1] > max) max = weeks[weeks.length - 1]
  }
  return Math.max(16, Math.min(30, max))
}

/** How many weeks after the first Monday a day is; `null` when the term is unknown. */
function weekOfDay(monday, dayKey) {
  if (monday === '' || typeof dayKey !== 'string' || dayKey === '') return null
  var start = new Date(monday + 'T00:00:00')
  var target = new Date(dayKey + 'T00:00:00')
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(target.getTime())) return null
  return Math.floor(Math.round((target.getTime() - start.getTime()) / 86400000) / 7) + 1
}

/**
 * Which week the grid shows.
 *
 * `weekOverride === null` means "follow this week", which is what the toolbar's
 * 本周 button returns to. A paged week is clamped to the term: an out-of-range
 * week would draw an empty grid that looks like a bug rather than a boundary.
 */
function resolveWeek(timetable, todayKey, override) {
  var total = totalWeeksOf(timetable)
  var monday = weekOneMondayOf(timetable)
  var current = monday === '' ? 1 : weekOfDay(monday, todayKey)
  if (current === null) current = 1
  var week = override === null || override === undefined ? current : Number(override)
  if (!Number.isFinite(week)) week = current
  return Math.max(1, Math.min(total, Math.round(week)))
}

/** The calendar date of a weekday in the shown week; '' when unknown or invalid. */
function dayKeyOfWeek(timetable, week, weekday) {
  var monday = weekOneMondayOf(timetable)
  var value = Number(weekday)
  if (monday === '' || !Number.isFinite(value) || value < 1 || value > 7) return ''
  return util.shiftDay(monday, (week - 1) * 7 + (value - 1))
}

function dateBadge(dayKey) {
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return ''
  var parts = dayKey.split('-')
  return Number(parts[1]) + '/' + Number(parts[2])
}

/**
 * Monday–Friday by default; the weekend appears when a course actually uses it.
 *
 * "A grid that is one third empty every day" is noise on most timetables, but an
 * empty weekend column that *hides a class* would be worse — so the rule is
 * automatic, and the settings can pin it either way.
 */
function visibleWeekdays(timetable, settings) {
  var mode = settings && settings.showWeekends ? String(settings.showWeekends) : 'auto'
  var usesWeekend = false
  var courses = coursesOf(timetable)
  for (var i = 0; i < courses.length; i += 1) {
    if (Number(courses[i] && courses[i].weekday) >= 6) usesWeekend = true
  }
  if (mode === 'always') return [1, 2, 3, 4, 5, 6, 7]
  if (mode === 'never') return [1, 2, 3, 4, 5]
  return usesWeekend ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5]
}

function todayKeyOf(snapshot) {
  var serverTime = snapshot && snapshot.serverTime
  if (serverTime && typeof serverTime.dayKey === 'string' && serverTime.dayKey !== '') return serverTime.dayKey
  return util.todayKey()
}

/**
 * Import defaults, as the host publishes them.
 *
 * GET /timetable carries `defaults` (the address box, the term anchor the last
 * confirmed import established, the weekend rule). Snapshot settings are the
 * fallback for a host that predates that field, so the wizard opens on the same
 * values no matter which half is newer.
 */
function importDefaults(state, snapshot) {
  var published = (state && state.data && state.data.defaults) || {}
  var settings = (snapshot && snapshot.settings && snapshot.settings.timetable) || {}
  function pick(name) {
    var value = published[name]
    if (value === undefined || value === null || value === '') value = settings[name]
    return value
  }
  var total = Number(pick('totalWeeks'))
  return {
    browserUrl: String(pick('browserUrl') || ''),
    weekOneMonday: String(pick('weekOneMonday') || ''),
    totalWeeks: Number.isFinite(total) && total > 0 ? Math.min(30, Math.round(total)) : 18,
    showWeekends: String(pick('showWeekends') || 'auto'),
    /**
     * The machine form of the term (`2025-2026-2`), not the human name. It is
     * what the optional one-click update asks the campus site for; a host that
     * predates the field simply leaves it empty.
     */
    termId: String(pick('termId') || ''),
    /**
     * The school adapters the host knows about. Built-ins come from
     * `lib/timetable/schools.js`; a user entry in `config.json` joins the same
     * list, so "another school" is a config change rather than a new build.
     * `login` says whether the optional account path can work for that adapter;
     * anything but an explicit `true` is a "no", including an older host that
     * never sent the field.
     */
    schools: util.safeArray(published.schools).map(function (school) {
      var item = school && typeof school === 'object' ? school : {}
      return Object.assign({}, item, { login: item.login === true })
    }),
  }
}

/**
 * The one date every generated session derives from: it has to be a Monday.
 * "2026-09-08" is a Tuesday and would move the whole semester by a day.
 */
function isMondayKey(dayKey) {
  if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return false
  var date = new Date(dayKey + 'T00:00:00')
  return Number.isFinite(date.getTime()) && date.getDay() === 1
}

/** `1-16` / `1,3,5-8` / `1-16单` — the manual form's own notation. */
function parseWeeksText(text) {
  var raw = String(text || '').replace(/\s+/g, '')
  if (raw === '') return { weeks: [], parity: 'all' }
  var parity = 'all'
  if (/单/.test(raw)) parity = 'odd'
  else if (/双/.test(raw)) parity = 'even'
  var cleaned = raw.replace(/[第周()（）单双]/g, '').replace(/[~～至]/g, '-')
  var pieces = cleaned.split(/[,，、;；]/)
  var weeks = []
  for (var i = 0; i < pieces.length; i += 1) {
    var piece = pieces[i]
    if (piece === '') continue
    var match = /^(\d+)(?:-(\d+))?$/.exec(piece)
    if (match === null) return { weeks: [], parity: parity, error: '看不懂「' + piece + '」：周次写成 1-16 或 1,3,5-8 这样的数字范围。' }
    var from = Number(match[1])
    var to = match[2] === undefined ? from : Number(match[2])
    if (from < 1 || to > 60 || from > to) return { weeks: [], parity: parity, error: '周次要在 1–60 之间，而且前面的数字不能比后面大。' }
    for (var week = from; week <= to; week += 1) {
      if (weeks.indexOf(week) < 0) weeks.push(week)
    }
  }
  if (parity === 'odd') weeks = weeks.filter(function (value) { return value % 2 === 1 })
  if (parity === 'even') weeks = weeks.filter(function (value) { return value % 2 === 0 })
  weeks.sort(function (left, right) {
    return left - right
  })
  if (weeks.length === 0) return { weeks: [], parity: parity, error: '至少写一个周次，例如 1-16。' }
  return { weeks: weeks, parity: parity }
}

function fileExtension(name) {
  var parts = String(name || '').toLowerCase().split('.')
  return parts.length > 1 ? parts[parts.length - 1] : ''
}

function readTextFile(file, onLoad, onError) {
  if (typeof FileReader !== 'function') {
    onError('这个页面环境不能读本地文件。')
    return
  }
  try {
    var reader = new FileReader()
    reader.onload = function () {
      onLoad(String(reader.result || ''))
    }
    reader.onerror = function () {
      onError('读不了这个文件。')
    }
    reader.readAsText(file)
  } catch (error) {
    onError(String((error && error.message) || error))
  }
}

function readBinaryFile(file, onLoad, onError) {
  if (typeof FileReader !== 'function') {
    onError('这个页面环境不能读本地文件。')
    return
  }
  try {
    var reader = new FileReader()
    reader.onload = function () {
      var result = String(reader.result || '')
      var cut = result.indexOf(',')
      onLoad(cut >= 0 ? result.slice(cut + 1) : result)
    }
    reader.onerror = function () {
      onError('读不了这个文件。')
    }
    reader.readAsDataURL(file)
  } catch (error) {
    onError(String((error && error.message) || error))
  }
}

/** A labelled field whose control is not one of the `ui` atoms. */
function field(label, control) {
  return h('div', { className: 'ot-field' }, h('span', { className: 'ot-field-label' }, label), control)
}

/* -------------------------------------------------------------- grid pieces */

function CourseBlock(props) {
  var course = props.course
  var color = courseColor(course)
  return h(
    'button',
    {
      type: 'button',
      className: util.cx('ot-tt-block', props.selected ? 'ot-tt-block-on' : null),
      style: { '--ot-tt-color': color, borderLeftColor: color },
      title: course.name + ' · ' + sectionsLabel(course) + ' · ' + formatWeeks(course) + (course.location ? ' · ' + course.location : ''),
      onClick: function () {
        props.onSelect(String(props.courseId))
      },
    },
    h('span', { className: 'ot-tt-block-name' }, course.name || '未命名课程'),
    course.location ? h('span', { className: 'ot-tt-block-place' }, course.location) : null,
  )
}

/**
 * One weekday column, with overlapping courses merged into one grid area.
 *
 * Two courses in the same slot must stack instead of hiding each other, and a
 * course spanning two periods must be *one* block — so courses are grouped by
 * overlapping section ranges and each group is placed with `grid-row: span N`;
 * the blocks inside share that area in a flex column. This is why the grid needs
 * no absolute positioning: every wrapper's span is its real section count.
 */
function columnGroups(courses, weekday, week) {
  var items = []
  for (var i = 0; i < courses.length; i += 1) {
    var course = courses[i]
    if (Number(course && course.weekday) !== weekday) continue
    var sections = sectionsOf(course)
    if (sections.length === 0) continue
    if (validWeeks(course).indexOf(week) < 0) continue
    items.push({ course: course, key: courseKey(course, i), start: sections[0], end: sections[sections.length - 1] })
  }
  items.sort(function (left, right) {
    return left.start - right.start || left.end - right.end
  })
  var groups = []
  for (var j = 0; j < items.length; j += 1) {
    var item = items[j]
    var last = groups[groups.length - 1]
    if (last && item.start <= last.end) {
      last.items.push(item)
      if (item.end > last.end) last.end = item.end
    } else {
      groups.push({ start: item.start, end: item.end, items: [item] })
    }
  }
  return groups
}

/* ------------------------------------------------------- non-course overlay */

/**
 * Clock-time mapping for the grid's second layer.
 *
 * The board draws two kinds of rows on one week: classes, which have periods,
 * and every other arrangement, which only has a clock time. Mapping the second
 * onto the first is the whole problem this section solves, so the functions are
 * pure and exported — a wrong mapping is invisible in markup and obvious in a
 * unit test.
 */

/** Does this timetable say what time any period starts? */
function hasPeriodClock(periods) {
  var list = util.safeArray(periods)
  for (var i = 0; i < list.length; i += 1) {
    if (util.toMinutes(list[i] && list[i].start) !== null) return true
  }
  return false
}

/**
 * The period rows an event's clock time covers, as `{ start, end }` period
 * numbers — the same 1-based numbers `sections` and `columnGroups` use.
 *
 * A row's interval is [row.start, row.end). A start that falls in the gap
 * between two periods belongs to the *next* period whose start it precedes: an
 * 08:50 club meeting is really in the 08:55 period, not in the 08:00 one that
 * already ended. A start before the grid clamps to the first row and a start
 * after the last clamps to the last, because dropping it would hide a real
 * commitment. An end that is missing or not after the start (`open`/`due` rows)
 * is one row; an end that reaches past the last period stops at the last row.
 *
 * A period whose own end is unknown still has a start: its coverage runs until
 * the next period begins, so the gap rule keeps working. Rows with no start
 * time at all are skipped. `null` means "no honest place for this event" — a
 * timetable without period times, or a time we cannot parse.
 */
function eventRowRange(periods, start, end) {
  var startMin = util.toMinutes(start)
  if (startMin === null) return null
  var list = util.safeArray(periods)
  var rows = []
  for (var i = 0; i < list.length; i += 1) {
    var row = list[i]
    var rowStart = util.toMinutes(row && row.start)
    if (rowStart === null) continue
    var rowEnd = util.toMinutes(row && row.end)
    rows.push({
      index: Number(row.index) || i + 1,
      start: rowStart,
      end: rowEnd !== null && rowEnd > rowStart ? rowEnd : null,
    })
  }
  if (rows.length === 0) return null
  // How far a row's interval reaches. The declared end wins; without one the
  // next period's start is the boundary, and the last row reaches the evening.
  function coversUntil(position) {
    var row = rows[position]
    if (row.end !== null) return row.end
    return position + 1 < rows.length ? rows[position + 1].start : Infinity
  }
  var first = -1
  for (var r = 0; r < rows.length; r += 1) {
    if (startMin < coversUntil(r)) {
      first = r
      break
    }
  }
  // A start after every row's interval is real but late: clamp to the last row.
  if (first < 0) first = rows.length - 1
  var endMin = util.toMinutes(end)
  var last = first
  if (endMin !== null && endMin > startMin) {
    for (var t = first + 1; t < rows.length; t += 1) {
      // The event ends before this row begins: it occupies nothing of it.
      if (endMin <= rows[t].start) break
      last = t
    }
  }
  return { start: rows[first].index, end: rows[last].index }
}

/**
 * Is this day-strip item already drawn as a course block?
 *
 * The reliable marker is the `course` origin: only rows the timetable itself
 * materialised carry it. The `isCourse` flag used to be true for *any* row with a
 * course name — a web-DDL quiz called 示例课程 was hidden from 其他安排 as a
 * "duplicate class" even though no course block drew it. New hosts send the
 * narrower flag, but a page refreshed before the host restarts still gets the
 * old one, so only trust the bare flag when the host sent no origin at all
 * (older shape: just `isCourse: true`).
 */
function isCourseItem(item) {
  if (!item) return false
  if (item.origin === 'course') return true
  return item.isCourse === true && (item.origin === undefined || item.origin === null || item.origin === '')
}

/** The origin that colours a block; an older item without one reads as imported. */
function originOf(item) {
  var origin = item && typeof item.origin === 'string' ? item.origin : ''
  if (origin === 'manual' || origin === 'ai' || origin === 'import' || origin === 'web') return origin
  return item && item.manual === true ? 'manual' : 'import'
}

/**
 * The time line inside an event block: the clock range when the row has one,
 * the shape word otherwise. `compact` keeps only the start for the right-half
 * rail, where a full range would be cut in the middle.
 */
function eventClockText(item, compact) {
  var start = item && typeof item.start === 'string' ? item.start.trim() : ''
  if (item && item.timeShape === 'due') return start + ' 截止'
  if (item && item.timeShape === 'open') return start + ' 起'
  var end = item && typeof item.end === 'string' ? item.end.trim() : ''
  if (compact === true || end === '' || end === start) return start
  return start + '–' + end
}

/**
 * The day strip's non-course rows, as placeable grid slots.
 *
 * `groups` is the weekday's `columnGroups()` answer, passed in so a caller that
 * already grouped the courses does not group them twice. A slot whose rows
 * overlap a course group is `tight`: it shares its cell with a class, and the
 * renderer turns it into the right-half rail so neither hides the other.
 *
 * A row with no clock time (an all-day arrangement) is skipped rather than
 * guessed: the week strip still lists it, and a made-up cell would be a lie.
 */
function gridEventSlots(periods, dayItems, groups) {
  if (!hasPeriodClock(periods)) return []
  var items = util.safeArray(dayItems)
  var courseGroups = util.safeArray(groups)
  var slots = []
  for (var i = 0; i < items.length; i += 1) {
    var item = items[i]
    if (!item || isCourseItem(item)) continue
    var range = eventRowRange(periods, item.start, item.end)
    if (range === null) continue
    var tight = false
    for (var g = 0; g < courseGroups.length; g += 1) {
      var group = courseGroups[g]
      if (!group) continue
      if (range.start <= Number(group.end) && range.end >= Number(group.start)) tight = true
    }
    var title = item.title && typeof item.title === 'string' ? item.title : '未命名安排'
    var place = typeof item.place === 'string' ? item.place : ''
    var startText = typeof item.start === 'string' ? item.start.trim() : ''
    slots.push({
      key: 'evt-' + (typeof item.id === 'string' && item.id !== '' ? item.id : String(i)),
      id: typeof item.id === 'string' ? item.id : '',
      title: title,
      place: place,
      origin: originOf(item),
      phase: typeof item.phase === 'string' ? item.phase : '',
      timeShape: item.timeShape,
      timeText: eventClockText(item, tight),
      // The tooltip is the one place the full range always survives truncation.
      titleText: startText + ' ' + title + (place !== '' ? ' · ' + place : ''),
      rowStart: range.start,
      rowEnd: range.end,
      tight: tight,
    })
  }
  return slots
}

/**
 * The weekday columns, widened when the week carries a weekend arrangement.
 *
 * `visibleWeekdays` answers "does the term use a weekend", which is the right
 * rule for a course grid and the wrong one for this board: a Saturday club
 * meeting would get no column, so it would be counted nowhere and drawn
 * nowhere. The rule is repeated here instead of changed there because the
 * user's weekend preference must stay exactly as set — `never` hides the
 * weekend whatever else is on it, `always` shows it, and `auto` widens for an
 * arrangement the same way it already widens for a class.
 */
function visibleWeekdaysFor(timetable, settings, week, weekDays) {
  var days = visibleWeekdays(timetable, settings)
  var mode = settings && settings.showWeekends ? String(settings.showWeekends) : 'auto'
  if (mode !== 'auto' || days.length >= 7) return days
  var saturday = dayKeyOfWeek(timetable, week, 6)
  var sunday = dayKeyOfWeek(timetable, week, 7)
  var entries = util.safeArray(weekDays)
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i]
    if (!entry || (entry.dayKey !== saturday && entry.dayKey !== sunday)) continue
    var items = util.safeArray(entry.items)
    for (var j = 0; j < items.length; j += 1) {
      if (isCourseItem(items[j])) continue
      // Both weekend columns: a lone Sunday column after Friday reads as a
      // layout bug, and "the week has a weekend" is the pair, not one day.
      return days.concat([6, 7])
    }
  }
  return days
}

/**
 * How many non-course arrangements the shown week carries.
 *
 * Counted from the day strip, not from the drawn blocks: an arrangement without
 * a clock time still exists on that day even though the grid gives it no row,
 * and a count that silently dropped it would disagree with the timeline one
 * click away. The weekday list is the same `visibleWeekdaysFor` the grid uses,
 * so `· 其他 N 条` can never describe a week with different columns than the
 * grid drew.
 */
function otherItemsCount(timetable, week, settings, weekDays) {
  var days = visibleWeekdaysFor(timetable, settings, week, weekDays)
  var entries = util.safeArray(weekDays)
  var count = 0
  for (var d = 0; d < days.length; d += 1) {
    var dayKey = dayKeyOfWeek(timetable, week, days[d])
    if (dayKey === '') continue
    for (var i = 0; i < entries.length; i += 1) {
      var entry = entries[i]
      if (!entry || entry.dayKey !== dayKey) continue
      var items = util.safeArray(entry.items)
      for (var j = 0; j < items.length; j += 1) {
        if (!isCourseItem(items[j])) count += 1
      }
    }
  }
  return count
}

/**
 * Does the day strip cover every day of the shown week?
 *
 * `snapshot.week` is a rolling window around today (-2..+7), so it covers the
 * week the user is in and nothing else. Paging the grid away from it leaves
 * Monday–Sunday without rows, which is when the board asks the host for that
 * week instead of drawing an overlay that is silently empty.
 */
function weekCoveredBy(weekDays, timetable, week) {
  var entries = util.safeArray(weekDays)
  for (var weekday = 1; weekday <= 7; weekday += 1) {
    var dayKey = dayKeyOfWeek(timetable, week, weekday)
    if (dayKey === '') return false
    var found = false
    for (var i = 0; i < entries.length; i += 1) {
      if (entries[i] && entries[i].dayKey === dayKey) {
        found = true
        break
      }
    }
    if (!found) return false
  }
  return true
}

/**
 * One week's compact rows, fetched for a week the snapshot does not carry.
 *
 * The store's `request` helper is module-private, so this mirrors the same two
 * rules it follows — `util.API` as the base, JSON in and an `ok` check out —
 * without widening the store's surface for one read-only route. A failure
 * rejects; the caller turns that into "no overlay", silently.
 */
function fetchWeekItems(monday) {
  var valid = typeof monday === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(monday)
  if (!valid) return Promise.resolve([])
  var path = '/week-items?monday=' + encodeURIComponent(monday)
  return fetch(util.API + path, { method: 'GET', headers: { accept: 'application/json' } })
    .then(function (response) {
      if (!response || response.ok !== true) throw new Error('week-items ' + (response ? String(response.status) : 'failed'))
      return response.json()
    })
    .then(function (payload) {
      // The grid looks rows up by `dayKey`; a malformed list is no worse than
      // no list, so it is filtered rather than trusted.
      return util.safeArray(payload && payload.days).filter(function (day) {
        return !!day && typeof day.dayKey === 'string' && day.dayKey !== ''
      })
    })
}

/**
 * Which day strip the grid should draw from.
 *
 * The fetched week wins only when the shown week is the one it answered for and
 * the snapshot cannot cover it; otherwise the instant snapshot list is used, so
 * a late response can never repaint a week the user has already left.
 */
function overlayDaysFor(snapshotWeekDays, monday, needsFetch, overlay) {
  var fallback = util.safeArray(snapshotWeekDays)
  if (needsFetch !== true) return fallback
  if (!overlay || overlay.monday !== monday || !Array.isArray(overlay.days)) return fallback
  return overlay.days
}

/**
 * The weekly grid, as a table of periods × weekdays.
 *
 * Presentational on purpose: it takes a timetable and a week, and answers with
 * markup. The smoke test renders it directly, and the board below owns the store
 * calls so the grid can stay a pure function of its props.
 */
function TimetableGrid(props) {
  var timetable = props.timetable
  var week = props.week
  var rows = periodsOf(timetable)
  var settings = props.settings || {}
  var courses = coursesOf(timetable)
  var todayKey = props.todayKey || ''
  var selectedCourseId = props.selectedCourseId || ''
  // The overlay is on by default: the grid is the one weekly board, and an
  // empty-looking week that is really full of arrangements would be wrong.
  var showEvents = props.showEvents !== false
  // The host sends the day strip (`snapshot.week`) with a compact `items` list
  // per day; an older host sends no `items`, which reads as "nothing to draw".
  var weekDays = util.safeArray(props.weekDays)
  var itemsByDay = {}
  for (var w = 0; w < weekDays.length; w += 1) {
    var dayEntry = weekDays[w]
    if (!dayEntry || typeof dayEntry.dayKey !== 'string' || dayEntry.dayKey === '') continue
    itemsByDay[dayEntry.dayKey] = util.safeArray(dayEntry.items)
  }
  // Weekend columns follow the day strip too: an arrangement on Saturday is a
  // reason to show the weekend even when no class uses it. The count on the
  // board calls the same helper, so columns and `· 其他 N 条` always agree.
  var days = visibleWeekdaysFor(timetable, settings, week, weekDays)

  var gridStyle = {
    gridTemplateColumns: '58px repeat(' + days.length + ', minmax(104px, 1fr))',
    gridTemplateRows: '32px',
    gridAutoRows: '54px',
  }

  var header = [h('div', { key: 'corner', className: 'ot-tt-corner', style: { gridColumn: '1', gridRow: '1' } })]
  days.forEach(function (weekday, index) {
    var dayKey = dayKeyOfWeek(timetable, week, weekday)
    header.push(
      h(
        'div',
        {
          key: 'head-' + weekday,
          className: 'ot-tt-colhead',
          'data-today': dayKey !== '' && dayKey === todayKey ? 'true' : 'false',
          style: { gridColumn: String(index + 2), gridRow: '1' },
        },
        h('span', null, weekdayName(weekday)),
        dateBadge(dayKey) !== '' ? h('small', null, dateBadge(dayKey)) : null,
      ),
    )
  })

  var cells = []
  rows.forEach(function (row) {
    cells.push(
      h(
        'div',
        { key: 'row-' + row.index, className: 'ot-tt-rowhead', style: { gridColumn: '1', gridRow: String(row.index + 1) } },
        h('b', null, row.label),
        row.start !== '' ? h('span', null, row.start + (row.end !== '' ? '–' + row.end : '')) : null,
      ),
    )
    days.forEach(function (weekday, index) {
      var dayKey = dayKeyOfWeek(timetable, week, weekday)
      cells.push(
        h('div', {
          key: 'cell-' + row.index + '-' + weekday,
          className: 'ot-tt-cell',
          'data-today': dayKey !== '' && dayKey === todayKey ? 'true' : 'false',
          style: { gridColumn: String(index + 2), gridRow: String(row.index + 1) },
        }),
      )
    })
  })

  var slots = []
  var groupsByWeekday = {}
  days.forEach(function (weekday, index) {
    var groups = columnGroups(courses, weekday, week)
    groupsByWeekday[weekday] = groups
    for (var g = 0; g < groups.length; g += 1) {
      var group = groups[g]
      slots.push(
        h(
          'div',
          {
            key: 'slot-' + weekday + '-' + group.start,
            className: 'ot-tt-slot',
            style: {
              gridColumn: String(index + 2),
              gridRow: group.start + 1 + ' / span ' + Math.max(1, group.end - group.start + 1),
            },
          },
          group.items.map(function (item) {
            return h(CourseBlock, {
              key: item.key,
              course: item.course,
              courseId: item.key,
              selected: item.key === selectedCourseId,
              onSelect: props.onSelect,
            })
          }),
        ),
      )
    }
  })

  /**
   * The overlay layer.
   *
   * Rendered after the course slots and placed on the same grid cells: an event
   * next to a class is a sibling in the same grid area, never a positioned
   * layer. When it collides with a course group it keeps only the right half
   * (the CSS rail) so the left half of the class stays readable.
   */
  var events = []
  days.forEach(function (weekday, index) {
    if (!showEvents) return
    var dayKey = dayKeyOfWeek(timetable, week, weekday)
    if (dayKey === '') return
    var dayItems = itemsByDay[dayKey] || []
    var eventSlots = gridEventSlots(rows, dayItems, groupsByWeekday[weekday] || [])
    for (var s = 0; s < eventSlots.length; s += 1) {
      var slot = eventSlots[s]
      events.push(
        h(
          'button',
          {
            key: 'event-' + weekday + '-' + slot.key,
            type: 'button',
            className: util.cx('ot-tt-event', slot.tight ? 'ot-tt-event-rail' : null),
            style: {
              gridColumn: String(index + 2),
              gridRow: slot.rowStart + 1 + ' / span ' + Math.max(1, slot.rowEnd - slot.rowStart + 1),
            },
            'data-origin': slot.origin,
            'data-phase': slot.phase,
            'data-tight': slot.tight ? 'true' : 'false',
            title: slot.titleText,
            'aria-label': slot.titleText,
            onClick: function () {
              // The grid owns no navigation; the board decides where a click
              // lands. Without the callback the block is still visible truth.
              if (typeof props.onPickDay === 'function') props.onPickDay(dayKey)
            },
          },
          h('span', { className: 'ot-tt-event-time' }, slot.timeText),
          h('span', { className: 'ot-tt-event-title' }, slot.title),
          slot.place !== '' ? h('span', { className: 'ot-tt-event-place' }, slot.place) : null,
        ),
      )
    }
  })

  return h(
    'div',
    { className: 'ot-tt-scroll' },
    h('div', { className: 'ot-tt-grid', style: gridStyle }, header, cells, slots, events),
  )
}

/* ------------------------------------------------------------ course detail */

function fact(label, value) {
  return h(
    'div',
    { key: label, className: 'ot-tt-fact' },
    h('span', { className: 'ot-tt-fact-label' }, label),
    h('span', { className: 'ot-tt-fact-value' }, value),
  )
}

function CourseDetail(props) {
  var course = props.course
  var timetable = props.timetable
  var week = props.week
  var store = props.store
  var color = courseColor(course)
  var rows = periodsOf(timetable)
  var dayKey = dayKeyOfWeek(timetable, week, course.weekday)
  var jumpedPair = React.useState(false)
  var jumped = jumpedPair[0]
  var setJumped = jumpedPair[1]
  var confirmPair = React.useState(false)
  var confirming = confirmPair[0]
  var setConfirming = confirmPair[1]
  var editPair = React.useState(false)
  var editing = editPair[0]
  var setEditing = editPair[1]
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]

  function goTimeline() {
    if (dayKey === '') return
    setError('')
    Promise.resolve(store.setDay(dayKey))
      .then(function () {
        // The tab switch belongs to the panel, not to this view; saying what
        // happened is all this button can promise, and it is what the user needs
        // to know before looking for the row.
        setJumped(true)
      })
      .catch(function (failure) {
        setError(String((failure && failure.message) || failure))
      })
  }

  function remove() {
    if (confirming !== true) {
      setConfirming(true)
      return
    }
    setConfirming(false)
    setError('')
    // The board's key is the course's own id when the host gave it one; the
    // fallback keeps a host-less fixture from deleting the wrong course.
    Promise.resolve(store.timetableRemoveCourse(props.courseKey || courseKey(course, 0)))
      .then(function () {
        if (typeof props.onClose === 'function') props.onClose()
      })
      .catch(function (failure) {
        setError(String((failure && failure.message) || failure))
      })
  }

  return h(
    'section',
    {
      className: 'ot-card ot-card-pad ot-tt-detail',
      style: { '--ot-tt-color': color, borderLeft: '3px solid ' + color },
    },
    h(
      'div',
      { className: 'ot-tt-detailhead' },
      h('b', { className: 'ot-tt-detailname' }, course.name || '未命名课程'),
      h('span', { className: 'ot-tag ot-tag-course' }, '课程表'),
      h('div', { className: 'ot-headspace' }),
      ui.button({ small: true, iconOnly: true, variant: 'ghost', icon: 'close', title: '收起课程详情', onClick: props.onClose }),
    ),
    h(
      'div',
      { className: 'ot-tt-facts' },
      fact('教师', course.teacher || '未填'),
      fact('地点', course.location || '未填'),
      fact('周次', formatWeeks(course)),
      fact('节次', sectionsLabel(course)),
      fact('时间', timeLabelOf(course, rows) || '未排时间'),
      fact('这一天', dayKey === '' ? '学期还没定第一周' : util.formatDay(dayKey) + ' ' + weekdayName(course.weekday) + ' · 第 ' + week + ' 周'),
    ),
    editing
      ? h(CourseForm, {
          store: store,
          course: course,
          onCancel: function () {
            setEditing(false)
          },
          onSaved: function () {
            setEditing(false)
          },
        })
      : null,
    h(
      'div',
      { className: 'ot-tt-actions' },
      ui.button({ small: true, icon: 'calendar', disabled: dayKey === '', onClick: goTimeline }, jumped ? '已在时间轴定位' : '去这一天的时间轴'),
      jumped ? h('span', { className: 'ot-sub' }, '时间轴已经切到这一天；点页签「日程时间轴」就能看到，那节课本身也是一条普通日程。') : null,
      h('div', { className: 'ot-headspace' }),
      ui.button(
        {
          small: true,
          variant: 'ghost',
          icon: 'pen',
          onClick: function () {
            setEditing(!editing)
          },
        },
        editing ? '收起修改' : '改一下',
      ),
      ui.button(
        {
          small: true,
          variant: 'ghost',
          icon: 'close',
          title: '删掉这门课：时间轴上它的每一节也会一起删掉',
          onClick: remove,
        },
        confirming ? '确定删除？' : '删掉这门课',
      ),
    ),
    confirming
      ? h(ui.note, { variant: 'warn' }, '再点一次「确定删除」：这门课在时间轴上展开的每一节都会被删掉；只跳过某一次请去时间轴删那一条。')
      : null,
    error !== '' ? h(ui.note, { variant: 'error' }, error) : null,
  )
}

/* ------------------------------------------------------------- manual course */

function CourseForm(props) {
  var base = props.course || {}
  var addMode = !props.course
  // Only a *first* course added by hand needs the term anchor: with a timetable
  // already in place the dates come from it, and sending a default term would
  // override the term the user confirmed during the import.
  var needsTerm = props.needsTerm === true && addMode
  var defaultTerm = props.defaultTerm || {}
  var sections = sectionsOf(base)
  var namePair = React.useState(String(base.name || ''))
  var name = namePair[0]
  var setName = namePair[1]
  var teacherPair = React.useState(String(base.teacher || ''))
  var teacher = teacherPair[0]
  var setTeacher = teacherPair[1]
  var locationPair = React.useState(String(base.location || ''))
  var location = locationPair[0]
  var setLocation = locationPair[1]
  var weekdayPair = React.useState(Number(base.weekday) >= 1 && Number(base.weekday) <= 7 ? Number(base.weekday) : 1)
  var weekday = weekdayPair[0]
  var setWeekday = weekdayPair[1]
  var fromPair = React.useState(sections.length > 0 ? sections[0] : 1)
  var from = fromPair[0]
  var setFrom = fromPair[1]
  var toPair = React.useState(sections.length > 0 ? sections[sections.length - 1] : 2)
  var to = toPair[0]
  var setTo = toPair[1]
  var weeksPair = React.useState(
    (weeksToText(base.weeks) || '1-16') + (base.parity === 'odd' ? '单' : base.parity === 'even' ? '双' : ''),
  )
  var weeksText = weeksPair[0]
  var setWeeksText = weeksPair[1]
  var mondayPair = React.useState(typeof defaultTerm.weekOneMonday === 'string' ? defaultTerm.weekOneMonday : '')
  var monday = mondayPair[0]
  var setMonday = mondayPair[1]
  var termWeeksPair = React.useState(Number(defaultTerm.totalWeeks) > 0 ? Math.min(30, Math.round(Number(defaultTerm.totalWeeks))) : 18)
  var termWeeks = termWeeksPair[0]
  var setTermWeeks = termWeeksPair[1]
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]
  var busyPair = React.useState(false)
  var busy = busyPair[0]
  var setBusy = busyPair[1]
  var mondayOk = isMondayKey(monday)
  var termWeeksValue = Math.max(1, Math.min(30, Math.round(Number(termWeeks) || 18)))

  function submit() {
    if (busy) return
    if (needsTerm && !mondayOk) {
      setError(
        monday === ''
          ? '还没有课表：先选第 1 周周一（必须是周一）。没有它，周次没法变成日期——这一步不猜。'
          : '第 1 周周一要选周一，否则整学期的日期都会错开。',
      )
      return
    }
    var trimmed = name.trim()
    if (trimmed === '') {
      setError('课名不能空着：课表和时间轴都靠它认这门课。')
      return
    }
    var parsed = parseWeeksText(weeksText)
    if (parsed.error) {
      setError(parsed.error)
      return
    }
    var first = Math.round(Number(from))
    var last = Math.round(Number(to))
    if (!Number.isFinite(first) || !Number.isFinite(last) || first < 1 || last < first || last > 20) {
      setError('节次要写 1–20 之间的数字，而且「从」不能比「到」大。')
      return
    }
    var sectionList = []
    for (var section = first; section <= last; section += 1) sectionList.push(section)
    var course = Object.assign({}, base, {
      name: trimmed,
      teacher: teacher.trim(),
      location: location.trim(),
      weekday: weekday,
      sections: sectionList,
      weeks: parsed.weeks,
      parity: parsed.parity,
    })
    setError('')
    setBusy(true)
    // The term anchor only travels with the first hand-added course; the host
    // uses it to build the timetable this course is the first entry of.
    var term = needsTerm ? { weekOneMonday: monday, totalWeeks: termWeeksValue } : null
    var request = props.course ? props.store.timetableUpdateCourse(course) : props.store.timetableAddCourse(course, term)
    Promise.resolve(request)
      .then(function () {
        setBusy(false)
        if (typeof props.onSaved === 'function') props.onSaved()
      })
      .catch(function (failure) {
        setBusy(false)
        setError(String((failure && failure.message) || failure))
      })
  }

  return h(
    'div',
    { className: 'ot-tt-form' },
    ui.textField({ label: '课名', value: name, placeholder: '例如：示例课程二', onChange: setName }),
    ui.textField({ label: '教师', value: teacher, placeholder: '可不填', onChange: setTeacher }),
    ui.textField({ label: '地点', value: location, placeholder: '例如：A201', onChange: setLocation }),
    field(
      '星期',
      h(
        'select',
        {
          className: 'ot-input',
          value: String(weekday),
          onChange: function (event) {
            setWeekday(Number(event.target.value))
          },
        },
        WEEK_LABELS.map(function (label, index) {
          return h('option', { key: index + 1, value: String(index + 1) }, label)
        }),
      ),
    ),
    field(
      '节次',
      h(
        'span',
        { className: 'ot-tt-sections' },
        h('input', {
          className: 'ot-input ot-input-num',
          type: 'number',
          min: 1,
          max: 20,
          value: from,
          onChange: function (event) {
            setFrom(Number(event.target.value))
          },
        }),
        h('span', { className: 'ot-sub' }, '到'),
        h('input', {
          className: 'ot-input ot-input-num',
          type: 'number',
          min: 1,
          max: 20,
          value: to,
          onChange: function (event) {
            setTo(Number(event.target.value))
          },
        }),
      ),
    ),
    ui.textField({ label: '周次', value: weeksText, placeholder: '1-16 或 1-16单', onChange: setWeeksText }),
    needsTerm
      ? field(
          '第 1 周周一',
          h('input', {
            className: 'ot-input',
            type: 'date',
            value: monday,
            title: '必须是周一：这一学期所有课的日期都由它推算',
            onChange: function (event) {
              setMonday(event.target.value)
            },
          }),
        )
      : null,
    needsTerm ? ui.numberField({ label: '总周数', value: termWeeksValue, min: 1, max: 30, onChange: setTermWeeks }) : null,
    needsTerm && monday === ''
      ? h(ui.note, { variant: 'info' }, '还没有课表，所以还得选「第 1 周周一」：这一学期每一节课的日期都由它推算。不知道就翻一下教务系统的校历——插件不替你猜。')
      : null,
    needsTerm && monday !== '' && !mondayOk ? h(ui.note, { variant: 'warn' }, '第 1 周周一要选周一，否则整学期的日期都会错开。') : null,
    error !== '' ? h(ui.note, { key: 'error', variant: 'error' }, error) : null,
    h(
      'div',
      { className: 'ot-tt-form-actions' },
      ui.button({ key: 'save', variant: 'primary', icon: 'check', disabled: busy || (needsTerm && !mondayOk), onClick: submit }, busy ? '正在保存…' : props.course ? '保存这门课' : '加进课表'),
      ui.button({ key: 'cancel', variant: 'ghost', icon: 'close', onClick: props.onCancel }, '取消'),
      h('span', { className: 'ot-sub' }, '周次写法：1-16、1,3,5-8、1-16单、1-16双。'),
    ),
  )
}

function ManualCourseCard(props) {
  var openPair = React.useState(false)
  var open = openPair[0]
  var setOpen = openPair[1]
  if (!open) {
    return h(
      'div',
      { className: 'ot-tt-manualbar' },
      ui.button(
        {
          small: true,
          variant: 'ghost',
          icon: 'plus',
          onClick: function () {
            setOpen(true)
          },
        },
        '手动加一门课',
      ),
      h('span', { className: 'ot-sub' }, props.needsTerm === true ? '没有文件也能用：填课名、星期、节次和周次；第一次还要选学期起点。' : '没有文件也能用：填课名、星期、节次和周次。'),
    )
  }
  return h(
    'section',
    { className: 'ot-card ot-card-pad ot-tt-manual' },
    h(
      'div',
      { className: 'ot-tt-detailhead' },
      h('b', null, '手动加一门课'),
      h('div', { className: 'ot-headspace' }),
      ui.button(
        {
          small: true,
          variant: 'ghost',
          icon: 'close',
          onClick: function () {
            setOpen(false)
          },
        },
        '取消',
      ),
    ),
    h(CourseForm, {
      store: props.store,
      needsTerm: props.needsTerm === true,
      defaultTerm: props.defaultTerm || null,
      onCancel: function () {
        setOpen(false)
      },
      onSaved: function () {
        setOpen(false)
      },
    }),
  )
}

/* ------------------------------------------------------------ import wizard */

function SourcePicker(props) {
  var state = props.state
  var defaults = importDefaults(state, props.snapshot)
  var cards = SOURCES.map(function (source) {
    return h(
      'button',
      {
        key: source.id,
        type: 'button',
        className: 'ot-tt-source',
        disabled: state.busy !== '',
        onClick: function () {
          props.store.timetableSetStep(source.step)
        },
      },
      h('span', { className: 'ot-tt-source-icon' }, ui.glyph(source.icon, 18)),
      h('span', { className: 'ot-tt-source-title' }, source.title),
      h('span', { className: 'ot-tt-source-desc' }, source.desc),
    )
  })
  return h(
    React.Fragment,
    null,
    h(
      'section',
      { className: 'ot-card ot-card-pad' },
      h('h3', { className: 'ot-card-title' }, h('i', { className: 'ot-dot' }), '导入课表'),
      h(
        'p',
        { className: 'ot-sub' },
        '课表按「第 N 周、星期 X、第 a–b 节」重复，所以导入后会把这一学期展开成一条条普通日程——提醒、完成、改时间都和平时一样；同时这里有一张可以翻周的课表。只有你确认过的课程才会入库。',
      ),
      h('div', { className: 'ot-tt-sources' }, cards),
      h(
        'p',
        { className: 'ot-sub ot-tt-hint' },
        '认不出时优先「粘贴网页源码」：从浏览器整页复制比截图可靠。登录窗口里的验证码 / 扫码 / 短信都交给你，插件不碰密码。',
      ),
      props.allowCancel
        ? h(
            'div',
            { className: 'ot-tt-foot' },
            h('span', { className: 'ot-sub' }, '已经有课表了，再导入一次会按新表重排（不会重复）。'),
            h('div', { className: 'ot-headspace' }),
            ui.button({ small: true, variant: 'ghost', icon: 'close', onClick: props.onCancel }, '返回课表'),
          )
        : null,
    ),
    // The empty state is exactly where a hand-added first course has to collect
    // the term anchor: there is no timetable yet to take it from.
    h(ManualCourseCard, {
      store: props.store,
      needsTerm: true,
      defaultTerm: { weekOneMonday: defaults.weekOneMonday, totalWeeks: defaults.totalWeeks },
    }),
  )
}

/** "3 天前", for when a saved account was written — same wording as the feed. */
function relativeAge(iso) {
  var at = Date.parse(String(iso || ''))
  if (!Number.isFinite(at)) return ''
  var seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return Math.round(seconds / 60) + ' 分钟前'
  if (seconds < 86400) return Math.round(seconds / 3600) + ' 小时前'
  return Math.round(seconds / 86400) + ' 天前'
}

/**
 * The optional account path: type the campus account, let the plugin log in.
 *
 * Everything here is off by default and behind a collapsed `<details>`, because
 * the window flow is the default and a password field must never be the first
 * thing on the page. The form only appears for an adapter that declares a
 * `login` recipe — for any other school the card explains that the window is the
 * way in, instead of offering a button that would be refused.
 *
 * The password never leaves this component except in the request body, and is
 * cleared as soon as the host says the login worked.
 */
function AccountCard(props) {
  var state = props.state
  var account = state.account || {}
  var schools = util.safeArray(props.schools)
  var schoolId = typeof props.schoolId === 'string' ? props.schoolId : ''
  var chosen = null
  for (var i = 0; i < schools.length; i += 1) {
    if (schools[i] && schools[i].id === schoolId) chosen = schools[i]
  }
  var supportsLogin = chosen !== null && chosen.login === true
  var accounts = util.safeArray(account.accounts)
  var saved = null
  for (var j = 0; j < accounts.length; j += 1) {
    if (accounts[j] && accounts[j].schoolId === schoolId) saved = accounts[j]
  }
  var savedUsername = saved !== null && typeof saved.username === 'string' ? saved.username : ''
  var savedAge = saved !== null ? relativeAge(saved.savedAt) : ''
  var usernamePair = React.useState(savedUsername)
  var username = usernamePair[0]
  var setUsername = usernamePair[1]
  var passwordPair = React.useState('')
  var password = passwordPair[0]
  var setPassword = passwordPair[1]
  var rememberPair = React.useState(false)
  var remember = rememberPair[0]
  var setRemember = rememberPair[1]
  var busy = state.busy !== ''
  var accountBusy = account.busy === 'account'

  // The remembered username is the whole point of remembering it: prefill it
  // once the host reports it, and clear the field when the school changes to one
  // with nothing saved.
  React.useEffect(
    function () {
      setUsername(savedUsername)
    },
    [savedUsername],
  )
  // A password belongs to one school; carrying it across a switch would try it
  // against the wrong site.
  React.useEffect(
    function () {
      setPassword('')
    },
    [schoolId],
  )

  function login(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    if (busy || supportsLogin !== true || schoolId === '') return
    if (typeof props.store.timetableAccountLogin !== 'function') return
    void props.store
      .timetableAccountLogin({
        schoolId: schoolId,
        username: username.trim(),
        password: password,
        remember: remember === true,
      })
      .then(function (payload) {
        // The host has the password (or chose not to keep it); the page has no
        // reason to hold it for the rest of the session.
        if (payload && payload.ok === true) setPassword('')
      })
      .catch(function () {
        /* the slice carries the readable error */
      })
  }

  function forget() {
    if (busy || saved === null) return
    if (typeof props.store.timetableAccountClear !== 'function') return
    void Promise.resolve(props.store.timetableAccountClear(schoolId)).catch(function () {
      /* the slice carries the readable error */
    })
  }

  return h(
    'details',
    {
      className: 'ot-tt-account',
      // A remembered account is worth showing without a click; with nothing
      // saved, the password form stays out of the way until asked for.
      open: saved !== null,
    },
    h(
      'summary',
      { className: 'ot-tt-account-head' },
      '账号直连',
      h('span', { className: 'ot-tt-account-tag' }, '可选'),
    ),
    h(
      'div',
      { className: 'ot-tt-account-body' },
      h(
        'p',
        { className: 'ot-sub ot-tt-account-note' },
        '勾选「记住账号」后，插件才会保存这份账号；不保存时只用于这一次，也不会在后台自动同步。',
      ),
      supportsLogin
        ? h(
            'form',
            { className: 'ot-tt-account-form', onSubmit: login },
            field(
              '账号',
              h('input', {
                className: 'ot-input',
                type: 'text',
                value: username,
                autoComplete: 'off',
                placeholder: '学号 / 教务账号',
                onChange: function (event) {
                  setUsername(event.target.value)
                },
              }),
            ),
            field(
              '密码',
              h('input', {
                className: 'ot-input',
                type: 'password',
                value: password,
                autoComplete: 'off',
                placeholder: '只用于这一次登录',
                onChange: function (event) {
                  setPassword(event.target.value)
                },
              }),
            ),
            h(
              'div',
              { className: 'ot-tt-account-row' },
              ui.switchRow({ label: '记住账号（本机 DPAPI 加密，默认不保存）', checked: remember, onChange: setRemember }),
              h('div', { className: 'ot-headspace' }),
              ui.button(
                {
                  variant: 'primary',
                  icon: 'orbit',
                  disabled: busy || username.trim() === '' || password === '',
                  onClick: login,
                },
                accountBusy ? '正在登录…' : '登录并读取',
              ),
            ),
          )
        : h(
            'p',
            { className: 'ot-sub ot-tt-account-note' },
            (chosen !== null ? '「' + chosen.name + '」' : '这个学校适配器') + '没有直连登录，请用上面的浏览器窗口。',
          ),
      saved !== null
        ? h(
            'div',
            { className: 'ot-tt-account-row ot-tt-account-saved' },
            h(
              'span',
              null,
              '已记住：' +
                (saved.username !== '' ? saved.username : '（没有用户名）') +
                (savedAge !== '' ? ' · 保存于 ' + savedAge : ''),
            ),
            h('div', { className: 'ot-headspace' }),
            ui.button({ small: true, variant: 'ghost', icon: 'close', disabled: busy, onClick: forget }, '清除账号'),
          )
        : null,
      h(
        'p',
        { className: 'ot-sub ot-tt-account-note' },
        '密码只在本机密文保存（DPAPI），只有当前 Windows 账户能解开；需要验证码 / 扫码 / 短信时请用上面的窗口登录。',
      ),
      account.error !== '' ? h(ui.note, { variant: 'warn' }, account.error) : null,
    ),
  )
}

function WebSource(props) {
  var state = props.state
  var defaults = importDefaults(state, props.snapshot)
  var schools = util.safeArray(defaults.schools)
  var initial = defaults.browserUrl !== '' ? defaults.browserUrl : DEFAULT_BROWSER_URL
  var urlPair = React.useState(initial)
  var url = urlPair[0]
  var setUrl = urlPair[1]
  var browser = state.browser
  var detected = browser && browser.school ? browser.school : null
  var initialSchool = detected && detected.id ? detected.id : schools.length === 1 ? schools[0].id : ''
  var schoolPair = React.useState(initialSchool)
  var schoolId = schoolPair[0]
  var setSchoolId = schoolPair[1]
  var busy = state.busy !== ''
  /**
   * Which school the account card talks to.
   *
   * The select above is the single choice for both paths, but it starts empty
   * when several adapters exist and the browser has not identified one yet — the
   * account card still has to name a school, so it falls back to the first
   * adapter, exactly as the address box already opens on the host's default.
   */
  var accountSchoolId = schoolId || (detected && detected.id ? detected.id : '') || (schools[0] ? schools[0].id : '')

  /**
   * Choosing a school fills the address box from its adapter.
   *
   * This is the visible half of the registry: a built-in campus and a custom
   * entry from `config.json` are the same kind of choice, and neither asks the
   * user to remember a URL.
   */
  function pickSchool(id) {
    setSchoolId(id)
    for (var i = 0; i < schools.length; i += 1) {
      if (schools[i] && schools[i].id === id && typeof schools[i].mainUrl === 'string' && schools[i].mainUrl !== '') {
        setUrl(schools[i].mainUrl)
        return
      }
    }
  }

  function open() {
    var target = url.trim()
    void props.store.timetableOpenBrowser(target).catch(function () {
      /* the slice carries the readable error */
    })
  }

  function capture() {
    void props.store.timetableCapture().catch(function () {
      /* the slice carries the readable error */
    })
  }

  return h(
    'section',
    { className: 'ot-card ot-card-pad' },
    h('h3', { className: 'ot-card-title' }, h('i', { className: 'ot-dot' }), '从教务网站读取'),
    h(
      'p',
      { className: 'ot-sub' },
      '点下面第一个按钮会弹出一个真实的浏览器窗口：在里面登录教务系统（扫码、短信、滑块都在那个窗口里完成），登录好了回到这里点「我已登录，读取课表」。插件不会碰密码，也不会保存它。',
    ),
    h(
      'div',
      { className: 'ot-tt-webform' },
      schools.length > 1
        ? field(
            '学校适配器',
            h(
              'select',
              {
                className: 'ot-input',
                value: schoolId,
                onChange: function (event) {
                  pickSchool(event.target.value)
                },
              },
              schools.map(function (school) {
                return h('option', { key: school.id, value: school.id }, school.name + (school.custom ? '（自定义）' : ''))
              }),
            ),
          )
        : null,
      field(
        '课表地址',
        h('input', {
          className: 'ot-input',
          type: 'text',
          value: url,
          placeholder: 'https://…（教务系统 / 我的课表页面）',
          onChange: function (event) {
            setUrl(event.target.value)
          },
        }),
      ),
      h(
        'div',
        { className: 'ot-tt-actions' },
        ui.button({ variant: 'primary', icon: 'orbit', disabled: busy, onClick: open }, busy && state.busy === 'open' ? '正在启动窗口…' : '打开浏览器窗口'),
        ui.button({ variant: 'ghost', icon: 'refresh', disabled: busy, onClick: capture }, busy && state.busy === 'capture' ? '正在读课表…' : '我已登录，读取课表'),
        browser && browser.running === true
          ? ui.button(
              {
                variant: 'ghost',
                icon: 'close',
                disabled: busy,
                onClick: function () {
                  void props.store.timetableCloseBrowser().catch(function () {})
                },
              },
              '关闭窗口',
            )
          : null,
      ),
    ),
    browser !== null && browser !== undefined
      ? h(
          'div',
          { className: 'ot-tt-browser' },
          h('span', { className: 'ot-tt-dot', 'data-running': browser.running ? 'true' : 'false' }),
          h('span', null, browser.running ? '读取窗口正在运行' : '读取窗口已关闭'),
          detected && detected.name ? h('b', { className: 'ot-tt-browser-title' }, '已识别：' + detected.name) : null,
          browser.title ? h('b', { className: 'ot-tt-browser-title' }, browser.title) : null,
          browser.url ? h('span', { className: 'ot-tt-url', title: browser.url }, browser.url) : null,
        )
      : null,
    h(
      'p',
      { className: 'ot-sub ot-tt-hint' },
      '共用的浏览器档案和「网络 DDL」是同一份：教务和课程平台只需要登录一次。窗口闲置一小时会自动关闭。',
    ),
    schools.length <= 1
      ? h(
          'p',
          { className: 'ot-sub ot-tt-hint' },
          (schools[0] ? '内置学校适配器：' + schools[0].name + '。' : '') +
            '换学校可以在 config.json 的 timetable.schools 里加一条（字段见 README），也可以直接用「粘贴网页源码」——任何学校都能走那条路。',
        )
      : null,
    h(AccountCard, { store: props.store, state: state, schools: schools, schoolId: accountSchoolId }),
    h(
      'div',
      { className: 'ot-tt-foot' },
      h('div', { className: 'ot-headspace' }),
      ui.button({ small: true, variant: 'ghost', icon: 'chevron-left', onClick: function () { props.store.timetableSetStep('idle') } }, '返回重选'),
    ),
  )
}

function PasteSource(props) {
  var state = props.state
  var textPair = React.useState('')
  var text = textPair[0]
  var setText = textPair[1]
  var htmlPair = React.useState('')
  var html = htmlPair[0]
  var setHtml = htmlPair[1]
  var icsPair = React.useState('')
  var ics = icsPair[0]
  var setIcs = icsPair[1]
  var fileNamePair = React.useState('')
  var fileName = fileNamePair[0]
  var setFileName = fileNamePair[1]
  var localErrorPair = React.useState('')
  var localError = localErrorPair[0]
  var setLocalError = localErrorPair[1]
  var busy = state.busy !== ''

  function clearCaptured() {
    setHtml('')
    setIcs('')
    setFileName('')
    setText('')
  }

  /**
   * `paste` carries two flavours: the plain text and the real HTML table the
   * browser copied. When HTML is present it wins — "从网页复制的课表" *is* a
   * table, and the parser's grid recognition is far more reliable than reading
   * the flattened text. The textarea then shows a capture chip instead of a
   * stale text blob, so a second paste cannot silently mix the two.
   */
  function handlePaste(event) {
    var data = event && event.clipboardData
    if (!data) return
    var asHtml = ''
    var asText = ''
    try {
      asHtml = data.getData('text/html') || ''
      asText = data.getData('text/plain') || ''
    } catch (error) {
      return
    }
    if (asHtml.trim() === '') return
    event.preventDefault()
    setHtml(asHtml)
    setText(asText)
    setIcs('')
    setFileName('')
    setLocalError('')
  }

  function pickFile(event) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null
    if (!file) return
    var ext = fileExtension(file.name)
    readTextFile(
      file,
      function (content) {
        setLocalError('')
        setFileName(file.name)
        if (ext === 'ics') {
          setIcs(content)
          setHtml('')
          setText('')
        } else if (ext === 'html' || ext === 'htm') {
          setHtml(content)
          setIcs('')
          setText('')
        } else {
          setText(content)
          setHtml('')
          setIcs('')
        }
      },
      setLocalError,
    )
  }

  function analyze() {
    if (busy) return
    var plain = text.trim()
    var sourceHtml = html.trim()
    var sourceIcs = ics.trim()
    if (sourceHtml === '' && sourceIcs === '' && plain === '') {
      setLocalError('先粘贴课表内容，或者选一个 .html / .ics / .txt 文件。')
      return
    }
    // An .ics pasted as text is still an .ics: the parser should get the real
    // shape rather than a text blob it has to guess about.
    if (sourceHtml === '' && sourceIcs === '' && /BEGIN:VCALENDAR/i.test(plain)) sourceIcs = plain
    setLocalError('')
    var body = { kind: sourceIcs !== '' ? 'ics' : sourceHtml !== '' ? 'html' : 'text' }
    if (sourceIcs !== '') body.ics = sourceIcs
    else if (sourceHtml !== '') body.html = sourceHtml
    else body.text = text
    void props.store.timetableAnalyze(body).catch(function () {
      /* the slice carries the readable error */
    })
  }

  var captured = sourceSummary(html, ics, fileName)
  return h(
    'section',
    { className: 'ot-card ot-card-pad' },
    h('h3', { className: 'ot-card-title' }, h('i', { className: 'ot-dot' }), '粘贴网页源码 / 课表文本 / ICS'),
    h(
      'p',
      { className: 'ot-sub' },
      '在教务系统的课表页上 Ctrl+A、Ctrl+C，然后粘到下面的框里：从浏览器复制会带上真正的表格源码，识别最准。也可以选一个 .html / .ics / .txt 文件。',
    ),
    html !== '' || ics !== ''
      ? h(
          'div',
          { className: 'ot-tt-captured' },
          ui.glyph('check', 13),
          h('span', null, captured),
          ui.button({ small: true, variant: 'ghost', icon: 'close', onClick: clearCaptured }, '清除'),
        )
      : h('textarea', {
          className: 'ot-input ot-tt-paste',
          value: text,
          placeholder: '在这里 Ctrl+V 粘贴课表页 / 课表文本 / ICS 内容…\n\n也认这种行：示例课程二 | 周一 1-2节 | 1-16周 | A201 | 张三',
          onPaste: handlePaste,
          onChange: function (event) {
            setText(event.target.value)
          },
        }),
    h(
      'div',
      { className: 'ot-tt-actions' },
      h('input', {
        className: 'ot-tt-file',
        type: 'file',
        accept: '.html,.htm,.ics,.txt,text/html,text/calendar,text/plain',
        onChange: pickFile,
      }),
      fileName !== '' ? h('span', { className: 'ot-tag' }, fileName) : null,
      h('div', { className: 'ot-headspace' }),
      ui.button({ variant: 'ghost', icon: 'close', onClick: function () { props.store.timetableSetStep('idle') } }, '返回重选'),
      ui.button({ variant: 'primary', icon: 'spark', disabled: busy, onClick: analyze }, busy && state.busy === 'analyze' ? '正在解析…' : '解析'),
    ),
    localError !== '' ? h(ui.note, { variant: 'error' }, localError) : null,
    h('p', { className: 'ot-sub ot-tt-hint' }, '认不出的版式会退回到「让模型读」，返回的课程仍要你逐门确认，不会直接进时间轴。'),
  )
}

/** The capture chip's sentence: what exactly was read, not just "有内容". */
function sourceSummary(html, ics, fileName) {
  if (ics !== '') return '已读取 ICS 日历内容' + (fileName ? '（' + fileName + '）' : '') + '，共 ' + ics.length + ' 字符'
  if (html !== '') return '已抓到网页源码 ' + html.length + ' 字符' + (fileName ? '（' + fileName + '）' : '') + '，会按表格识别'
  return ''
}

function DocumentSource(props) {
  var state = props.state
  var fileNamePair = React.useState('')
  var fileName = fileNamePair[0]
  var setFileName = fileNamePair[1]
  var base64Pair = React.useState('')
  var base64 = base64Pair[0]
  var setBase64 = base64Pair[1]
  var sizePair = React.useState(0)
  var size = sizePair[0]
  var setSize = sizePair[1]
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]
  var busy = state.busy !== ''

  function pickFile(event) {
    var file = event && event.target && event.target.files ? event.target.files[0] : null
    if (!file) return
    var ext = fileExtension(file.name)
    if (DOCUMENT_EXTS.indexOf(ext) < 0) {
      setError('只认 png / jpg / webp / pdf / docx。其它格式请先「粘贴网页源码」。')
      return
    }
    readBinaryFile(
      file,
      function (content) {
        setError('')
        setFileName(file.name)
        setBase64(content)
        setSize(file.size || 0)
      },
      setError,
    )
  }

  function analyze() {
    if (busy) return
    if (fileName === '' || base64 === '') {
      setError('先选一个文件。')
      return
    }
    setError('')
    void props.store.timetableAnalyze({ fileName: fileName, base64: base64 }).catch(function () {
      /* the slice carries the readable error */
    })
  }

  return h(
    'section',
    { className: 'ot-card ot-card-pad' },
    h('h3', { className: 'ot-card-title' }, h('i', { className: 'ot-dot' }), '截图 / 文档'),
    h('p', { className: 'ot-sub' }, '课表截图、教务系统导出的 PDF、Word 都行。图片要拍得清楚、带上表头；PDF / Word 有文字层会更准。读完仍然要你勾选确认，不会直接进时间轴。'),
    h(
      'div',
      { className: 'ot-tt-actions' },
      h('input', {
        className: 'ot-tt-file',
        type: 'file',
        accept: '.png,.jpg,.jpeg,.webp,.pdf,.docx,image/png,image/jpeg,image/webp,application/pdf',
        onChange: pickFile,
      }),
      fileName !== '' ? h('span', { className: 'ot-tag' }, fileName + (size > 0 ? ' · ' + Math.round(size / 1024) + ' kB' : '')) : null,
      h('div', { className: 'ot-headspace' }),
      ui.button({ variant: 'ghost', icon: 'close', onClick: function () { props.store.timetableSetStep('idle') } }, '返回重选'),
      ui.button({ variant: 'primary', icon: 'robot', disabled: busy || fileName === '', onClick: analyze }, busy && state.busy === 'analyze' ? 'AI 正在读…' : '交给 AI 读'),
    ),
    error !== '' ? h(ui.note, { variant: 'error' }, error) : null,
    h('p', { className: 'ot-sub ot-tt-hint' }, '图片和 PDF 会交给当前配置的模型；模型不可用时会直接说明，而不是假装「这学期没课」。'),
  )
}

/**
 * The confirmation step: what was read, and the term settings that decide when
 * every session lands.
 *
 * Nothing here is a formality. The courses are ticked by default but editable,
 * because a parser that misreads one cell should not force a re-import of the
 * whole term. The first Monday is *required*: guessing it moves the entire
 * semester by a week, and that is the one mistake this screen exists to prevent.
 */
function PreviewCard(props) {
  var state = props.state
  var plan = props.plan || {}
  var store = props.store
  var courses = util.safeArray(plan.courses)
  var warnings = util.safeArray(plan.warnings)
  var skipped = util.safeArray(plan.skipped)
  var term = plan.term || {}
  var busy = state.busy !== ''

  var selectedPair = React.useState({})
  var selected = selectedPair[0]
  var setSelected = selectedPair[1]
  var namePair = React.useState(String(term.name || ''))
  var termName = namePair[0]
  var setTermName = namePair[1]
  var mondayPair = React.useState(typeof term.weekOneMonday === 'string' ? term.weekOneMonday : '')
  var monday = mondayPair[0]
  var setMonday = mondayPair[1]
  var totalPair = React.useState(Number(term.totalWeeks) > 0 ? Number(term.totalWeeks) : 16)
  var totalWeeks = totalPair[0]
  var setTotalWeeks = totalPair[1]
  var periodsPair = React.useState(function () {
    return util.safeArray(plan.periods).map(function (period) {
      var index = Number(period && period.index)
      return {
        index: Number.isFinite(index) && index > 0 ? index : 1,
        label: typeof (period && period.label) === 'string' && period.label !== '' ? period.label : '第' + (Number.isFinite(index) ? index : 1) + '节',
        start: typeof (period && period.start) === 'string' ? period.start : '',
        end: typeof (period && period.end) === 'string' ? period.end : '',
      }
    })
  })
  var periods = periodsPair[0]
  var setPeriods = periodsPair[1]
  var openPeriodsPair = React.useState(false)
  var periodsOpen = openPeriodsPair[0]
  var setPeriodsOpen = openPeriodsPair[1]

  function isTicked(course, index) {
    return selected[courseKey(course, index)] !== false
  }

  function toggle(course, index) {
    var key = courseKey(course, index)
    var next = Object.assign({}, selected)
    next[key] = !isTicked(course, index)
    setSelected(next)
  }

  function selectAll(include) {
    var next = {}
    if (!include) {
      courses.forEach(function (course, index) {
        next[courseKey(course, index)] = false
      })
    }
    setSelected(next)
  }

  function updatePeriod(index, patch) {
    setPeriods(
      periods.map(function (period) {
        return period.index === index ? Object.assign({}, period, patch) : period
      }),
    )
  }

  var chosen = []
  courses.forEach(function (course, index) {
    if (isTicked(course, index)) chosen.push(course)
  })
  var sectionsPerWeek = 0
  courses.forEach(function (course) {
    sectionsPerWeek += sectionsOf(course).length
  })
  var statsLine =
    '读到 ' + courses.length + ' 门课 · ' + sectionsPerWeek + ' 节 / 周' + (skipped.length > 0 ? ' · 跳过 ' + skipped.length + ' 条' : '') + (warnings.length > 0 ? ' · ' + warnings.length + ' 条提示' : '')
  var totalWeeksValue = Math.max(1, Math.min(30, Math.round(Number(totalWeeks) || 16)))
  var canCommit = busy !== true && chosen.length > 0 && monday !== ''

  function submit() {
    if (!canCommit) return
    var body = {
      courses: chosen,
      term: { name: termName.trim(), weekOneMonday: monday, totalWeeks: totalWeeksValue },
      periods: periods,
      source: commitSource(plan),
      sourceLabel: (plan.source && plan.source.label) || '',
      sourceUrl: (plan.source && plan.source.url) || '',
    }
    void store
      .timetableCommit(body)
      .then(function (payload) {
        if (payload && payload.ok !== false && typeof props.onImported === 'function') props.onImported()
      })
      .catch(function () {
        /* the slice carries the readable error, shown in this card's footer */
      })
  }

  return h(
    'section',
    { className: 'ot-card ot-card-pad ot-tt-preview' },
    h(
      'h3',
      { className: 'ot-card-title' },
      h('i', { className: 'ot-dot' }),
      '确认要导入的课表',
      h('span', { className: 'ot-tt-stats' }, statsLine),
    ),
    warnings.length > 0
      ? h(
          ui.note,
          { variant: 'warn' },
          h(
            'div',
            null,
            h('b', null, '解析时有这些提示：'),
            warnings.map(function (text, index) {
              return h('div', { key: 'w' + index }, '· ' + text)
            }),
          ),
        )
      : null,
    skipped.length > 0
      ? h(
          'details',
          { className: 'ot-tt-warnings' },
          h('summary', null, '跳过的 ' + skipped.length + ' 条（没读出课程名 / 不属于你的课）'),
          skipped.map(function (entry, index) {
            return h('div', { key: 's' + index, className: 'ot-sub' }, '· ' + String((entry && entry.reason) || '没认出') + (entry && entry.sample ? '：' + String(entry.sample).slice(0, 80) : ''))
          }),
        )
      : null,
    h(
      'div',
      { className: 'ot-tt-termform' },
      ui.textField({ label: '学期名', value: termName, placeholder: '例如：2026-2027 学年第一学期', onChange: setTermName }),
      field(
        '第 1 周周一',
        h('input', {
          className: 'ot-input',
          type: 'date',
          value: monday,
          onChange: function (event) {
            setMonday(event.target.value)
          },
        }),
      ),
      ui.numberField({ label: '总周数', value: totalWeeksValue, min: 1, max: 30, onChange: setTotalWeeks }),
    ),
    monday === ''
      ? h(
          ui.note,
          { variant: 'warn' },
          '第一周周一是空的：它决定每一节课落在哪一天，猜错会把整学期挪一周——所以必须由你确认，读不出来时这里就是空的。填上之前不能导入。',
        )
      : null,
    h(
      'div',
      { className: 'ot-tt-planhead' },
      h('b', null, '课程（' + chosen.length + ' / ' + courses.length + ' 门会导入）'),
      h('div', { className: 'ot-headspace' }),
      ui.button({ small: true, variant: 'ghost', onClick: function () { selectAll(true) } }, '全选'),
      ui.button({ small: true, variant: 'ghost', onClick: function () { selectAll(false) } }, '全不选'),
    ),
    h(
      'div',
      { className: 'ot-tt-planrows' },
      courses.map(function (course, index) {
        var ticked = isTicked(course, index)
        var meta = weekdayName(course.weekday) + ' · ' + sectionsLabel(course) + ' · ' + formatWeeks(course) + (course.location ? ' · ' + course.location : '') + (course.teacher ? ' · ' + course.teacher : '')
        return h(
          'label',
          { key: courseKey(course, index), className: util.cx('ot-tt-planrow', ticked ? null : 'ot-tt-planrow-off') },
          h('input', {
            type: 'checkbox',
            checked: ticked,
            onChange: function () {
              toggle(course, index)
            },
          }),
          h('span', { className: 'ot-tt-planname', title: course.name || '' }, course.name || '（没有课程名）'),
          h('span', { className: 'ot-tt-planmeta', title: meta }, meta),
        )
      }),
    ),
    periods.length > 0
      ? h(
          'div',
          { className: 'ot-tt-periods' },
          h(
            'button',
            {
              type: 'button',
              className: 'ot-tt-periods-toggle',
              onClick: function () {
                setPeriodsOpen(!periodsOpen)
              },
            },
            (periodsOpen ? '收起' : '展开') + '节次时间（可改，' + periods.length + ' 节）',
          ),
          periodsOpen
            ? h(
                'div',
                { className: 'ot-tt-periodrows' },
                periods.map(function (period) {
                  return h(
                    'div',
                    { key: 'period-' + period.index, className: 'ot-tt-periodrow' },
                    h('span', { className: 'ot-tt-periodlabel' }, period.label || '第' + period.index + '节'),
                    h('input', {
                      className: 'ot-input ot-tt-time',
                      type: 'time',
                      value: period.start,
                      onChange: function (event) {
                        updatePeriod(period.index, { start: event.target.value })
                      },
                    }),
                    h('span', { className: 'ot-sub' }, '–'),
                    h('input', {
                      className: 'ot-input ot-tt-time',
                      type: 'time',
                      value: period.end,
                      onChange: function (event) {
                        updatePeriod(period.index, { end: event.target.value })
                      },
                    }),
                  )
                }),
              )
            : h(
                'div',
                { className: 'ot-sub ot-tt-periodsummary' },
                periods
                  .map(function (period) {
                    return (period.label || '第' + period.index + '节') + ' ' + (period.start || '--:--') + '–' + (period.end || '--:--')
                  })
                  .join('；'),
              ),
        )
      : h(ui.note, { variant: 'info' }, '这次没读到节次时间；导入后按学校默认节次显示，也可以在课表详情里改。'),
    props.error !== '' ? h(ui.note, { variant: 'error' }, props.error) : null,
    h(
      'div',
      { className: 'ot-tt-foot' },
      h('span', { className: 'ot-sub' }, '勾选的课程会按「第一周周一 + 周次 + 星期 + 节次」展开成一条条独立日程；以后重新导入课表会整体重排，不会重复。'),
      h('div', { className: 'ot-headspace' }),
      ui.button({ variant: 'ghost', icon: 'chevron-left', onClick: props.onBack }, '返回重选'),
      ui.button({ variant: 'primary', icon: 'check', disabled: !canCommit, title: monday === '' ? '先填第一周周一' : '写进时间轴并展开这一学期', onClick: submit }, busy && state.busy === 'commit' ? '正在导入…' : '导入 ' + chosen.length + ' 门课'),
    ),
  )
}

/** Map a plan's source kind onto `runtime.timetable.source`. */
function commitSource(plan) {
  var kind = String((plan && plan.source && plan.source.kind) || '')
  if (kind === 'html' || kind === 'ics' || kind === 'ai' || kind === 'web' || kind === 'document') return kind
  return 'paste'
}

/** The wizard: one step of the import flow at a time, in the same tab. */
function ImportWizard(props) {
  var state = props.state
  var step = state.step || 'idle'
  if (step === 'preview' && state.plan) {
    return h(PreviewCard, {
      store: props.store,
      state: state,
      plan: state.plan,
      error: state.error,
      onBack: function () {
        props.store.timetableSetStep('idle')
      },
      onImported: props.onImported,
    })
  }
  if (step === 'web') return h(WebSource, { store: props.store, state: state, snapshot: props.snapshot })
  if (step === 'paste') return h(PasteSource, { store: props.store, state: state })
  if (step === 'document') return h(DocumentSource, { store: props.store, state: state })
  return h(SourcePicker, {
    store: props.store,
    state: state,
    snapshot: props.snapshot,
    allowCancel: props.allowCancel === true,
    onCancel: props.onCancel,
  })
}

/* -------------------------------------------------------------------- board */

/**
 * The tab when a timetable exists: toolbar, grid, unscheduled list, detail.
 *
 * Paging weeks is local (`weekOverride`), so the grid answers immediately and
 * the host is never asked to re-derive anything: the timetable it already
 * imported is the whole truth.
 */
function TimetableBoard(props) {
  var store = props.store
  var state = props.state
  var snapshot = props.snapshot || {}
  var timetable = timetableOf(state)
  var courses = coursesOf(timetable)
  var todayKey = todayKeyOf(snapshot)
  var week = resolveWeek(timetable, todayKey, state.weekOverride)
  var totalWeeks = totalWeeksOf(timetable)
  var defaults = importDefaults(state, snapshot)
  var settings = (snapshot.settings && snapshot.settings.timetable) || {}
  // The host's GET is the newer source for the weekend rule; settings are the
  // fallback, so the grid follows the same rule whichever half knows it.
  if (settings.showWeekends === undefined || settings.showWeekends === null || settings.showWeekends === '') {
    settings = Object.assign({}, settings, { showWeekends: defaults.showWeekends })
  }
  var term = (timetable && timetable.term) || {}
  // An older store has no account slice: the board then behaves exactly as it
  // did before the optional switch existed, with no button and no request.
  var account = state.account || {}
  // The overlay is a view choice, not stored state: hiding it must not make the
  // host re-derive anything, and it defaults to ON because "what else is on this
  // week" is the question the board exists to answer.
  var showOtherPair = React.useState(true)
  var showOther = showOtherPair[0]
  var setShowOther = showOtherPair[1]
  /**
   * The overlay's rows for a week the snapshot does not carry.
   *
   * Local view state on purpose: the store owns the schedule, not "which week
   * the grid happens to be showing". `monday` rides in the value so a response
   * that lands after the user paged on is ignored instead of painting the wrong
   * week. While it loads — and if the read fails — `snapshot.week` stays the
   * instant fallback and the grid keeps drawing whatever it already had.
   */
  var snapshotWeekDays = util.safeArray(snapshot.week)
  var mondayKey = dayKeyOfWeek(timetable, week, 1)
  var needsWeekFetch = mondayKey !== '' && !weekCoveredBy(snapshotWeekDays, timetable, week)
  var overlayPair = React.useState({ monday: '', days: null })
  var overlay = overlayPair[0]
  var setOverlay = overlayPair[1]
  React.useEffect(function () {
    if (!needsWeekFetch) return undefined
    var cancelled = false
    fetchWeekItems(mondayKey).then(
      function (days) {
        if (!cancelled) setOverlay({ monday: mondayKey, days: days })
      },
      function () {
        // Silent on purpose: the grid still has its courses, and an error note
        // over a week the user is only browsing is noise.
        if (!cancelled) setOverlay({ monday: mondayKey, days: null })
      },
    )
    return function () {
      cancelled = true
    }
  }, [mondayKey, needsWeekFetch])
  var weekDays = overlayDaysFor(snapshotWeekDays, mondayKey, needsWeekFetch, overlay)
  var otherCount = otherItemsCount(timetable, week, settings, weekDays)

  var activeCourses = courses.filter(function (course) {
    return validWeeks(course).indexOf(week) >= 0
  })
  var unscheduled = courses.filter(function (course) {
    return sectionsOf(course).length === 0
  })
  var selectedCourse = null
  var selectedKey = state.selectedCourseId || ''
  for (var i = 0; i < courses.length; i += 1) {
    if (courseKey(courses[i], i) === selectedKey) selectedCourse = courses[i]
  }

  function select(key) {
    store.timetableSelectCourse(store.get().timetable.selectedCourseId === key ? '' : key)
  }

  return h(
    React.Fragment,
    null,
    h(
      'section',
      { className: 'ot-card ot-card-pad ot-tt-board' },
      h(
        'div',
        { className: 'ot-tt-toolbar' },
        h(
          'div',
          { className: 'ot-tt-term' },
          h('b', { title: term.name || '' }, term.name || '课表'),
          h('span', { className: 'ot-sub' }, '第 ' + week + ' 周 / 共 ' + totalWeeks + ' 周'),
        ),
        ui.button({
          small: true,
          iconOnly: true,
          icon: 'chevron-left',
          title: '上一周',
          ariaLabel: '上一周',
          disabled: week <= 1,
          onClick: function () {
            store.timetableSetWeek(week - 1)
          },
        }),
        ui.button({
          small: true,
          iconOnly: true,
          icon: 'chevron-right',
          title: '下一周',
          ariaLabel: '下一周',
          disabled: week >= totalWeeks,
          onClick: function () {
            store.timetableSetWeek(week + 1)
          },
        }),
        ui.button(
          {
            small: true,
            icon: 'clock',
            title: '回到本周',
            disabled: state.weekOverride === null,
            onClick: function () {
              store.timetableSetWeek(null)
            },
          },
          '本周',
        ),
        ui.button(
          {
            small: true,
            variant: showOther ? 'primary' : 'ghost',
            icon: 'expand',
            title: showOther ? '隐藏课表里课程之外的其他安排' : '在课表里显示课程之外的其他安排（虚线块）',
            onClick: function () {
              setShowOther(!showOther)
            },
          },
          '其他安排',
        ),
        h('div', { className: 'ot-headspace' }),
        h(
          'span',
          { className: 'ot-sub ot-tt-count' },
          '课表 ' + courses.length + ' 门 · 本周 ' + activeCourses.length + ' 节' + (otherCount > 0 ? ' · 其他 ' + otherCount + ' 条' : ''),
        ),
        /**
         * The one-click update, offered only when the host says it can work:
         * a remembered account *and* a confirmed term anchor. Both are the
         * host's to decide, so this side never guesses — and a click that would
         * be refused is never on screen.
         */
        account.canQuick === true
          ? ui.button(
              {
                small: true,
                icon: 'refresh',
                title: '用记住的账号重新登录并同步本学期课表；不弹确认',
                disabled: state.busy !== '',
                onClick: function () {
                  if (typeof store.timetableQuickUpdate === 'function') void store.timetableQuickUpdate()
                },
              },
              state.busy === 'quick' ? '正在更新…' : '一键更新',
            )
          : null,
        ui.button({ small: true, variant: 'primary', icon: 'refresh', onClick: props.onImport }, '导入 / 更新课表'),
      ),
      h(TimetableGrid, {
        timetable: timetable,
        week: week,
        todayKey: todayKey,
        settings: settings,
        selectedCourseId: selectedKey,
        onSelect: select,
        weekDays: weekDays,
        showEvents: showOther,
        // Jumping to the day is the whole point of drawing an event here: the
        // week says *when*, the timeline is where it can be read and edited.
        onPickDay: function (dayKey) {
          if (typeof dayKey === 'string' && dayKey !== '' && typeof store.setDay === 'function') void store.setDay(dayKey)
        },
      }),
      unscheduled.length > 0
        ? h(
            'div',
            { className: 'ot-tt-unscheduled' },
            h('div', { className: 'ot-sub' }, '未排节次（ICS 里只有日期，或原表没给节次）：这些课仍会进时间轴，只是课表网格里没有位置。'),
            h(
              'div',
              { className: 'ot-tt-unsched-row' },
              unscheduled.map(function (course, index) {
                var key = courseKey(course, index)
                return h(
                  'button',
                  {
                    key: key,
                    type: 'button',
                    className: util.cx('ot-tt-unsched', key === selectedKey ? 'ot-tt-block-on' : null),
                    style: { '--ot-tt-color': courseColor(course), borderLeftColor: courseColor(course) },
                    title: weekdayName(course.weekday) + ' · ' + formatWeeks(course) + (course.location ? ' · ' + course.location : ''),
                    onClick: function () {
                      select(key)
                    },
                  },
                  h('span', { className: 'ot-tt-block-name' }, course.name || '未命名课程'),
                  h('span', { className: 'ot-tt-block-place' }, weekdayName(course.weekday) + ' · ' + formatWeeks(course)),
                )
              }),
            ),
          )
        : null,
      selectedCourse !== null
        ? h(CourseDetail, {
            key: 'detail-' + selectedKey,
            store: store,
            timetable: timetable,
            week: week,
            course: selectedCourse,
            courseKey: selectedKey,
            onClose: function () {
              store.timetableSelectCourse('')
            },
          })
        : h('p', { className: 'ot-sub ot-tt-hint' }, '点任意课程块，看教师 / 地点 / 周次；虚线块是课程之外的其他安排，点一下跳到那天的时间轴。'),
      h(ManualCourseCard, { store: store }),
    ),
  )
}

/* --------------------------------------------------------------------- view */

/**
 * The timetable surface.
 *
 * Three states share one column: the empty-state picker (no timetable yet), the
 * wizard (an import is in progress), and the board. `importing` is local because
 * "show me the wizard over an existing grid" is a preference of this surface, not
 * something the host or another view should ever see.
 *
 * `embedded` is set when the timeline page renders it as a section: the wizard
 * and the grid then live inside that page's flow instead of owning a tab, so the
 * user sees the day and the week on one screen.
 */
function TimetableView(props) {
  var store = props.store
  var state = props.state || readTimetable(store)
  var snapshot = props.snapshot || readSnapshot(store)
  var embedded = props.embedded === true
  var rootClass = 'ot-tt' + (embedded ? ' ot-tt-embedded' : '')
  var timetable = timetableOf(state)
  // A timetable with no courses left is the same screen as "never imported":
  // an empty grid would look like a term without classes instead of one the
  // user just emptied.
  var hasTimetable = timetable !== null && coursesOf(timetable).length > 0
  var importingPair = React.useState(false)
  var importing = importingPair[0]
  var setImporting = importingPair[1]

  React.useEffect(function () {
    if (state.loaded !== true) void store.timetableLoad()
    /**
     * The optional account switch is asked for once per mount, never per store
     * tick: `loaded` is the answer to "has this page heard from that route yet".
     * `timetableLoad` already merges the list when the host sends it with the
     * timetable, so a fresh page usually finds it loaded; the dedicated GET is
     * the fallback for a mount that rendered before that first read landed.
     */
    if ((!state.account || state.account.loaded !== true) && typeof store.timetableAccountLoad === 'function') {
      void store.timetableAccountLoad()
    }
    // A page reload while the reading window is still open has to pick the
    // status back up, or the tab would claim "未打开" about a window the user is
    // looking at.
    if (state.browser && state.browser.running === true) store.timetableResumePolling()
    return function () {
      // Leaving the tab stops the poll; the window itself stays open.
      store.timetableStopPolling()
    }
    // Once per tab: the slice identity changes on every store tick and this
    // effect must not re-read the timetable on each one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  var showWizard = hasTimetable !== true || importing === true || state.step !== 'idle'
  var topError = state.error !== '' && !(state.step === 'preview' && state.plan)
  /**
   * The way back from "宿主半还是旧的".
   *
   * A 404 here is fixed by restarting DeepSeek Harness, and the page can be left
   * open across that restart: a plain reload would throw away the panel's day
   * and settings, so the note carries its own retry.
   */
  var retryButton = ui.button(
    {
      small: true,
      variant: 'ghost',
      icon: 'refresh',
      onClick: function () {
        void store.timetableLoad()
      },
    },
    '重新读取',
  )
  function noteRow(text, variant) {
    return h(
      ui.note,
      { variant: variant },
      h('span', { className: 'ot-tt-noterow' }, h('span', null, text), variant === 'warn' ? retryButton : null),
    )
  }
  // A read in flight on a tab that has nothing to draw yet: an empty picker
  // under a "正在读取" line reads as "you have no timetable", which is not yet
  // known. One card, one sentence, then the real screen.
  if (state.loading === true && hasTimetable !== true) {
    return h('div', { className: rootClass }, h('section', { className: 'ot-card ot-card-pad' }, ui.note({ variant: 'info' }, '正在读取课表…')))
  }
  return h(
    'div',
    { className: rootClass },
    state.message !== '' ? noteRow(state.message, state.level === 'warn' ? 'warn' : 'ok') : null,
    topError ? noteRow(state.error, 'warn') : null,
    showWizard
      ? h(ImportWizard, {
          store: store,
          state: state,
          snapshot: snapshot,
          allowCancel: hasTimetable === true,
          onCancel: function () {
            store.timetableSetStep('idle')
            setImporting(false)
          },
          onImported: function () {
            setImporting(false)
          },
        })
      : h(TimetableBoard, {
          store: store,
          state: state,
          snapshot: snapshot,
          onImport: function () {
            // A fresh wizard: the previous import's wording must not sit above
            // the source picker.
            store.timetableSetStep('idle')
            setImporting(true)
          },
        }),
  )
}

exports.TimetableView = TimetableView
exports.TimetableGrid = TimetableGrid
// Exported for the grid test's shallow hook harness: the board is where the
// paged-week fetch lives, and the test drives its effect without a renderer.
exports.TimetableBoard = TimetableBoard
exports.ImportWizard = ImportWizard
exports.CourseDetail = CourseDetail
exports.CourseForm = CourseForm
exports.WEEK_LABELS = WEEK_LABELS
exports.DEFAULT_BROWSER_URL = DEFAULT_BROWSER_URL
// Pure helpers for the overlay layer: the tests target these directly, and a
// mapping mistake is much easier to see on the numbers than in the markup.
exports.eventRowRange = eventRowRange
exports.gridEventSlots = gridEventSlots
exports.otherItemsCount = otherItemsCount
exports.visibleWeekdaysFor = visibleWeekdaysFor
exports.weekCoveredBy = weekCoveredBy
exports.fetchWeekItems = fetchWeekItems
exports.overlayDaysFor = overlayDaysFor
