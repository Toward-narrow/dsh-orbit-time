/** Orbit Time client — adding one event by hand, and correcting one that moved.
 *
 * The Excel pipeline answers "what did the roster put me on". It cannot answer
 * "remind me about this at 3pm" — a workbook row is the only thing the importer
 * knows how to make, so anything not in a roster had nowhere to go. This form is
 * that somewhere: click the date on the calendar, type one line, done.
 *
 * It is also the correction surface. Whatever the row's origin, the same form
 * opens over it with its current values, and saving sends an `edit` that becomes
 * an override — see `CORRECTABLE` in the host half for why the roster row itself
 * is never rewritten.
 *
 * Rows created here are marked as hand-added by the host and are kept across
 * re-imports (see `MANUAL_SHEET` in the host half), so they behave like the rest
 * of the schedule: reminders, the timeline, the companion, and the calendar all
 * treat them as ordinary events.
 */

var util = require('./util.js')
var ui = require('./ui.js')
var React = util.React
var h = util.h

/**
 * How a row knows when it happens.
 *
 * This is the answer to "有些事情的结束时间不好设置". Forcing every row into a
 * start and an end made the app invent one, and an invented end is worse than no
 * end: it says you are free at a time you are not, and it hides the rest of the
 * day behind a block that looks busy but is not.
 *
 *   span  有开始也有结束 — a lecture, a meeting, a shift
 *   open  开始了，做完为止 — a task you cannot timebox
 *   due   只有一个截止时刻 — a submission deadline
 *   days  连续多天 — one task that owns a stretch of days, finished once
 */
var SHAPES = [
  {
    key: 'span',
    label: '有起止时间',
    hint: '课表、会议这种知道几点结束的',
  },
  {
    key: 'open',
    label: '只有开始',
    hint: '做到几点不好说，做完再点完成',
  },
  {
    key: 'due',
    label: '只要截止',
    hint: '只有交作业 / 报名这类一个时刻',
  },
  {
    key: 'days',
    label: '连续多天',
    hint: '几天都是同一件事：整段只完成一次，不按天打卡',
  },
]

/** Minutes past the hour, so `nextHourClock` never has to parse a clock string. */
function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes()
}

/** The next full hour, so a blank form opens on a round time. */
function nextHourClock(now) {
  var minutes = minutesOfDay(now)
  var next = (Math.floor(minutes / 60) + 1) * 60
  return next >= 1440 ? '23:00' : util.fromMinutes(next)
}

function blankDraft(dayKey, now) {
  var start = nextHourClock(now)
  return {
    date: dayKey,
    title: '',
    start: start,
    // A new row still defaults to a span: that is what most rows are, and the
    // other shapes are one click away rather than the default surprise.
    timeShape: 'span',
    end: util.addMinutes(start, 60),
    // Only used by the "连续多天" shape. A new multi-day task starts today and
    // ends tomorrow, which is the shortest run that is still "several days" —
    // one day is a plain `open` task with a time.
    startDate: dayKey,
    endDate: util.shiftDay(dayKey, 1),
    // The optional window inside each day. Empty means "this run is background":
    // it books no time at all. Filling both turns it into a real block on every
    // day it covers.
    windowStart: '',
    windowEnd: '',
    // Repeating: how the *same* row happens again next week. It is not a time
    // shape of one row — the rule writes ordinary rows, one per occurrence.
    repeat: 'none',
    weekdays: [],
    repeatUntil: '',
    location: '',
    notes: '',
  }
}

/** The seven weekday chips, Sunday-first like `Date.getDay()`. */
var WEEKDAY_CHIPS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
]

/**
 * The draft for an existing row, so the form opens on its real values.
 *
 * Reads `effective*` rather than the raw fields: an imported row that was already
 * corrected has to show the corrected time, or saving again would quietly revert
 * it to what the roster said.
 */
function draftFromEvent(event) {
  var shape = event.timeShape === 'open' || event.timeShape === 'due' ? event.timeShape : 'span'
  return {
    id: event.id,
    date: event.effectiveDate || event.date || util.todayKey(),
    title: event.effectiveTitle || event.title || '',
    start: event.effectiveStart || event.start || '',
    timeShape: shape,
    end: shape === 'span' ? event.effectiveEnd || event.end || '' : '',
    location: event.location || '',
    notes: event.notes || '',
    // Remembered so "看起来没改" saves nothing and the panel can say so.
    original: {
      title: event.effectiveTitle || event.title || '',
      date: event.effectiveDate || event.date || '',
      start: event.effectiveStart || event.start || '',
      end: event.effectiveEnd || event.end || '',
      timeShape: shape,
      location: event.location || '',
      notes: event.notes || '',
    },
  }
}

/**
 * The draft for an existing multi-day task.
 *
 * Its two ends are *dates*, not times: the whole reason a span is not an event
 * with a range is that a task which runs for a week has no meaningful clock
 * time, and asking for one would push people back into inventing one.
 */
function draftFromSpan(span) {
  var startDate = String(span.startDate || util.todayKey())
  var endDate = String(span.endDate || startDate)
  var windowStart = String(span.windowStart || span.start || '')
  var windowEnd = String(span.windowEnd || span.end || '')
  return {
    id: span.id,
    title: span.effectiveTitle || span.title || '',
    timeShape: 'days',
    startDate: startDate,
    endDate: endDate,
    date: startDate,
    windowStart: windowStart,
    windowEnd: windowEnd,
    start: windowStart,
    end: windowEnd,
    location: span.location || '',
    notes: span.notes || '',
    original: {
      title: span.effectiveTitle || span.title || '',
      startDate: startDate,
      endDate: endDate,
      start: windowStart,
      end: windowEnd,
      location: span.location || '',
      notes: span.notes || '',
    },
  }
}

/** Whole days from one date key to another, inclusive of both ends. */
function spanLength(startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return 0
  var from = new Date(startDate + 'T00:00:00').getTime()
  var to = new Date(endDate + 'T00:00:00').getTime()
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0
  return Math.round((to - from) / 86400000) + 1
}

/**
 * The add / edit form.
 *
 * Kept deliberately small. Every other field the event model carries (course,
 * teacher, category…) is either something the roster knows or something that can
 * be typed into the title; asking for them would turn "remind me at 3" into a
 * data-entry form. `onSaved` gets the day the event landed on, because the panel
 * may need to follow it.
 *
 * `now` arrives as the panel's millisecond clock — that is what the timeline
 * hands every child — not as a Date. Calling `getHours()` on it threw inside this
 * form's first render, and because the panel has no error boundary the entire
 * page went blank. Coercing once, here, is the whole fix.
 */
function ManualEventForm(props) {
  var now = new Date(typeof props.now === 'number' ? props.now : Date.now())
  var editing = typeof props.event === 'object' && props.event !== null
  var editingSpan = typeof props.span === 'object' && props.span !== null
  var pair = React.useState(function () {
    if (editingSpan) return draftFromSpan(props.span)
    return editing ? draftFromEvent(props.event) : blankDraft(props.day, now)
  })
  var draft = pair[0]
  var setDraft = pair[1]
  var busyPair = React.useState(false)
  var busy = busyPair[0]
  var setBusy = busyPair[1]
  var errorPair = React.useState('')
  var error = errorPair[0]
  var setError = errorPair[1]
  var multiDay = draft.timeShape === 'days'

  function edit(key) {
    return function (event) {
      var value = event.target.value
      setDraft(function (previous) {
        var next = Object.assign({}, previous)
        next[key] = value
        // Keep the end behind the start while the user types the start: an end
        // that is now before it would be rejected by nothing and shown as a
        // negative duration only on the timeline.
        if (key === 'start' && next.timeShape === 'span' && util.toMinutes(value) !== null && (util.toMinutes(previous.end) || 0) <= util.toMinutes(value)) {
          next.end = util.addMinutes(value, 60)
        }
        // The same rule for a span's two dates: moving the first day past the
        // last one would make the form say "共 -2 天" while the host quietly
        // swaps the ends. Following the start is what the user meant.
        if (key === 'startDate' && next.timeShape === 'days' && /^\d{4}-\d{2}-\d{2}$/.test(value) && String(next.endDate) < value) {
          next.endDate = value
        }
        return next
      })
    }
  }

  /**
   * The repeat controls.
   *
   * "Repeat" is not a time shape: a repeating row is one rule that writes many
   * ordinary rows, one per occurrence. That is why it lives below the time fields
   * rather than beside the three shape buttons — and why it is only offered on a
   * row being created (editing one occurrence edits that occurrence).
   */
  function setRepeat(mode) {
    setDraft(function (previous) {
      var next = Object.assign({}, previous)
      next.repeat = mode
      if (mode === 'weekly' && util.safeArray(next.weekdays).length === 0) {
        // Default to the weekday the row already sits on — "this, every week".
        var parts = String(next.date || '').split('-').map(Number)
        var date = new Date(parts[0], parts[1] - 1, parts[2])
        next.weekdays = Number.isNaN(date.getTime()) ? [] : [date.getDay()]
      }
      if (mode === 'none') next.repeatUntil = ''
      else if (typeof next.repeatUntil !== 'string' || next.repeatUntil === '') {
        next.repeatUntil = util.shiftDay(String(next.date || util.todayKey()), 90)
      }
      return next
    })
  }

  function toggleWeekday(value) {
    setDraft(function (previous) {
      var days = util.safeArray(previous.weekdays).slice()
      var at = days.indexOf(value)
      if (at === -1) days.push(value)
      else days.splice(at, 1)
      return Object.assign({}, previous, { weekdays: days })
    })
  }

  /** Switching shape decides whether the end field is even shown. */
  function setShape(shape) {
    setDraft(function (previous) {
      var next = Object.assign({}, previous)
      next.timeShape = shape
      if (shape === 'days') {
        // Coming from a day row, keep the day it was on as the first day.
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(next.startDate || ''))) next.startDate = previous.date || util.todayKey()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(next.endDate || '')) || next.endDate < next.startDate) {
          next.endDate = util.shiftDay(next.startDate, 1)
        }
        next.date = next.startDate
        next.end = ''
        if (typeof next.windowStart !== 'string') next.windowStart = ''
        if (typeof next.windowEnd !== 'string') next.windowEnd = ''
      } else if (shape !== 'span') {
        next.end = ''
      } else if (next.end === '') {
        next.end = util.addMinutes(next.start, 60)
      }
      return next
    })
  }

  function submit(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
    // The button and the form both submit; whichever arrives second is a no-op
    // rather than a second copy of the same event.
    if (busy === true) return
    var title = String(draft.title || '').trim()
    if (title === '') {
      setError('先写一句这是什么——比如「示例任务庚」。')
      return
    }
    if (draft.timeShape === 'days') {
      /**
       * A multi-day task has one write path and it is not the event's.
       *
       * Two dates, no clock, and the length is only ever derived — the host
       * stores `startDate`/`endDate` and counts the days itself, so "5 天" in the
       * form and "第 3/5 天" on the ring cannot drift apart.
       */
      var startDate = String(draft.startDate || '')
      var endDate = String(draft.endDate || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        setError('起止日期要写成 2026-03-02 这样。')
        return
      }
      if (endDate < startDate) {
        setError('结束日期不能早于开始日期。')
        return
      }
      /**
       * The optional window. Both ends or neither: a start with no end is a
       * made-up hour waiting to happen, and "09:00 起到不知道几点" is not a
       * window — it is the open-task shape, which a multi-day task is not.
       */
      var windowStart = String(draft.windowStart || '')
      var windowEnd = String(draft.windowEnd || '')
      if ((windowStart === '') !== (windowEnd === '')) {
        setError('每天的时段要么两个都填，要么都留空（留空 = 整天都在，但不占时段）。')
        return
      }
      if (windowStart !== '' && (util.toMinutes(windowStart) === null || util.toMinutes(windowEnd) === null)) {
        setError('每天的时段要写成 09:00–11:00 这样。')
        return
      }
      if (windowStart !== '' && (util.toMinutes(windowEnd) <= util.toMinutes(windowStart))) {
        setError('每天的结束时间要晚于开始时间。')
        return
      }
      setError('')
      setBusy(true)
      var spanPayload = {
        title: title,
        startDate: startDate,
        endDate: endDate,
        start: windowStart,
        end: windowEnd,
        location: String(draft.location || '').trim(),
        notes: String(draft.notes || '').trim(),
      }
      var spanWork
      if (editingSpan) {
        var spanPatch = {}
        Object.keys(spanPayload).forEach(function (key) {
          if (String(spanPayload[key]) !== String(draft.original[key] ?? '')) spanPatch[key] = spanPayload[key]
        })
        if (Object.keys(spanPatch).length === 0) {
          setBusy(false)
          if (typeof props.onCancel === 'function') props.onCancel()
          return
        }
        spanWork = props.store.updateSpan(draft.id, spanPatch)
      } else {
        spanWork = props.store.addSpan(spanPayload)
      }
      spanWork
        .then(function (day) {
          setBusy(false)
          if (typeof props.onSaved === 'function') props.onSaved(day || startDate)
        })
        .catch(function (failure) {
          setBusy(false)
          setError(String((failure && failure.message) || failure))
        })
      return
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(draft.date || ''))) {
      setError('日期要写成 2026-03-02 这样。')
      return
    }
    /**
     * A repeating row: one rule, many ordinary rows.
     *
     * The first occurrence is the date already in the form, and the rule writes
     * from there to `到`. Each occurrence is a normal day row afterwards, so it
     * can be completed, moved or skipped individually.
     */
    if (!editing && !editingSpan && draft.repeat !== 'none') {
      var weekdays = draft.repeat === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : util.safeArray(draft.weekdays)
      if (weekdays.length === 0) {
        setError('选一个星期几，重复才有意义。')
        return
      }
      var until = String(draft.repeatUntil || '')
      if (until !== '' && until < String(draft.date || '')) {
        setError('重复的结束日期不能早于第一次。')
        return
      }
      setError('')
      setBusy(true)
      props.store
        .addSeries({
          title: title,
          start: draft.start || '',
          end: draft.timeShape === 'span' ? draft.end || '' : '',
          from: String(draft.date),
          to: until,
          weekdays: weekdays,
          location: String(draft.location || '').trim(),
          notes: String(draft.notes || '').trim(),
        })
        .then(function (day) {
          setBusy(false)
          if (typeof props.onSaved === 'function') props.onSaved(day || draft.date)
        })
        .catch(function (failure) {
          setBusy(false)
          setError(String((failure && failure.message) || failure))
        })
      return
    }
    if (draft.timeShape === 'span' && draft.start !== '' && draft.end !== '' && util.toMinutes(draft.end) !== null && util.toMinutes(draft.start) !== null) {
      if (util.toMinutes(draft.end) === util.toMinutes(draft.start)) {
        setError('开始和结束不能是同一时刻；要「没有结束时间」，把上面切成「只有开始」。')
        return
      }
    }
    setError('')
    setBusy(true)

    var payload = {
      date: draft.date,
      // An open or due row has no end by definition. Sending the stale `end` here
      // is how a shape change would be silently undone on the next read.
      start: draft.start,
      end: draft.timeShape === 'span' ? draft.end : '',
      timeShape: draft.timeShape,
      title: title,
      location: String(draft.location || '').trim(),
      notes: String(draft.notes || '').trim(),
    }

    var work
    if (editing) {
      // Only what actually changed, so an untouched field keeps following the
      // roster if the roster is later corrected. Saving an identical form sends
      // an empty patch, which the host refuses — so it is short-circuited here.
      var patch = {}
      Object.keys(payload).forEach(function (key) {
        if (String(payload[key]) !== String(draft.original[key] ?? '')) patch[key] = payload[key]
      })
      if (Object.keys(patch).length === 0) {
        setBusy(false)
        if (typeof props.onCancel === 'function') props.onCancel()
        return
      }
      work = props.store.updateEvent(draft.id, patch)
    } else {
      // No owner: this row is not from a roster, and pretending a name here
      // would make the next import compare against it.
      work = props.store.addEvent(Object.assign({ manual: true }, payload))
    }

    work
      .then(function (day) {
        setBusy(false)
        // No "已保存" toast. The form closes, the panel jumps to the day it
        // landed on, and the row is right there — that *is* the confirmation.
        if (typeof props.onSaved === 'function') props.onSaved(day || draft.date)
      })
      .catch(function (failure) {
        setBusy(false)
        setError(String((failure && failure.message) || failure))
      })
  }

  var shapeHint = '只写这一行也行；时间留空就是全天备忘'
  for (var i = 0; i < SHAPES.length; i += 1) {
    if (SHAPES[i].key === draft.timeShape) shapeHint = SHAPES[i].hint
  }
  // Editing one occurrence of a rule: the form edits *this day*, and says so.
  var seriesId = editing && props.event ? props.event.seriesId || (props.event.extras && props.event.extras.seriesId) || '' : ''
  var seriesLabel = editing && props.event && props.event.extras && props.event.extras.seriesSummary ? props.event.extras.seriesSummary : ''
  var repeatable = !editing && !editingSpan && draft.timeShape !== 'due' && draft.timeShape !== 'days'

  function stopSeries() {
    setBusy(true)
    setError('')
    props.store
      .stopSeries(seriesId)
      .then(function () {
        setBusy(false)
        if (typeof props.onSaved === 'function') props.onSaved(draft.date)
      })
      .catch(function (failure) {
        setBusy(false)
        setError(String((failure && failure.message) || failure))
      })
  }

  return h(
    'form',
    { className: 'ot-add' + (editing || editingSpan ? ' ot-add-edit' : ''), onSubmit: submit },
    h(
      'div',
      { className: 'ot-add-head' },
      h('b', null, editingSpan ? '改这段跨天任务' : editing ? '改这一条' : '直接加一条'),
      h('span', { className: 'ot-sub' }, shapeHint),
      h('div', { className: 'ot-headspace' }),
      ui.button({
        small: true,
        variant: 'ghost',
        icon: 'close',
        title: '收起',
        onClick: function () {
          props.onCancel()
        },
      }, '收起'),
    ),
    h(
      'div',
      { className: 'ot-add-shapes', role: 'radiogroup', 'aria-label': '这条日程的时间形式' },
      SHAPES.map(function (shape) {
        return h(
          'button',
          {
            key: shape.key,
            type: 'button',
            role: 'radio',
            'aria-checked': draft.timeShape === shape.key ? 'true' : 'false',
            className: 'ot-shape' + (draft.timeShape === shape.key ? ' ot-shape-on' : ''),
            title: shape.hint,
            onClick: function () {
              setShape(shape.key)
            },
          },
          h('span', { className: 'ot-shape-dot' }),
          h('span', null, shape.label),
        )
      }),
    ),
    h(
      'div',
      {
        className:
          'ot-add-grid' +
          (draft.timeShape === 'span' ? '' : ' ot-add-grid-no-end') +
          (draft.timeShape === 'days' ? ' ot-add-grid-days' : ''),
      },
      h(
        'label',
        { className: 'ot-add-title' },
        h('span', null, '要做什么'),
        h('input', {
          className: 'ot-input',
          type: 'text',
          value: draft.title,
          placeholder: '例如：示例任务庚 / 示例任务己',
          autoFocus: true,
          onChange: edit('title'),
          onKeyDown: function (event) {
            if (event.key === 'Escape') props.onCancel()
          },
        }),
      ),
      /**
       * Two dates replace the date + clock columns for a multi-day task.
       *
       * Showing a start time for "示例任务，周一到周五" is the exact invitation
       * that produced invented hours in the first place: the form would offer a
       * field and invent a value for it. The range is the whole schedule.
       */
      multiDay
        ? h(
            'label',
            null,
            h('span', null, '开始日期'),
            h('input', { className: 'ot-input', type: 'date', value: draft.startDate || '', onChange: edit('startDate') }),
          )
        : h(
            'label',
            null,
            h('span', null, '日期'),
            h('input', { className: 'ot-input', type: 'date', value: draft.date, onChange: edit('date') }),
          ),
      multiDay
        ? h(
            'label',
            null,
            h('span', null, '结束日期'),
            h('input', { className: 'ot-input', type: 'date', value: draft.endDate || '', onChange: edit('endDate') }),
          )
        : h(
            'label',
            null,
            h('span', null, draft.timeShape === 'due' ? '截止' : '开始'),
            h('input', { className: 'ot-input', type: 'time', value: draft.start, onChange: edit('start') }),
          ),
      // The end field exists only where it means something. Showing a greyed-out
      // one for the other shapes invites the user to fill in exactly the number
      // they just said they do not know.
      multiDay
        ? h(
            'div',
            { className: 'ot-add-note' },
            h('span', null, '共几天'),
            h('b', null, spanLength(draft.startDate, draft.endDate) + ' 天 · 完成一次'),
          )
        : draft.timeShape === 'span'
          ? h(
              'label',
              null,
              h('span', null, '结束'),
              h('input', { className: 'ot-input', type: 'time', value: draft.end, onChange: edit('end') }),
            )
          : h(
              'div',
              { className: 'ot-add-note' },
              h('span', null, '结束'),
              h('b', null, draft.timeShape === 'due' ? '不需要' : '不设'),
            ),
      h(
        'label',
        null,
        h('span', null, '地点'),
        h('input', {
          className: 'ot-input',
          type: 'text',
          value: draft.location,
          placeholder: '可不填',
          onChange: edit('location'),
        }),
      ),
      h(
        'label',
        { className: 'ot-add-notes' },
        h('span', null, '备注'),
        h('input', {
          className: 'ot-input',
          type: 'text',
          value: draft.notes,
          placeholder: '可不填',
          onChange: edit('notes'),
        }),
      ),
    ),
    /**
     * The optional window, on its own line.
     *
     * It is not a normal grid cell on purpose: most multi-day tasks have no
     * clock at all, and a pair of time inputs sitting between the dates would
     * read as "these are required". Here it reads as an aside — fill it in only
     * if the run really happens at a fixed hour every day.
     */
    multiDay
      ? h(
          'div',
          { className: 'ot-add-window' },
          h('span', { className: 'ot-add-window-label' }, '每天时段'),
          h('input', {
            className: 'ot-input ot-add-window-time',
            type: 'time',
            value: draft.windowStart || '',
            onChange: edit('windowStart'),
          }),
          h('span', { className: 'ot-sub' }, '–'),
          h('input', {
            className: 'ot-input ot-add-window-time',
            type: 'time',
            value: draft.windowEnd || '',
            onChange: edit('windowEnd'),
          }),
          h('span', { className: 'ot-sub' }, '留空 = 整天都在，但不占时段'),
        )
      : null,
    repeatable
      ? h(
          'div',
          { className: 'ot-add-repeat' },
          h('span', { className: 'ot-add-repeat-label' }, '重复'),
          h(
            'div',
            { className: 'ot-add-repeat-modes', role: 'radiogroup', 'aria-label': '这条日程要不要重复' },
            [
              { key: 'none', label: '不重复' },
              { key: 'daily', label: '每天' },
              { key: 'weekly', label: '每周' },
            ].map(function (mode) {
              return h(
                'button',
                {
                  key: mode.key,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': draft.repeat === mode.key ? 'true' : 'false',
                  className: 'ot-shape' + (draft.repeat === mode.key ? ' ot-shape-on' : ''),
                  onClick: function () {
                    setRepeat(mode.key)
                  },
                },
                h('span', { className: 'ot-shape-dot' }),
                h('span', null, mode.label),
              )
            }),
          ),
          draft.repeat === 'weekly'
            ? h(
                'div',
                { className: 'ot-add-repeat-days' },
                WEEKDAY_CHIPS.map(function (day) {
                  var on = util.safeArray(draft.weekdays).indexOf(day.value) >= 0
                  return h(
                    'button',
                    {
                      key: day.value,
                      type: 'button',
                      'aria-pressed': on ? 'true' : 'false',
                      className: 'ot-weekday' + (on ? ' ot-weekday-on' : ''),
                      onClick: function () {
                        toggleWeekday(day.value)
                      },
                    },
                    day.label,
                  )
                }),
              )
            : null,
          draft.repeat !== 'none'
            ? h(
                'label',
                { className: 'ot-add-repeat-until' },
                h('span', { className: 'ot-sub' }, '到'),
                h('input', {
                  className: 'ot-input',
                  type: 'date',
                  value: draft.repeatUntil || '',
                  onChange: edit('repeatUntil'),
                }),
              )
            : null,
          draft.repeat !== 'none'
            ? h('span', { className: 'ot-sub ot-add-repeat-hint' }, '每次都是独立的一条，可以单独完成或跳过；删掉一条只跳过那一次。')
            : null,
        )
      : null,
    h(
      'div',
      { className: 'ot-add-foot' },
      h(
        'span',
        { className: 'ot-sub' },
        editingSpan
          ? '改的是这一段跨天任务的范围与标题；完成一次 = 整段结束，不按天打卡。'
          : seriesId !== ''
            ? '这是重复日程的一次' + (seriesLabel !== '' ? '（' + seriesLabel + '）' : '') + '：改这里只改这一天。'
            : editing
              ? '改的是这一条在你眼里的时间与标题；Excel 原表不动，重新导入也不会把它改回去。'
              : multiDay
                ? '这几天会合成一条任务，只完成一次；没填每天时段的话，它不占时段也不参与空档计算。'
                : '提醒节奏跟着设置里的来；这条是你自己加的，重新导入 Excel 也不会被覆盖。',
      ),
      h('div', { className: 'ot-headspace' }),
      seriesId !== ''
        ? ui.button({
            small: true,
            variant: 'ghost',
            icon: 'close',
            title: '把这一系列全部移除（不只是这一天）',
            disabled: busy,
            onClick: stopSeries,
          }, '停掉整个重复')
        : null,
      editing && props.onReset
        ? ui.button({
            small: true,
            variant: 'ghost',
            icon: 'refresh',
            title: '丢掉所有修改，回到 Excel 里的原样',
            disabled: busy,
            onClick: function () {
              setBusy(true)
              setError('')
              Promise.resolve()
                .then(function () {
                  return props.onReset()
                })
                .catch(function (failure) {
                  setBusy(false)
                  setError(String((failure && failure.message) || failure))
                })
            },
          }, '还原')
        : null,
      ui.button({
        small: true,
        variant: 'primary',
        icon: editing || editingSpan ? 'check' : 'plus',
        disabled: busy,
        onClick: submit,
      }, busy ? '正在保存…' : editingSpan ? '保存这段' : editing ? '保存修改' : multiDay ? '加进日程' : '加进日程'),
    ),
    error !== '' ? ui.note({ variant: 'warn' }, error) : null,
  )
}

/**
 * The few controls a row carries when it is being changed rather than completed.
 *
 * Separate from the row's main action set on purpose: "完成 / 稍后 / 顺延" are
 * things you do *to* a schedule, while these change what the schedule says. Mixing
 * them into one strip made the destructive one (删除) sit next to the frequent one
 * (完成) with nothing but an icon between them.
 */
function EventEditor(props) {
  return h(
    'div',
    { className: 'ot-ev-edit' },
    h(ManualEventForm, {
      store: props.store,
      day: props.event.effectiveDate || props.event.date || props.day,
      now: props.now,
      event: props.event,
      onCancel: props.onCancel,
      onSaved: props.onSaved,
      onReset: props.onReset,
    }),
  )
}

exports.ManualEventForm = ManualEventForm
exports.EventEditor = EventEditor
exports.blankDraft = blankDraft
exports.nextHourClock = nextHourClock
exports.draftFromEvent = draftFromEvent
exports.draftFromSpan = draftFromSpan
exports.spanLength = spanLength
exports.SHAPES = SHAPES
