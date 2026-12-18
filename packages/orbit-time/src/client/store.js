/** Orbit Time client — process-wide observable state plus the HTTP verbs. */

var util = require('./util.js')
var API = util.API

var listeners = new Set()

var state = {
  ready: false,
  loading: false,
  error: null,
  snapshot: null,
  day: util.todayKey(),
  /** Which month the calendar panel is showing, `YYYY-MM`. */
  month: util.todayKey().slice(0, 7),
  lastFetchAt: 0,
  stale: false,
  importState: {
    status: 'idle',
    message: '',
    preview: null,
    analysis: null,
    error: null,
    /** Why the last analysis did not use the model, when it did not. */
    modelNote: '',
  },
  /**
   * The "read anything" draft: a document, a picture or pasted text that the
   * host turned into candidate events.
   *
   * Separate from `importState` because the two flows answer different
   * questions. An Excel read produces a *mapping* and a verified count ("这些行
   * 属于你"); a document read produces *events* that may need editing one by one.
   * Sharing one blob made the confirmation bar describe the wrong thing.
   */
  extractState: {
    status: 'idle', // idle | reading | ready | saving | done | error
    message: '',
    source: null,
    analysis: null,
    plan: null,
    /** The candidate events, as edited by the user, each with `key` + `include`. */
    draft: [],
    error: null,
  },
  /**
   * The corner stack, and it now only ever carries *reminders*.
   *
   * Every action that reported its result used to push a card here as well —
   * "已加进日程", "已删除", "已保存关注姓名" — and each one had to be dismissed by
   * hand while the page already showed the result (the row is on the timeline,
   * the count changed, the field kept its value). A reminder is the one kind of
   * message that genuinely arrives from nowhere and needs an action, so it is
   * the only kind that still floats over the panel.
   */
  notices: [],
  /**
   * The last click that could not do what it promised, shown in the page.
   *
   * Not a toast: a block in the panel body, belonging to no corner, never on a
   * timer. It exists for actions with no card of their own (the header's
   * floating-window button, the in-window mini card); actions that do have a
   * card render their own error next to themselves.
   */
  actionReport: null,
  floatOpen: false,
  /**
   * Reading deadlines off course sites.
   *
   * The password deliberately does **not** live here: it is a field of the login
   * form, passed straight to the host, and the host either discards it or hands
   * it to DPAPI. Keeping it in the page's shared state would leave it in memory
   * for the whole session and show it to every component that reads the store.
   */
  netddl: {
    platform: 'icourse163',
    status: null,
    /** Which step is running: '' | 'status' | 'login' | 'courses' | 'pull' | 'page' | 'commit' | 'logout'. */
    busy: '',
    message: '',
    /** How the last message should read: 'ok' | 'warn'. */
    level: 'ok',
    error: '',
    /** The host half predates the iframe/login/course fixes; actions would fail. */
    hostStale: false,
    courses: [],
    items: [],
    notes: [],
    page: null,
    /** The AI repair desk: a proposal from the last failed read. */
    repair: null,
  },
  /**
   * The timetable: one weekly grid, and the import wizard that produces it.
   *
   * Two different things live in the same slice on purpose. `data` is the
   * imported truth (what GET /timetable returns), while `plan` is a draft read
   * from a site, a page source or a file that the user has not confirmed yet.
   * Reading never writes to the schedule — same rule as the Excel, document and
   * network-DDL flows — so a bad parser can never look like a scheduling
   * decision.
   *
   * `weekOverride` is local browsing: paging weeks does not ask the host, and
   * `null` means "follow this week" rather than a pinned number.
   */
  timetable: {
    loaded: false,
    loading: false,
    error: '',
    /** `{ ok, timetable, summary, stale }` — the payload of GET /timetable. */
    data: null,
    /** 'idle' | 'web' | 'paste' | 'document' | 'preview'. */
    step: 'idle',
    /** '' | 'open' | 'capture' | 'analyze' | 'commit' | 'course'. */
    busy: '',
    message: '',
    level: 'ok',
    plan: null,
    browser: null,
    weekOverride: null,
    selectedCourseId: '',
    /**
     * The optional "remember the campus account" switch, off unless the user
     * opted in. `accounts` is the username list the host reports — the password
     * never comes back from the host, and never lives in this page's state at
     * all: it is a form field passed straight to the request body.
     *
     * `canQuick` means the board may offer 一键更新: the host only sets it when
     * an account exists *and* a term anchor was established by a previous
     * confirmed import, because a one-click update has nowhere to put courses
     * without the first-week Monday.
     */
    account: {
      loaded: false,
      loading: false,
      error: '',
      accounts: [],
      selectedSchoolId: '',
      canQuick: false,
      busy: '',
    },
  },
  /**
   * Whether the *host* half is older than this page.
   *
   * The two halves are installed together but loaded at different moments: the
   * client bundle is re-fetched on every page refresh, while the host module is
   * imported once when the app starts. A page refresh therefore updates the panel
   * and leaves the old import logic running underneath — which looks exactly like
   * "the fix did nothing". `/health` reports `stateDir` only in the newer host, so
   * its absence is a reliable signal that the app needs a restart, and the panel
   * says so instead of letting the user guess.
   */
  hostStale: false,
  /** Which brain the companion is using, reported by the host. */
  assistant: { mode: 'unknown', reason: 'unknown', detail: '' },
  companion: {
    messages: [
      {
        id: 'welcome',
        role: 'ai',
        // The greeting is UI copy, not a model turn: sending it back would make
        // the provider read it as something Orbyt actually said.
        greeting: true,
        speak: '我是 Orbyt，你的日程副驾。拖一份 Excel、通知、截图给我，或者直接问我今天的安排。',
        detail: '我可以帮你：从 Excel / 文档 / 图片里读出属于你的日程、在开始前 30/10/5 分钟提醒、陪你跑番茄钟。',
        chips: ['生成今日简报', '分析我的空档', '提醒是怎么设置的？'],
      },
    ],
    busy: false,
  },
}

function get() {
  return state
}

function subscribe(listener) {
  listeners.add(listener)
  return function () {
    listeners.delete(listener)
  }
}

function notify() {
  for (var listener of Array.from(listeners)) {
    try {
      listener()
    } catch (error) {
      console.error('[orbit-time] store listener failed', error)
    }
  }
}

function set(patch) {
  state = Object.assign({}, state, patch)
  notify()
}

async function request(path, options) {
  var init = options ? Object.assign({}, options) : {}
  /**
   * A long operation (a login the user is still finishing) must not leave the
   * panel waiting forever if the host dies mid-request: `fetch` has no timeout of
   * its own, so a dead socket pins the card at "等你登录…" with no way back.
   */
  var timeoutMs = init.timeoutMs
  delete init.timeoutMs
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    try {
      init.signal = AbortSignal.timeout(timeoutMs)
    } catch (error) {
      delete init.signal
    }
  }
  init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers || {})
  var response = await fetch(API + path, init)
  var text = await response.text()
  var payload = null
  if (text !== '') {
    try {
      payload = JSON.parse(text)
    } catch (error) {
      throw new Error('接口返回的不是 JSON：' + text.slice(0, 200))
    }
  }
  if (!response.ok) {
    throw new Error((payload && payload.error) || response.status + ' ' + response.statusText)
  }
  return payload
}

async function refresh(day) {
  var target = day || state.day
  // The month is asked for explicitly rather than derived by the host from the
  // open day: "which month is on screen" is the browser's calendar question, and
  // sending it keeps the grid from jumping a month for a user whose timezone is
  // not the host's.
  var month = state.month || String(target).slice(0, 7)
  var query = '/snapshot?day=' + encodeURIComponent(target) + '&month=' + encodeURIComponent(month)
  try {
    var payload = await request(query, { method: 'GET' })
    set({
      snapshot: payload,
      ready: true,
      loading: false,
      error: null,
      lastFetchAt: Date.now(),
      stale: false,
      month: (payload && payload.month && payload.month.monthKey) || month,
    })
    return payload
  } catch (error) {
    set({ loading: false, error: String((error && error.message) || error), stale: state.snapshot !== null })
    throw error
  }
}

/**
 * Ask the host which build it is.
 *
 * `stateDir` arrived with the import/state-directory fix, so an answer without it
 * comes from a host half that predates that work. Cheap and read-only: one GET,
 * swallowed on failure — a diagnostic must never break the panel.
 */
function checkHostBuild() {
  void request('/health')
    .then(function (payload) {
      var stale = !(payload && typeof payload === 'object' && typeof payload.stateDir === 'string' && payload.stateDir !== '')
      if (stale !== state.hostStale) set({ hostStale: stale })
    })
    .catch(function () {
      /* offline: leave the flag alone */
    })
}

function setDay(day) {
  set({ day: day, month: String(day).slice(0, 7) })
  return refresh(day)
}

/**
 * Page the calendar to another month.
 *
 * The open day is left alone: paging months is browsing, not navigating. The
 * user picks a date when they mean to go there, and picking one calls `setDay`.
 */
function setMonth(month) {
  set({ month: month })
  return refresh()
}

async function saveSettings(patch) {
  var payload = await request('/settings', { method: 'POST', body: JSON.stringify({ settings: patch }) })
  set({ snapshot: Object.assign({}, state.snapshot, { settings: payload.settings }) })
  return payload.settings
}

async function previewWorkbook(options) {
  set({ importState: Object.assign({}, state.importState, { status: 'loading', message: '正在读取 Excel…', error: null }) })
  try {
    var payload = await request('/preview', { method: 'POST', body: JSON.stringify(options || {}) })
    set({
      importState: {
        status: 'preview',
        message: '识别到工作表「' + payload.sheet + '」，表头在第 ' + payload.headerRow + ' 行，共 ' + payload.rowCount + ' 行数据。',
        preview: payload,
        analysis: state.importState.analysis,
        error: null,
      },
    })
    return payload
  } catch (error) {
    set({
      importState: {
        status: 'error',
        message: '',
        preview: null,
        analysis: null,
        error: String((error && error.message) || error),
      },
    })
    throw error
  }
}

/**
 * Read the workbook and let the host explain it.
 *
 * One action covers what used to take three: locate the file, work out what the
 * sheet is, and propose a mapping. The result carries both the proposal and the
 * preview rows, so the panel can render a verdict the user can accept in one
 * click or correct field by field.
 */
async function analyzeWorkbook(options) {
  // A workbook read and a document read are two pending confirmations for the
  // same schedule; only one may be on screen at a time.
  if (state.extractState.status !== 'idle') resetExtraction()
  set({
    importState: Object.assign({}, state.importState, {
      status: 'analyzing',
      message: '正在读这份表，判断版式和字段…',
      error: null,
    }),
  })
  try {
    var payload = await request('/analyze', { method: 'POST', body: JSON.stringify(options || {}) })
    var analysis = payload.analysis || {}
    var note = ''
    if (analysis.mode !== 'model') {
      note = analysis.modelDetail
        ? '本机判断（' + analysis.modelDetail + '）'
        : '本机判断（没有可用的模型）'
    }
    set({
      importState: {
        status: 'ready',
        message: analysis.summary || '已读完这份表。',
        preview: payload,
        analysis: analysis,
        error: null,
        modelNote: note,
      },
    })
    return payload
  } catch (error) {
    set({
      importState: Object.assign({}, state.importState, {
        status: 'error',
        message: '',
        error: String((error && error.message) || error),
      }),
    })
    throw error
  }
}

/**
 * Clear the import draft, so the panel goes back to "pick a file".
 *
 * The confirmation step is a *place* in the panel, not a toast: after importing,
 * the panel says so and offers to import another roster. Leaving the previous
 * file's verdict on screen made that second import look like it would replace the
 * first one.
 */
function resetImport() {
  set({
    importState: {
      status: 'idle',
      message: '',
      preview: null,
      analysis: null,
      error: null,
      modelNote: '',
    },
  })
}

async function runImport(options) {
  set({ importState: Object.assign({}, state.importState, { status: 'loading', message: '正在抓取属于你的日程…', error: null }) })
  try {
    var payload = await request('/import', { method: 'POST', body: JSON.stringify(options || {}) })
    if (!payload.ok) throw new Error(payload.error || '导入失败')
    var excel = payload.excel || {}
    // The import covers every configured roster, not only the file just
    // confirmed — saying so here is what stops "the second import replaced the
    // first" from being a reasonable reading of the panel.
    var fileCount = util.safeArray(excel.sources).length
    set({
      importState: {
        status: 'done',
        message:
          '已抓取 ' +
          (excel.importedCount || 0) +
          ' 条日程' +
          (fileCount > 1 ? '（共 ' + fileCount + ' 份表一起导入）' : '') +
          '，跳过 ' +
          (excel.filteredCount || 0) +
          ' 条不属于你的行' +
          (excel.carriedCount > 0 ? '；另有 ' + excel.carriedCount + ' 条来自暂时读不到的表，先保留着' : '') +
          '。',
        preview: state.importState.preview,
        analysis: state.importState.analysis,
        error: null,
        modelNote: state.importState.modelNote,
      },
      snapshot: payload.snapshot || state.snapshot,
    })
    return payload.excel
  } catch (error) {
    set({ importState: Object.assign({}, state.importState, { status: 'error', error: String((error && error.message) || error) }) })
    throw error
  }
}

function idleExtraction() {
  return { status: 'idle', message: '', source: null, analysis: null, plan: null, draft: [], error: null }
}

function resetExtraction() {
  set({ extractState: idleExtraction() })
}

/**
 * Read a document, a picture or pasted text into candidate events.
 *
 * This is a *reading*, not an import: nothing lands on the timeline until
 * `commitExtraction`. An open workbook draft is dropped first so the page only
 * ever shows one pending confirmation.
 */
async function extractSource(options) {
  if (state.importState.status !== 'idle') resetImport()
  set({
    extractState: Object.assign(idleExtraction(), {
      status: 'reading',
      message: '正在读这份资料，找里面的日期和时间…',
    }),
  })
  try {
    var payload = await request('/extract', { method: 'POST', body: JSON.stringify(options || {}) })
    var analysis = payload.analysis || {}
    /**
     * Two shapes travel in one draft: a day row and a multi-day task.
     *
     * The host already labels each item (`kind`); defaulting only matters for an
     * older host that had no spans. Keeping them in one list is deliberate — the
     * confirmation is "what I read", whichever shape each line has, and splitting
     * it into two sections would make the user tick twice for one reading.
     */
    var draft = util.safeArray(analysis.events).map(function (event, index) {
      return Object.assign({ kind: 'event' }, event, { key: 'x' + index, include: true })
    })
    set({
      extractState: {
        status: 'ready',
        message: analysis.summary || '',
        source: payload.source || null,
        analysis: analysis,
        plan: payload.plan || null,
        draft: draft,
        error: null,
      },
    })
    return payload
  } catch (error) {
    var reason = String((error && error.message) || error)
    /**
     * A host that predates this feature has no `/extract` route, while the page
     * is the half that can be refreshed independently. Ask the host what it can
     * do before blaming the file: `/health` carries a capability list in this
     * build, and an older one does not.
     */
    try {
      var health = await request('/health')
      if (!(health && Array.isArray(health.capabilities) && health.capabilities.indexOf('read-documents') >= 0)) {
        reason = '宿主进程还不认识「读资料」这个动作，它还是启动时加载的旧版本。关掉 DeepSeek Harness（托盘退出）再打开，然后刷新页面。'
      }
    } catch (probeError) {
      /* the original failure is the one worth showing */
    }
    set({
      extractState: Object.assign(idleExtraction(), {
        status: 'error',
        error: reason,
      }),
    })
    throw error
  }
}

/** Replace one draft row's fields as the user edits it. */
function updateExtraction(key, patch) {
  var draft = state.extractState.draft.map(function (event) {
    return event.key === key ? Object.assign({}, event, patch) : event
  })
  set({ extractState: Object.assign({}, state.extractState, { draft: draft }) })
}

function toggleExtraction(key) {
  var draft = state.extractState.draft.map(function (event) {
    return event.key === key ? Object.assign({}, event, { include: event.include === false }) : event
  })
  set({ extractState: Object.assign({}, state.extractState, { draft: draft }) })
}

function selectAllExtraction(include) {
  var draft = state.extractState.draft.map(function (event) {
    return Object.assign({}, event, { include: include === true })
  })
  set({ extractState: Object.assign({}, state.extractState, { draft: draft }) })
}

/**
 * Put the ticked rows on the schedule, and open the day they land on.
 *
 * The day comes from the rows themselves: a notice read on Thursday for next
 * Monday should not leave the user staring at an unchanged Thursday timeline
 * wondering whether it worked.
 */
async function commitExtraction() {
  var current = state.extractState
  var included = current.draft.filter(function (event) {
    return event.include !== false
  })
  if (included.length === 0) throw new Error('先勾选至少一条日程。')
  var source = current.source || {}
  var events = []
  var spans = []
  included.forEach(function (item) {
    if (item.kind === 'span') {
      spans.push({
        startDate: item.startDate,
        endDate: item.endDate,
        start: item.start || '',
        end: item.end || '',
        title: item.title,
        location: item.location,
        notes: item.notes,
        person: item.person,
        confidence: item.confidence,
      })
      return
    }
    events.push({
      date: item.date,
      start: item.start,
      end: item.end,
      title: item.title,
      location: item.location,
      notes: item.notes,
      person: item.person,
      confidence: item.confidence,
    })
  })
  var dates = events
    .map(function (event) {
      return event.date
    })
    .concat(
      spans.map(function (span) {
        return span.startDate
      }),
    )
    .filter(function (date) {
      return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    })
    .sort()
  var day = dates.length > 0 ? dates[0] : state.day
  set({ extractState: Object.assign({}, current, { status: 'saving', message: '正在把勾选的日程写进时间轴…', error: null }) })
  try {
    var query = '/extract/commit?day=' + encodeURIComponent(day) + '&month=' + encodeURIComponent(day.slice(0, 7))
    var payload = await request(query, {
      method: 'POST',
      body: JSON.stringify({ file: source.file, path: source.path, events: events, spans: spans }),
    })
    var skipped = util.safeArray(payload.skipped)
    var addedSpans = Number(payload.addedSpans) || 0
    set({
      day: day,
      month: day.slice(0, 7),
      snapshot: payload.snapshot || state.snapshot,
      extractState: Object.assign({}, state.extractState, {
        status: 'done',
        message:
          '已加入 ' +
          (payload.added || 0) +
          ' 条日程' +
          (addedSpans > 0 ? ' + ' + addedSpans + ' 条跨天任务' : '') +
          (skipped.length > 0 ? '；另外 ' + skipped.length + ' 条已经在日程里，没有重复添加' : '') +
          '。',
        draft: [],
      }),
    })
    return payload
  } catch (error) {
    set({
      extractState: Object.assign({}, state.extractState, {
        status: 'ready',
        error: String((error && error.message) || error),
      }),
    })
    throw error
  }
}

async function eventAction(action, body) {
  var payload = await request('/events', {
    method: 'POST',
    body: JSON.stringify(Object.assign({ action: action }, body || {})),
  })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  return payload
}

/**
 * Add one event by hand, and show the day it landed on.
 *
 * `POST /events add` marks the row as hand-added, which is what keeps it out of
 * the next Excel import's way — see the host's `MANUAL_SHEET`. Opening the day it
 * landed on is part of the action: an event added for the 20th while the 15th is
 * on screen would otherwise look like it went nowhere.
 */
async function addEvent(draft) {
  var date = String(draft.date || '')
  if (date !== '' && date !== state.day) set({ day: date, month: date.slice(0, 7) })
  await request('/events', { method: 'POST', body: JSON.stringify({ action: 'add', event: draft }) })
  await refresh(state.day)
  return state.day
}

async function removeEvent(id) {
  var payload = await request('/events', { method: 'POST', body: JSON.stringify({ action: 'remove', id: id }) })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return payload
}

/**
 * Correct one row in place.
 *
 * The patch is merged into an override on the host rather than written onto the
 * row, so an imported row stays owned by its file: the next scan of the roster
 * still finds it exactly where the roster put it, and the correction rides on top.
 *
 * The day is re-read even when the reply carries a snapshot, because moving a row
 * to another date changes which day it belongs to — and if that day is the one on
 * screen, the row has to appear there immediately.
 */
async function updateEvent(id, patch) {
  var payload = await request('/events', {
    method: 'POST',
    body: JSON.stringify({ action: 'edit', id: id, patch: patch }),
  })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return payload
}

/** Drop every correction on a row, putting it back to what its source said. */
async function resetEvent(id) {
  var payload = await request('/events', { method: 'POST', body: JSON.stringify({ action: 'reset', id: id }) })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return payload
}

/**
 * Multi-day tasks.
 *
 * They travel on the same `/events` route as day rows because from the panel
 * they are the same kind of thing — but the verb names say `span` so a reader can
 * tell which table is being written. Adding one lands the panel on its first day,
 * for the same reason a new event opens the day it went to: a task that starts
 * next week must not be added "and disappear".
 */
async function addSpan(draft) {
  var startDate = String((draft && draft.startDate) || '')
  await request('/events', { method: 'POST', body: JSON.stringify({ action: 'add-span', span: draft }) })
  if (startDate !== '' && startDate !== state.day) set({ day: startDate, month: startDate.slice(0, 7) })
  await refresh(state.day)
  return state.day
}

async function spanAction(action, body) {
  var payload = await request('/events', {
    method: 'POST',
    body: JSON.stringify(Object.assign({ action: action + '-span' }, body || {})),
  })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return payload
}

async function updateSpan(id, patch) {
  return spanAction('edit', { id: id, patch: patch })
}

async function removeSpan(id) {
  return spanAction('remove', { id: id })
}

/**
 * A repeating rule.
 *
 * The host writes one ordinary row per occurrence, so the reply is a schedule
 * with many rows in it, not a rule the panel has to expand. The panel then opens
 * the first day, exactly like adding a single event does — a series that starts
 * next Monday must not be added "and disappear".
 */
async function addSeries(draft) {
  var from = String((draft && draft.from) || '')
  var payload = await request('/events', { method: 'POST', body: JSON.stringify({ action: 'add-series', series: draft }) })
  if (from !== '' && from !== state.day) set({ day: from, month: from.slice(0, 7) })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return state.day
}

/** Stop a rule and remove every occurrence it wrote. */
async function stopSeries(id) {
  var payload = await request('/events', { method: 'POST', body: JSON.stringify({ action: 'stop-series', id: id }) })
  if (payload.snapshot) set({ snapshot: payload.snapshot })
  else await refresh(state.day)
  return payload
}

async function timerAction(action, body) {
  var payload = await request('/timer', {
    method: 'POST',
    body: JSON.stringify(Object.assign({ action: action }, body || {})),
  })
  if (payload.timer) {
    set({ snapshot: Object.assign({}, state.snapshot, { timer: payload.timer }) })
  }
  return payload
}

/**
 * The prior turns to send with a question, as plain role/text pairs. The host
 * decides how many to keep; sending a little more than needed keeps that policy
 * in one place.
 */
function conversationHistory() {
  var out = []
  var messages = state.companion.messages
  for (var i = 0; i < messages.length; i += 1) {
    var message = messages[i]
    if (message.greeting === true) continue
    if (message.role === 'user' && typeof message.text === 'string' && message.text.trim() !== '') {
      out.push({ role: 'user', text: message.text.trim() })
    } else if (message.role === 'ai' && typeof message.speak === 'string' && message.speak.trim() !== '') {
      out.push({ role: 'assistant', text: message.speak.trim() })
    }
  }
  return out.slice(-8)
}

async function askCompanion(action, extra) {
  var current = state.companion
  var question = (extra && extra.question) || ''
  var pendingId = 'u_' + Date.now()
  var messages = current.messages.slice()
  if (question !== '') {
    messages.push({ id: pendingId, role: 'user', text: question })
  }
  var history = conversationHistory()
  set({ companion: { messages: messages, busy: true } })
  try {
    var payload = await request('/assistant', {
      method: 'POST',
      body: JSON.stringify(Object.assign({ action: action, history: history }, extra || {})),
    })
    var reply = payload.reply || {}
    var next = messages.slice()
    if (question === '' && action !== 'brief') {
      next.push({ id: 'u_' + Date.now(), role: 'user', text: labelOfAction(action) })
    }
    next.push({
      id: 'ai_' + Date.now(),
      role: 'ai',
      speak: reply.speak || '',
      detail: reply.detail || '',
      chips: reply.chips || [],
      mode: reply.mode || 'local',
      fallback: reply.fallback || null,
    })
    set({
      companion: { messages: next.slice(-24), busy: false },
      snapshot: payload.snapshot || state.snapshot,
      assistant: payload.status || state.assistant,
    })
    return reply
  } catch (error) {
    var failed = messages.slice()
    failed.push({ id: 'err_' + Date.now(), role: 'ai', speak: '我这会儿联系不上宿主进程。', detail: String((error && error.message) || error) })
    set({ companion: { messages: failed.slice(-24), busy: false } })
    throw error
  }
}

/** Refresh the companion capability label without asking a question. */
async function refreshAssistantStatus() {
  try {
    var payload = await request('/assistant', { method: 'POST', body: JSON.stringify({ action: 'status' }) })
    if (payload && payload.status) set({ assistant: payload.status })
    return payload ? payload.status : null
  } catch (error) {
    return null
  }
}

var ACTION_LABELS = {
  brief: '生成今日简报',
  prep: '准备下一个日程',
  focus: '帮我开始专注',
  review: '复盘今天的进度',
  gap: '分析我的空档',
  mood: '给我一点状态建议',
}

function labelOfAction(action) {
  return ACTION_LABELS[action] || action
}

/**
 * Put one reminder on the floating stack.
 *
 * Only the feed uses this (see `ingestFeed`), and only for entries the host
 * marked as reminders. Everything else that used to report back through a toast
 * now either says nothing (the result is the feedback) or says it inline —
 * `reportAction` for the few actions with no card, `ui.note` for the rest.
 */
function pushReminder(notice) {
  var id = 'n_' + Date.now() + '_' + Math.round(Math.random() * 1000)
  var entry = Object.assign({ id: id, at: Date.now() }, notice)
  set({ notices: state.notices.concat([entry]).slice(-4) })
  if (entry.sticky !== true) {
    setTimeout(function () {
      dismissNotice(id)
    }, entry.ttlMs || 15_000)
  }
  return id
}

/**
 * Report a click result in the panel itself.
 *
 * This is what is left of the "tell the user what happened" channel: one line
 * in the page body, replaced by the next result and dismissed by hand. It never
 * floats over the panel and never fades, so it cannot be the same complaint the
 * corner toast was. Successes do not use it at all — the page already changed.
 */
function reportAction(level, title, body) {
  set({
    actionReport: {
      id: 'r_' + Date.now() + '_' + Math.round(Math.random() * 1000),
      level: level || 'error',
      title: title || '',
      body: body === undefined || body === null ? '' : String(body),
    },
  })
}

function dismissActionReport() {
  if (state.actionReport !== null) set({ actionReport: null })
}

function dismissNotice(id) {
  var next = state.notices.filter(function (notice) {
    return notice.id !== id
  })
  if (next.length !== state.notices.length) set({ notices: next })
}

async function clearFeed() {
  await request('/feed', { method: 'DELETE' })
  set({ snapshot: Object.assign({}, state.snapshot, { feed: [] }) })
}

async function openFloatWindow() {
  // The desktop shell denies `window.open` to pages, so the floating widget is a
  // host-spawned always-on-top process instead of a browser popup.
  //
  // The outcome is the caller's to show: the settings card renders it in place,
  // and the header button has no card of its own (`reportAction`). No toast.
  var payload = await request('/hud', { method: 'POST', body: JSON.stringify({ action: 'start' }) })
  set({ floatOpen: payload.ok === true && payload.running !== false, hudMode: payload.mode || null })
  return payload
}

async function stopFloatWindow() {
  var payload = await request('/hud', { method: 'POST', body: JSON.stringify({ action: 'stop' }) })
  set({ floatOpen: false })
  return payload
}

/**
 * Switch the widget between its three states.
 *
 * `mini` and `restore` are the panel's mirror of the widget's own — and ×
 * buttons; the widget is the one that owns the transition, so these just tell
 * the host which state to launch it in.
 */
async function setFloatMode(mode) {
  var action = mode === 'mini' ? 'minimize' : mode === 'closed' ? 'stop' : 'restore'
  // The status the card shows is the payload itself; a failed switch is reported
  // by the card that asked for it, in place.
  var payload = await request('/hud', { method: 'POST', body: JSON.stringify({ action: action }) })
  set({ hudMode: payload ? payload.mode || mode : null, floatOpen: payload ? payload.running === true : false })
  return payload
}

async function hudStatus() {
  var payload = await request('/hud', { method: 'GET' })
  set({ hudMode: payload.mode || null, hudClosedByUser: payload.closedByUser === true, floatOpen: payload.running === true })
  return payload
}

/**
 * Diagnostics channel.
 *
 * These fire from the page and land on the host's `/debug`, which is the only
 * way to tell "the click never arrived" from "the handler threw": a path that
 * never increments proves the DOM never delivered the event at all. Failures are
 * swallowed on purpose — a diagnostic must never break the feature it measures.
 */
async function reportUiEvent(name, card) {
  try {
    await request('/debug/client', {
      method: 'POST',
      body: JSON.stringify({ kind: 'event', name: name, at: new Date().toISOString(), card: card || null }),
    })
  } catch (error) {
    /* diagnostics only */
  }
}

async function reportOverlayLayout(layout) {
  try {
    await request('/debug/client', {
      method: 'POST',
      body: JSON.stringify({ kind: 'layout', at: new Date().toISOString(), layout: layout }),
    })
  } catch (error) {
    /* diagnostics only */
  }
}

/**
 * Who is still watching the schedule.
 *
 * The poller and the event stream are page-level resources, but they are asked
 * for by components that mount and unmount on their own schedule: the mini card
 * lives in `shell.overlay` from the moment the page loads, while the Dashboard
 * only exists while the Orbit Time panel is selected. A single `polling` handle
 * could not express that — the Dashboard's unmount (leaving the panel for the
 * chat) stopped the one loop the mini card was still drawing from, and the card
 * then showed a frozen number until the app was restarted. That is exactly the
 * reported "计时卡住，重启才正常".
 *
 * So the count is the resource's owner, not any one component: `bootstrap()` adds
 * a subscriber, `shutdown()` removes it, and the loop stops only when the last
 * one has gone. Components must still pair their calls — the Dashboard does it
 * in one effect, the floating card does the same — because a count that only
 * ever grows is a leak of a different kind.
 */
var subscribers = 0
var polling = null
var noticeSeq = 0
var stream = null

function ingestFeed(feed) {
  var list = util.safeArray(feed)
  var highest = noticeSeq
  var fresh = []
  for (var i = 0; i < list.length; i += 1) {
    var entry = list[i]
    if (typeof entry.seq === 'number' && entry.seq > noticeSeq) {
      if (entry.seq > highest) highest = entry.seq
      fresh.push(entry)
    }
  }
  noticeSeq = highest
  for (var j = fresh.length - 1; j >= 0; j -= 1) {
    var item = fresh[j]
    if (item.kind === 'reminder' || item.level === 'urgent') {
      pushReminder({
        level: item.level === 'urgent' ? 'urgent' : 'info',
        title: item.title,
        body: item.body,
        eventId: item.eventId,
        actions: item.actions,
        ttlMs: item.level === 'urgent' ? 45_000 : 25_000,
      })
    }
  }
}

function openStream() {
  if (typeof EventSource !== 'function') return
  try {
    stream = new EventSource(API + '/events-stream')
    stream.onmessage = function (message) {
      try {
        var payload = JSON.parse(message.data)
        if (payload && payload.type === 'feed' && payload.entry) {
          ingestFeed([payload.entry])
          scheduleRefresh()
        } else if (payload && (payload.type === 'reminder' || payload.type === 'import')) {
          scheduleRefresh()
        }
      } catch (error) {
        console.error('[orbit-time] stream frame failed', error)
      }
    }
    stream.onerror = function () {
      /* EventSource reconnects on its own. */
    }
  } catch (error) {
    console.error('[orbit-time] stream unavailable', error)
  }
}

var refreshTimer = null
function scheduleRefresh() {
  if (refreshTimer !== null) return
  refreshTimer = setTimeout(function () {
    refreshTimer = null
    void refresh().catch(function () {})
  }, 400)
}

/**
 * How often the open day is re-read.
 *
 * Four seconds is the product decision: fast enough that the countdown and the
 * "next row" card feel live, slow enough that a dashboard left open all day is
 * not a request generator. It is a parameter rather than a constant only so a
 * test can prove the loop keeps ticking after a surface leaves, without waiting
 * four real seconds for one frame — see `bootstrap(options)`.
 */
var pollIntervalMs = 4000

function bootstrap(options) {
  subscribers += 1
  // A second subscriber joins the loop that is already running rather than
  // starting a parallel one; only the first one does the setup work.
  if (polling !== null) return
  if (options && typeof options.intervalMs === 'number' && options.intervalMs > 0) pollIntervalMs = options.intervalMs
  set({ loading: true })
  checkHostBuild()
  void refresh()
    .then(function (payload) {
      if (payload && Array.isArray(payload.feed)) {
        // Seed the notice cursor so a page load does not replay old reminders.
        for (var i = 0; i < payload.feed.length; i += 1) {
          var seq = payload.feed[i].seq
          if (typeof seq === 'number' && seq > noticeSeq) noticeSeq = seq
        }
        ingestFeed(payload.feed)
      }
    })
    .catch(function () {})
  polling = setInterval(function () {
    void refresh().catch(function () {})
  }, pollIntervalMs)
  openStream()
}

function shutdown() {
  // Never below zero: two unmounts for one mount (React re-running an effect)
  // must not leave the counter claiming a subscriber that does not exist.
  if (subscribers > 0) subscribers -= 1
  if (subscribers > 0) return
  if (polling !== null) {
    clearInterval(polling)
    polling = null
  }
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (stream !== null) {
    try {
      stream.close()
    } catch (error) {
      /* ignore */
    }
    stream = null
  }
  // A timetable read in flight belongs to a page that is no longer on screen:
  // nothing is rendering its progress, and the window is the host's to close.
  stopTimetablePoll()
}

/**
 * How many surfaces are currently holding the schedule live.
 *
 * Exposed for the smoke test, which has to prove that leaving the panel does not
 * stop the floating card's clock, and that a page with nothing mounted does not
 * leave a timer running. Nothing in the UI reads it.
 */
function pollingState() {
  return { subscribers: subscribers, polling: polling !== null, stream: stream !== null, intervalMs: pollIntervalMs }
}

/** Merge one field into the network-reader slice without dropping the rest. */
function netddlPatch(patch) {
  set({ netddl: Object.assign({}, state.netddl, patch) })
}

/**
 * A stale host would run the old login flow and hang for minutes; refuse before
 * the request instead of letting the click look like a freeze.
 */
function requireCurrentNetHost() {
  if (state.netddl.hostStale !== true) return
  var message = '宿主进程还是旧版「网络 DDL」：先托盘退出 DeepSeek Harness 再打开，然后刷新页面再试。'
  netddlPatch({ busy: '', error: message })
  throw new Error(message)
}

/** Ask the host what it knows: browser found, profile dir, saved accounts. */
async function refreshNetDdl() {
  try {
    var status = await request('/netddl/status', { timeoutMs: 10000 })
    /**
     * A refreshed page always gets the new client bundle, but the host half was
     * imported at app start. If it predates the iframe/saved-account login, the
     * panel must say so: otherwise the fix looks like it did nothing.
     */
    var hostStale = !(status && Number(status.api) >= 5)
    netddlPatch({
      status: status,
      hostStale: hostStale,
      error: hostStale
        ? '宿主进程还是旧版「网络 DDL」——它启动时加载的代码没有这次登录修复。关掉 DeepSeek Harness（托盘退出）再打开，然后刷新页面；只刷新页面换不掉宿主。'
        : '',
    })
    return status
  } catch (error) {
    var reason = String((error && error.message) || error)
    /**
     * A 404 here is almost never the user's fault: the page is the half that can
     * be refreshed, while the host is loaded once at app start. Ask `/health`
     * what this host generation can do before blaming anything else.
     */
    try {
      var health = await request('/health')
      if (!(health && Array.isArray(health.capabilities) && health.capabilities.indexOf('web-ddl') >= 0)) {
        reason = '宿主进程还不认识「网络 DDL」——它还是启动时加载的旧版本。关掉 DeepSeek Harness（托盘退出）再打开，然后刷新页面。'
      }
    } catch (probeError) {
      /* the original failure is the one worth showing */
    }
    netddlPatch({ error: reason })
    return null
  }
}

function netDdlSetPlatform(platform) {
  if (platform === state.netddl.platform) return
  netddlPatch({ platform: platform, courses: [], items: [], notes: [], page: null, repair: null, message: '', error: '' })
}

/**
 * Open the login window and wait for it to succeed.
 *
 * This call can take a couple of minutes on purpose: the window is handed to the
 * user so they can solve a captcha, scan a QR code, or type an SMS code, and the
 * host keeps asking the site until it says the session is real. The panel says
 * so rather than looking frozen.
 */
async function netDdlLogin(options) {
  requireCurrentNetHost()
  var body = options || {}
  netddlPatch({
    busy: 'login',
    error: '',
    level: 'ok',
    // Two phases behind one message: the host takes a few seconds to launch the
    // browser, and a window that has not appeared yet otherwise reads as a hang.
    message: '正在启动浏览器窗口（第一次要几秒）。窗口出来后在里面登录——扫码、短信验证、拖滑块都行，登录成功这里会自己继续…',
  })
  try {
    var payload = await request('/netddl/login', {
      method: 'POST',
      body: JSON.stringify({ platform: state.netddl.platform, url: body.url || '', username: body.username || '', password: body.password || '', remember: body.remember !== false }),
      // The host waits for the person to finish a captcha / SMS for up to 150 s.
      timeoutMs: 200_000,
    })
    netddlPatch({
      busy: '',
      level: payload.loggedIn === true ? 'ok' : 'warn',
      message:
        payload.loggedIn === true
          ? '登录成功，这把浏览器档案会记住它。' +
            (payload.usedSaved
              ? '（用的是记住的账号）'
              : payload.remembered
                ? '密码已用 DPAPI 加密保存。'
                : payload.rememberNote || '')
          : payload.note || payload.error || '没等到登录成功。',
      // A refusal (headless install, no browser) is an explanation, not a failure
      // of the page: keep it in the same place the success message lives.
      error: '',
    })
    void refreshNetDdl()
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

async function netDdlCheck() {
  requireCurrentNetHost()
  netddlPatch({ busy: 'check', error: '', message: '' })
  try {
    var payload = await request('/netddl/check', { method: 'POST', body: JSON.stringify({ platform: state.netddl.platform }), timeoutMs: 60_000 })
    netddlPatch({
      busy: '',
      level: payload.loggedIn === true ? 'ok' : 'warn',
      message: payload.loggedIn === true ? '登录还有效。' : payload.unknown === true ? payload.note || '浏览器还没启动：先登录，或直接抓一次——抓的时候会顺手确认登录态。' : '已经掉登录了，重新登一次。',
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/** List the courses on the account, so the user picks what to read. */
async function netDdlScanCourses() {
  requireCurrentNetHost()
  netddlPatch({ busy: 'courses', error: '', message: '正在读「我的课程」…', items: [], notes: [], page: null })
  try {
    var payload = await request('/netddl/courses', { method: 'POST', body: JSON.stringify({ platform: state.netddl.platform }), timeoutMs: 150_000 })
    var courses = util.safeArray(payload.courses).map(function (course) {
      // A course whose term ended cannot have a future deadline; showing it is
      // still useful ("my course list is complete"), but ticking it would only
      // make the pull read a closed page.
      return Object.assign({}, course, { checked: course.ended !== true })
    })
    netddlPatch({
      busy: '',
      courses: courses,
      level: payload.ok === true ? 'ok' : 'warn',
      message: payload.ok === true ? '找到 ' + courses.length + ' 门课。' : payload.error || '没读到课程。',
      error: '',
      status: state.netddl.status,
    })
    void refreshNetDdl()
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

function netDdlToggleCourse(id) {
  var courses = state.netddl.courses.map(function (course) {
    return course.id === id ? Object.assign({}, course, { checked: course.checked !== true }) : course
  })
  netddlPatch({ courses: courses })
}

function netDdlCheckAll(include) {
  var courses = state.netddl.courses.map(function (course) {
    return Object.assign({}, course, { checked: include === true })
  })
  netddlPatch({ courses: courses })
}

/**
 * Read every ticked course's deadline page.
 *
 * Nothing lands on the timeline here: the result is a proposal the user ticks
 * through, exactly like a document read. A scraper that writes straight to the
 * schedule would make a bad selector look like a scheduling decision.
 */
async function netDdlPull(options) {
  requireCurrentNetHost()
  var body = options || {}
  var chosen = state.netddl.courses.filter(function (course) {
    return course.checked === true
  })
  if (chosen.length === 0) throw new Error('先勾选至少一门课。')
  netddlPatch({ busy: 'pull', error: '', message: '正在逐门课读截止时间，课程多的话要等一会儿…' })
  try {
    var payload = await request('/netddl/pull', {
      method: 'POST',
      body: JSON.stringify({ platform: state.netddl.platform, courses: chosen, horizonDays: body.horizonDays || 180 }),
      timeoutMs: 300_000,
    })
    var nowMs = Date.now()
    var items = util.safeArray(payload.items).map(function (item, index) {
      // The deadline page keeps a few rows from earlier today (a submission that
      // closed at noon); show them, but do not tick a deadline that has passed.
      var future = typeof item.dueMs === 'number' ? item.dueMs >= nowMs : true
      return Object.assign({}, item, { key: item.key || 'w' + index, include: future })
    })
    netddlPatch({
      busy: '',
      items: items,
      notes: util.safeArray(payload.notes),
      page: null,
      level: items.length > 0 ? 'ok' : 'warn',
      message: items.length + ' 个截止时间，勾掉不想要的再入库。',
      error: '',
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/** Read one arbitrary URL, filling a login form when credentials are given. */
async function netDdlReadPage(options) {
  requireCurrentNetHost()
  var body = options || {}
  netddlPatch({ busy: 'page', error: '', message: '正在打开这个页面…', items: [], notes: [], page: null, courses: [] })
  try {
    var payload = await request('/netddl/page', {
      method: 'POST',
      body: JSON.stringify({
        url: body.url,
        username: body.username || '',
        password: body.password || '',
        remember: body.remember !== false,
        label: body.label || '',
        horizonDays: body.horizonDays || 180,
      }),
      timeoutMs: 200_000,
    })
    var items = util.safeArray(payload.items).map(function (item, index) {
      return Object.assign({}, item, { key: item.key || 'w' + index, include: true })
    })
    netddlPatch({
      busy: '',
      items: items,
      notes: util.safeArray(payload.notes),
      page: payload.page || null,
      level: items.length > 0 ? 'ok' : 'warn',
      message: (payload.loginNote ? payload.loginNote + ' ' : '') + items.length + ' 个截止时间。',
      error: '',
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/**
 * Read an arbitrary site with the model as the interpreter.
 *
 * The host does the browsing; the model plans which real links to follow and
 * decides which visible moments matter (deadlines, exams, registration windows,
 * lectures — not only DDLs). The page remains the source of truth: every item
 * carries an evidence line and a source URL.
 */
async function netDdlReadSite(options) {
  requireCurrentNetHost()
  var body = options || {}
  netddlPatch({
    busy: 'ai',
    error: '',
    message: 'AI 正在看这个网站：先判断页面结构，再决定跟进哪几个链接…',
    items: [],
    notes: [],
    page: null,
    repair: null,
    courses: [],
  })
  try {
    var payload = await request('/netddl/ai', {
      method: 'POST',
      body: JSON.stringify({
        url: body.url,
        username: body.username || '',
        password: body.password || '',
        remember: body.remember !== false,
        label: body.label || '',
        horizonDays: body.horizonDays || 180,
      }),
      timeoutMs: 300_000,
    })
    var nowMs = Date.now()
    var items = util.safeArray(payload.items).map(function (item, index) {
      var future = typeof item.dueMs === 'number' ? item.dueMs >= nowMs : true
      return Object.assign({}, item, { key: item.key || 'w' + index, include: future })
    })
    var pages = util.safeArray(payload.pages)
    var modelLabel = payload.model && payload.model.model ? payload.model.model : ''
    var notes = util.safeArray(payload.notes)
    if (payload.loginNote) notes = notes.concat([payload.loginNote])
    netddlPatch({
      busy: '',
      items: items,
      notes: notes,
      page: payload.page || null,
      repair: payload.repair || null,
      level: items.length > 0 ? 'ok' : 'warn',
      message:
        payload.mode === 'ai'
          ? 'AI 看了 ' + pages.length + ' 个页面（' + (modelLabel || '默认模型') + '），挑出 ' + items.length + ' 个时间节点。'
          : 'AI 不可用，按本地规则读了 ' + pages.length + ' 个页面，找到 ' + items.length + ' 条。',
      error: '',
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/**
 * Ask the repair desk to diagnose the last failed read.
 *
 * The host returns a recipe proposal and an optional code patch proposal. The
 * client never writes source and never applies the patch; the patch is for the
 * person (or the DSH coding agent) to review.
 */
async function netDdlRepair() {
  requireCurrentNetHost()
  var current = state.netddl.repair || { suggested: true }
  netddlPatch({
    busy: 'repair',
    error: '',
    message: 'AI 正在诊断上一次失败，先在页面证据里找原因…',
    repair: Object.assign({}, current, { result: null }),
  })
  try {
    var payload = await request('/netddl/repair', {
      method: 'POST',
      body: JSON.stringify({ url: '' }),
      timeoutMs: 300_000,
    })
    var repair = Object.assign({}, current, { suggested: true, result: payload })
    netddlPatch({
      busy: '',
      repair: repair,
      level: payload.ok ? 'ok' : 'warn',
      message: payload.ok
        ? payload.recipe
          ? '诊断完成，方案已保存；先看一遍，再用它重试。'
          : '诊断完成，但这次没有形成可执行配方；原因和代码建议在下面。'
        : '',
      error: payload.ok ? '' : (payload.error || '诊断失败'),
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/** Replay the proposed recipe through the host's safe open/click/waitFor/extract DSL. */
async function netDdlReplayRecipe() {
  requireCurrentNetHost()
  var result = state.netddl.repair && state.netddl.repair.result
  var recipe = result && result.recipe
  if (!recipe) throw new Error('这次没有可重放的配方。')
  netddlPatch({ busy: 'replay', error: '', message: '正在按方案重试：只会打开/点击方案里已验证过的入口…' })
  try {
    var payload = await request('/netddl/replay', {
      method: 'POST',
      body: JSON.stringify({ recipe: recipe, horizonDays: 180 }),
      timeoutMs: 300_000,
    })
    var nowMs = Date.now()
    var items = util.safeArray(payload.items).map(function (item, index) {
      var future = typeof item.dueMs === 'number' ? item.dueMs >= nowMs : true
      return Object.assign({}, item, { key: item.key || 'r' + index, include: future })
    })
    var pages = util.safeArray(payload.pages)
    var nextRepair = Object.assign({}, state.netddl.repair, {
      result: Object.assign({}, result, { replayed: true, replayNote: payload.mode === 'ai' ? 'AI 提取' : '本地规则' }),
    })
    netddlPatch({
      busy: '',
      items: items,
      notes: util.safeArray(payload.notes),
      page: pages.length > 0 ? { title: pages[0].title, url: pages[0].url, chars: pages[0].chars, payloads: 0, screenshot: '' } : null,
      repair: nextRepair,
      level: items.length > 0 ? 'ok' : 'warn',
      message: '方案重放完成：' + pages.length + ' 页，' + items.length + ' 个时间节点。',
      error: '',
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

function netDdlDismissRepair() {
  netddlPatch({ repair: null })
}

function netDdlToggleItem(key) {
  var items = state.netddl.items.map(function (item) {
    return item.key === key ? Object.assign({}, item, { include: item.include === false }) : item
  })
  netddlPatch({ items: items })
}

function netDdlSelectAll(include) {
  var items = state.netddl.items.map(function (item) {
    return Object.assign({}, item, { include: include === true })
  })
  netddlPatch({ items: items })
}

/**
 * Put the ticked deadlines on the schedule and open the earliest day.
 *
 * Same reasoning as the document flow: the day comes from the rows, so a
 * December deadline read in November does not leave the user staring at an
 * unchanged November timeline.
 */
async function netDdlCommit() {
  var included = state.netddl.items.filter(function (item) {
    return item.include !== false
  })
  if (included.length === 0) throw new Error('先勾选至少一个时间节点。')
  netddlPatch({ busy: 'commit', error: '', message: '正在写进时间轴…' })
  try {
    /**
     * Ask for the day the earliest deadline lands on, not the day that happens to
     * be open: a December deadline filed in November should leave the user looking
     * at December, and the host builds the snapshot from the view it is asked for.
     */
    var earliest = included
      .map(function (item) {
        return item.dueDate
      })
      .filter(function (date) {
        return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
      })
      .sort()[0]
    var query =
      earliest !== undefined
        ? '/netddl/commit?day=' + encodeURIComponent(earliest) + '&month=' + encodeURIComponent(earliest.slice(0, 7))
        : '/netddl/commit'
    var payload = await request(query, {
      method: 'POST',
      body: JSON.stringify({ items: included, platform: state.netddl.platform }),
    })
    var day = payload.firstDate || earliest || state.day
    set({
      snapshot: payload.snapshot || state.snapshot,
      day: day,
      month: String(day).slice(0, 7),
      netddl: Object.assign({}, state.netddl, {
        busy: '',
        items: [],
        notes: [],
        message: '已加入 ' + (payload.added || 0) + ' 条' + (payload.skipped && payload.skipped.length > 0 ? '；' + payload.skipped.length + ' 条已经在日程里，没有重复添加' : '') + '。',
        error: '',
      }),
    })
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

async function netDdlLogout() {
  netddlPatch({ busy: 'logout', error: '', message: '' })
  try {
    var payload = await request('/netddl/logout', { method: 'POST', body: '{}' })
    netddlPatch({ busy: '', message: payload.ok === true ? '浏览器档案已清空，下次要重新登录。' : payload.error || '没清掉。', courses: [], items: [], page: null })
    void refreshNetDdl()
    return payload
  } catch (error) {
    netddlPatch({ busy: '', error: String((error && error.message) || error) })
    throw error
  }
}

/* ----------------------------------------------------------------- timetable */

/**
 * Merge one field into the timetable slice without dropping the rest.
 *
 * Every action in this flow changes a different pair of fields (step, plan,
 * busy, message) while the imported data and the browser status must survive,
 * so one patch helper is cheaper — and safer — than spelling out the whole
 * object at each call site.
 */
function timetablePatch(patch) {
  set({ timetable: Object.assign({}, state.timetable, patch) })
}

/**
 * Say "the host half needs a restart" instead of showing `404 Not Found`.
 *
 * The two halves load at different moments: a page refresh always picks up this
 * bundle, while the host module (`lib/index.js`) was imported once when DeepSeek
 * Harness started. Until it is restarted the routes below genuinely do not
 * exist, and a raw 404 at the user is a bug report waiting to happen.
 */
function describeTimetableError(error) {
  var message = String((error && error.message) || error)
  if (/404|not found/i.test(message)) {
    return '宿主还不认识「课表」接口（404）：宿主半（lib/index.js）需要重启 DeepSeek Harness 才生效——刷新页面只换客户端这一半。'
  }
  if (/abort|timeout|timed out/i.test(message)) {
    return '宿主没有在限定时间内回答（读长文档或图片会慢一点）。再试一次；一直这样就把窗口留在前台重试。'
  }
  if (/failed to fetch|networkerror|fetch failed|load failed/i.test(message)) {
    return '连不上宿主：DeepSeek Harness 可能正在重启或已经退出。确认它在运行后再试。'
  }
  return message
}

function timetableCoursesOf(data) {
  return data && data.timetable ? util.safeArray(data.timetable.courses) : []
}

function timetableTotalWeeksOf(data) {
  var timetable = data && data.timetable ? data.timetable : null
  var given = Number(timetable && timetable.term && timetable.term.totalWeeks)
  if (Number.isFinite(given) && given > 0) return Math.min(60, Math.round(given))
  var max = 0
  var courses = timetableCoursesOf(data)
  for (var i = 0; i < courses.length; i += 1) {
    var weeks = util.safeArray(courses[i] && courses[i].weeks)
    for (var j = 0; j < weeks.length; j += 1) {
      var week = Number(weeks[j])
      if (Number.isFinite(week) && week > max) max = week
    }
  }
  return Math.max(16, Math.min(30, max))
}

/** The payload fields that may carry an updated timetable, as one `data` object. */
function timetableDataOf(payload) {
  if (!payload || typeof payload !== 'object' || payload.timetable === undefined) return null
  return {
    ok: payload.ok !== false,
    timetable: payload.timetable || null,
    summary: payload.summary || null,
    stale: payload.stale === true,
  }
}

/** `?day=…&month=…` for the view-changing writes, so their snapshot is the open view. */
function timetableViewQuery() {
  var day = state.day
  var month = state.month || String(day).slice(0, 7)
  return '?day=' + encodeURIComponent(day) + '&month=' + encodeURIComponent(month)
}

/** A one-line verdict for a freshly parsed plan. */
function timetablePlanMessage(plan) {
  var courses = util.safeArray(plan && plan.courses)
  var skipped = util.safeArray(plan && plan.skipped)
  var warnings = util.safeArray(plan && plan.warnings)
  var parts = ['读到 ' + courses.length + ' 门课']
  if (skipped.length > 0) parts.push('跳过 ' + skipped.length + ' 条')
  if (warnings.length > 0) parts.push(warnings.length + ' 条提示')
  return parts.join('，') + '；核对后才会写进时间轴。'
}

/** One session per course-week once materialised; the fallback for the count. */
function timetableSessionEstimate(courses) {
  var total = 0
  var list = util.safeArray(courses)
  for (var i = 0; i < list.length; i += 1) total += util.safeArray(list[i] && list[i].weeks).length
  return total
}

function timetableSessionCount(payload, courses) {
  var candidates = [
    // The host reports exactly how many rows it materialised (`added`); the rest
    // are older/generic spellings, kept so a host that renames one still counts.
    payload && payload.added,
    payload && payload.sessionCount,
    payload && payload.created,
    payload && payload.eventCount,
    payload && payload.import && payload.import.sessionCount,
    payload && payload.summary && payload.summary.sessionCount,
  ]
  for (var i = 0; i < candidates.length; i += 1) {
    if (typeof candidates[i] === 'number' && Number.isFinite(candidates[i])) return candidates[i]
  }
  return timetableSessionEstimate(courses)
}

/**
 * Take one parsed plan from "a proposal" to "the preview step".
 *
 * Both the browser read and the file/paste read end here; the shape is the
 * same, so the two paths share the verdict and the retry message.
 */
function applyTimetablePlan(plan, fallback) {
  if (!plan || typeof plan !== 'object' || plan.ok === false) {
    var reason = (plan && (plan.error || util.safeArray(plan.warnings)[0])) || fallback || '没读出课表。'
    timetablePatch({ busy: '', error: reason, message: '', level: 'warn' })
    return null
  }
  timetablePatch({ busy: '', plan: plan, step: 'preview', error: '', message: timetablePlanMessage(plan), level: 'ok' })
  return plan
}

/**
 * Read the imported timetable.
 *
 * Never throws: the tab renders either the grid or a readable card explaining
 * why it is empty, so a failed read is a state, not an exception.
 */
async function timetableLoad() {
  timetablePatch({ loading: true, error: '' })
  try {
    var payload = await request('/timetable', { timeoutMs: 15000 })
    /**
     * The same GET already answers the remember-account question, so the slice
     * is filled here instead of costing a second request on a page open. An
     * older host has no `account` field at all: the local slice is kept as it
     * was, still `loaded: false`, which is what lets `timetableAccountLoad`
     * decide for itself whether to ask the dedicated route.
     */
    var account = state.timetable.account || idleTimetableAccount()
    if (payload && payload.account && typeof payload.account === 'object') {
      account = accountSliceOf(payload.account, account)
    }
    set({
      timetable: Object.assign({}, state.timetable, {
        loaded: true,
        loading: false,
        error: '',
        data: payload && typeof payload === 'object' ? payload : { ok: true, timetable: null, summary: null, stale: false },
        account: account,
      }),
    })
    return payload
  } catch (error) {
    var reason = describeTimetableError(error)
    /**
     * A missing route is not "your schedule is broken": it means the host half
     * is still the one loaded before this tab existed. It reads as a warning in
     * the tab's own words (`message`), not as an error about the user's data.
     */
    var missingRoute = /404|not found/i.test(String((error && error.message) || error))
    timetablePatch({
      loaded: true,
      loading: false,
      error: missingRoute ? '' : reason,
      message: missingRoute ? reason : '',
      level: missingRoute ? 'warn' : 'ok',
    })
    return null
  }
}

/* --------------------------------------- optional account (direct login path) */

/**
 * The empty shape of the optional account slice.
 *
 * Nothing here is required by the timetable itself: the window flow works
 * without an account, and an absent slice means "this host does not have the
 * switch" — never an error.
 */
function idleTimetableAccount() {
  return { loaded: false, loading: false, error: '', accounts: [], selectedSchoolId: '', canQuick: false, busy: '' }
}

/**
 * Merge what the host said about saved accounts into the slice.
 *
 * The password is deliberately not part of this shape: it travels in a request
 * body and is either discarded by the host or encrypted by DPAPI there. Only the
 * username, the school name and the save time come back.
 */
function accountSliceOf(payload, base, extra) {
  var previous = base && typeof base === 'object' ? base : idleTimetableAccount()
  if (payload === null || payload === undefined || typeof payload !== 'object') return previous
  var next = Object.assign({}, previous, {
    loaded: true,
    loading: false,
    accounts: util.safeArray(payload.accounts).map(function (entry) {
      var item = entry && typeof entry === 'object' ? entry : {}
      return {
        schoolId: typeof item.schoolId === 'string' ? item.schoolId : '',
        schoolName: typeof item.schoolName === 'string' ? item.schoolName : '',
        username: typeof item.username === 'string' ? item.username : '',
        savedAt: typeof item.savedAt === 'string' ? item.savedAt : '',
        canDirectLogin: item.canDirectLogin === true,
      }
    }),
    selectedSchoolId: typeof payload.selectedSchoolId === 'string' ? payload.selectedSchoolId : '',
    canQuick: payload.canQuick === true,
  })
  if (extra && typeof extra === 'object') Object.assign(next, extra)
  return next
}

/**
 * Ask which accounts are remembered, without asking the timetable again.
 *
 * Called from a render effect that may mount twice (a page reload while the
 * panel is open), so a request already in flight is never doubled. Never throws:
 * an older host simply has no route here, and the web step is perfectly usable
 * without the switch.
 */
async function timetableAccountLoad() {
  var current = state.timetable.account || idleTimetableAccount()
  if (current.loading === true) return null
  timetablePatch({ account: Object.assign({}, current, { loading: true, error: '' }) })
  try {
    var payload = await request('/timetable/account', { timeoutMs: 15000 })
    timetablePatch({ account: accountSliceOf(payload, state.timetable.account, { loading: false }) })
    return payload
  } catch (error) {
    var reason = describeTimetableError(error)
    timetablePatch({
      account: Object.assign({}, state.timetable.account || current, { loading: false, error: reason }),
    })
    return null
  }
}

/**
 * Log in to the campus site directly with the account typed in the form.
 *
 * This is the one request that carries a password. It is put in the body and
 * then forgotten: nothing about it is kept in the store, and the form clears the
 * field as soon as the host says the login worked.
 *
 * A successful read ends exactly like a browser capture — `applyTimetablePlan`
 * puts the draft in the preview step — because the user must still confirm the
 * courses and the term anchor. `payload.note` then says whether the account was
 * remembered, which is the question this card exists to answer.
 */
async function timetableAccountLogin(options) {
  var body = options || {}
  var current = state.timetable.account || idleTimetableAccount()
  // `busy` lives in both slices: the timetable one disables the rest of the web
  // step while the login runs, the account one is what the card's own button
  // reads. They are set together so the two can never disagree.
  timetablePatch({
    busy: 'account',
    error: '',
    level: 'ok',
    message: '正在用账号登录教务，并把课表读出来…',
    account: Object.assign({}, current, { busy: 'account', error: '', loading: false }),
  })
  try {
    var payload = await request('/timetable/account/login', {
      method: 'POST',
      body: JSON.stringify({
        schoolId: typeof body.schoolId === 'string' ? body.schoolId : '',
        // Trim the account id (a pasted student number often carries a space)
        // but never the password: spaces can be part of it on purpose.
        username: String(body.username || '').trim(),
        password: typeof body.password === 'string' ? body.password : '',
        remember: body.remember === true,
      }),
      // The host talks to a real campus site, on purpose: give it room.
      timeoutMs: 180000,
    })
    var account = accountSliceOf(payload && payload.account, state.timetable.account, { busy: '' })
    if (!payload || payload.ok !== true) {
      // A refusal is HTTP 200 with `ok: false` (the site said no) or 422 before
      // the request (nothing to try). Both land here as the host's own sentence.
      timetablePatch({
        busy: '',
        error: (payload && payload.error) || '直连登录没有成功。可以改用上面的窗口登录。',
        message: '',
        level: 'ok',
        account: account,
      })
      return null
    }
    var plan = applyTimetablePlan(payload.plan, '账号登录成功了，但没有读出课表。可以改用上面的窗口登录。')
    var note = typeof payload.note === 'string' ? payload.note : ''
    if (plan !== null) {
      timetablePatch({
        account: account,
        // Whether the account was actually remembered is the answer to the
        // checkbox, so it replaces the plan's generic "读到 N 门课" line; the
        // preview card still counts the courses.
        message: note !== '' ? note : state.timetable.message,
        level: /没能记住|没有保存|失败/.test(note) ? 'warn' : 'ok',
      })
    } else {
      timetablePatch({ account: account })
    }
    return payload
  } catch (error) {
    timetablePatch({
      busy: '',
      error: describeTimetableError(error),
      message: '',
      account: Object.assign({}, state.timetable.account || current, { busy: '' }),
    })
    return null
  }
}

/**
 * Forget one saved account (or every one, when no school id is given).
 *
 * The host deletes the DPAPI entry; the panel only ever sees the list again, so
 * there is nothing to scrub on this side.
 */
async function timetableAccountClear(schoolId) {
  var target = typeof schoolId === 'string' ? schoolId : ''
  var current = state.timetable.account || idleTimetableAccount()
  timetablePatch({
    busy: 'account',
    error: '',
    level: 'ok',
    message: '',
    account: Object.assign({}, current, { busy: 'account', error: '' }),
  })
  try {
    var payload = await request('/timetable/account/clear', {
      method: 'POST',
      body: JSON.stringify({ schoolId: target }),
      timeoutMs: 15000,
    })
    timetablePatch({
      busy: '',
      error: '',
      level: 'ok',
      message: '已清除记住的账号。',
      account: accountSliceOf(payload, state.timetable.account, { busy: '' }),
    })
    return payload
  } catch (error) {
    timetablePatch({
      busy: '',
      error: describeTimetableError(error),
      account: Object.assign({}, state.timetable.account || current, { busy: '' }),
    })
    return null
  }
}

/**
 * The one click on the board: log in with the remembered account, read the
 * term, and replace the timetable in place.
 *
 * It commits without a confirmation because it is an *update* of a table the
 * user already agreed to: the term anchor is the one confirmed last time, the
 * parser is deterministic, and the host keeps `skips` and overrides untouched.
 * A failed read changes nothing — the message is the host's own sentence.
 */
async function timetableQuickUpdate() {
  var current = state.timetable.account || idleTimetableAccount()
  timetablePatch({
    busy: 'quick',
    error: '',
    level: 'ok',
    message: '正在用记住的账号登录教务并更新课表…',
    account: Object.assign({}, current, { busy: 'quick', error: '' }),
  })
  try {
    var payload = await request('/timetable/quick' + timetableViewQuery(), {
      method: 'POST',
      body: '{}',
      timeoutMs: 180000,
    })
    var data = timetableDataOf(payload)
    // `timetableDataOf` keeps the table and its summary but not the import
    // defaults: the quick update may have learned a new term id, and the wizard
    // opened next must start on it.
    if (data !== null && payload.defaults && typeof payload.defaults === 'object') {
      data = Object.assign({}, data, { defaults: payload.defaults })
    }
    timetablePatch({
      busy: '',
      step: 'idle',
      plan: null,
      error: '',
      level: 'ok',
      message: (payload && payload.note) || '课表已更新。',
      weekOverride: null,
      selectedCourseId: '',
      account: accountSliceOf(payload && payload.account, state.timetable.account, { busy: '' }),
      data: data !== null ? data : state.timetable.data,
    })
    // Same rule as a confirmed import: take the projection the host sends back
    // instead of waiting for the four-second poll.
    if (payload && payload.snapshot && typeof payload.snapshot === 'object') set({ snapshot: payload.snapshot })
    else if (data === null) void timetableLoad()
    else scheduleRefresh()
    return payload
  } catch (error) {
    timetablePatch({
      busy: '',
      error: describeTimetableError(error),
      message: '',
      account: Object.assign({}, state.timetable.account || current, { busy: '' }),
    })
    return null
  }
}

var timetablePollTimer = null
var timetablePollStartedAt = 0

/** Stop watching the reading window. The window itself is not touched. */
function stopTimetablePoll() {
  if (timetablePollTimer !== null) {
    clearInterval(timetablePollTimer)
    timetablePollTimer = null
  }
}

/**
 * Watch the reading window every two seconds.
 *
 * The window belongs to the user: they log in, solve a captcha, page around.
 * The panel only needs to know whether it is still open and which page it is on,
 * so a slow poll is enough — and it stops itself after thirty minutes, because a
 * window left open all afternoon must not turn the page into a request
 * generator.
 */
function startTimetablePoll() {
  if (timetablePollTimer !== null) return
  timetablePollStartedAt = Date.now()
  timetablePollTimer = setInterval(function () {
    if (Date.now() - timetablePollStartedAt > 1800000) {
      stopTimetablePoll()
      timetablePatch({ message: '读取窗口还开着，但状态已经不再自动刷新；重新点「打开浏览器窗口」可以继续。' })
      return
    }
    request('/timetable/browser/status', { timeoutMs: 15000 })
      .then(function (payload) {
        var running = payload && payload.running === true
        timetablePatch({
          browser: {
            running: running,
            url: (payload && payload.url) || '',
            title: (payload && payload.title) || '',
            school: (payload && payload.school) || null,
          },
        })
        if (!running) stopTimetablePoll()
      })
      .catch(function (error) {
        // One failed poll is not "the window closed", but a missing route is: an
        // old host would otherwise be polled forever, once every two seconds.
        if (/404|not found/i.test(String((error && error.message) || error))) {
          stopTimetablePoll()
          timetablePatch({ error: describeTimetableError(error) })
        }
      })
  }, 2000)
}

/** Resume watching a window that is still open after a page reload. */
function resumeTimetablePoll() {
  if (state.timetable.browser && state.timetable.browser.running === true) startTimetablePoll()
}

function timetableSetStep(step) {
  var next = typeof step === 'string' && step !== '' ? step : 'idle'
  timetablePatch({
    step: next,
    busy: next === 'preview' ? state.timetable.busy : '',
    error: '',
    message: '',
    level: 'ok',
    // Leaving the preview throws the draft away: the next screen is "pick a
    // source", and a plan that is no longer on screen must not be one click away
    // from being committed.
    plan: next === 'preview' ? state.timetable.plan : null,
  })
  if (next === 'web') resumeTimetablePoll()
}

/**
 * Back to the top of the wizard.
 *
 * The reading window is deliberately not closed here: "start this import over"
 * is not "close what I opened". Closing is its own button on the web step, and
 * the host closes an idle window after ten minutes anyway.
 */
function timetableReset() {
  stopTimetablePoll()
  timetablePatch({
    step: 'idle',
    busy: '',
    message: '',
    level: 'ok',
    plan: null,
    error: '',
    selectedCourseId: '',
    weekOverride: null,
  })
}

/**
 * Open the real browser window the user logs into.
 *
 * The host launches a headful Edge with the same profile the network-DDL reader
 * uses, so the timetable site is logged in once for both. Nothing here touches a
 * password: the window is handed to the person in front of it.
 */
async function timetableOpenBrowser(url) {
  var target = typeof url === 'string' ? url : ''
  timetablePatch({ busy: 'open', error: '', message: '正在启动浏览器窗口（第一次要几秒）…', level: 'ok' })
  try {
    var payload = await request('/timetable/browser/open', {
      method: 'POST',
      body: JSON.stringify({ url: target }),
      timeoutMs: 60000,
    })
    var running = payload === null || payload.running !== false
    timetablePatch({
      busy: '',
      browser: {
        running: running,
        url: (payload && payload.url) || target,
        title: (payload && payload.title) || '',
        // Which school adapter the host matched the address to. The web step
        // shows its name instead of asking the user to know which campus preset
        // applies; a custom adapter from config appears here too.
        school: (payload && payload.school) || null,
      },
      message: '窗口已打开。在里面登录教务系统（插件不碰密码），登录后回到这里点「我已登录，读取课表」。',
      level: 'ok',
      error: '',
    })
    if (running) startTimetablePoll()
    return payload
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

/** Close the reading window and stop polling it. */
async function timetableCloseBrowser() {
  stopTimetablePoll()
  timetablePatch({ error: '', message: '' })
  try {
    var payload = await request('/timetable/browser/close', { method: 'POST', body: '{}', timeoutMs: 30000 })
    timetablePatch({ browser: { running: false, url: '', title: '' }, message: (payload && payload.note) || '读取窗口已关闭。', level: 'ok' })
    return payload
  } catch (error) {
    timetablePatch({ error: describeTimetableError(error), message: '' })
    throw error
  }
}

/** Read whatever page the window is on, auto-finding the timetable page. */
async function timetableCapture() {
  var browser = state.timetable.browser || {}
  timetablePatch({ busy: 'capture', error: '', message: '正在读当前页面，并顺手找课表入口…', level: 'ok' })
  try {
    var payload = await request('/timetable/browser/capture', {
      method: 'POST',
      body: JSON.stringify({ url: browser.url || '' }),
      timeoutMs: 240000,
    })
    return applyTimetablePlan(
      payload && payload.plan ? payload.plan : payload,
      '这一页没读出课表。可以换「我的课表」页面再读，或者用「粘贴网页源码」。',
    )
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

var TIMETABLE_DOCUMENT_EXT = /\.(png|jpe?g|webp|gif|bmp|pdf|docx?)$/i

/**
 * Turn pasted source, an ICS file or a screenshot into a plan.
 *
 * One entry point on purpose: the caller knows *what it has*, not which route
 * that should become. A file with a name and base64 is a document read (the host
 * sends it to the model); everything else is the local parser, which only falls
 * back to the model when it cannot recognise the layout.
 */
async function timetableAnalyze(options) {
  var body = options || {}
  var fileName = typeof body.fileName === 'string' ? body.fileName : ''
  var base64 = typeof body.base64 === 'string' ? body.base64 : ''
  var isDocument = fileName !== '' && base64 !== '' && TIMETABLE_DOCUMENT_EXT.test(fileName)
  timetablePatch({
    busy: 'analyze',
    error: '',
    level: 'ok',
    message: isDocument ? '正在把这份文件交给 AI 读（图片和 PDF 会慢一点）…' : '正在认这份课表的版式…',
  })
  try {
    var payload
    if (isDocument) {
      payload = await request('/timetable/document', {
        method: 'POST',
        body: JSON.stringify({ fileName: fileName, base64: base64 }),
        timeoutMs: 300000,
      })
    } else {
      payload = await request('/timetable/parse', {
        method: 'POST',
        body: JSON.stringify({
          html: body.html || '',
          text: body.text || '',
          ics: body.ics || '',
          url: body.url || '',
          kind: body.kind || '',
        }),
        timeoutMs: 180000,
      })
    }
    return applyTimetablePlan(payload && payload.plan ? payload.plan : payload, '没认出这份内容的版式。优先「粘贴网页源码」再试一次。')
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

/**
 * Write the confirmed courses and let the host materialise them.
 *
 * The count in the message is the host's when it reports one and a course-week
 * estimate otherwise: "导入 6 门课，生成 96 节日程" is the sentence that tells
 * the user the grid and the timeline now agree about their term.
 */
async function timetableCommit(options) {
  var body = options || {}
  var courses = util.safeArray(body.courses)
  if (courses.length === 0) throw new Error('先勾选至少一门课。')
  timetablePatch({ busy: 'commit', error: '', message: '正在写进时间轴，并按周展开这一学期…', level: 'ok' })
  try {
    // The host builds the snapshot for the requested day; sending the open day
    // keeps the timeline on the day the user is looking at after the import.
    var view = timetableViewQuery()
    var payload = await request('/timetable/commit' + view, {
      method: 'POST',
      body: JSON.stringify({
        courses: courses,
        term: body.term || null,
        periods: util.safeArray(body.periods),
        source: body.source || 'manual',
        sourceLabel: body.sourceLabel || '',
        sourceUrl: body.sourceUrl || '',
      }),
      timeoutMs: 300000,
    })
    var sessions = timetableSessionCount(payload, courses)
    var hostData = timetableDataOf(payload)
    var data = hostData
    if (data === null) {
      // An older host may answer without the refreshed timetable. Paint the
      // grid from what was just confirmed instead of flashing the empty-state
      // picker: the courses are already the shape the page draws, and the GET
      // below replaces them with the host's own ids and summary.
      data = {
        ok: true,
        timetable: {
          version: 1,
          importedAt: new Date().toISOString(),
          source: body.source || 'manual',
          sourceLabel: body.sourceLabel || '',
          sourceUrl: body.sourceUrl || '',
          term: body.term || null,
          periods: util.safeArray(body.periods),
          courses: courses,
          skips: [],
          warnings: [],
        },
        summary: { courseCount: courses.length },
        stale: true,
      }
    }
    timetablePatch({
      busy: '',
      step: 'idle',
      plan: null,
      error: '',
      level: 'ok',
      message: '导入 ' + courses.length + ' 门课，生成 ' + sessions + ' 节日程。',
      weekOverride: null,
      selectedCourseId: '',
      data: data,
      /**
       * A confirmed import is what establishes the term anchor, and the anchor
       * is half of `canQuick`: the host reports the new answer with this very
       * response, so the board can offer 一键更新 straight away instead of only
       * after the next page reload.
       */
      account: accountSliceOf(payload && payload.account, state.timetable.account),
    })
    if (hostData === null) void timetableLoad()
    // The timeline still shows the day from before the class rows existed; the
    // host sends the rebuilt projection with the response, so painting it now
    // beats waiting for the next four-second poll. A host that omits it falls
    // back to the poll.
    if (payload && payload.snapshot && typeof payload.snapshot === 'object') set({ snapshot: payload.snapshot })
    else scheduleRefresh()
    return payload
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

async function timetableCourseRequest(action, course, extra) {
  var body = { action: action }
  if (course && typeof course === 'object') body.course = course
  if (action === 'remove' && course && course.id) body.id = course.id
  /**
   * The first course added by hand has no timetable to take the term from, and
   * the host refuses (422) rather than guessing the first Monday — so the anchor
   * the user just picked travels with the request. Editing a course in an
   * existing timetable must not send one: it would override that timetable's
   * term with a default.
   */
  var extraBody = extra && typeof extra === 'object' ? extra : {}
  if (extraBody.term && typeof extraBody.term === 'object') body.term = extraBody.term
  timetablePatch({ busy: 'course', error: '', message: action === 'remove' ? '正在删掉这门课…' : '正在保存这门课…', level: 'ok' })
  try {
    var payload = await request('/timetable/course' + timetableViewQuery(), { method: 'POST', body: JSON.stringify(body), timeoutMs: 60000 })
    var data = timetableDataOf(payload)
    timetablePatch({
      busy: '',
      error: '',
      message: action === 'remove' ? '这门课已经从课表和时间轴上删掉了。' : '课表已更新。',
      level: 'ok',
      data: data !== null ? data : state.timetable.data,
    })
    if (data === null) void timetableLoad()
    // One course added to an empty timetable also generates its first rows, so
    // the same rule as commit applies: take the projection the host sends back.
    if (payload && payload.snapshot && typeof payload.snapshot === 'object') set({ snapshot: payload.snapshot })
    else scheduleRefresh()
    return payload
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

function timetableAddCourse(course, term) {
  return timetableCourseRequest('add', course, { term: term })
}

function timetableUpdateCourse(course) {
  return timetableCourseRequest('update', course)
}

/**
 * Remove one course, sending the whole record when it is known.
 *
 * The host computes a stable id from the course's own fields, so a bare id is
 * enough to find it — but the record travels too: a course added by this page
 * has no other copy on the host side to fall back on.
 */
function timetableRemoveCourse(id) {
  var wanted = typeof id === 'string' ? id : ''
  var courses = timetableCoursesOf(state.timetable.data)
  var found = null
  for (var i = 0; i < courses.length; i += 1) {
    if (courses[i] && courses[i].id === wanted) found = courses[i]
  }
  return timetableCourseRequest('remove', found !== null ? Object.assign({}, found, { id: wanted }) : { id: wanted })
}

/** Empty the timetable and every class row it materialised. */
async function timetableClear() {
  timetablePatch({ busy: 'course', error: '', message: '正在清空课表…', level: 'ok' })
  try {
    var payload = await request('/timetable/clear' + timetableViewQuery(), { method: 'POST', body: '{}', timeoutMs: 60000 })
    timetablePatch({
      busy: '',
      step: 'idle',
      plan: null,
      error: '',
      level: 'ok',
      message: '课表已清空，时间轴上那些课也一起删掉了。',
      weekOverride: null,
      selectedCourseId: '',
      data: { ok: true, timetable: null, summary: null, stale: false },
    })
    if (payload && payload.snapshot && typeof payload.snapshot === 'object') set({ snapshot: payload.snapshot })
    else scheduleRefresh()
    return payload
  } catch (error) {
    timetablePatch({ busy: '', error: describeTimetableError(error), message: '' })
    throw error
  }
}

/** Page the grid. `null` means "follow this week" again. */
function timetableSetWeek(week) {
  if (week === null || week === undefined) {
    timetablePatch({ weekOverride: null })
    return
  }
  var total = timetableTotalWeeksOf(state.timetable.data)
  var next = Math.round(Number(week))
  if (!Number.isFinite(next)) return
  timetablePatch({ weekOverride: Math.max(1, Math.min(total, next)) })
}

/** Which course the detail card under the grid is describing. */
function timetableSelectCourse(id) {
  timetablePatch({ selectedCourseId: typeof id === 'string' ? id : '' })
}

function currentTimer(nowMs) {  var timer = (state.snapshot && state.snapshot.timer) || null
  if (timer === null) return null
  var remaining = timer.remainingMs || 0
  if (timer.running && timer.endsAt) {
    remaining = Math.max(0, timer.endsAt - nowMs)
  }
  var phaseMinutes =
    timer.phase === 'focus'
      ? timer.config.focusMinutes
      : timer.phase === 'short'
        ? timer.config.shortBreakMinutes
        : timer.phase === 'long'
          ? timer.config.longBreakMinutes
          : 0
  var totalMs = phaseMinutes * 60_000
  return {
    phase: timer.phase,
    running: timer.running,
    remainingMs: remaining,
    totalMs: totalMs,
    progress: totalMs > 0 ? util.clamp(1 - remaining / totalMs, 0, 1) : 0,
    round: timer.round,
    completedToday: timer.completedToday,
    subject: timer.subject,
    config: timer.config,
  }
}

exports.store = {
  get: get,
  subscribe: subscribe,
  set: set,
  request: request,
  refresh: refresh,
  setDay: setDay,
  setMonth: setMonth,
  saveSettings: saveSettings,
  previewWorkbook: previewWorkbook,
  analyzeWorkbook: analyzeWorkbook,
  resetImport: resetImport,
  runImport: runImport,
  extractSource: extractSource,
  resetExtraction: resetExtraction,
  updateExtraction: updateExtraction,
  toggleExtraction: toggleExtraction,
  selectAllExtraction: selectAllExtraction,
  commitExtraction: commitExtraction,
  eventAction: eventAction,
  addEvent: addEvent,
  updateEvent: updateEvent,
  resetEvent: resetEvent,
  removeEvent: removeEvent,
  addSpan: addSpan,
  spanAction: spanAction,
  updateSpan: updateSpan,
  removeSpan: removeSpan,
  addSeries: addSeries,
  stopSeries: stopSeries,
  timerAction: timerAction,
  askCompanion: askCompanion,
  refreshAssistantStatus: refreshAssistantStatus,
  conversationHistory: conversationHistory,
  pushReminder: pushReminder,
  dismissNotice: dismissNotice,
  reportAction: reportAction,
  dismissActionReport: dismissActionReport,
  clearFeed: clearFeed,
  openFloatWindow: openFloatWindow,
  stopFloatWindow: stopFloatWindow,
  setFloatMode: setFloatMode,
  hudStatus: hudStatus,
  reportUiEvent: reportUiEvent,
  reportOverlayLayout: reportOverlayLayout,
  checkHostBuild: checkHostBuild,
  refreshNetDdl: refreshNetDdl,
  netDdlSetPlatform: netDdlSetPlatform,
  netDdlLogin: netDdlLogin,
  netDdlCheck: netDdlCheck,
  netDdlScanCourses: netDdlScanCourses,
  netDdlToggleCourse: netDdlToggleCourse,
  netDdlCheckAll: netDdlCheckAll,
  netDdlPull: netDdlPull,
  netDdlReadPage: netDdlReadPage,
  netDdlReadSite: netDdlReadSite,
  netDdlRepair: netDdlRepair,
  netDdlReplayRecipe: netDdlReplayRecipe,
  netDdlDismissRepair: netDdlDismissRepair,
  netDdlToggleItem: netDdlToggleItem,
  netDdlSelectAll: netDdlSelectAll,
  netDdlCommit: netDdlCommit,
  netDdlLogout: netDdlLogout,
  timetableLoad: timetableLoad,
  timetableSetStep: timetableSetStep,
  timetableReset: timetableReset,
  timetableOpenBrowser: timetableOpenBrowser,
  timetableCloseBrowser: timetableCloseBrowser,
  timetableCapture: timetableCapture,
  timetableAnalyze: timetableAnalyze,
  timetableCommit: timetableCommit,
  timetableAddCourse: timetableAddCourse,
  timetableUpdateCourse: timetableUpdateCourse,
  timetableRemoveCourse: timetableRemoveCourse,
  timetableClear: timetableClear,
  timetableSetWeek: timetableSetWeek,
  timetableSelectCourse: timetableSelectCourse,
  timetableAccountLoad: timetableAccountLoad,
  timetableAccountLogin: timetableAccountLogin,
  timetableAccountClear: timetableAccountClear,
  timetableQuickUpdate: timetableQuickUpdate,
  timetableStopPolling: stopTimetablePoll,
  timetableResumePolling: resumeTimetablePoll,
  bootstrap: bootstrap,
  shutdown: shutdown,
  pollingState: pollingState,
  currentTimer: currentTimer,
  ACTION_LABELS: ACTION_LABELS,
}
