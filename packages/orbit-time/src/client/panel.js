/** Orbit Time client — dashboard shell, notices, and the floating mini widget. */

var util = require('./util.js')
var ui = require('./ui.js')
var store = require('./store.js')
var timeline = require('./timeline.js')
var pomodoro = require('./pomodoro.js')
var companion = require('./companion.js')
var importView = require('./import-view.js')
var settings = require('./settings.js')
var netddl = require('./netddl.js')
var drag = require('./drag.js')
var React = util.React
var h = util.h

var TABS = [
  { id: 'timeline', label: '日程时间轴' },
  { id: 'pomodoro', label: '番茄专注' },
  { id: 'companion', label: 'AI 助手' },
  { id: 'netddl', label: '网络 DDL' },
  { id: 'settings', label: '设置 / 导入' },
]

/**
 * Report what the page's own layout says about this overlay entry.
 *
 * "The button does nothing" has exactly two possible causes — the click never
 * reaches the element (a stacking or pointer-events problem in an ancestor) or
 * it arrives and the handler fails — and they are indistinguishable from the
 * host side. The page is the only place that knows, so it sends the computed
 * styles of its ancestor chain plus its own bounding box, and the host exposes
 * them on /debug.
 */
function describeOverlayHost() {
  try {
    var roots = document.querySelectorAll('.ot-float-shell, .ot-float-mini, .ot-notices')
    var report = { found: roots.length, roots: [], ancestors: [], viewport: { w: window.innerWidth, h: window.innerHeight } }
    var stopAt = null
    for (var i = 0; i < roots.length; i += 1) {
      var node = roots[i]
      var box = node.getBoundingClientRect()
      report.roots.push({
        cls: String(node.className),
        pointerEvents: getComputedStyle(node).pointerEvents,
        zIndex: getComputedStyle(node).zIndex,
        rect: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) },
        // What is actually painted at the card's top-right button, which is the
        // question the user is really asking.
        hitAtButton: hitTest(node),
      })
      if (stopAt === null) stopAt = node
    }
    var walker = stopAt
    var depth = 0
    while (walker !== null && depth < 8) {
      var style = getComputedStyle(walker)
      var chainBox = walker.getBoundingClientRect()
      report.ancestors.push({
        tag: walker.tagName.toLowerCase(),
        cls: String(walker.className).slice(0, 80),
        pointerEvents: style.pointerEvents,
        zIndex: style.zIndex,
        position: style.position,
        overflow: style.overflow,
        rect: { x: Math.round(chainBox.x), y: Math.round(chainBox.y), w: Math.round(chainBox.width), h: Math.round(chainBox.height) },
      })
      walker = walker.parentElement
      depth += 1
    }
    return report
  } catch (error) {
    return { error: String((error && error.message) || error) }
  }
}

/** What element is on top at the card's header buttons. */
function hitTest(node) {
  try {
    var box = node.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return 'no box'
    var x = box.right - 30
    var y = box.top + 24
    var top = document.elementFromPoint(x, y)
    if (top === null) return 'nothing at ' + Math.round(x) + ',' + Math.round(y)
    var inOurs = top.closest && top.closest('.ot-float-shell, .ot-float-mini')
    return (inOurs ? 'ours: ' : 'THEIRS: ') + top.tagName.toLowerCase() + '.' + String(top.className).slice(0, 60)
  } catch (error) {
    return 'hit test failed: ' + String((error && error.message) || error)
  }
}

/** What a point inside the element's top-left corner actually hits. */
function hitAt(box) {
  if (box.width < 1 || box.height < 1) return 'no box'
  try {
    var top = document.elementFromPoint(box.left + Math.min(12, box.width / 2), box.top + Math.min(12, box.height / 2))
    if (top === null) return 'nothing'
    return top.tagName.toLowerCase() + '.' + String(top.className).slice(0, 34)
  } catch (error) {
    return 'failed'
  }
}

/** The drag's own notes, as the page last wrote them. */
function readDragLog() {
  try {
    var raw = window.localStorage.getItem('orbit-time.drag-log')
    if (typeof raw !== 'string' || raw === '') return []
    var parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.slice(-8) : []
  } catch (error) {
    return []
  }
}

/**
 * Everything about the card that a screenshot cannot show.
 *
 * Two reports in a row said the same thing — "拖还拖不动", "按 × 没反应" — while the
 * same bundle passed its own browser test, so the difference has to be in the
 * live DOM rather than in the component: is the plugin's stylesheet still in the
 * document, does each element carry the styles written for it, and does the hit
 * test at the grip and at the × reach our own nodes at all. The page is the only
 * place that knows, so the page answers, and the answer rides along with every
 * interaction the widget reports.
 */
function describeCard() {
  try {
    var styleTag = document.querySelector('style[data-plugin-css="dsh-orbit-time/styles.css"]')
    var root = document.querySelector('.ot-float-shell, .ot-float-mini')
    var report = {
      stylesheet: styleTag === null ? 'MISSING' : String(styleTag.textContent.length) + ' chars',
      root: root === null ? null : String(root.className),
      // What the drag made of the last few pointer events. Written by the drag
      // itself, so it is here even when the host was never told.
      dragLog: readDragLog(),
      entries: [],
    }
    if (root === null) return report
    var nodes = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')).slice(0, 20))
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i]
      var style = getComputedStyle(node)
      var box = node.getBoundingClientRect()
      report.entries.push({
        tag: node.tagName.toLowerCase(),
        cls: String(node.className).slice(0, 40),
        pe: style.pointerEvents,
        cursor: style.cursor,
        pos: style.position,
        rect: Math.round(box.left) + ',' + Math.round(box.top) + ' ' + Math.round(box.width) + 'x' + Math.round(box.height),
        hit: hitAt(box),
      })
    }
    return report
  } catch (error) {
    return { error: String((error && error.message) || error) }
  }
}

/* ------------------------------------------------------------------ notices */

/**
 * The floating stack — reminders only.
 *
 * It used to be the general feedback channel: every successful click pushed a
 * card here ("已加进日程", "已删除", "已保存关注姓名"), each with its own 关闭
 * button, each duplicating something the page already showed. The panel is a
 * place; a result belongs where the action happened. What is left floating is
 * the reminder, which arrives on its own schedule and carries the two actions
 * that only make sense at the moment it appears.
 */
function Notices() {
  var state = util.useStore(store.store)
  var notices = util.safeArray(state.notices)
  if (notices.length === 0) return null
  return h(
    'div',
    { className: 'ot-root ot-notices', role: 'status', 'aria-live': 'polite' },
    // One inner stack, so the outer box can fill the overlay layer (see the CSS:
    // `inset: 0` keeps the cards inside whatever containing block the harness's
    // overlay layer turns out to establish) while the cards keep their own width
    // and scroll as a group.
    h(
      'div',
      { className: 'ot-notice-stack' },
      notices.map(function (notice) {
        return h(
          'div',
          { key: notice.id, className: 'ot-notice', 'data-level': notice.level || 'info' },
          h('div', { className: 'ot-notice-title' }, notice.title),
          notice.body ? h('div', { className: 'ot-notice-body' }, notice.body) : null,
          h(
            'div',
            { className: 'ot-notice-actions' },
            notice.eventId
              ? ui.button({
                  small: true,
                  icon: 'check',
                  onClick: function () {
                    void store.store.eventAction('done', { id: notice.eventId }).catch(function () {})
                    store.store.dismissNotice(notice.id)
                  },
                }, '已完成')
              : null,
            notice.eventId
              ? ui.button({
                  small: true,
                  icon: 'clock',
                  onClick: function () {
                    void store.store.eventAction('snooze', { id: notice.eventId, minutes: 5 }).catch(function () {})
                    store.store.dismissNotice(notice.id)
                  },
                }, '5 分钟后再提醒')
              : null,
            ui.button({ small: true, variant: 'ghost', icon: 'close', onClick: function () { store.store.dismissNotice(notice.id) } }, '关闭'),
          ),
        )
      }),
    ),
  )
}

/**
 * The in-page result line.
 *
 * This is all that remains of "click, then it reports back": a block in the
 * panel body — in the layout, scrolls with the page, never faded on a timer,
 * never parked in a corner. Only actions with no card of their own use it.
 */
function ActionReport(props) {
  var report = props.report
  if (!report) return null
  return h(
    'div',
    { className: 'ot-inline-report', 'data-level': report.level || 'error', role: 'status' },
    ui.glyph(report.level === 'info' ? 'clock' : 'close', 13),
    h(
      'div',
      { className: 'ot-inline-report-text' },
      report.title ? h('strong', null, report.title) : null,
      report.body ? h('span', null, report.body) : null,
    ),
    ui.button({ small: true, iconOnly: true, variant: 'ghost', icon: 'close', title: '关掉这条提示', onClick: props.onDismiss }),
  )
}

/* --------------------------------------------------------------- main panel */

function Dashboard() {
  var state = util.useStore(store.store)
  var now = util.useNow(1000)
  var pair = React.useState('timeline')
  var tab = pair[0]
  var setTab = pair[1]
  var scroller = React.useRef(null)

  React.useEffect(function () {
    store.store.bootstrap()
    return function () {
      store.store.shutdown()
    }
  }, [])

  var snapshot = state.snapshot
  var timer = snapshot ? store.store.currentTimer(now) : null
  var day = state.day
  var excel = snapshot && snapshot.excel

  function focusOn(title) {
    setTab('pomodoro')
    if (title) {
      void store.store.timerAction('start', { phase: 'focus', subject: title }).catch(function () {})
    }
  }

  /**
   * The header's floating-window button.
   *
   * It has no card of its own to report into, so a refusal lands in the page's
   * result line. The three outcomes are different and only one is an error:
   * started, refused by the host, and "deliberately stayed closed because you
   * closed it with the widget's ×".
   */
  function openHud() {
    store.store
      .openFloatWindow()
      .then(function (payload) {
        if (!payload || payload.ok !== true) {
          store.store.reportAction('error', '悬浮窗没能打开', (payload && payload.error) || '宿主没有回应。')
        } else if (payload.running === false) {
          store.store.reportAction(
            'info',
            '悬浮窗没有启动',
            '宿主返回的是「没有在运行」。去「设置 / 导入 → 悬浮窗与界面」可以看当前状态并重新打开。',
          )
        }
      })
      .catch(function (error) {
        store.store.reportAction('error', '悬浮窗没能打开', String((error && error.message) || error))
      })
  }

  if (snapshot === null) {
    return h(
      'div',
      { className: 'ot-root ot-panel' },
      h('div', { className: 'ot-aurora' }),
      h(
        'div',
        { className: 'ot-body', style: { display: 'grid', placeItems: 'center' } },
        h(
          'div',
          { style: { textAlign: 'center' } },
          h('div', { className: 'ot-avatar', style: { margin: '0 auto 12px' } }),
          h('div', { style: { fontWeight: 600 } }, state.error ? '连接宿主进程失败' : '正在连接 Orbit Time…'),
          h('div', { className: 'ot-sub', style: { marginTop: 6, maxWidth: 320 } }, state.error || '正在读取日程与番茄状态。'),
        ),
      ),
    )
  }

  var stats = snapshot.day.stats || {}
  var next = snapshot.nextEvent
  var ownerNames = util.safeArray(snapshot.ownerNames)

  return h(
    'div',
    { className: 'ot-root ot-panel' },
    h('div', { className: 'ot-aurora' }),
    h(
      'header',
      { className: 'ot-header' },
      h(
        'div',
        { className: 'ot-headrow' },
        h('h1', { className: 'ot-title' }, 'Orbit Time'),
        h('span', { className: 'ot-subtitle' }, timeline.dayLabel(day) + ' · ' + (stats.eventCount || 0) + ' 条日程'),
        h('div', { className: 'ot-headspace' }),
        h(
          'div',
          { className: 'ot-headmeta' },
          ownerNames.length > 0
            ? h('span', { className: 'ot-chip ot-chip-owner', title: 'Excel 里只抓取这些名字的行' }, ui.glyph('spark', 11), ownerNames.join(' / '))
            : h('span', { className: 'ot-chip ot-chip-warn' }, ui.glyph('spark', 11), '未设置姓名'),
          h(
            'span',
            { className: 'ot-chip ' + (excel && excel.lastError ? 'ot-chip-warn' : 'ot-chip-live'), title: excel ? excel.path : '尚未导入 Excel' },
            excel ? (excel.lastError ? '导入异常' : '已同步 ' + (excel.importedCount || 0) + ' 条') : '未导入',
          ),
          // Rows typed in by hand are not in any workbook, so the import's own
          // count would read as if they had been lost.
          snapshot.manualCount > 0
            ? h('span', { className: 'ot-chip ot-chip-manual', title: '这些是你自己加的，重新导入 Excel 也不会被覆盖' }, ui.glyph('plus', 11), '自己加的 ' + snapshot.manualCount + ' 条')
            : null,
          // Rows the model read out of a document or a picture. Counted apart
          // from typed rows: "读了 6 条" is not "我自己加了 6 条".
          snapshot.readCount > 0
            ? h('span', { className: 'ot-chip ot-chip-ai', title: '这些是 AI 从资料里读出来的，重新导入 Excel 也不会被覆盖' }, ui.glyph('robot', 11), 'AI 读出 ' + snapshot.readCount + ' 条')
            : null,
          // Deadlines read off the network. Counted apart from both: "the site
          // said so" is not "I typed it".
          snapshot.webCount > 0
            ? h('span', { className: 'ot-chip ot-chip-web', title: '这些是从网上（课程平台 / 网页）读到的截止时间' }, ui.glyph('orbit', 11), '网络 DDL ' + snapshot.webCount + ' 条')
            : null,
          // The imported timetable, counted the way the grid counts it: courses
          // from the host's summary, sessions for the week on screen. An older
          // host sends no `timetable` at all, and the chip simply does not exist.
          snapshot.timetable && snapshot.timetable.courseCount > 0
            ? h(
                'span',
                { className: 'ot-chip ot-chip-tt', title: '从课表读到的课程；每一节课本身就是一条普通日程' },
                ui.glyph('sheet', 11),
                '课表 ' + snapshot.timetable.courseCount + ' 门 · 本周 ' + (snapshot.timetable.thisWeekCount || 0) + ' 节',
              )
            : null,
          h('span', { className: 'ot-chip' }, ui.glyph('clock', 11), snapshot.serverTime.label),
          ui.button({
            small: true,
            iconOnly: true,
            icon: 'expand',
            title: '打开置顶悬浮小窗',
            onClick: openHud,
          }),
        ),
      ),
    ),
    h(
      'nav',
      { className: 'ot-tabs', role: 'tablist' },
      TABS.map(function (entry) {
        var badge = null
        if (entry.id === 'timeline' && stats.eventCount) badge = stats.eventCount
        if (entry.id === 'pomodoro' && timer && timer.running) badge = util.formatClock(timer.remainingMs)
        return h(
          'button',
          {
            key: entry.id,
            type: 'button',
            role: 'tab',
            className: 'ot-tab',
            'data-active': tab === entry.id ? 'true' : 'false',
            'aria-selected': tab === entry.id ? 'true' : 'false',
            onClick: function () {
              setTab(entry.id)
            },
          },
          entry.label,
          badge !== null ? h('span', { className: 'ot-badge' }, String(badge)) : null,
        )
      }),
    ),
    h(
      'div',
      { className: 'ot-body', ref: scroller },
      h(ActionReport, { report: state.actionReport, onDismiss: store.store.dismissActionReport }),
      tab === 'timeline'
        ? h(timeline.TimelineView, {
            store: store.store,
            snapshot: snapshot,
            day: day,
            events: snapshot.day.events,
            stats: stats,
            undated: snapshot.day.undated,
            now: now,
            onFocus: focusOn,
            // The timetable lives inside this page now: one tab shows the day and
            // the week together instead of asking the user to switch views to see
            // two halves of the same schedule.
            timetableState: state.timetable,
          })
        : null,
      tab === 'pomodoro' && timer
        ? h(pomodoro.PomodoroView, {
            store: store.store,
            timer: timer,
            settings: snapshot.settings,
            now: now,
            nextTitle: next ? next.title : '',
            nextRelative: next ? util.formatRelative(next.minutesUntilStart) : '',
          })
        : null,
      tab === 'companion'
        ? h(companion.CompanionView, {
            store: store.store,
            companion: state.companion,
            assistant: state.assistant,
            snapshot: snapshot,
            settings: snapshot.settings,
            ownerNames: ownerNames,
          })
        : null,
      tab === 'netddl'
        ? h(netddl.NetDdlView, {
            store: store.store,
            netddl: state.netddl,
          })
        : null,
      tab === 'settings'
        ? h(settings.SettingsView, {
            store: store.store,
            snapshot: snapshot,
            assistant: state.assistant,
            onOpenTimeline: function () {
              setTab('timeline')
            },
          })
        : null,
    ),
  )
}

/* ------------------------------------------------------------- floating widget */

/**
 * Report a UI interaction, with the live card attached.
 *
 * The extra payload is the whole point: "the × does nothing" is answered by
 * knowing whether the stylesheet is still in the document and whether the hit
 * test at that button reaches our own node — and that can only be read at the
 * moment the user acts.
 */
function reportUi(name) {
  store.store.reportUiEvent(name, describeCard())
}

/**
 * The two lanes the mini agenda draws: what is running, then what comes tightly
 * next.
 *
 * The host publishes both lists; this function only turns them into the words
 * the rail uses and keeps at most four rows in the resting capsule. A host that
 * predates the arrays still gets one current row and one next row, so the shaped
 * card never disappears on a page reload before the host restarts.
 *
 * `relation` is intentionally a small vocabulary:
 *   next     the nearest departure, the one the big number counts to
 *   same     another row leaving at the same minute (the hidden 10:00 twin)
 *   overlap  a row that begins while a just-started one is still running
 *   tight    a row that follows the previous one closely
 * The capsule may choose shorter words, but every surface maps the host's value
 * with the same table, so "同刻" on the rail and "同刻" in the expanded card mean
 * the same thing.
 */
var MINI_AGENDA_LIMIT = 4
/**
 * The resting capsule's width is content-driven, inside these two rails.
 *
 * The "wide orbit" pass makes the same widget read larger without growing a
 * single vertical pixel: the ring goes 30 → 44 px and the headline 18 → 24 px,
 * while the capsule's width opens from 260–288 to 384–448 px. It is still
 * `width: fit-content`, so a short title gets the new 384 px floor (a deliberate
 * landscape presence, not the old 260 px sliver) and a long one can use up to
 * 448 px before it ellipsises. Height is unaffected: the taller ring uses the
 * header band's existing vertical budget and the rail keeps its 18.3 px rows.
 *
 * 384 px still leaves the full 24 px headline + caption roomy on every state
 * (the widest common form, `23时24分 后结束`, fits with plenty to spare), so
 * the compact face is reserved for genuinely long values.
 */
var MINI_CAPSULE_WIDTH_MAX = 448
var MINI_CAPSULE_WIDTH_MIN = 384
/** The pre-wide-orbit ceiling, used once to re-centre a remembered position. */
var MINI_CAPSULE_WIDTH_LEGACY = 288
var AGENDA_RELATION_LABELS = {
  next: '下一件',
  same: '同刻',
  overlap: '期间',
  tight: '紧接',
}

function agendaOf(snapshot) {
  var currentRows = Array.isArray(snapshot.currentEvents)
    ? snapshot.currentEvents.slice()
    : snapshot.currentEvent
      ? [snapshot.currentEvent]
      : []
  var nearRows = Array.isArray(snapshot.nearEvents)
    ? snapshot.nearEvents.slice()
    : snapshot.nextEvent
      ? [snapshot.nextEvent]
      : []

  // A row may not appear in both lanes: different entry points used to pick it
  // twice (an event exactly on its start line), and a duplicated title reads as a
  // second appointment. The current lane wins; the near copy is dropped.
  var seen = {}
  currentRows = currentRows.filter(function (event) {
    // A completed or already-past row is never "正在", even if an older host
    // left it in the singular currentEvent slot. The host also filters done rows;
    // this second guard keeps the rail honest against a stale snapshot.
    if (!event || event.done === true || (event.phase && event.phase !== 'current')) return false
    if (event.id && seen[event.id]) return false
    if (event.id) seen[event.id] = true
    return true
  })
  nearRows = nearRows.filter(function (event) {
    if (!event || event.done === true || event.phase === 'past') return false
    if (event.id && seen[event.id]) return false
    if (event.id) seen[event.id] = true
    return true
  })

  var firstNearStart = nearRows.length > 0 ? nearRows[0].effectiveStart || nearRows[0].start || '' : ''
  var rows = []
  currentRows.forEach(function (event) {
    rows.push(agendaRow(event, 'current', ''))
  })
  nearRows.forEach(function (event, index) {
    var relation = event.relation
    if (!relation) {
      if (index === 0) relation = 'next'
      else if (firstNearStart !== '' && (event.effectiveStart || event.start || '') === firstNearStart) relation = 'same'
      else relation = 'tight'
    }
    rows.push(agendaRow(event, 'near', relation))
  })

  // Four rows is enough for the reported 10:00 pair plus the class that follows,
  // without turning the floating capsule into a page. Always leave one slot for
  // the nearest upcoming row when there is one, so a pile of simultaneous live
  // rows cannot hide what starts next. An overflow button names whatever is left.
  var currentBudget = nearRows.length > 0 ? Math.min(currentRows.length, MINI_AGENDA_LIMIT - 1) : MINI_AGENDA_LIMIT
  var shownCurrent = currentRows.slice(0, currentBudget)
  var shownNear = nearRows.slice(0, Math.max(0, MINI_AGENDA_LIMIT - shownCurrent.length))
  var visible = shownCurrent.length + shownNear.length
  var total = currentRows.length + nearRows.length
  return {
    rows: rows.slice(0, visible),
    overflow: Math.max(0, total - visible),
    currentRows: currentRows,
    nearRows: nearRows,
    firstNearStart: firstNearStart,
  }
}

/**
 * One line on the agenda rail. The tag, the time and the title answer three
 * different questions and must not be fused into one grey sentence:
 *
 *   正在   示例报名                 至 23:00
 *   下一件 示例课程甲           14:30
 *   同刻   示例互评                10:00
 *
 * The rail itself is built from the host's view rows, so `effectiveTitle` and
 * `effectiveStart` are used where available — a row edited in place should read
 * as the edited version here too.
 */
function agendaRow(event, kind, relation) {
  var title = event.effectiveTitle || event.title || '未命名日程'
  var start = event.effectiveStart || event.start || ''
  var end = event.effectiveEnd || event.end || ''
  var open = event.timeShape === 'open' || event.minutesUntilEnd === null
  var time = ''
  var tag = ''
  var tooltip = ''
  if (kind === 'current') {
    tag = '正在'
    if (open) time = '持续中'
    else if (end !== '') time = '至 ' + end
    else time = '进行中'
    tooltip = (start !== '' ? start + (end !== '' ? '–' + end : ' 起') + ' · ' : '') + title
  } else {
    tag = AGENDA_RELATION_LABELS[relation] || AGENDA_RELATION_LABELS.tight
    var dayPrefix = event.dayLabel && event.dayLabel !== '今天' ? event.dayLabel + ' ' : ''
    if (event.timeShape === 'due') {
      time = (start !== '' ? dayPrefix + start + ' 截止' : '全天截止')
    } else {
      time = start !== '' ? dayPrefix + start : '全天'
    }
    tooltip =
      (dayPrefix + (start !== '' ? start : '全天') + (end !== '' ? '–' + end : '') + ' · ' + title).trim()
  }
  return {
    key: (kind === 'current' ? 'now:' : 'near:') + (event.id || title + '|' + start),
    id: event.id || '',
    kind: kind,
    relation: relation || '',
    tag: tag,
    title: title,
    time: time,
    tooltip: tooltip,
    open: open,
    timeShape: event.timeShape || 'span',
  }
}

/**
 * The agenda rail, shared by the collapsed capsule and the expanded card.
 *
 * The marker column is a miniature timeline: filled, softly pulsing dots for
 * rows in progress, a hollow accent ring for the next departure, and quieter
 * dots for its neighbours. The dot's shape and the tag are two readings of the
 * same state, never decoration with a contradictory meaning.
 *
 * Every row with an id is also one button. A transparent hit area covers the row
 * (so a click anywhere completes it) and carries the ``✓ 完成`` pill that
 * crossfades in over the reserved time column on hover / keyboard focus. The hit
 * area is absolutely positioned: the row keeps the same four grid columns, so
 * revealing the action moves nothing. A row without an id renders exactly as it
 * did before — no hit area and no affordance, because there is nothing to mark.
 */
function DonePill(props) {
  // The pill always says the same word. While the request is in flight the check
  // becomes a turning arrow, so the width (and the reserved column) never change.
  return h(
    'span',
    { className: 'ot-float-done-pill', 'aria-hidden': 'true' },
    props.busy ? ui.glyph('refresh', 10) : ui.glyph('check', 10),
    '完成',
  )
}

function AgendaRail(props) {
  var rows = util.safeArray(props.rows)
  var pending = props.pending || {}
  var onDone = props.onDone
  return h(
    'div',
    {
      className: util.cx('ot-float-agenda', props.className || null),
      role: 'list',
      'aria-label': props.label || '正在进行与紧邻日程',
    },
    rows.map(function (row) {
      var actionable = row.id !== '' && typeof onDone === 'function'
      var busy = actionable && pending[row.id] === true
      return h(
        'div',
        {
          key: row.key,
          className: 'ot-float-agenda-row',
          'data-kind': row.kind,
          'data-relation': row.relation !== '' ? row.relation : null,
          'data-actionable': actionable ? 'true' : null,
          'data-busy': busy ? 'true' : null,
          role: 'listitem',
          title: row.tooltip,
        },
        h('span', { className: 'ot-float-agenda-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'ot-float-agenda-tag' }, row.tag),
        h('span', { className: 'ot-float-agenda-title' }, row.title),
        h('span', { className: 'ot-float-agenda-time' }, row.time),
        actionable
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-float-agenda-hit',
                'data-ot-done': row.id,
                'data-busy': busy ? 'true' : null,
                disabled: busy,
                'aria-busy': busy ? 'true' : null,
                'aria-label': '完成「' + row.title + '」',
                title: '完成「' + row.title + '」 · 完成后不再关注',
                onClick: function () {
                  onDone(row)
                },
              },
              h(DonePill, { busy: busy }),
            )
          : null,
      )
    }),
  )
}

/**
 * The in-page floating card.
 *
 * Two states, one rule each:
 *
 *   pill   ring + clock + the next event, with — (collapse), ⤢ (open the desktop
 *          widget) and × (hide)
 *   mini   56 px dot: the ring and the remaining minutes, with × to hide and ⤢ to
 *          grow back
 *
 * Both states are draggable from anywhere that is not a control, and the spot is
 * remembered in `localStorage`, because the card covers the panel underneath it
 * and "I cannot move it out of the way" and "I cannot close it" are the same
 * complaint from the user's side.
 *
 * Hiding is local state, not the persisted `showFloatingWidget` setting: this
 * closes the card you are looking at, and the settings switch is the one that
 * means "never". A closed card leaves a small chip behind so it can be brought
 * back without going to look for the setting.
 */
function FloatingWidget() {
  var state = util.useStore(store.store)
  var now = util.useNow(1000)
  /**
   * The two-lane agenda used by the resting capsule, decided before the drag
   * hooks because the card's width depends on whether it carries rows. The same
   * value is read again at render time below; isolating it here keeps the hook
   * order stable while the snapshot changes from empty to populated.
   */
  var agendaNow = agendaOf(state && state.snapshot ? state.snapshot : {})
  /**
   * Read the relay after the agenda and filter out rows the agenda already names.
   *
   * `relay` answers "and after this run"; `nearEvents` answers "what is right
   * around the nearest row". When the next departure is more than 30 minutes
   * after the current run, the host correctly puts it in both lists. Showing it
   * once in the rail and again as `课后 18:32 示例值班` would read as two
   * appointments. The exclusion set is only the rows of the agenda the card
   * actually renders, so an item hidden by the five-row budget can still be
   * rescued by the relay line or the expanded list.
   */
  var agendaIds = {}
  agendaNow.currentRows.concat(agendaNow.nearRows).forEach(function (event) {
    if (event && event.id) agendaIds[event.id] = true
  })
  var rawRelay = state && state.snapshot ? state.snapshot.relay : null
  var relayNow = timeline.relayOf(rawRelay, agendaIds)
  // Start from the floor: most states sit exactly here, so a first-time card
  // lands at its true right margin rather than leaving the ceiling's spare room.
  // Once mounted, drag and clamp always measure the real box.
  var miniWidth = MINI_CAPSULE_WIDTH_MIN
  var expandedPair = React.useState(function () {
    return drag.readCollapsed(false) === false
  })
  var expanded = expandedPair[0]
  var setExpanded = expandedPair[1]
  var hiddenPair = React.useState(false)
  var hidden = hiddenPair[0]
  var setHidden = hiddenPair[1]
  var reported = React.useRef(false)
  /** True until the first commit: a first mount has no outgoing shape to adopt. */
  var firstShape = React.useRef(true)
  /**
   * Rows whose `done` request is on the wire, by event id.
   *
   * The ref is the guard (state is a render behind, so a fast double click would
   * otherwise send two requests); the state copy is what disables the button and
   * turns its check into a progress arrow. It is cleared on both outcomes, so a
   * failure leaves the row exactly as it was and ready to try again.
   */
  var pendingPair = React.useState({})
  var pending = pendingPair[0]
  var setPending = pendingPair[1]
  var pendingRef = React.useRef({})
  /**
   * The last row this card marked done, shown for a moment as a green halo and
   * announced to assistive tech. The visible proof is the row leaving the rail and
   * the clock moving on; this only makes the transition legible, and it is a
   * pseudo-element plus a live region, so it adds no height and no width.
   */
  var doneAckPair = React.useState(null)
  var doneAck = doneAckPair[0]
  var setDoneAck = doneAckPair[1]
  var doneAckTimer = React.useRef(null)
  React.useEffect(function () {
    return function () {
      if (doneAckTimer.current !== null) {
        clearTimeout(doneAckTimer.current)
        doneAckTimer.current = null
      }
    }
  }, [])

  // Two cards, two remembered spots: collapsing must not drop the expanded card
  // at the corner the dot was parked in — and a shape that the user never placed
  // appears where the other one was, because a collapse is one card changing
  // shape, not two cards swapping places.
  //
  // The grip refs are created here and handed *in*, because the drag listens on
  // the document and needs to know which element counts as the handle (see
  // `useFloatingPosition`). A press anywhere else on the card never starts a
  // drag, so the buttons keep their clicks.
  var pillGrip = React.useRef(null)
  var miniGrip = React.useRef(null)
  var pill = drag.useFloatingPosition({ width: 320, margin: 12, handle: pillGrip })
  var mini = drag.useFloatingPosition({
    width: miniWidth,
    margin: 12,
    handle: miniGrip,
    // Positions saved before the wide-orbit pass have no width; treat them as
    // the old 288 px maximum so the card grows about its old centre, not right.
    migrateFromWidth: MINI_CAPSULE_WIDTH_LEGACY,
  })

  // The drag's own diagnostics channel. Whatever the pointer does to the grip is
  // reported with the live layout attached, because "拖不动" has two halves — the
  // event never arrived, or it arrived and the move was refused — and only the
  // page can tell them apart.
  //
  // It goes to two places on purpose: the host's `/debug` (which a restart may
  // not have caught up with) and `localStorage`, which the next page load can
  // read back through `describeCard`. A diagnostic that depends on a process the
  // user has to restart is not a diagnostic.
  React.useEffect(function () {
    var seat = typeof window === 'undefined' ? null : window
    if (seat === null) return undefined
    var pending = null
    seat.__otDragNote = function (text) {
      var line = new Date().toISOString().slice(11, 19) + ' ' + text
      try {
        var log = JSON.parse(seat.localStorage.getItem('orbit-time.drag-log') || '[]')
        log.push(line)
        seat.localStorage.setItem('orbit-time.drag-log', JSON.stringify(log.slice(-12)))
      } catch (error) {
        /* a refused storage must not break the drag */
      }
      if (pending !== null) return
      // One report per second at most: a drag produces a note per event, and the
      // point is to see the first one, not to flood the route.
      pending = setTimeout(function () {
        pending = null
      }, 1000)
      reportUi('drag: ' + line)
    }
    return function () {
      if (pending !== null) clearTimeout(pending)
      seat.__otDragNote = undefined
    }
  }, [])

  React.useLayoutEffect(function () {
    // First mount: this shape has no predecessor, so it keeps whatever spot it
    // read from storage. Adopting the *other* shape's box here is what parked the
    // expanded card at the dot's default position (248 px wide, bottom-right) —
    // the dot's box, not the card's, which is why the card could start half off
    // the right edge on a narrow window.
    if (firstShape.current) {
      firstShape.current = false
      return
    }
    // The outgoing shape's element is already detached by the time this runs, so
    // the position comes from the hook's own record rather than from the DOM.
    if (expanded) pill.adopt(mini.position())
    else mini.adopt(pill.position())
    // Only a *shape change* adopts. Listing the hook's own functions as deps made
    // this run on every render — they are new objects each time — so any store
    // tick (the 1 Hz clock is enough) pulled the card back to the other shape's
    // remembered spot, mid-use and mid-drag.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded])

  /**
   * The card is a subscriber in its own right, not just a passenger of the panel.
   *
   * It lives in `shell.overlay`, so it is on screen while the Orbit Time panel is
   * not — and it used to call `bootstrap()` without ever releasing it, which was
   * the mirror image of the defect it suffered from: leaving the panel stopped
   * the page's only loop and froze this card's number. The store now counts
   * subscribers, and this pairing is what makes the count true.
   */
  React.useEffect(function () {
    store.store.bootstrap()
    return function () {
      store.store.shutdown()
    }
  }, [])

  // One layout report per page load: enough to answer "why is it dead" without
  // turning the route into a stream.
  React.useEffect(function () {
    if (reported.current) return
    reported.current = true
    var timerHandle = setTimeout(function () {
      void store.store.reportOverlayLayout(describeOverlayHost())
    }, 1500)
    return function () {
      clearTimeout(timerHandle)
    }
  }, [])

  function collapse() {
    drag.writeCollapsed(true)
    setExpanded(false)
    reportUi('collapse')
  }

  function grow() {
    drag.writeCollapsed(false)
    setExpanded(true)
    reportUi('expand-card')
  }

  /** Close the card in this page. The settings switch is the durable "never". */
  function hide() {
    // Reported *before* the card leaves the DOM: the report carries the live
    // layout, and once this renders there is nothing left to describe.
    reportUi('hide-card')
    setHidden(true)
  }

  function expandWindow() {
    reportUi('expand-window')
    store.store
      .openFloatWindow()
      .then(function (payload) {
        if (!payload || payload.ok !== true) {
          store.store.reportAction('error', '悬浮窗没能打开', (payload && payload.error) || '宿主没有回应。')
        }
      })
      .catch(function (error) {
        store.store.reportAction('error', '悬浮窗没能打开', String((error && error.message) || error))
      })
  }

  function timerCommand(action, extra) {
    store.store.reportUiEvent('timer:' + action)
    return store.store.timerAction(action, extra).catch(function (error) {
      store.store.reportAction('error', '计时器操作失败', String((error && error.message) || error))
    })
  }

  /**
   * Mark one agenda row done, from the capsule's rail or the open card's list.
   *
   * No optimistic removal: the host owns `done`, and the snapshot it returns is
   * what actually drops the row from `currentEvents` / `nearEvents` / `upcoming`
   * — so the ring, the clock and the rail all advance together, and a failed
   * request never leaves a row visually gone while the host still follows it.
   * The in-flight guard is here because a disabled button is only one render
   * behind a second click.
   */
  function completeEvent(row) {
    if (!row || !row.id) return
    if (pendingRef.current[row.id] === true) return
    var title = row.title || ''
    pendingRef.current[row.id] = true
    setPending(function (previous) {
      var next = Object.assign({}, previous)
      next[row.id] = true
      return next
    })
    store.store
      .eventAction('done', { id: row.id, done: true })
      .then(function (payload) {
        if (pendingRef.current[row.id] === true) {
          delete pendingRef.current[row.id]
          setPending(function (previous) {
            var next = Object.assign({}, previous)
            delete next[row.id]
            return next
          })
        }
        if (payload && payload.ok === false) {
          store.store.reportAction('error', '没能标记完成', String((payload && payload.error) || '宿主没有确认完成。'))
          return
        }
        // The snapshot has already been applied by `eventAction`, so the row is
        // gone (or is about to be) and the next one has taken its place. The halo
        // and the live-region sentence are the confirmation, not a second state.
        setDoneAck({ id: row.id, title: title || '日程' })
        if (doneAckTimer.current !== null) clearTimeout(doneAckTimer.current)
        doneAckTimer.current = setTimeout(function () {
          doneAckTimer.current = null
          setDoneAck(null)
        }, 1300)
      })
      .catch(function (error) {
        delete pendingRef.current[row.id]
        setPending(function (previous) {
          var next = Object.assign({}, previous)
          delete next[row.id]
          return next
        })
        store.store.reportAction('error', '没能标记完成', String((error && error.message) || error || '未知错误'))
      })
  }

  var snapshot = state.snapshot
  if (snapshot === null) return null
  if (snapshot.settings && snapshot.settings.ui && snapshot.settings.ui.showFloatingWidget === false) return null

  // The × takes the card off the panel and leaves nothing behind. It used to
  // leave a 「显示小卡片」 chip in the corner, which is one more floating thing on
  // top of the panel — the opposite of what closing a floating card is for. The
  // card comes back the way any other preference does: the switch in
  // 设置 / 导入 (`ui.showFloatingWidget`). The collapsed/expanded memory is
  // untouched, so showing it again brings back whichever shape it was in.
  if (hidden) return null

  var timer = store.store.currentTimer(now)
  var next = snapshot.nextEvent
  /**
   * The big number, as the host decided it.
   *
   * `null` against an older host that does not publish it: the card then falls
   * back to the pomodoro clock exactly as it used to, so a page reloaded before
   * the host half is restarted still renders.
   */
  var clockFace = snapshot.clock && typeof snapshot.clock === 'object' ? snapshot.clock : null
  /**
   * The multi-day task the host picked, if the ring is showing one.
   *
   * It travels beside the clock face rather than inside the card so the card can
   * still say "the ring is about this task" when the ring is *not* about it —
   * when a pomodoro or a class in progress has taken the number, the span becomes
   * one line of text instead of disappearing.
   *
   * `days` is the marker, not `mode === 'span'`: a run whose next commitment owns
   * the number (`mode === 'guard'`) still draws the same day cells, so the ring
   * and the run's subject line must not vanish when the number changes hands.
   */
  var spanFace = clockFace !== null && clockFace.days ? clockFace : null
  var spanContext =
    spanFace !== null
      ? clockFace.span && typeof clockFace.span === 'object'
        ? clockFace.span
        : { title: clockFace.title || '跨天任务', dayIndex: clockFace.days.index, totalDays: clockFace.days.total, leftDays: clockFace.days.left }
      : null
  var activeSpan = snapshot.activeSpan && typeof snapshot.activeSpan === 'object' ? snapshot.activeSpan : null
  // Kept apart so a class in progress no longer blanks out the appointment after
  // it. `upcoming` starts from the next row's own position, not from "anything
  // not past", so the two lanes cannot list the same thing twice. The host's
  // `upcoming` spans days; the day's own rows are only the fallback for an older
  // host, and filtering to today was why a card inside a week-long run listed
  // nothing at all.
  var current = snapshot.currentEvent
  var upcoming = util.safeArray(snapshot.upcoming)
  if (upcoming.length === 0) {
    upcoming = util.safeArray(snapshot.day.events).filter(function (event) {
      return event.phase === 'upcoming' && !event.done
    })
  }
  /**
   * What the host says comes after the run this card is about, or null.
   *
   * The number answers "when does this class end"; the user sitting in that class
   * cannot open the panel to ask "and then what". `relay` is the host's answer,
   * already scoped to the run (back-to-back classes are one run), and it is
   * optional: a host half that predates the field sends nothing, and the card then
   * renders exactly as it did before.
   */
  var relay = relayNow

  var remainingMs = next && next.startMs !== null ? Math.max(0, next.startMs - now) : 0

  /**
   * The number on the expanded card's ring.
   *
   * `text` is the host's widest form: `3 天 14 小时` when the next row is days
   * away, `2:14` when it is hours away, the pomodoro's own clock while a focus
   * session runs (its `text` is deliberately null so the colon can blink, which
   * this card does not do — it draws the same value unblinking).
   */
  var bigText = clockFace !== null && clockFace.text ? clockFace.text : util.formatClock(timer ? timer.remainingMs : 0)
  /**
   * The number as the 138 px ring draws it.
   *
   * A day count is the one form that cannot wear its sentence inside the ring:
   * `1 天 22 小时` at 21 px is wider than the hole, and the break lands between
   * `22` and `小时` — a duration that reads as a typo. The compact width
   * (`1天22时`) is one line and is the same string the capsule shows, so the two
   * surfaces agree. The sentence stays in `label`, which is what a screen reader
   * and a hover read.
   *
   * Hours get the same treatment now. `22 小时 28 分` is a sentence with spaces:
   * `text-wrap: balance` split it into `22 小` / `时 28 分` in the real card, which
   * is worse than either line alone. `22时28分` is the same duration in one line,
   * and the capsule already speaks that form — one number, one spelling.
   */
  var ringText =
    clockFace !== null && clockFace.short && (clockFace.scale === 'day' || clockFace.scale === 'word')
      ? clockFace.short
      : bigText

  /**
   * What the host put on the ring: the rows that begin inside the block in
   * progress.
   *
   * The ring used to be the block's own progress and nothing else, so a
   * 12:00–18:00 block drew one arc and the 15:00 meeting that interrupts it was
   * nowhere on the card — the block "占住了" the whole dial. Each mark is a
   * fraction of the block's own length (`0.5` = halfway through), so the arc
   * reaches the mark exactly when that row starts.
   */
  var clockMarks = clockFace !== null && Array.isArray(clockFace.marks) ? clockFace.marks : []
  var clockMode = clockFace !== null ? String(clockFace.mode || '') : ''
  var clockTitle = clockFace !== null && typeof clockFace.title === 'string' ? clockFace.title : ''
  var clockStart = clockFace !== null && typeof clockFace.start === 'string' ? clockFace.start : ''
  /**
   * The commitment inside a multi-day run that owns the number.
   *
   * A five-day task used to hold the big number for five days; every quiz,
   * deadline and meeting inside it was invisible on the card. When one is due
   * before the run ends the host says `guard`, and the card names it while the
   * ring keeps the run's day cells.
   */
  var guardFace = spanFace !== null && clockMode === 'guard' && clockFace.guard ? clockFace.guard : null

  /**
   * What the small dot capsule shows, decided by the same host field as the
   * expanded card and the desktop capsule.
   *
   * The dot used to own its own arithmetic — `formatCountdownShort(next.startMs -
   * now)`, clamped at zero — so the moment that row started, the number pinned at
   * `00:00` beside a title that was already happening. That is exactly the defect
   * the other two surfaces shed when the host took over the clock (`clockFaceOf`
   * says 后结束 / 已进行 / 后开始 / 空闲); the dot was the third copy and it drifted.
   * It reads the host now, and says what its number counts.
   *
   * This card takes `short` — `2天19时` — not the sentence `2 天 19 小时`. It used
   * to take `tiny` (`2天`) because a 248 px row cannot hold a sentence next to a
   * title, but the compact form is five glyphs: the same width as the `67:52` it
   * replaces, so it fits the same column. `tiny` is the width of the small ring in
   * the desktop widget, and at that width `2天` for 2 days 19 hours rounds away most
   * of a day — the same class of unhelpful number as `86:42`. Coarse by accident is
   * no better than long by accident. `--:--` (the host saying "no number I will
   * draw") still falls back to the countdown's day form below, which is a defect
   * an older host still has.
   *
   * No clock face means a host half old enough to have no answer: the dot keeps
   * the countdown it can still count, in the unit it was always drawn in.
   */
  var dotText = ''
  var dotCaption = ''
  if (clockFace !== null) {
    // `timer` mode publishes no text — its colon blinks — so that one number is
    // still formatted here, and it is the number the user started themselves.
    dotText = clockFace.short || clockFace.tiny || clockFace.text || util.formatClock(timer ? timer.remainingMs : 0)
    dotCaption = String(clockFace.caption || '')
  } else if (next) {
    dotText = util.formatCountdownShort(remainingMs)
    dotCaption = next.timeShape === 'due' ? '后截止' : '后开始'
  } else if (current) {
    dotText = util.formatClock(Math.max(0, -(current.minutesUntilStart || 0) * 60 * 1000))
    dotCaption = '进行中'
  }
  // `--:--` is the host saying "there is no number I will draw". A card that says
  // only that says nothing: either there is a row to count down to, and the dot
  // says how far, or there is nothing at all and it says so.
  if (dotText === '' || dotText === '--:--') {
    if (next) {
      dotText = util.formatCountdownShort(remainingMs)
      if (dotCaption === '') dotCaption = next.timeShape === 'due' ? '后截止' : '后开始'
    } else if (current) {
      dotText = util.formatClock(Math.max(0, -(current.minutesUntilStart || 0) * 60 * 1000))
      if (dotCaption === '') dotCaption = '进行中'
    } else {
      dotText = '空闲'
      if (dotCaption === '') dotCaption = '空闲'
    }
  }
  /**
   * Whether the number needs the smaller face.
   *
   * The wide capsule gives the number and caption a ~200 px column, so `23时24分`
   * at 24 px (~101 px) plus `后开始` (~36 px) still clears the controls with room
   * to spare. Width is estimated per character (CJK is a full em, digits are
   * roughly 0.55 em). Only a value past 6.0 em — longer than any ordinary day or
   * hour countdown — drops to the compact face. This is an estimate on purpose:
   * measuring text inside render would need a layout pass per tick for a number
   * that only changes once a second.
   */
  var dotEm = 0
  Array.from(String(dotText)).forEach(function (ch) {
    dotEm += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1 : 0.55
  })
  // The 6.0 em budget matches the 24 px headline's 384 px floor (including the
  // caption); normal long values keep the full face and only genuinely longer
  // strings step down. Row-less states use the same budget — they are wider than
  // the old 300 px row-less branch, not narrower.
  var compactClock = dotEm > 6.0
  /**
   * The title names the row the number counts. The host now says which row that
   * is (`title`), because the priority is no longer "current first": when a row
   * starts inside the block, the number counts to *that* row, and the card has
   * to name it or the countdown has no owner.
   */
  var dotAbout = current || next
  var dotTitle =
    spanFace !== null
      ? clockTitle || (spanContext !== null ? spanContext.title : '跨天任务')
      : clockTitle !== ''
        ? clockTitle
        : dotAbout
          ? dotAbout.effectiveTitle || dotAbout.title
          : '今天没有日程'
  /**
   * The second line, which is now the *context* rather than a second copy of the
   * caption:
   *
   *   guard      when the commitment inside the run happens — the one fact a
   *              relative number cannot carry: `明天 13:00 第二章测验`
   *   span       what the fraction cannot carry — how many days are left
   *   interrupt  an absolute time, because `53分` says how soon and only a clock
   *              says when: `15:00 示例例会`
   *   the rest   the title of the thing the number counts
   *
   * The caption moved to the first line, beside the number, where it reads as
   * the number's unit rather than as a prefix of the title.
   */
  var dotMeta
  if (guardFace !== null) {
    dotMeta = guardFace.when !== '' ? guardFace.when + ' ' + dotTitle : dotTitle
  } else if (spanFace !== null) {
    dotMeta = '还剩 ' + Math.max(0, clockFace.days.left) + ' 天 · ' + (spanContext !== null ? spanContext.title : dotTitle)
  } else if ((clockMode === 'interrupt' || clockMode === 'next') && clockStart !== '') {
    dotMeta = clockStart + ' ' + dotTitle
  } else {
    dotMeta = dotTitle
  }

  if (!expanded) {
    /**
     * The resting capsule is a two-lane agenda now, not a title line plus one
     * optional relay:
     *
     *   [ring] 1时30分 后开始   ● 正在  示例报名         至 23:00
     *                            ○ 下一件 示例课程…          14:30
     *
     * The headline's number still counts to a single transition. The rail is
     * where the rest of the truth lives: every live row (pulse dot + 正在) and the
     * tight upcoming cluster (hollow next dot + 下一件 / 同刻 / 期间 / 紧接). Rows
     * that do not fit become an explicit “还有 N 项” line, never silent overflow.
     *
     * The position rides on the style, not a one-off DOM write. Height is auto
     * and `bottom` is cleared once a remembered `top` exists: unlike the old
     * fixed-height capsule, this card grows with its rows but must not stretch
     * between an inline top and the CSS bottom.
     */
    var miniHasAgenda = agendaNow.rows.length > 0
    // Width follows the content (see MINI_CAPSULE_WIDTH_MAX): long titles stop at
    // 448 px and ellipsise there; the 384 px floor gives every state a wide stance.
    var miniInline = Object.assign(
      {
        width: 'fit-content',
        minWidth: MINI_CAPSULE_WIDTH_MIN,
        maxWidth: MINI_CAPSULE_WIDTH_MAX,
        height: 'auto',
      },
      mini.style,
    )
    if (mini.style && mini.style.top !== undefined) miniInline.bottom = 'auto'
    return h(
      'div',
      {
        className: util.cx(
          'ot-root ot-float-mini',
          mini.dragging ? 'is-dragging' : null,
          relay !== null ? 'has-relay' : null,
          miniHasAgenda ? 'has-agenda' : null,
          agendaNow.overflow > 0 ? 'has-overflow' : null,
          doneAck !== null ? 'is-just-done' : null,
        ),
        style: miniInline,
        ref: mini.ref,
      },
      ui.button({
        small: true,
        iconOnly: true,
        icon: 'grip',
        variant: 'ghost',
        className: 'ot-grip',
        // The grip is the handle the drag looks for: a press inside it moves the
        // card, a press anywhere else belongs to whatever was pressed.
        ref: miniGrip,
        // The handle the drag looks for arrives as a ref, and a ref is silent when
        // it never attaches. The attribute is the fallback the drag can find by
        // itself (see `gripNode()` in drag.js), so a dropped ref costs the card a
        // hover cursor at worst — never the drag.
        'data-ot-grip': 'mini',
        // No onClick: this control exists to be dragged, and a tap on it that
        // did something else would be a surprise. The card is expanded from the
        // ⤢ button beside it.
        title: '按住这里拖动小卡片',
        ariaLabel: '拖动小卡片',
      }),
      ui.ring({
        size: 44,
        stroke: 5,
        className: 'ot-float-mini-ring',
        // The ring used to be the pomodoro's and nothing else — with no focus
        // session it was an empty circle beside a live schedule. It is the
        // schedule's now: how far through the block, with a notch where the next
        // row inside it begins.
        progress: clockFace !== null ? clockFace.progress : timer ? timer.progress : 0,
        // One notch on the resting ring: the rail still carries the full list.
        marks: clockMarks.slice(0, 1),
        break: spanFace !== null ? clockFace.days.index >= clockFace.days.total : timer ? timer.phase === 'short' || timer.phase === 'long' : false,
        gradientId: 'ot-mini-gradient',
        // The 44 px ring has room for a counted ring: `3/5` in the middle and one
        // cell per day lit around it. It no longer needs a tiny "play" glyph to
        // stand in for the whole schedule.
        segments: spanFace !== null ? clockFace.days.total : 0,
        doneIndex: spanFace !== null ? clockFace.days.index - 1 : -1,
        children:
          spanFace !== null
            ? h(
                'span',
                { style: { fontSize: 11.5, fontWeight: 700, fontVariantNumeric: 'tabular-nums', lineHeight: 1 } },
                // The run stays in the middle (one cell per day is the ring) and
                // the headline says what the number counts.
                clockFace.days.index + '/' + clockFace.days.total,
              )
            : timer && timer.phase !== 'idle'
              ? h(
                  'span',
                  { style: { fontSize: 13, fontWeight: 700, fontVariantNumeric: 'tabular-nums', lineHeight: 1 } },
                  String(Math.ceil(timer.remainingMs / 60000)),
                )
              : ui.glyph('play', 17),
      }),
      h(
        'div',
        { className: 'ot-float-mini-body' },
        // Number and caption share one line so the caption reads as the number's
        // unit ("3时52分 后结束"), not as the title's prefix on the line below.
        h(
          'div',
          { className: util.cx('ot-float-mini-headline', compactClock ? 'ot-float-mini-headline-compact' : null) },
          h('span', { className: util.cx('ot-float-mini-time', compactClock ? 'ot-float-mini-time-compact' : null) }, dotText),
          dotCaption !== '' && dotCaption !== dotText
            ? h('span', { className: 'ot-float-mini-caption' }, dotCaption)
            : null,
        ),
        // A running focus session owns the headline. When agenda rows exist the
        // old meta line no longer carries its subject, so keep a one-line "what
        // am I focusing on" above the rail; without rows the meta fallback below
        // still does this job (and avoids repeating it).
        miniHasAgenda && clockMode === 'timer' && clockTitle !== ''
          ? h('div', { className: 'ot-float-mini-focus', title: clockTitle }, '专注 · ' + clockTitle)
          : null,
        /**
         * The older-host fallback: when neither array was published, `agendaOf`
         * still builds the rail below from `currentEvent` / `nextEvent`. Only a
         * genuinely row-less card (idle, or a span-only card carrying no events)
         * reaches this legacy meta line.
         */
        !miniHasAgenda ? h('div', { className: 'ot-float-mini-meta', title: dotTitle }, dotMeta) : null,
      ),
      h(
        'div',
        { className: 'ot-float-mini-actions' },
        ui.button({ small: true, iconOnly: true, icon: 'expand', title: '展开', onClick: grow }),
        ui.button({ small: true, iconOnly: true, variant: 'ghost', icon: 'close', title: '收起小卡片', onClick: hide }),
      ),
      /**
       * The rail spans the whole card, not just the narrow text column beside the
       * ring. That is what gives a 9-character title like 示例课程甲 room
       * to stay readable instead of losing its last three characters to ellipsis.
       * It is a fifth direct child; CSS puts it on its own grid row under the
       * header (grip / ring / headline / actions).
       *
       * The overflow note is a real button: clicking it grows the card, where the
       * complete current and upcoming lists are visible. `还有 N 件` tells the
       * truth even when the resting budget is full, so nothing is silently absent.
       */
      miniHasAgenda || relay !== null
        ? h(
            'div',
            { className: 'ot-float-mini-railwrap' },
            miniHasAgenda
              ? h(AgendaRail, { rows: agendaNow.rows, label: '正在进行与紧邻日程', pending: pending, onDone: completeEvent })
              : null,
            agendaNow.overflow > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'ot-float-mini-more',
                    title: '展开查看全部日程',
                    onClick: grow,
                  },
                  '还有 ' + agendaNow.overflow + ' 件 · 展开全部',
                )
              : null,
            // What happens after this run. Built from the host's own rows rather
            // than its sentence, so the tag can be a tag — `课后` is a label,
            // `19:10 示例活动甲` is the fact. It sits below the rail: first the
            // rows that are now / next, then the thing after the run lets out.
            relay !== null
              ? h(
                  'div',
                  { className: 'ot-float-mini-relay', title: relay.title },
                  relay.label !== '' ? h('span', { className: 'ot-float-mini-relay-tag' }, relay.label) : null,
                  h('span', { className: 'ot-float-mini-relay-text' }, relay.text),
                )
              : null,
          )
        : null,
      // Announced, not painted: the row leaving the rail and the clock advancing
      // are the visible confirmation. The live region exists in both shapes so a
      // screen reader gets the same sentence ("done, no longer tracking") the
      // halo gives the eye. Positioned out of flow so it is not a grid child.
      h(
        'span',
        { className: 'ot-float-live', role: 'status', 'aria-live': 'polite' },
        doneAck !== null ? '已标记完成「' + doneAck.title + '」，小环不再关注它' : '',
      ),
    )
  }

  /**
   * The upcoming rows, with the relay divider where this run lets out.
   *
   * The divider belongs *in* the list, not in a second block: "what comes after
   * this class" is an answer about these rows, and a separate section would print
   * the same evening twice on a card with room for eight rows. It goes in
   * immediately before the first row the host named as a relay item, and every
   * such row carries `data-relay` so the accent is one stylesheet rule instead of
   * a per-row class decision here.
   */
  /**
   * Expanded card: every live row is shown here, not the five-row miniature
   * budget. The same rail component is reused so the dot/tag grammar the person
   * learned on the capsule carries straight into the open card.
   */
  var expandedCurrentRows = agendaNow.currentRows.map(function (event) {
    return agendaRow(event, 'current', '')
  })
  var nearRelationById = {}
  agendaNow.nearRows.forEach(function (event) {
    if (event && event.id) nearRelationById[event.id] = event.relation || 'tight'
  })
  var listRows = []
  var relayMarked = false
  var relayIds = relay !== null ? relay.ids : {}
  // The top "next" block already names the nearest departure with its countdown
  // and time range. Repeating that same row as the first item of the list reads
  // as two appointments; the list continues from the rows *after* it.
  upcoming
    .slice(0, 12)
    .filter(function (event) {
      return !next || event.id !== next.id
    })
    .forEach(function (event) {
    var isRelay = relayIds[event.id] === true
    var nearRelation = nearRelationById[event.id]
    var isNear = typeof nearRelation === 'string'
    if (isRelay && !relayMarked) {
      relayMarked = true
      listRows.push(h('div', { key: 'relay-mark', className: 'ot-float-list-mark' }, relay.mark))
    }
    // A row that is not today says which day it is: `13:00` alone on a card
    // floating over Thursday reads as today, which is how a quiz on Saturday
    // becomes a missed quiz. The host names the day (`dayLabel`), so the card
    // and the panel cannot disagree about what "明天" means.
    var dayPrefix = event.dayLabel && event.dayLabel !== '今天' ? event.dayLabel + ' ' : ''
    var eventTitle = event.effectiveTitle || event.title || '日程'
    // Same rule as the rail: only a row with an id can be marked done. An older
    // host or a hand-built fixture without ids keeps the inert list row it had.
    var eventId = event.id === undefined || event.id === null ? '' : String(event.id)
    var actionable = eventId !== ''
    var busy = actionable && pending[eventId] === true
    listRows.push(
      h(
        'div',
        {
          key: event.id,
          className: 'ot-float-row',
          'data-phase': event.phase,
          'data-shape': event.timeShape || 'span',
          'data-actionable': actionable ? 'true' : null,
          'data-busy': busy ? 'true' : null,
          // The same marker the divider announces: the accent is what makes the
          // few rows after the run read as one group rather than as more rows.
          'data-relay': isRelay ? 'true' : null,
          // The tight cluster is the answer to "what else is right next to the
          // nearest row". Its rows share one accent rule; the non-nearest ones
          // also carry the same 同刻 / 期间 / 紧接 word the capsule rail uses.
          'data-near': isNear ? 'true' : null,
          'data-relation': isNear && nearRelation !== 'next' ? nearRelation : null,
        },
        h('span', { className: 'ot-float-row-time' }, dayPrefix + (event.effectiveStart || '—')),
        isNear && nearRelation !== 'next'
          ? h(
              'span',
              { className: 'ot-float-row-near-tag', 'data-relation': nearRelation },
              AGENDA_RELATION_LABELS[nearRelation] || AGENDA_RELATION_LABELS.tight,
            )
          : null,
        h('span', { className: 'ot-float-row-title', title: eventTitle }, eventTitle),
        h(
          'span',
          // The percentage/time answer on the right. `ot-float-row-when` gives it
          // the reserved column the completion pill takes over on hover.
          { className: 'ot-sub ot-float-row-when', style: { fontSize: 10.5 } },
          event.timeShape === 'due' ? util.formatRelative(event.minutesUntilStart) + '截止' : util.formatRelative(event.minutesUntilStart),
        ),
        actionable
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-float-row-hit',
                'data-ot-done': eventId,
                'data-busy': busy ? 'true' : null,
                disabled: busy,
                'aria-busy': busy ? 'true' : null,
                'aria-label': '完成「' + eventTitle + '」',
                title: '完成「' + eventTitle + '」 · 完成后不再关注',
                onClick: function () {
                  completeEvent({ id: eventId, title: eventTitle })
                },
              },
              h(DonePill, { busy: busy }),
            )
          : null,
      ),
    )
    })

  return h(
    'div',
    {
      className: util.cx(
        'ot-root ot-float-shell',
        pill.dragging ? 'is-dragging' : null,
        doneAck !== null ? 'is-just-done' : null,
      ),
      // `left`/`top` come from the remembered position; `right`/`bottom` are the
      // resting corner for the first paint, before the layout effect has measured
      // anything. Both present is fine — with `left` set, that one wins.
      style: Object.assign(
        {
          position: 'fixed',
          right: 18,
          bottom: 18,
          zIndex: 30,
          width: 320,
          maxHeight: 'min(70vh, 560px)',
        },
        pill.style,
      ),
      ref: pill.ref,
    },
    h(
      'div',
      { className: 'ot-float-head' },
      h(
        'span',
        { className: 'ot-grip', title: '按住这里拖动卡片', ref: pillGrip, 'data-ot-grip': 'pill' },
        ui.glyph('grip', 14),
      ),
      h('span', { className: 'ot-float-title' }, 'Orbit Time'),
      h('div', { className: 'ot-headspace' }),
      ui.button({ small: true, iconOnly: true, icon: 'expand', title: '在桌面悬浮窗中打开', onClick: expandWindow }),
      ui.button({ small: true, iconOnly: true, icon: 'minus', title: '收起为小圆点', onClick: collapse }),
      ui.button({ small: true, iconOnly: true, variant: 'ghost', icon: 'close', title: '关闭这张卡片', onClick: hide }),
    ),
    timer
      ? h(
          'div',
          { style: { display: 'grid', placeItems: 'center' } },
          /**
           * The ring carries the same clock face as the desktop widget.
           *
           * It used to show the pomodoro's own remaining time unconditionally, so
           * with no focus session running this card sat on `00:00` beside a live
           * schedule — the same defect the floating capsule had. `snapshot.clock`
           * is the host's single answer to "what should the big number be", and
           * both surfaces read it.
           *
           * The number is the host's `text` — the widest form, `3 天 14 小时` — and
           * the class follows `scale`, because a sentence needs a smaller size
           * than a clock: at the ring's 40 px a five-unit phrase runs past the
           * circle and clips. `ot-ring-time-day` is that size.
           */
          ui.ring({
            size: 138,
            stroke: 9,
            className: 'ot-ring',
            progress: spanFace !== null ? spanFace.progress : clockFace ? clockFace.progress : timer.progress,
            running: timer.running,
            // The rows that start inside this block: the expanded ring gets all of
            // them, the dot gets the first. Same data, different room.
            marks: clockMarks,
            // A multi-day task owns the ring once nothing timed is running; its
            // last day switches to the break palette because "today is the last
            // day" is the one day the number has to shout.
            break: spanFace !== null
              ? spanFace.days.index >= spanFace.days.total
              : timer.phase === 'short' || timer.phase === 'long',
            gradientId: 'ot-widget-gradient',
            segments: spanFace !== null ? spanFace.days.total : 0,
            doneIndex: spanFace !== null ? spanFace.days.index - 1 : -1,
            label:
              (clockFace ? clockFace.caption || '' : '计时 ') +
              bigText,
            children: [
              h(
                'div',
                {
                  className: util.cx(
                    'ot-ring-time ot-float-time',
                    // Below a day this is the clock it always was; from a day up it
                    // is a phrase, and the phrase gets its own size. A `word` face
                    // (`3 小时 52 分`) is a phrase too — `time` is only the
                    // pomodoro's stopwatch now.
                    clockFace && clockFace.scale === 'day' ? 'ot-ring-time-day' : null,
                    clockFace && clockFace.scale === 'word' ? 'ot-ring-time-word' : null,
                  ),
                  key: 't',
                },
                ringText,
              ),
              h('div', { className: 'ot-ring-phase', key: 'p' }, clockFace ? clockFace.caption : timer.phase === 'focus' ? '专注' : timer.phase === 'idle' ? '待机' : '休息'),
              /**
               * The run's name stays *inside* the ring only when the number is
               * short enough to leave room. In guard mode the number is a whole
               * duration (`22时28分`) and the phase sits under it; a third line
               * then reaches the ring's narrow bottom, where it crossed the track
               * and read as text pinned against the circle. Guard mode shows the
               * run as the 跨天 chip below the ring instead — same fact, room to
               * read it.
               */
              spanFace !== null && spanContext !== null && clockMode !== 'guard'
                ? h(
                    'div',
                    {
                      className: 'ot-ring-subject',
                      key: 's',
                      // The visible line is the remaining days (what the ring's
                      // cells cannot say); the tooltip carries which day of how
                      // many, for a run that is half over and wants both.
                      title: spanContext.title + ' · 第 ' + spanContext.dayIndex + '/' + spanContext.totalDays + ' 天',
                    },
                    spanContext.title + ' · ' + (spanContext.last ? '最后一天' : '还剩 ' + Math.max(0, spanContext.leftDays) + ' 天'),
                  )
                : null,
            ],
          }),
          h(
            'div',
            { className: 'ot-row', style: { justifyContent: 'center', marginTop: 8 } },
            timer.running
              ? ui.button({ small: true, icon: 'pause', onClick: function () { timerCommand('pause') } }, '暂停')
              : ui.button({ small: true, variant: 'primary', icon: 'play', onClick: function () { timerCommand(timer.phase === 'idle' || timer.remainingMs <= 0 ? 'start' : 'resume', { phase: 'focus' }) } }, '开始'),
            ui.button({ small: true, icon: 'skip', title: '完成当前阶段', onClick: function () { timerCommand('skip') } }),
            // Finishing a multi-day task from the card: one press ends the whole
            // run, which is the only "done" a span has.
            spanFace !== null
              ? ui.button(
                  {
                    small: true,
                    icon: 'check',
                    title: '整段完成（不是只完成今天）',
                    onClick: function () {
                      void store.store.spanAction('done', { id: spanFace.id }).catch(function (error) {
                        store.store.reportAction('error', '跨天任务没能完成', String((error && error.message) || error))
                      })
                    },
                  },
                  '完成整段',
                )
              : null,
          ),
        )
      : null,
    h(
      'div',
      { className: 'ot-float-next' + (current ? ' ot-float-now' : '') },
      // The in-page card shows what is running *and* what is next; this widget is
      // the same two answers in less room. Without the first line an open task
      // read as "next" for hours and the actual next row never appeared at all.
      //
      // A span whose ring was taken away (a pomodoro is running, or a class is in
      // progress) still gets one line: it is the background of the whole week, and
      // "it vanished because something else had the number" is how a feature stops
      // being trusted.
      /**
       * One line for the multi-day task when the ring is not already showing it.
       * That used to mean "only when a pomodoro or a class took the ring"; guard
       * mode hands the ring to the duration too, and the run then had no line at
       * all while its name was being drawn against the ring's edge.
       */
      activeSpan !== null && (spanFace === null || clockMode === 'guard')
        ? h(
            'div',
            { className: 'ot-float-span' },
            h('span', { className: 'ot-float-span-tag' }, '跨天'),
            h('span', { className: 'ot-float-span-title', title: activeSpan.effectiveTitle }, activeSpan.effectiveTitle),
            h('span', { className: 'ot-sub', style: { fontSize: 10.5, flex: 'none' } }, '第 ' + activeSpan.dayIndex + '/' + activeSpan.totalDays + ' 天'),
          )
        : null,
      expandedCurrentRows.length > 0
        ? h(AgendaRail, {
            rows: expandedCurrentRows,
            className: 'ot-float-agenda-expanded',
            label: '正在进行',
            pending: pending,
            onDone: completeEvent,
          })
        : null,
      h('div', { className: 'ot-float-next-title' }, next ? next.effectiveTitle || next.title : current ? '之后没有日程了' : '接下来没有日程'),
      h(
        'div',
        { className: 'ot-float-next-meta' },
        next
          ? (next.dayLabel && next.dayLabel !== '今天' ? next.dayLabel + ' ' : '') +
            (next.effectiveStart || '全天') +
            (next.effectiveEnd ? '–' + next.effectiveEnd : next.timeShape === 'due' ? ' 截止' : '') +
            ' · ' +
            util.formatRelative(next.minutesUntilStart) +
            (next.classroom ? ' · ' + next.classroom : '')
          : current
            ? '做完手头这个，今天就空了'
            : '享受空白时间',
      ),
    ),
    listRows.length > 0 ? h('div', { className: 'ot-float-list' }, listRows) : null,
    h(
      'div',
      { className: 'ot-float-foot' },
      ui.button({
        small: true,
        icon: 'check',
        disabled: !next,
        onClick: function () {
          if (next) void store.store.eventAction('done', { id: next.id, done: true }).catch(function () {})
        },
      }, '完成'),
      ui.button({
        small: true,
        icon: 'clock',
        disabled: !next,
        onClick: function () {
          if (next) void store.store.eventAction('snooze', { id: next.id, minutes: 5 }).catch(function () {})
        },
      }, '稍后 5 分'),
    ),
    // The same live-region sentence the capsule carries, so completing a row from
    // the open card is announced even when the row it was on is now gone.
    h(
      'span',
      { className: 'ot-float-live', role: 'status', 'aria-live': 'polite' },
      doneAck !== null ? '已标记完成「' + doneAck.title + '」，小环不再关注它' : '',
    ),
  )
}

exports.Dashboard = Dashboard
exports.Notices = Notices
exports.ActionReport = ActionReport
exports.FloatingWidget = FloatingWidget
exports.TABS = TABS
