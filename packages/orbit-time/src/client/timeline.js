/** Orbit Time client — today's timeline, week strip, and the "next up" card. */

var util = require('./util.js')
var ui = require('./ui.js')
var calendar = require('./calendar.js')
var manual = require('./manual.js')
var timetable = require('./timetable.js')
var React = util.React
var h = util.h

function dayLabel(dayKey) {
  var today = util.todayKey()
  if (dayKey === today) return '今天'
  if (dayKey === util.shiftDay(today, 1)) return '明天'
  if (dayKey === util.shiftDay(today, -1)) return '昨天'
  var parts = String(dayKey).split('-').map(Number)
  var date = new Date(parts[0], parts[1] - 1, parts[2])
  var names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return names[date.getDay()] || dayKey
}

function EventRow(props) {
  var event = props.event
  var store = props.store
  var phase = event.done ? 'past' : event.phase
  var pair = React.useState(false)
  var busy = pair[0]
  var setBusy = pair[1]
  // Where the click failed is where it says so: under this row's own buttons.
  // It used to be a corner toast that covered the page and had to be dismissed.
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]
  // Open in place, over the row itself, so the thing being changed is still on
  // screen while it is changed. A modal would have covered the day behind it.
  var editPair = React.useState(false)
  var editing = editPair[0]
  var setEditing = editPair[1]

  function act(action, body) {
    setBusy(true)
    setError('')
    store
      .eventAction(action, Object.assign({ id: event.id }, body || {}))
      .catch(function (failure) {
        setError(String((failure && failure.message) || failure))
      })
      .then(function () {
        setBusy(false)
      })
  }

  /** Deleting is the same shape: the row disappears, or says why it did not. */
  function remove() {
    if (typeof props.onDelete !== 'function') return
    setBusy(true)
    setError('')
    Promise.resolve()
      .then(function () {
        return props.onDelete(event)
      })
      .catch(function (failure) {
        setError(String((failure && failure.message) || failure))
      })
      .then(function () {
        setBusy(false)
      })
  }

  /**
   * What this row says about its clock, in the shape it actually has.
   *
   * The three shapes are not the same sentence. An open task has no "剩余 N 分"
   * to report — that number used to come from a fabricated end, and showing it
   * was the entire "一直显示 0:00" problem: the countdown ran out while the work
   * was nowhere near done. Now the row says how long it has been running.
   */
  var when = ''
  if (event.phase === 'current') {
    if (event.timeShape === 'open') {
      when = '已进行 ' + Math.max(0, -(event.minutesUntilStart || 0)) + ' 分 · 没设结束'
    } else {
      when = '剩余 ' + Math.max(0, event.minutesUntilEnd || 0) + ' 分'
    }
  } else if (event.phase === 'upcoming') {
    when = event.timeShape === 'due' ? util.formatRelative(event.minutesUntilStart) + '截止' : util.formatRelative(event.minutesUntilStart)
  } else if (event.phase === 'past') {
    when = event.timeShape === 'due' ? '已过截止' : '已结束'
  }

  /**
   * A class row is an ordinary event that belongs to a coloured block on the
   * timetable. Carrying the course's own colour onto the node and the card's
   * left edge answers "which course is this" before the title is read, and it
   * keeps the timeline and the grid visibly describing the same thing.
   */
  var courseColor = event.extras && typeof event.extras.courseColor === 'string' ? event.extras.courseColor : ''

  var tags = []
  if (event.classroom) tags.push(h('span', { className: 'ot-tag', key: 'room' }, ui.glyph('pin', 11), event.classroom))
  else if (event.location) tags.push(h('span', { className: 'ot-tag', key: 'loc' }, ui.glyph('pin', 11), event.location))
  if (event.teacher) tags.push(h('span', { className: 'ot-tag', key: 'teacher' }, event.teacher))
  if (event.course && event.course !== event.title) tags.push(h('span', { className: 'ot-tag', key: 'course' }, event.course))
  if (event.category) tags.push(h('span', { className: 'ot-tag', key: 'cat' }, event.category))
  if (event.owner && props.showOwner !== false) tags.push(h('span', { className: 'ot-tag ot-tag-owner', key: 'owner' }, event.owner))
  // Rows typed in by hand have no roster behind them, and look identical to an
  // imported one otherwise — including when the Excel file is later swapped.
  if (event.source && event.source.sheet === '手动添加') tags.push(h('span', { className: 'ot-tag ot-tag-manual', key: 'manual' }, '自己加的'))
  // Rows the model read out of a document: no file watcher re-reads them, so
  // they behave like typed rows — but they are not something the user wrote.
  if (event.source && event.source.sheet === 'AI 读资料') {
    tags.push(h('span', { className: 'ot-tag ot-tag-ai', key: 'ai', title: 'AI 从资料里读出来的日程' }, 'AI 读出'))
  }
  // Deadlines read off a course site: no file behind them either, and the user
  // needs to know the date came from the site rather than from a roster.
  if (event.source && event.source.sheet === '网络 DDL') {
    tags.push(h('span', { className: 'ot-tag ot-tag-web', key: 'web', title: '从网上（课程平台 / 网页）读到的截止时间' }, '网络 DDL'))
  }
  // A class the timetable materialised. The dot carries the course colour, so
  // the row matches its block on the 课表 tab; the tooltip says what deleting it
  // means, because "删掉" on a repeating class is otherwise ambiguous.
  if (event.source && event.source.sheet === '课程表') {
    tags.push(
      h(
        'span',
        { className: 'ot-tag ot-tag-course', key: 'timetable', title: '来自课表；删掉这一条只跳过这一次' },
        courseColor !== '' ? h('i', { className: 'ot-tag-dot', style: { background: courseColor } }) : null,
        '课程表',
      ),
    )
  }
  // A row the user has corrected says so, and the same badge offers the way back:
  // the roster's version is still there underneath, and "a change I cannot undo"
  // is the reason people stop using an edit button.
  if (event.edited === true) {
    tags.push(
      h('span', { className: 'ot-tag ot-tag-edited', key: 'edited', title: '这一条被你改过；Excel 原表没动' }, '已修改'),
    )
  }
  // A shape badge, because "没有结束时间" is a property of the row and not an
  // accident of the import. Without it the timeline just looks like it lost a value.
  if (event.timeShape === 'due') tags.push(h('span', { className: 'ot-tag ot-tag-shape', key: 'shape' }, '截止'))
  else if (event.timeShape === 'open') tags.push(h('span', { className: 'ot-tag ot-tag-shape', key: 'shape' }, '做到完为止'))
  /**
   * A row that a repeating rule wrote.
   *
   * The tag is the only place that says "there is more of this coming" — without
   * it the row looks like a one-off the user typed, and deleting it looks like
   * deleting the whole thing. The tooltip states the rule so the difference is
   * discoverable before the click.
   */
  if (event.seriesId) {
    var seriesSummaryText = event.extras && event.extras.seriesSummary ? String(event.extras.seriesSummary) : ''
    tags.push(
      h(
        'span',
        { className: 'ot-tag ot-tag-series', key: 'series', title: '重复日程' + (seriesSummaryText !== '' ? '：' + seriesSummaryText : '') + '。删掉这一条只会跳过这一次。' },
        '↻ 重复',
      ),
    )
  }
  if (util.safeArray(event.warnings).length > 0) {
    tags.push(
      h('span', { className: 'ot-tag ot-tag-warn', key: 'warn', title: util.safeArray(event.warnings).join('\n') }, '⚠ ', util.safeArray(event.warnings)[0]),
    )
  }

  // The second line under the time column: a deadline has no end to print, and
  // "—" there reads as missing data rather than as a deliberate shape.
  var endLine = ''
  if (event.timeShape === 'due') endLine = '截止'
  else if (event.timeShape === 'open') endLine = '没有结束'
  else endLine = event.effectiveEnd || event.end || ''

  return h(
    'article',
    {
      className: util.animationClass('ev:' + event.id, 'ot-ev'),
      'data-phase': phase,
      'data-done': event.done ? 'true' : 'false',
      'data-shape': event.timeShape || 'span',
      'data-editing': editing ? 'true' : 'false',
      'data-event-id': event.id,
    },
    // The node keeps the course's colour when there is one — the same hue as
    // the block on the 课表 tab. Every other row keeps the phase colours.
    h('i', {
      className: courseColor !== '' ? 'ot-ev-node ot-ev-course-node' : 'ot-ev-node',
      style: courseColor !== '' ? { background: courseColor } : undefined,
    }),
    /**
     * The status node is also the quick way to finish a row.
     *
     * Hovering anywhere on the row makes the marker turn into a green check; a
     * click there toggles `done` without opening the action bar. The button sits
     * on top of the marker rather than beside it, so the rest state is unchanged
     * and the affordance adds no width to the row. `aria-label` and `title`
     * spell out both directions ("标记完成" / "取消完成"), and a completed row
     * keeps the check visible so restoring it is the same gesture.
     *
     * The host removes done rows from `currentEvents` / `nearEvents` and from
     * `nextEvent`, so completing here is also what makes the 小环 stop following
     * this item — one action, one meaning on both surfaces.
     */
    h(
      'button',
      {
        type: 'button',
        className: 'ot-ev-check',
        'data-quick-done': event.done ? 'undo' : 'done',
        disabled: busy,
        title: event.done ? '取消完成，让小环重新关注这条日程' : '标记完成（完成后小环不再关注它）',
        'aria-label': (event.done ? '取消完成：' : '标记完成：') + (event.effectiveTitle || event.title || '日程'),
        onClick: function () {
          act('done', { done: !event.done })
        },
      },
      ui.glyph('check', 12),
    ),
    h(
      'div',
      { className: 'ot-ev-time' },
      h('div', { className: 'ot-ev-start' }, event.effectiveStart || event.start || '—'),
      endLine !== '' ? h('div', { className: 'ot-ev-end' }, endLine) : null,
    ),
    h(
      'div',
      {
        className: 'ot-ev-card',
        // A thin course-coloured edge, not a repaint: the card still belongs to
        // the timeline's own surface and to its phase styling.
        style: courseColor !== '' ? { borderLeft: '3px solid ' + courseColor } : undefined,
      },
      h(
        'div',
        { className: 'ot-ev-head' },
        h('span', { className: 'ot-ev-title', title: event.effectiveTitle || event.title }, event.effectiveTitle || event.title),
        when ? h('span', { className: 'ot-ev-when' }, when) : null,
      ),
      // Only where the roster and the correction differ: "原定 … → 已顺延" on a row
      // that was never moved would be noise on every imported line.
      (event.effectiveStart && event.effectiveStart !== event.start) || (event.effectiveDate && event.effectiveDate !== event.date) || (event.effectiveTitle && event.effectiveTitle !== event.title)
        ? h(
            'div',
            { className: 'ot-sub ot-ev-moved' },
            '原定 ' +
              [event.date, event.start].filter(function (value) { return value && value !== '' }).join(' ') +
              (event.title !== (event.effectiveTitle || event.title) ? ' · ' + event.title : '') +
              ' → 现在 ' +
              [event.effectiveDate, event.effectiveStart].filter(function (value) { return value && value !== '' }).join(' '),
          )
        : null,
      tags.length > 0 ? h('div', { className: 'ot-tags' }, tags) : null,
      event.notes ? h('div', { className: 'ot-ev-notes', title: event.notes }, event.notes) : null,
      editing
        ? h(manual.EventEditor, {
            store: store,
            event: event,
            day: props.day,
            now: props.now,
            onCancel: function () {
              setEditing(false)
            },
            onSaved: function () {
              setEditing(false)
              if (typeof props.onEdited === 'function') props.onEdited(event)
            },
            onReset: function () {
              setBusy(true)
              setError('')
              return store
                .resetEvent(event.id)
                .then(function () {
                  setBusy(false)
                  setEditing(false)
                })
                .catch(function (failure) {
                  setBusy(false)
                  setError(String((failure && failure.message) || failure))
                })
            },
          })
        : null,
      h(
        'div',
        { className: 'ot-ev-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'ot-btn ot-btn-sm' + (event.done ? '' : ' ot-btn-ghost'),
            disabled: busy,
            onClick: function () {
              act('done', { done: !event.done })
            },
          },
          ui.glyph('check', 12),
          event.done ? '取消完成' : '完成',
        ),
        // Editing is offered on every row, imported ones included. The importer
        // owns the *file*; it has never had a claim on what the user means by it.
        h(
          'button',
          {
            type: 'button',
            className: 'ot-btn ot-btn-sm ot-btn-ghost',
            disabled: busy,
            'aria-expanded': editing ? 'true' : 'false',
            title: '改这一条的时间、标题、地点（Excel 原表不动）',
            onClick: function () {
              setEditing(!editing)
            },
          },
          ui.glyph('pen', 12),
          editing ? '收起修改' : '改一下',
        ),
        event.phase !== 'past'
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-btn ot-btn-sm ot-btn-ghost',
                disabled: busy,
                onClick: function () {
                  act('snooze', { minutes: props.snoozeMinutes || 5 })
                },
              },
              ui.glyph('bell', 12),
              '稍后 ' + (props.snoozeMinutes || 5) + ' 分',
            )
          : null,
        event.start
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-btn ot-btn-sm ot-btn-ghost',
                disabled: busy,
                title: '把这条日程整体推后 10 分钟',
                onClick: function () {
                  act('shift', { minutes: 10 })
                },
              },
              '+10 分',
            )
          : null,
        // Only self-made rows: an imported row deleted here would come back on
        // the next file scan, which is the file doing its job, not a bug to hide.
        // A row the model read off a document has no file behind it either, so it
        // is deletable for the same reason — and so is a class the timetable
        // materialised: its deletion is remembered as a skip, not undone by the
        // next import.
        event.source &&
        (event.source.sheet === '手动添加' || event.source.sheet === 'AI 读资料' || event.source.sheet === '网络 DDL' || event.source.sheet === '课程表')
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-btn ot-btn-sm ot-btn-ghost',
                disabled: busy,
                title:
                  event.source.sheet === 'AI 读资料'
                    ? '删掉这条 AI 读出来的日程'
                    : event.source.sheet === '网络 DDL'
                      ? '删掉这条从网上读到的截止时间'
                      : event.source.sheet === '课程表'
                        ? '跳过这一次课（重新导入课表也不会复活）'
                        : '删掉这条自己加的日程',
                onClick: function () {
                  remove()
                },
              },
              ui.glyph('close', 12),
              '删除',
            )
          : null,
        event.minutesUntilStart !== null && event.minutesUntilStart > 0
          ? h(
              'button',
              {
                type: 'button',
                className: 'ot-btn ot-btn-sm ot-btn-ghost',
                disabled: busy,
                title: '用这条日程开始一个番茄',
                onClick: function () {
                  props.onFocus(event.effectiveTitle || event.title)
                },
              },
              ui.glyph('play', 12),
              '番茄',
            )
          : null,
      ),
      error !== '' ? ui.note({ variant: 'error' }, error) : null,
    ),
  )
}

/**
 * One row of the host's `relay`, written the one way every surface writes it:
 * `19:10 示例活动甲`.
 *
 * The day word is prefixed only when the row is not today, and `今天` is dropped
 * on purpose — a line about today saying 今天 spends its few characters on a word
 * that changes nothing. `明天` is not dropped: `19:10 示例` and `明天 19:10 示例`
 * are two different evenings, and the host lets the relay reach that far.
 */
function relayItemText(item) {
  var title = String(item.title || item.effectiveTitle || '').trim()
  var start = String(item.start || item.effectiveStart || '').trim()
  var day = item.dayLabel && item.dayLabel !== '今天' ? String(item.dayLabel) + ' ' : ''
  return (day + (start !== '' ? start + ' ' : '') + title).trim()
}

/**
 * The host's `relay` in the shape the panel's surfaces draw, or null.
 *
 * `relay` answers "and after this run of classes?" rather than "when does this
 * class end". The host words it (`label` plus the rows after the run) because
 * only it knows where the run stops; the panel draws it. The field is optional:
 * a page loaded before the host half was restarted has no `relay` at all, and an
 * older host must render exactly as it did before rather than grow an empty line.
 *
 * `text` is what a one-line surface can afford, `title` is the whole plan for the
 * tooltip, and `ids` is the row lookup the expanded card uses to place its
 * divider without matching titles.
 */
function relayOf(raw, excludeIds) {
  if (!raw || typeof raw !== 'object') return null
  var rawItems = util.safeArray(raw.items)
  var label = typeof raw.label === 'string' ? raw.label : ''
  var excluded = excludeIds && typeof excludeIds === 'object' ? excludeIds : null
  var removed = 0
  var ids = {}
  var items = []
  for (var index = 0; index < rawItems.length; index += 1) {
    var item = rawItems[index]
    if (!item || typeof item !== 'object') continue
    // The capsule rail already names the rows around the next departure and every
    // live row. If a relay item is one of those visible rows, printing it again as
    // "课后 ..." would make one appointment look like two. Drop the duplicate and
    // rebuild the sentence from what is left. `excluded` is only passed when a
    // caller has an agenda; a plain relay read keeps its old behaviour and text.
    if (excluded && item.id && excluded[item.id] === true) {
      removed += 1
      continue
    }
    if (typeof item.id === 'string' && item.id !== '') ids[item.id] = true
    var text = relayItemText(item)
    if (text !== '') items.push(text)
  }
  // Nothing nameable after the run: the host's own sentence is the only thing
  // left, and a relay without one is not worth a line.
  if (items.length === 0) {
    // When we removed something, the host's original sentence is precisely the
    // duplicate that was filtered out. Returning its fallback would put the same
    // row back on the card in grey.
    if (excluded && removed > 0) return null
    var fallback = typeof raw.lineShort === 'string' && raw.lineShort !== '' ? raw.lineShort : typeof raw.line === 'string' ? raw.line : ''
    return fallback === '' ? null : { label: label, text: fallback, title: fallback, mark: label, ids: {} }
  }
  /**
   * The divider names the moment the run lets out, not the run's name: `课后 ·
   * 18:00 之后` says when the next part of the day starts being the subject. A
   * host that could not name a run end (an open-ended task, a run that has not
   * started) sends `''`, and the divider then keeps the word alone rather than
   * printing a stray separator.
   */
  var runEnd = typeof raw.runEnd === 'string' ? raw.runEnd : ''
  var mark = label
  if (runEnd !== '') mark = (label !== '' ? label + ' · ' : '') + runEnd + ' 之后'
  return {
    label: label,
    // Two facts fit on one line at 272 px; the rest is one hover away.
    text: items.slice(0, 2).join(' · '),
    title: (label !== '' ? label + ' ' : '') + items.join(' · '),
    mark: mark,
    ids: ids,
  }
}

/**
 * The one card at the top of the day: what is happening, and what is next.
 *
 * It used to answer one question with one row, and the row it picked was
 * whichever came first — so a long class, or a task with no end, occupied the
 * card for its whole duration and the appointment after it was invisible. That is
 * the "看不到之后的状态" complaint, and it was the card's shape that caused it, not
 * the data.
 *
 * Two lanes now, and neither can hide the other:
 *
 *   top     what the clock is inside — with a countdown if it has an end, and
 *           "已进行 42 分" if it does not, because an open task has no finish line
 *           to count down to
 *   bottom  what starts next, with its own countdown
 *
 * When only one of them exists the other lane is simply absent rather than
 * filled with an empty placeholder: a card that says "no next up" in a slot that
 * looks like data is worse than a shorter card.
 *
 * Under both lanes, one more line when the host published a `relay`: the first
 * rows after this run of classes. The lanes answer "what is on"; this answers the
 * question a class does not let you go look up — "and then what" — on the surface
 * that is already open.
 */
function NextCard(props) {
  /**
   * The panel card draws the same two lanes the 小环 does:
   *
   *   now       one primary row per live appointment, then the other live rows
   *             as quiet "也在进行" lines (never hidden behind the first)
   *   next      the nearest departure, followed by the tight cluster rows
   *             (同刻 / 期间 / 紧接) that the capsule rail also names
   *
   * Both arrays are optional: a host that predates them still sends one current
   * and one next, and that pair renders the original single-lane-per-answer card.
   */
  var currentEvents = util.safeArray(props.currentEvents)
  var nearEvents = util.safeArray(props.nearEvents)
  if (currentEvents.length === 0 && props.current) currentEvents = [props.current]
  if (nearEvents.length === 0 && props.next) nearEvents = [props.next]
  var current = currentEvents[0] ?? props.current ?? null
  var next = nearEvents[0] ?? props.next ?? null
  var now = props.now
  // The extra lanes already name every live row and the tight cluster; a relay
  // item that is one of those rows would duplicate it. Use the same exclusion
  // contract as the in-page capsule so both surfaces tell one story.
  var agendaIds = {}
  currentEvents.concat(nearEvents).forEach(function (event) {
    if (event && event.id) agendaIds[event.id] = true
  })
  var relay = relayOf(props.relay, agendaIds)

  if (!next && !current) {
    return h(
      'div',
      { className: 'ot-card ot-next' },
      h(
        'div',
        { className: 'ot-next-main' },
        h('div', { className: 'ot-next-title' }, '接下来没有日程了'),
        h('div', { className: 'ot-next-meta' }, '今天是空的，或者日程已经全部结束。要不要开一个番茄？'),
      ),
      h('div', { className: 'ot-countdown' }, h('div', { className: 'ot-countdown-value' }, '☕')),
    )
  }

  /** One lane: a title, a line of detail, and a number on the right. */
  function lane(event, kind) {
    if (!event) return null
    var isCurrent = kind === 'current'
    var openEnded = isCurrent && (event.timeShape === 'open' || event.minutesUntilEnd === null)
    var startMs = event.startMs
    var remainingMs = startMs === null ? 0 : Math.max(0, startMs - now)
    /**
     * The place line: where it is, and nothing about when.
     *
     * It used to open with `15:30–17:00` while the line above it already said
     * `15:30 → 17:00` — the same range twice, in two formats, on one card. The
     * clock belongs to the header, which is the part that is meant to be read.
     */
    var meta = [event.classroom || event.location, event.course, event.teacher]
      .filter(function (value) {
        return value && value !== ''
      })
      .join(' · ')

    var big
    var label
    if (openEnded) {
      // Elapsed, not remaining: an open task has no finish line, and a countdown
      // to a number that does not exist is exactly what used to read "0 分钟".
      var elapsed = Math.max(0, -(event.minutesUntilStart || 0))
      big = String(elapsed)
      label = elapsed < 1 ? '刚开始' : '分钟前开始'
    } else if (isCurrent) {
      big = String(Math.max(0, event.minutesUntilEnd || 0))
      label = '分钟后结束'
    } else {
      big = util.formatCountdown(remainingMs)
      label = event.timeShape === 'due' ? '后截止' : '后开始'
    }

    /**
     * The status word beside the clock, and the rule it follows.
     *
     * For the running lane it says what the clock cannot: that this is happening
     * now. For the next lane it says nothing at all, because the only thing left
     * to say would be "in 1 day 5 hours" — which is exactly what the big number
     * on the right already is. Putting both on one card is what made the header
     * read `15:30 →17:00 1 天 5 小时后` with a second `1 天 5 小时` filling the
     * right half of the card.
     */
    var status = ''
    if (openEnded) status = '进行中 · 没有结束时间'
    else if (isCurrent) status = '进行中'
    else if (event.timeShape === 'due') status = event.effectiveEnd ? '' : '截止'
    // `13:00` alone on a card floating over Thursday reads as today. The next
    // lane carries the day word when the host published one, so a quiz two days
    // out cannot look like an appointment this afternoon.
    var laneStart = event.effectiveStart || '全天'
    if (!isCurrent && event.dayLabel && event.dayLabel !== '今天') laneStart = event.dayLabel + ' ' + laneStart

    return h(
      'div',
      { className: 'ot-next-lane', 'data-kind': kind },
      h(
        'div',
        { className: 'ot-next-main' },
        h(
          'div',
          { className: 'ot-next-time' },
          h('span', { className: 'ot-next-start' }, laneStart),
          event.effectiveEnd
            ? h('span', { className: 'ot-next-sep' }, '→ ' + event.effectiveEnd)
            : null,
          status !== '' ? h('span', { className: 'ot-next-count' }, status) : null,
          event.edited === true ? h('span', { className: 'ot-next-edited', title: '这一条被你改过' }, '已修改') : null,
        ),
        h('div', { className: 'ot-next-title', title: event.effectiveTitle || event.title }, event.effectiveTitle || event.title),
        meta !== '' ? h('div', { className: 'ot-next-meta' }, meta) : null,
        /**
         * A bar only where it measures something.
         *
         * An open task has no length, so a bar would be decoration. A row that has
         * not started is at 0% by definition, so its bar is a permanently empty
         * track — which on a card this sparse reads as a broken element rather
         * than as "not begun".
         */
        isCurrent && !openEnded
          ? h('div', { className: 'ot-progress' }, h('i', { style: { width: Math.round((event.progress || 0) * 100) + '%' } }))
          : null,
      ),
      h(
        'div',
        {
          className:
            'ot-countdown' +
            (openEnded ? ' ot-countdown-open' : '') +
            // "1 天 5 小时" is a phrase, not a clock: it needs its own size or it
            // outshouts the event it describes.
            (big.indexOf('天') !== -1 ? ' ot-countdown-long' : ''),
        },
        h('div', { className: 'ot-countdown-value' }, big),
        h('div', { className: 'ot-countdown-label' }, label),
      ),
    )
  }

  var hasBoth = Boolean(next && current)
  /**
   * "然后" is a promise about order. A 10:00–23:00 signup and a 14:30 class are
   * not one after the other — the class starts while the signup is still live.
   * The divider says 下一件 for that relationship and keeps 然后 only when the
   * next row really begins after every live row has finished (or there is no
   * live row). An open-ended live row is never "finished", so it also gets 下一件.
   */
  var nextDuringLive = Boolean(
    next &&
      currentEvents.some(function (event) {
        return event.endMs === null || (event.endMs !== undefined && next.startMs !== null && next.startMs < event.endMs)
      }),
  )
  var dividerText = nextDuringLive ? '下一件' : '然后'
  var extraCurrent = currentEvents.slice(1)
  var nearCluster = nearEvents.slice(1)
  var relationLabel = function (relation) {
    if (relation === 'same') return '同刻'
    if (relation === 'overlap') return '期间'
    if (relation === 'tight') return '紧接'
    return '下一件'
  }
  var extraCurrentRows = extraCurrent.map(function (event) {
    return h(
      'div',
      { key: 'also:' + event.id, className: 'ot-next-side-row', 'data-kind': 'current' },
      h('span', { className: 'ot-next-side-tag' }, '也在进行'),
      h('span', { className: 'ot-next-side-title', title: event.effectiveTitle || event.title }, event.effectiveTitle || event.title),
      h(
        'span',
        { className: 'ot-next-side-time' },
        event.minutesUntilEnd === null
          ? '没有结束时间'
          : '剩余 ' + Math.max(0, event.minutesUntilEnd) + ' 分',
      ),
    )
  })
  var nearClusterRows = nearCluster.map(function (event) {
    var dayPrefix = event.dayLabel && event.dayLabel !== '今天' ? event.dayLabel + ' ' : ''
    return h(
      'div',
      { key: 'near:' + event.id, className: 'ot-next-cluster-row', 'data-relation': event.relation || 'tight' },
      h('span', { className: 'ot-next-cluster-tag' }, relationLabel(event.relation)),
      h(
        'span',
        { className: 'ot-next-cluster-time' },
        (dayPrefix + (event.effectiveStart || '全天')) + (event.timeShape === 'due' ? ' 截止' : ''),
      ),
      h('span', { className: 'ot-next-cluster-title', title: event.effectiveTitle || event.title }, event.effectiveTitle || event.title),
    )
  })
  return h(
    'div',
    { className: 'ot-card ot-next' + (hasBoth ? ' ot-next-both' : '') },
    /**
     * Lanes and relay share one column so the relay sits *under* them whatever
     * the card's own direction is. As a direct child of `.ot-next` it would join
     * the single-lane row and be drawn beside the countdown at panel width.
     */
    h(
      'div',
      { className: 'ot-next-lanes' },
      lane(current, 'current'),
      extraCurrentRows.length > 0
        ? h('div', { className: 'ot-next-alsonow', role: 'list', 'aria-label': '也在进行' }, extraCurrentRows)
        : null,
      hasBoth ? h('div', { className: 'ot-next-divide' }, h('span', null, dividerText)) : null,
      lane(next, 'next'),
      nearClusterRows.length > 0
        ? h(
            'div',
            { className: 'ot-next-cluster', role: 'list', 'aria-label': '紧邻日程' },
            h('span', { className: 'ot-next-cluster-label' }, '紧邻'),
            nearClusterRows,
          )
        : null,
      relay !== null
        ? h(
            'div',
            { className: 'ot-next-relay', title: relay.title },
            relay.label !== '' ? h('span', { className: 'ot-next-relay-tag' }, relay.label) : null,
            h('span', { className: 'ot-next-relay-text' }, relay.text),
          )
        : null,
    ),
  )
}

/**
 * One multi-day task, pinned above the day's rows.
 *
 * It is deliberately *not* an `EventRow`: an event row is a block of time with a
 * clock column, an end and a "剩余 N 分", and a task that owns a week has none of
 * those. What it has instead is "day three of five" — so it gets a different
 * shape, one that says at a glance how many days are already behind it.
 *
 * The dots are the same fact the ring draws, laid flat: five dots, the ones that
 * passed filled, today with a halo, the rest hollow. One motif, two geometries,
 * so nothing has to be learned twice.
 */
function SpanRow(props) {
  var span = props.span
  var store = props.store
  var editingPair = React.useState(false)
  var editing = editingPair[0]
  var setEditing = editingPair[1]
  var busyPair = React.useState(false)
  var busy = busyPair[0]
  var setBusy = busyPair[1]
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]

  var total = Math.max(1, Number(span.totalDays) || 1)
  var index = Math.max(0, Number(span.dayIndex) || 0)
  var left = Math.max(0, Number(span.leftDays) || 0)
  var last = index >= total
  var upcoming = span.phase === 'upcoming'

  /** The days as beads, capped so a month-long run does not become a ruler. */
  var beads = []
  var shown = Math.min(total, 14)
  for (var day = 0; day < shown; day += 1) {
    beads.push(
      h('i', {
        key: day,
        className:
          'ot-span-dot' +
          (day < index - 1 ? ' ot-span-dot-done' : '') +
          (day === index - 1 ? ' ot-span-dot-now' : ''),
      }),
    )
  }
  if (total > shown) beads.push(h('i', { key: 'more', className: 'ot-span-dot ot-span-dot-more' }))

  function act(action, body) {
    setBusy(true)
    setError('')
    store
      .spanAction(action, Object.assign({ id: span.id }, body || {}))
      .catch(function (failure) {
        setError(String((failure && failure.message) || failure))
      })
      .then(function () {
        setBusy(false)
      })
  }

  // The chip already says which day it is; repeating the same fraction on the
  // right is the "15:30–17:00 … 15:30 → 17:00" defect in miniature. So the right
  // side carries only what the chip cannot: how much is left, or when it starts.
  var when = upcoming
    ? span.startsInDays > 0
      ? span.startsInDays + ' 天后开始'
      : '今天开始'
    : last
      ? '共 ' + total + ' 天'
      : '还剩 ' + left + ' 天'

  return h(
    'div',
    { className: 'ot-span', 'data-phase': span.phase, 'data-last': last ? 'true' : 'false' },
    h(
      'div',
      { className: 'ot-span-main' },
      h('span', { className: 'ot-span-tag' }, '跨天'),
      h('span', { className: 'ot-span-title', title: span.effectiveTitle }, span.effectiveTitle),
      h('span', { className: 'ot-span-chip' }, upcoming ? '未开始' : last ? '最后一天' : '第 ' + index + '/' + total + ' 天'),
      // The window is the one clock this kind of task can have; when it has one,
      // say it here rather than making the user infer it from the block below.
      span.hasWindow ? h('span', { className: 'ot-span-chip ot-span-window' }, '每天 ' + span.windowStart + '–' + span.windowEnd) : null,
      h('span', { className: 'ot-span-dots', title: '共 ' + total + ' 天' }, beads),
      h('div', { className: 'ot-headspace' }),
      h('span', { className: 'ot-span-when' }, when),
      !upcoming && !last
        ? ui.button({ small: true, icon: 'check', variant: 'ghost', disabled: busy, title: '整段完成，不是只完成今天', onClick: function () { act('done', { done: true }) } }, '完成整段')
        : null,
      ui.button({ small: true, icon: 'pen', variant: 'ghost', disabled: busy, onClick: function () { setEditing(!editing) } }, '改一下'),
      ui.button({ small: true, icon: 'close', variant: 'ghost', disabled: busy, title: '删除这段跨天任务', onClick: function () { act('remove') } }),
    ),
    editing
      ? h(manual.ManualEventForm, {
          store: store,
          day: span.startDate,
          now: props.now,
          span: span,
          onCancel: function () {
            setEditing(false)
          },
          onSaved: function () {
            setEditing(false)
            void store.refresh(props.day).catch(function () {})
          },
        })
      : null,
    error !== '' ? ui.note({ variant: 'warn' }, error) : null,
  )
}

/**
 * One multi-day task's daily window, drawn where its hours fall.
 *
 * Deliberately not an `EventRow`: there is nothing to tick off and nothing to
 * snooze — the task is completed as a whole, from the band above. This row is the
 * time it books, and it says whose it is.
 */
function SpanSlotRow(props) {
  var span = props.span
  return h(
    'div',
    { className: 'ot-ev ot-ev-span', 'data-phase': span.phase, 'data-last': span.dayIndex >= span.totalDays ? 'true' : 'false' },
    h(
      'div',
      { className: 'ot-ev-time' },
      h('div', { className: 'ot-ev-start' }, span.windowStart || ''),
      h('div', { className: 'ot-ev-end' }, span.windowEnd || ''),
    ),
    h(
      'div',
      { className: 'ot-ev-card ot-ev-span-card' },
      h(
        'div',
        { className: 'ot-ev-head' },
        h('span', { className: 'ot-ev-title', title: span.effectiveTitle }, span.effectiveTitle),
        h('span', { className: 'ot-tag ot-tag-span', title: '这一条是跨天任务每天固定占用的时段' }, '跨天时段'),
      ),
      h(
        'div',
        { className: 'ot-ev-when' },
        '第 ' + span.dayIndex + '/' + span.totalDays + ' 天 · 每天 ' + span.windowStart + '–' + span.windowEnd,
      ),
    ),
  )
}

function TimelineView(props) {
  var store = props.store
  var snapshot = props.snapshot
  var day = props.day
  var now = props.now
  var events = util.safeArray(props.events)
  var stats = props.stats || {}
  /**
   * The course table is not a second page any more.
   *
   * A timetable answers the same question the day list does ("what is on") from
   * the other side: the day says "today", the grid says "this week". Splitting
   * them into two tabs meant the user had to switch pages to see two halves of
   * one fact, so the grid is a section of the timeline now — the same way the
   * month calendar already is. It opens by itself once a timetable exists; with
   * no timetable the button is the way in to the import wizard.
   */
  var timetableState = props.timetableState || null
  var timetableLoaded = !!(timetableState && timetableState.data && timetableState.data.timetable)
  var snapshotHasTimetable = !!(snapshot && snapshot.timetable && snapshot.timetable.hasTimetable)
  /**
   * Open on a page that already has a timetable.
   *
   * `state.timetable.data` is loaded by the section itself, so on the first paint
   * it is still null even when a term was imported long ago — keying the initial
   * state off it alone left the grid collapsed behind "导入课表" until the user
   * clicked something. The snapshot already carries the summary, so that is the
   * honest "is there a timetable" answer at mount.
   */
  var [showTimetable, setShowTimetable] = React.useState(timetableLoaded || snapshotHasTimetable)
  var hasTimetable = timetableLoaded || snapshotHasTimetable
  var [filter, setFilter] = React.useState('all')
  // Closed by default: the strip already answers "what is next", and the month
  // grid is the deliberate long look — see calendar.js.
  var [showCalendar, setShowCalendar] = React.useState(false)
  // Adding an event opens the same form from the calendar, the day bar, and the
  // empty state; keeping the flag here means those three share one form instead
  // of three copies that drift apart.
  var [adding, setAdding] = React.useState(false)
  // A re-read of the roster reports where the button is, not in a corner. The
  // success needs no line at all: the counts and the rows below are the result.
  var [reimporting, setReimporting] = React.useState(false)
  var [reimportError, setReimportError] = React.useState('')

  function reimport() {
    if (reimporting) return
    setReimporting(true)
    setReimportError('')
    store
      .runImport({})
      .catch(function (error) {
        setReimportError(String((error && error.message) || error))
      })
      .then(function () {
        setReimporting(false)
      })
  }

  var visible = events.filter(function (event) {
    if (filter === 'todo') return !event.done && event.phase !== 'past'
    if (filter === 'done') return event.done || event.phase === 'past'
    return true
  })

  /**
   * The day's rows, plus the blocks a multi-day task's daily window puts on the
   * clock.
   *
   * The window is not an event — it cannot be completed, snoozed or shifted —
   * but it *is* booked time (it counts toward the totals and the free slots), and
   * time that counts has to be visible where it falls. So it is merged into the
   * list at its start minute and drawn as a quiet, non-interactive row.
   *
   * `spans` is read here rather than below because the two lists are built from
   * it; `var` hoisting means the later declaration would be `undefined` by now.
   */
  var spans = util.safeArray(snapshot && snapshot.spans)
  var timelineItems = visible.map(function (event) {
    var at = util.toMinutes(event.effectiveStart || '')
    return { kind: 'event', event: event, at: at }
  })
  spans.forEach(function (span) {
    if (span.hasWindow !== true) return
    var at = util.toMinutes(span.windowStart || '')
    if (at === null) return
    timelineItems.push({ kind: 'span', span: span, at: at })
  })
  timelineItems.sort(function (left, right) {
    // Timeless rows last, the same rule the host sorts by.
    if (left.at === null && right.at === null) return 0
    if (left.at === null) return 1
    if (right.at === null) return -1
    return left.at - right.at
  })

  var week = util.safeArray(snapshot && snapshot.week)
  var focusMinutes = Number((snapshot && snapshot.settings.pomodoro.focusMinutes) || 25)

  return h(
    'div',
    { className: 'ot-view' },
    h(
      'div',
      { className: 'ot-daybar' },
      h('div', { className: 'ot-daylist' },
        week.map(function (entry) {
          return h(
            'button',
            {
              key: entry.dayKey,
              type: 'button',
              className: 'ot-daychip',
              'data-active': entry.dayKey === day ? 'true' : 'false',
              onClick: function () {
                void store.setDay(entry.dayKey).catch(function () {})
              },
              title: util.safeArray(entry.titles).join('、'),
            },
            h('span', null, entry.isToday ? '今天' : entry.label),
            h('b', null, String(entry.dayOfMonth)),
            entry.count > 0 ? h('i', null) : null,
          )
        }),
      ),
      h('div', { className: 'ot-headspace' }),
      ui.button({
        small: true,
        variant: adding ? 'primary' : undefined,
        icon: 'plus',
        title: '不经过 Excel，直接给自己加一条日程',
        onClick: function () {
          setAdding(!adding)
        },
      }, '加一条'),
      ui.button({
        small: true,
        variant: showCalendar ? 'primary' : undefined,
        icon: 'calendar',
        title: '按月份看已经导入的日程安排在哪几天',
        onClick: function () {
          setShowCalendar(!showCalendar)
        },
      }, '日历'),
      ui.button({
        small: true,
        variant: showTimetable ? 'primary' : undefined,
        icon: 'sheet',
        title: hasTimetable ? '在同一页展开或收起本周课表（第 N 周 × 节次）' : '导入课表：教务网站 / 网页源码 / ICS / 截图',
        onClick: function () {
          setShowTimetable(!showTimetable)
        },
      }, showTimetable ? '收起课表' : hasTimetable ? '课表' : '导入课表'),
      ui.button({
        small: true,
        icon: 'refresh',
        disabled: reimporting,
        title: reimporting ? '正在重新读取 Excel…' : '重新读取 Excel',
        onClick: reimport,
      }),
    ),
    reimportError !== '' ? ui.note({ variant: 'error' }, '重新抓取失败：' + reimportError) : null,
    adding
      ? h(manual.ManualEventForm, {
          store: store,
          day: day,
          now: now,
          onCancel: function () {
            setAdding(false)
          },
          onSaved: function (savedDay) {
            setAdding(false)
            // The new row is the confirmation now that no toast announces it, so
            // nothing may hide it: the "已完成" filter would (a fresh row is not
            // done), and a form opened on one day must not leave it off-screen on
            // another.
            setFilter('all')
            // Land on the day the event went to, calendar open, so the new row is
            // visible in the timeline below rather than off-screen on another date.
            setShowCalendar(true)
            if (savedDay && savedDay !== day) void store.setDay(savedDay).catch(function () {})
          },
        })
      : null,
    showCalendar
      ? h(calendar.CalendarView, {
          snapshot: snapshot,
          day: day,
          onPickDay: function (dayKey) {
            void store.setDay(dayKey).catch(function () {})
          },
          onMonth: function (monthKey) {
            void store.setMonth(monthKey).catch(function () {})
          },
          onAdd: function () {
            setAdding(true)
          },
          onClose: function () {
            setShowCalendar(false)
          },
        })
      : null,
    // The card answers "what is on" and the relay answers "and after this run",
    // from one snapshot field the host computed once, so the card and the dot
    // cannot name different evening plans.
    h(NextCard, {
      next: snapshot && snapshot.nextEvent,
      current: snapshot && snapshot.currentEvent,
      currentEvents: snapshot && snapshot.currentEvents,
      nearEvents: snapshot && snapshot.nearEvents,
      relay: snapshot && snapshot.relay,
      now: now,
    }),
    /**
     * The timetable sits right under "what is next", not at the top of the page.
     *
     * The day view still answers the first question when the panel opens; the
     * week grid is one button away on the same page, which is the whole point of
     * folding the old tab in. `showTimetable` starts open when a term exists, so
     * the two views are visible together until the user collapses the week.
     */
    showTimetable
      ? h(
          'section',
          { className: 'ot-tt-embed', 'aria-label': '课表' },
          h(timetable.TimetableView, {
            store: store,
            state: timetableState,
            snapshot: snapshot,
            embedded: true,
          }),
        )
      : null,
    h('div', { style: { height: 12 } }),
    h(
      'div',
      { className: 'ot-grid ot-grid-4' },
      ui.stat({ animKey: 'tl-count', icon: 'calendar', label: dayLabel(day) + '日程', value: String(stats.eventCount || events.length), foot: stats.label ? stats.label : '' }),
      ui.stat({
        animKey: 'tl-total',
        icon: 'clock',
        label: '总时长',
        value: Math.round(((stats.totalMinutes || 0) / 60) * 10) / 10 + ' h',
        // "含休息间隙" stopped being true once open tasks stopped inventing an
        // end: the number is now only the time rows actually account for, and
        // saying why it looks small is better than letting it look wrong.
        foot: (stats.openCount || 0) > 0 ? '不含没有结束的 ' + stats.openCount + ' 条' : (stats.dueCount || 0) > 0 ? '不含截止时刻' : '含休息间隙',
      }),
      ui.stat({ animKey: 'tl-done', icon: 'check', label: '已完成', value: Math.round(((stats.doneMinutes || 0) / 60) * 10) / 10 + ' h', foot: (stats.totalMinutes ? Math.round((stats.doneMinutes / stats.totalMinutes) * 100) : 0) + '% 的日程时间' }),
      ui.stat({
        animKey: 'tl-free',
        icon: 'spark',
        label: '下一个空档',
        value: util.safeArray(stats.freeSlots).length > 0 ? stats.freeSlots[0].from : '—',
        foot: util.safeArray(stats.freeSlots).length > 0 ? '可放 ' + Math.max(1, Math.floor(stats.freeSlots[0].minutes / focusMinutes)) + ' 个番茄' : '今天排满了',
      }),
    ),
    h('div', { style: { height: 12 } }),
    /**
     * The multi-day tasks of this day, above the rows and below the stats.
     *
     * They sit outside the filter (all / 未完成 / 已完成): a run that started
     * yesterday is not something you "filter", it is the context the day sits in
     * — and hiding it because the filter says 已完成 is how a user concludes the
     * feature forgot their task.
     */
    spans.length > 0
      ? h(
          'div',
          { className: 'ot-spans' },
          spans.map(function (span) {
            return h(SpanRow, { key: span.id, span: span, store: store, day: day, now: now })
          }),
        )
      : null,
    h(
      'div',
      { className: 'ot-row', style: { marginBottom: 10 } },
      h('span', { className: 'ot-sub' }, '共 ' + events.length + ' 条'),
      h('div', { className: 'ot-headspace' }),
      ['all', 'todo', 'done'].map(function (key) {
        var labels = { all: '全部', todo: '未完成', done: '已完成' }
        return h(
          'button',
          {
            key: key,
            type: 'button',
            className: 'ot-btn ot-btn-sm' + (filter === key ? ' ot-btn-primary' : ' ot-btn-ghost'),
            onClick: function () {
              setFilter(key)
            },
          },
          labels[key],
        )
      }),
    ),
    timelineItems.length === 0
      ? h(
          'div',
          { className: 'ot-empty' },
          h('b', null, events.length === 0 ? (spans.length > 0 ? '这一天没有定时日程' : '这一天没有你的日程') : '当前筛选下没有日程'),
          h(
            'span',
            null,
            events.length === 0
              ? spans.length > 0
                ? '上面那条跨天任务就是今天的内容；想加定时的事，点「加一条」。'
                : '可以自己加一条，或者去「导入」页检查姓名与列匹配。'
              : '切换筛选条件看看。',
          ),
          events.length === 0
            ? h(
                'div',
                { style: { marginTop: 12 } },
                ui.button({
                  small: true,
                  variant: 'primary',
                  icon: 'plus',
                  onClick: function () {
                    setAdding(true)
                  },
                }, '给这天加一条'),
              )
            : null,
        )
      : h(
          'div',
          { className: 'ot-tl' },
          timelineItems.map(function (item) {
            // A multi-day task's daily window is drawn where its hours fall, so
            // the list and the totals tell the same story: if 09:00–11:00 counts
            // as booked time, something has to be visible at 09:00.
            if (item.kind === 'span') {
              return h(SpanSlotRow, { key: 'slot-' + item.span.id, span: item.span })
            }
            var event = item.event
            return h(EventRow, {
              key: event.id,
              event: event,
              store: store,
              day: day,
              now: now,
              showOwner: true,
              snoozeMinutes: util.safeArray(snapshot && snapshot.settings.reminders.snoozeMinutes)[0] || 5,
              onFocus: props.onFocus,
              // The row keeps the promise so it can report its own failure; the
              // deleted row disappearing is the success message.
              onDelete: function (event) {
                return store.removeEvent(event.id)
              },
              onEdited: function () {
                // The reply already carried a fresh snapshot, but a row moved to
                // another date has to leave this list too, and only a re-read is
                // guaranteed to reflect that.
                void store.refresh(day).catch(function () {})
              },
            })
          }),
        ),
    util.safeArray(props.undated).length > 0
      ? h(
          'div',
          { style: { marginTop: 14 } },
          ui.card({
            title: '未定时间的日程',
            children: h(
              'div',
              { className: 'ot-tl' },
              props.undated.map(function (event) {
                return h(EventRow, { key: event.id, event: event, store: store, day: day, now: now, onFocus: props.onFocus })
              }),
            ),
          }),
        )
      : null,
    h('div', { style: { height: 8 } }),
  )
}

exports.TimelineView = TimelineView
exports.NextCard = NextCard
exports.EventRow = EventRow
exports.dayLabel = dayLabel
// Shared with the in-page floating card, which draws the same relay in its own
// two shapes: one reading of the field, three surfaces.
exports.relayOf = relayOf
