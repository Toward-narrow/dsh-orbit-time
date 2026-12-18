/**
 * School adapters: one declarative entry per school, no code changes.
 *
 * The browser reader knows *how* to read a page; a school says *where* its
 * timetable lives and which form fields it wants. That split is borrowed from
 * ITDC's `shared/schools.ts` (CAS base / jw base / timetable path as data) and
 * it is the difference between "we support 示例大学" and "we support any school
 * whose timetable is one HTTP request": adding a school is one object here, or
 * one object in the user's `config.json` — never a change to `capture.js`.
 *
 * Deliberately data-only. An adapter cannot execute code, and its timetable URL
 * must stay on the same origin as its `mainUrl`: these requests are made *by the
 * logged-in browser*, so a config entry must never be able to send the campus
 * cookie somewhere else.
 */

/**
 * The built-in presets.
 *
 * 示例大学 is the one we could verify against a real logged-in page. The fields
 * mirror the site's own timetable form (`cj0701id` / `xnxq01id` / `sfFD` /
 * `wkbkc` / `zc`) rather than the minimal body that merely happened to work, so
 * the response is the same rendering the page itself asks for.
 */
export const BUILTIN_SCHOOLS = [
  {
    id: 'demo',
    name: '示例大学',
    hosts: ['jw.example.edu.cn'],
    mainUrl: 'https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx',
    timetable: {
      url: '/jsxsd/xskb/xskb_list.do',
      method: 'POST',
      form: {
        cj0701id: '',
        xnxq01id: '{term}',
        sfFD: '1',
        wkbkc: '1',
        zc: '',
      },
      termField: 'xnxq01id',
    },
    /**
     * The SSO recipe for direct login ("记住账号 + 一键更新").
     *
     * Verified shape from the campus CAS: the login page carries an `execution`
     * token, the password is RSA-PKCS#1 encrypted with the key at
     * `/jwt/publicKey` and prefixed with `__RSA__`, and a successful POST answers
     * with `successRedirectUrl`. Then the 教务 SSO endpoint hands out JSESSIONID.
     * Only the `cas-rsa` strategy is implemented; an adapter without a `login`
     * block keeps the manual-window path.
     */
    login: {
      strategy: 'cas-rsa',
      casBase: 'https://cas.example.edu.cn/cas',
      loginPath: '/login',
      publicKeyPath: '/jwt/publicKey',
      ssoPath: 'https://jw.example.edu.cn/sso/login.jsp',
      successMarker: 'successRedirectUrl',
      sessionCookie: 'JSESSIONID',
      extraForm: {
        rememberMe: 'true',
        currentMenu: '1',
        failN: '0',
        mfaState: '',
        geolocation: '',
        submit1: 'Login1',
      },
    },
  },
]

/**
 * Fallbacks tried when no adapter matches (or the matching one returned nothing).
 *
 * These are the two paths the common Chinese vendors use: 强智/青果 (`jsxsd`) and
 * old 正方 (`xskbcx.aspx`). New 正方 (`jwglxt`) answers JSON with completely
 * different keys and is better added as a custom adapter than guessed at here.
 */
export const GENERIC_REQUESTS = [
  {
    url: '/jsxsd/xskb/xskb_list.do',
    method: 'POST',
    form: { cj0701id: '', xnxq01id: '{term}', sfFD: '1', wkbkc: '1', zc: '' },
  },
]

const MAX_SCHOOLS = 30
const MAX_FIELDS = 20
const MAX_TEXT = 120

const text = (value, limit = MAX_TEXT) => String(value ?? '').trim().slice(0, limit)
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A hostname or bare host, lower-case, without a leading `*.` or port. */
export function normaliseHost(value) {
  const raw = text(value, 200).toLowerCase()
  if (raw === '') return ''
  try {
    const url = raw.includes('://') ? new URL(raw) : new URL(`https://${raw}`)
    return url.hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Same origin, or false when either side is unparseable. */
export function sameOrigin(left, right) {
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return false
  }
}

/**
 * Validate one adapter from user config.
 *
 * Only the documented keys survive, every string is bounded, and the timetable
 * URL has to be same-origin with `mainUrl` once resolved. Returns `null` for
 * anything unusable instead of throwing: a bad entry in `config.json` must not
 * stop the other schools from working.
 */
export function normaliseSchool(raw, baseUrl = '') {
  if (!isObject(raw)) return null
  const id = text(raw.id, 40)
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/i.test(id)) return null
  const hosts = (Array.isArray(raw.hosts) ? raw.hosts : []).map((value) => normaliseHost(value)).filter((value) => value !== '')
  const mainUrl = text(raw.mainUrl, 400)
  if (mainUrl === '') return null
  let main = null
  try {
    main = new URL(mainUrl)
  } catch {
    return null
  }
  const timetable = isObject(raw.timetable) ? raw.timetable : {}
  let url = text(timetable.url, 400)
  if (url === '') return null
  try {
    url = new URL(url, main.origin).href
  } catch {
    return null
  }
  // These requests run inside the logged-in browser. Sending the campus session
  // to another origin would be a credential leak with extra steps.
  if (!sameOrigin(url, mainUrl)) return null
  const form = {}
  const fields = isObject(timetable.form) ? Object.entries(timetable.form) : []
  for (const [key, value] of fields.slice(0, MAX_FIELDS)) {
    const name = text(key, 40)
    if (name === '') continue
    form[name] = text(value, 200)
  }
  const method = String(timetable.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST'
  const termField = text(timetable.termField, 40)

  /**
   * Optional direct-login recipe.
   *
   * The CAS origin is deliberately allowed to differ from the 教务 origin — that
   * is what SSO is. The *SSO entry path* however must live on the school's own
   * origin, because it is the hop that trades a CAS ticket for the campus
   * session; that one is checked with the same rule as the timetable URL.
   */
  let login = null
  const loginIn = isObject(raw.login) ? raw.login : null
  if (loginIn !== null && String(loginIn.strategy ?? '') === 'cas-rsa') {
    try {
      const casBase = new URL(text(loginIn.casBase, 400))
      if (!/^https?:$/.test(casBase.protocol)) throw new Error('bad cas protocol')
      const ssoPath = new URL(text(loginIn.ssoPath, 400), main.origin)
      if (!sameOrigin(ssoPath.href, mainUrl)) throw new Error('sso must be same-origin')
      const extraForm = {}
      for (const [key, value] of (isObject(loginIn.extraForm) ? Object.entries(loginIn.extraForm) : []).slice(0, MAX_FIELDS)) {
        const name = text(key, 40)
        if (name !== '') extraForm[name] = text(value, 200)
      }
      login = {
        strategy: 'cas-rsa',
        casBase: casBase.href.replace(/\/+$/, ''),
        loginPath: text(loginIn.loginPath, 200) || '/login',
        publicKeyPath: text(loginIn.publicKeyPath, 200) || '/jwt/publicKey',
        ssoPath: ssoPath.href,
        successRedirectMarker: text(loginIn.successRedirectMarker, 80) || 'successRedirectUrl',
        sessionCookie: text(loginIn.sessionCookie, 60) || 'JSESSIONID',
        extraForm,
      }
    } catch {
      login = null
    }
  }

  return {
    id,
    name: text(raw.name, 60) || id,
    hosts: hosts.length > 0 ? hosts : [main.hostname.replace(/^www\./, '')],
    mainUrl,
    timetable: {
      url,
      method,
      form,
      // Which form field carries the term id. Optional: when empty, the reader
      // still substitutes `{term}` and leaves the rest alone.
      termField,
    },
    login,
    custom: raw.custom === true || baseUrl !== '',
  }
}

/** Built-ins + user config, de-duplicated by id (a user entry overrides a builtin). */
export function listSchools(customSchools = []) {
  const out = []
  const seen = new Set()
  const push = (school) => {
    if (school === null || seen.has(school.id)) return
    seen.add(school.id)
    out.push(school)
  }
  for (const raw of Array.isArray(customSchools) ? customSchools.slice(0, MAX_SCHOOLS) : []) push(normaliseSchool({ ...raw, custom: true }))
  for (const raw of BUILTIN_SCHOOLS) push(normaliseSchool({ ...raw, custom: false }))
  return out
}

/** Match a URL to a school by hostname (longest host wins), else null. */
export function resolveSchool(url, customSchools = []) {
  const host = normaliseHost(url)
  if (host === '') return null
  let best = null
  for (const school of listSchools(customSchools)) {
    for (const candidate of school.hosts) {
      if (host !== candidate && host.endsWith('.' + candidate) !== true) continue
      if (best === null || candidate.length > best.host.length) best = { school, host: candidate }
    }
  }
  return best === null ? null : best.school
}

/** Fill `{term}` (and `{year}` / `{semester}`) in one form template. */
export function fillForm(template, term) {
  const value = String(term ?? '')
  const parts = value.split('-')
  const replacements = {
    term: value,
    year: value.split('-')[0] ?? '',
    semester: parts[parts.length - 1] ?? '',
  }
  const out = {}
  for (const [key, raw] of Object.entries(isObject(template) ? template : {})) {
    let result = String(raw ?? '')
    for (const [name, replacement] of Object.entries(replacements)) {
      result = result.split(`{${name}}`).join(replacement)
    }
    out[key] = result
  }
  return out
}

/**
 * The requests to try for one school and a list of candidate terms.
 *
 * `mainUrl` gives the origin: an adapter's path (`/jsxsd/...`) is relative to its
 * own school, while an absolute URL is only kept when it shares that origin (see
 * `normaliseSchool`). With no adapter, the generic vendor paths are tried on the
 * page's own origin — which is what a pasted/live URL already is.
 */
export function timetableRequests(school, mainUrl, terms) {
  const list = Array.isArray(terms) ? terms.filter((term) => String(term ?? '').trim() !== '') : []
  const requests = []
  if (school !== null && typeof school === 'object' && isObject(school.timetable)) {
    requests.push({
      url: school.timetable.url,
      method: school.timetable.method === 'GET' ? 'GET' : 'POST',
      form: school.timetable.form,
    })
  }
  let origin = ''
  try {
    origin = new URL(mainUrl).origin
  } catch {
    origin = ''
  }
  for (const generic of GENERIC_REQUESTS) {
    const url = origin === '' ? generic.url : new URL(generic.url, origin).href
    if (requests.some((entry) => entry.url === url)) continue
    requests.push({ url, method: 'POST', form: generic.form })
  }
  const out = []
  for (const request of requests) {
    for (const term of list) {
      out.push({ url: request.url, method: request.method, form: fillForm(request.form, term), term })
    }
    // A GET endpoint needs no term at all; try it once with an empty one.
    if (request.method === 'GET') out.push({ url: request.url, method: 'GET', form: {}, term: '' })
  }
  return out
}

/** Is this a term id the rest of the system understands (`2026-2027-1`)? */
export function isTermId(value) {
  return /^\d{4}-\d{4}-[12]$/.test(String(value ?? '').trim())
}

/**
 * Candidate term ids, current semester first.
 *
 * ZFsoft / Qiangzhi term ids are mechanical: `2026-2027-1`. The academic year
 * starts in August, so a date in December belongs to the year that began this
 * September. Guessing the neighbours as well costs a few extra POSTs and removes
 * the need to ask the user which semester they are in — when the timetable page
 * answers for a term, that term *is* their term.
 */
export function termIdCandidates(now, extra = []) {
  const date = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const startYear = month >= 8 ? year : year - 1
  const current = month >= 8 ? 1 : 2
  const out = []
  const push = (value) => {
    const text = String(value ?? '').trim()
    if (isTermId(text) && !out.includes(text)) out.push(text)
  }
  for (const value of extra) push(value)
  const order = [
    `${startYear}-${startYear + 1}-${current}`,
    `${startYear}-${startYear + 1}-${current === 1 ? 2 : 1}`,
    `${startYear - 1}-${startYear}-${current}`,
    `${startYear + 1}-${startYear + 2}-${current}`,
  ]
  for (const value of order) push(value)
  return out
}

/** Does this response look like a course grid rather than a login page? */
export function looksLikeTimetable(text) {
  const body = String(text ?? '')
  if (body.length < 200) return false
  const grid = /(<table|class\s*=\s*["'][^"']*\bkbcontent|<table[^>]*\bid\s*=\s*["']?(timetable|kbtable))/i.test(body)
  const course = /(课表|课程|教师|教室|周次|节次|星期)/.test(body)
  const login = /(userPassword|RANDOMCODE|cas\/login|统一身份认证|密码)/i.test(body)
  return grid && course && !(login && !/kbcontent|timetable|kbtable/i.test(body))
}
