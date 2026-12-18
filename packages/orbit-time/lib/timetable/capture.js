/**
 * Reading a timetable out of a logged-in browser.
 *
 * The academic-affairs site is behind CAS + a captcha, and every school's login
 * is a different machine. So this module does **not** touch credentials: it
 * opens a real window on the profile the network-DDL reader already uses, the
 * person logs in there once (cookie persists), and every later read is one
 * click. What is automated is only the part that has no judgement in it:
 * navigate, wait, and bring back what the pages actually say.
 *
 * Three things come back from one capture, because a timetable hides in one of
 * three places depending on the vendor:
 *
 *   document   the page itself is the grid (ZFsoft / Qiangzhi / Kingosoft do this)
 *   frame      the grid lives in a same-origin iframe under a shell page
 *   fetch      the grid is a fragment the page requests (`xskb_list.do?…`),
 *              so a POST with the current term is the copy the site itself uses
 *
 * The caller parses every payload it got and keeps the one with the most
 * courses. Returning "nothing" after trying all three is a real answer only
 * with the attempts attached, which is why `attempts` and `notes` are part of
 * the result rather than a log line.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { openBrowser } from '../netddl/cdp.js'
import { parseSemesterSelection } from './parse.js'
import { looksLikeTimetable, resolveSchool, termIdCandidates, timetableRequests } from './schools.js'

/** Re-exported for the orchestrator's own surface and for callers of this module. */
export { looksLikeTimetable, termIdCandidates }

/** A payload this big is not a timetable; it is a page that happens to be open. */
const MAX_HTML_CHARS = 3_000_000
/** How many same-origin frames to collect; a course site does not have 20. */
const MAX_FRAMES = 6
/**
 * After this long with no command, the window we opened is closed again.
 *
 * A campus CAS session is usually a session cookie, and a clean browser exit
 * drops it — so closing the reader shortly after an import is what turns "登录
 * 一次，之后点一下" into "每次都要重新登录". An hour is one class period: long
 * enough to re-read the timetable during the day, short enough that an abandoned
 * Edge window does not sit there forever.
 */
const IDLE_CLOSE_MS = 60 * 60_000

/** Find links that plausibly lead to a timetable, without clicking anything. */
export function timetableLinksFrom(links) {
  const out = []
  for (const link of Array.isArray(links) ? links : []) {
    const label = String(link?.label ?? '')
    const href = String(link?.href ?? '')
    if (href === '' || href.startsWith('javascript:')) continue
    if (!/(课表|课程表|我的课表|课表查询|schedule|timetable|xskb|kbcx)/i.test(label + ' ' + href)) continue
    if (!out.some((entry) => entry.href === href)) out.push({ label, href })
    if (out.length >= 6) break
  }
  return out
}

/** The page-side probe, kept as a real function so its syntax is checked here. */
function collectPage() {
  const clean = (value) => String(value ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  const visible = (node) => {
    if (node === null || node === undefined) return false
    const style = window.getComputedStyle(node)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
  }
  const documentInfo = (doc) => {
    const tables = []
    for (const table of doc.querySelectorAll('table')) {
      if (tables.length >= 24) break
      const rows = table.querySelectorAll('tr').length
      const cells = table.querySelectorAll('td,th').length
      if (cells < 4) continue
      tables.push({
        id: table.id || '',
        cls: String(table.className || '').slice(0, 120),
        rows,
        cells,
        head: clean(table.innerText).slice(0, 240),
      })
    }
    return {
      url: doc.location ? doc.location.href : '',
      title: doc.title || '',
      tables,
      text: clean(doc.body ? doc.body.innerText : '').slice(0, 60_000),
      html: doc.documentElement ? doc.documentElement.outerHTML.slice(0, 3_000_000) : '',
    }
  }
  const links = []
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (links.length >= 300) break
    const href = anchor.getAttribute('href') || ''
    if (href === '' || href.startsWith('javascript:') || href.startsWith('#')) continue
    links.push({ label: clean(anchor.innerText).slice(0, 80), href })
  }
  const frames = []
  for (const frame of document.querySelectorAll('iframe')) {
    if (frames.length >= 6) break
    try {
      const doc = frame.contentDocument
      if (doc === null || doc === undefined) continue
      const info = documentInfo(doc)
      if (info.html === '') continue
      if (doc.body === null) continue
      frames.push({ ...info, src: frame.getAttribute('src') || '' })
    } catch (error) {
      /* cross-origin: the frame's own URL can still be fetched server-side by
         the caller, so say it existed rather than pretending it did not */
      frames.push({ url: frame.getAttribute('src') || '', error: 'cross-origin' })
    }
  }
  const password = Array.from(document.querySelectorAll('input[type=password]')).some((input) => visible(input))
  return {
    page: documentInfo(document),
    frames,
    links,
    loginWall: password || /(登录|login|统一身份认证|cas)/i.test(document.title || '') || /\/cas\//i.test(location.href),
  }
}

/**
 * The in-page requests, kept together in one evaluate round-trip.
 *
 * Timetable fragments are ordinary same-origin responses once the page has the
 * session cookie, so they can be read with `fetch` **without navigating** — the
 * user's window stays where they left it. `credentials: 'include'` is the whole
 * point: this is the site asking itself, with the user's own login.
 *
 * The request list is data: a school adapter produced it (`schools.js`), and the
 * generic vendor paths are only fallbacks. That is what makes a new school a
 * configuration entry rather than a new branch in this function.
 */
function fetchTimetablePayloads(requests, linkUrls) {
  const toAbsolute = (href) => {
    try {
      return new URL(href, location.href).href
    } catch {
      return ''
    }
  }
  const plausible = (text) =>
    typeof text === 'string' && text.length > 400 && /(kbcontent|timetable|kbtable|周次|节次|课程)/i.test(text)
  const attempts = []
  const fragments = []
  const note = (entry) => {
    attempts.push(entry)
  }
  const run = async () => {
    for (const request of Array.isArray(requests) ? requests : []) {
      const url = toAbsolute(request && request.url)
      if (url === '') continue
      const method = String(request.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST'
      try {
        const init = {
          credentials: 'include',
          headers: { accept: 'text/html,application/xhtml+xml' },
        }
        if (method === 'POST') {
          init.method = 'POST'
          init.headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
          init.body = new URLSearchParams(request.form ?? {}).toString()
        }
        const response = await fetch(url, init)
        const text = await response.text()
        const used = plausible(text)
        note({ via: method === 'GET' ? 'link' : 'post', url, term: request.term ?? '', status: response.status, length: text.length, used })
        if (used) {
          fragments.push({ via: method === 'GET' ? 'link' : 'post', url, term: request.term ?? '', html: text })
          return
        }
      } catch (error) {
        note({ via: method === 'GET' ? 'link' : 'post', url, term: request.term ?? '', error: String(error && error.message ? error.message : error) })
      }
    }
    for (const href of Array.isArray(linkUrls) ? linkUrls.slice(0, 3) : []) {
      const url = toAbsolute(href)
      if (url === '') continue
      try {
        const response = await fetch(url, { credentials: 'include', headers: { accept: 'text/html,application/xhtml+xml' } })
        const text = await response.text()
        note({ via: 'link', url, status: response.status, length: text.length, used: plausible(text) })
        if (plausible(text)) fragments.push({ via: 'link', url, html: text })
      } catch (error) {
        note({ via: 'link', url, error: String(error && error.message ? error.message : error) })
      }
      if (fragments.length > 0) return
    }
  }
  return run().then(() => ({ attempts, fragments }))
}

/**
 * One reader, one window.
 *
 * The browser is opened lazily and shared through the profile directory with the
 * network-DDL reader (`<stateDir>/webddl/browser`), so the login a person did for
 * either feature is the login for both. `launchedHere` decides whether closing
 * the capture is allowed to close the browser: a window the user (or another
 * feature) already had open must not disappear because this one finished.
 */
export function createCapture(options = {}) {
  const stateDir = String(options.stateDir ?? '')
  if (stateDir === '') throw new Error('浏览器读取需要一个状态目录。')
  const profileDir = join(stateDir, 'webddl', 'browser')
  const logger = options.logger
  const exe = typeof options.browserExe === 'string' && options.browserExe !== '' ? options.browserExe : undefined
  const idleCloseMs = Number(options.idleCloseMs) > 0 ? Number(options.idleCloseMs) : IDLE_CLOSE_MS
  const now = () => (typeof options.now === 'function' ? options.now() : new Date())
  /** User-defined adapters from config, already normalised by `schools.js`. */
  const customSchools = Array.isArray(options.schools) ? options.schools : []

  const schoolFor = (url) => resolveSchool(url, customSchools)
  const publicSchool = (school) => (school === null ? null : { id: school.id, name: school.name, mainUrl: school.mainUrl, custom: school.custom === true })

  let browser = null
  let page = null
  let launchedHere = false
  let idleTimer = null
  let last = null
  let busy = ''
  let disposed = false

  const note = (line) => logger?.info?.('[orbit-time] timetable: ' + line)
  const warn = (line) => logger?.warn?.('[orbit-time] timetable: ' + line)

  function touch() {
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = setTimeout(async () => {
      idleTimer = null
      if (page === null && browser === null) return
      note('closing the reader window after ' + Math.round(idleCloseMs / 60_000) + ' quiet minutes')
      await close().catch(() => {})
    }, idleCloseMs)
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  async function ensureBrowser() {
    if (browser !== null && browser.closed !== true) return browser
    const existedBefore = existsSync(join(profileDir, 'DevToolsActivePort'))
    launchedHere = !existedBefore
    /**
     * Headful, always. A hidden Chromium cannot solve a captcha and is exactly
     * what a campus gateway fingerprints; this feature is built around a person
     * typing in a real window once.
     */
    browser = await openBrowser({ userDataDir: profileDir, headless: false, exe })
    // `proc` is set only when openBrowser spawned it; a reused instance has none.
    if (browser.proc !== null && browser.proc !== undefined) launchedHere = true
    note(`browser ready (${browser.label || browser.exe}${launchedHere ? ', launched here' : ', reused'})`)
    return browser
  }

  async function ensurePage(url) {
    const running = await ensureBrowser()
    if (page === null || page.disposed === true || page.browser !== running) {
      page = await running.page({ maxPayloads: 120 })
      if (typeof url === 'string' && url !== '') await page.navigate(url, { timeoutMs: 45_000, settleMs: 800 })
    }
    return page
  }

  async function open(payload = {}) {
    busy = 'open'
    try {
      const url = String(payload.url ?? '').trim()
      const running = await ensureBrowser()
      if (page === null || page.disposed === true || page.browser !== running) {
        page = await running.page({ maxPayloads: 120 })
        if (url !== '') await page.navigate(url, { timeoutMs: 60_000, settleMs: 1000 })
      } else if (url !== '' && url !== page.currentUrl) {
        await page.navigate(url, { timeoutMs: 60_000, settleMs: 1000 })
      }
      await page.bringToFront()
      touch()
      const info = await page.evaluate(`(() => ({ url: location.href, title: document.title }))()`, { timeoutMs: 8000 })
      last = { url: info?.url ?? url, title: info?.title ?? '', at: now().toISOString() }
      return {
        ok: true,
        running: true,
        ...last,
        launched: launchedHere,
        mode: browser?.headless === true ? 'headless' : 'headful',
        school: publicSchool(schoolFor(last.url)),
      }
    } catch (error) {
      warn('open failed: ' + (error?.message ?? error))
      throw error
    } finally {
      busy = ''
    }
  }

  async function status() {
    if (browser === null || browser.closed === true || page === null || page.disposed === true) {
      return { ok: true, running: false, url: '', title: '', busy, school: null }
    }
    try {
      const info = await page.evaluate(`(() => ({ url: location.href, title: document.title, ready: document.readyState }))()`, {
        timeoutMs: 6000,
      })
      last = { ...(last ?? {}), url: info?.url ?? last?.url ?? '', title: info?.title ?? '', at: now().toISOString() }
      return { ok: true, running: true, ready: info?.ready ?? '', busy, launched: launchedHere, ...last, school: publicSchool(schoolFor(last.url)) }
    } catch (error) {
      // A closed target is the normal end state; report it as not running rather
      // than an error the panel would have to explain.
      if (/closed|Target|断开了|超时/i.test(String(error?.message ?? error))) {
        page = null
        return { ok: true, running: false, url: '', title: '', busy, school: null }
      }
      return { ok: true, running: true, url: last?.url ?? '', title: last?.title ?? '', busy, error: String(error?.message ?? error), school: publicSchool(schoolFor(last?.url ?? '')) }
    }
  }

  /**
   * Read the window the person left behind.
   *
   * `url` is optional: with it the reader navigates first (the panel's URL box);
   * without it, whatever is on screen is what gets read — which is the only
   * behaviour that works when the site's own menu is the way to the timetable.
   */
  async function capture(payload = {}) {
    busy = 'capture'
    try {
      const url = String(payload.url ?? '').trim()
      const terms = termIdCandidates(now(), Array.isArray(payload.termIds) ? payload.termIds : [])
      // "Read the page" without a window and without an address would capture
      // about:blank and report "no table" — a confusing answer to a premature
      // click. Say what to do instead.
      if (page === null && url === '') {
        throw new Error('浏览器窗口还没打开：先点「打开浏览器窗口」，登录教务系统后再读取。')
      }
      const target = await ensurePage('')
      if (url !== '' && url !== target.currentUrl) {
        await target.navigate(url, { timeoutMs: 60_000, settleMs: 1000 })
      }
      await target.bringToFront()
      await target.waitForSettled({ timeoutMs: 12_000, quietMs: 700 })
      touch()
      const probe = await target.evaluate(`(${collectPage.toString()})()`, { timeoutMs: 30_000 })
      const notes = []
      if (probe?.loginWall === true) {
        return {
          ok: false,
          loginWall: true,
          page: { url: probe.page?.url ?? '', title: probe.page?.title ?? '' },
          attempts: [],
          pages: [],
          notes: ['窗口里现在还是登录页。先在窗口里登录完，看到课表页面后再点「读取课表」。'],
        }
      }
      // Which school this window is in, and therefore which requests to make.
      // A built-in or user adapter wins; with neither, `timetableRequests` falls
      // back to the common vendor paths on this origin.
      const currentUrl = String(probe?.page?.url ?? target.currentUrl ?? url)
      const school = schoolFor(currentUrl) ?? schoolFor(url)
      const requests = timetableRequests(school, currentUrl || url, terms)
      const fragments = await target.evaluate(`(${fetchTimetablePayloads.toString()})(${JSON.stringify(
        requests,
      )}, ${JSON.stringify(timetableLinksFrom(probe?.links).map((link) => link.href))})`, { timeoutMs: 120_000 })
      const pages = []
      for (const fragment of Array.isArray(fragments?.fragments) ? fragments.fragments : []) {
        if (typeof fragment?.html !== 'string' || fragment.html.length > MAX_HTML_CHARS) continue
        pages.push({
          via: fragment.via,
          url: fragment.url ?? '',
          term: fragment.term ?? '',
          title: fragment.term ? '课表 ' + fragment.term : '课表片段',
          html: fragment.html,
        })
      }
      const main = probe?.page
      if (typeof main?.html === 'string' && main.html.length > 100) {
        pages.push({ via: 'document', url: main.url ?? '', title: main.title ?? '', html: main.html, tables: main.tables ?? [] })
      }
      for (const frame of Array.isArray(probe?.frames) ? probe.frames.slice(0, MAX_FRAMES) : []) {
        if (typeof frame?.html !== 'string' || frame.html.length > MAX_HTML_CHARS) continue
        pages.push({ via: 'frame', url: frame.url ?? frame.src ?? '', title: frame.title ?? '', html: frame.html })
      }
      const attempts = Array.isArray(fragments?.attempts) ? fragments.attempts : []
      if (pages.length === 0) notes.push('页面上没有找到表格，也没有读到课表片段。')
      /**
       * The terms the page itself offers, and the one it had selected.
       *
       * The same `<select name="xnxq01id">` sits in front of the table on both
       * vendors' pages. Reading it is how the confirmation card can say "教务里
       * 有这几个学期，这次读的是 2026-2027-1" instead of guessing a term name
       * from page prose, and how a user can tell which term was imported.
       */
      const semesterInfo = { semesters: [], selected: '' }
      for (const page of pages) {
        const parsed = parseSemesterSelection(page.html)
        for (const term of parsed.semesters) if (!semesterInfo.semesters.includes(term)) semesterInfo.semesters.push(term)
        if (semesterInfo.selected === '' && parsed.selected !== '') semesterInfo.selected = parsed.selected
      }
      const termUsed = pages.find((page) => page.term)?.term || semesterInfo.selected || ''
      const tableCount = (Array.isArray(main?.tables) ? main.tables.length : 0) + (probe?.frames ?? []).length
      last = {
        url: main?.url ?? '',
        title: main?.title ?? '',
        at: now().toISOString(),
        tableCount,
        attempts: attempts.length,
        schoolId: school === null ? '' : school.id,
        term: termUsed,
      }
      return {
        ok: pages.length > 0,
        loginWall: false,
        page: { url: main?.url ?? '', title: main?.title ?? '' },
        text: typeof main?.text === 'string' ? main.text : '',
        links: timetableLinksFrom(probe?.links),
        pages,
        attempts,
        notes,
        school: publicSchool(school),
        semesters: semesterInfo.semesters,
        selectedTerm: semesterInfo.selected,
        termUsed,
      }
    } catch (error) {
      warn('capture failed: ' + (error?.message ?? error))
      throw error
    } finally {
      busy = ''
    }
  }

  async function close() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    const hadPage = page !== null && page.disposed !== true
    if (hadPage) await page.close().catch(() => {})
    page = null
    if (launchedHere && browser !== null && browser.closed !== true) {
      await browser.close().catch(() => {})
    }
    browser = null
    launchedHere = false
    busy = ''
    return { ok: true, running: false }
  }

  async function dispose() {
    disposed = true
    await close().catch(() => {})
  }

  return {
    open,
    status,
    capture,
    close,
    dispose,
    /** Read-only, for the panel's URL hint and for tests. */
    profileDir,
    get running() {
      return !disposed && browser !== null && browser.closed !== true
    },
    get last() {
      return last
    },
  }
}
