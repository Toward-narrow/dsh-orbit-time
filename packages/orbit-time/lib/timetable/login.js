/**
 * Direct campus login: the optional "记住账号 + 一键更新" path.
 *
 * The window flow stays the default because it holds no secret. This module is
 * the opt-in alternative for people who accepted to store their campus password
 * in DPAPI: it reproduces what the browser does, with no browser at all.
 *
 * The only strategy implemented is the campus CAS the 示例大学 preset declares:
 *
 *   1. GET  /cas/login        → `execution` token + CAS session cookie
 *   2. GET  /cas/jwt/publicKey→ PEM public key
 *   3. POST /cas/login        → password = `__RSA__` + RSA-PKCS#1(password)
 *   4. GET  教务 /sso/login.jsp→ follow redirects merging cookies until JSESSIONID
 *   5. GET  main page + same-origin frames (the "教学第N周" marker lives there)
 *   6. POST the school's timetable request with the term candidates
 *
 * Every school-specific value comes from the adapter (`schools.js`); a school
 * without a `login` recipe simply has no direct path and keeps the window.
 */
import { constants, publicEncrypt } from 'node:crypto'

import { isTermId, looksLikeTimetable, sameOrigin, termIdCandidates, timetableRequests } from './schools.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36'
const MAX_REDIRECTS = 10
const MAX_TERMS = 6
const MAX_FRAMES = 3

/**
 * Split a `Set-Cookie` header (or list) into name/value pairs, dropping attributes.
 *
 * Node's `getSetCookie()` already returns one string per cookie. A combined
 * header is only split on commas that introduce a new `name=value`, because an
 * `Expires=Wed, 21 Oct …` attribute contains a comma of its own.
 */
export function parseSetCookies(raw) {
  const list = Array.isArray(raw) ? raw : raw ? String(raw).split(/,(?=\s*[^;,=\s]+=[^;,]+)/) : []
  const out = []
  for (const entry of list) {
    const first = String(entry ?? '').split(';')[0].trim()
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const key = first.slice(0, eq).trim()
    if (/^(Expires|Max-Age|Path|Domain|Secure|HttpOnly|SameSite)$/i.test(key)) continue
    out.push([key, first.slice(eq + 1).trim()])
  }
  return out
}

/** Merge new cookies into an existing `a=b; c=d` jar. */
export function mergeCookies(existing, raw) {
  const jar = new Map()
  for (const pair of String(existing ?? '').split('; ').filter((value) => value !== '')) {
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1))
  }
  for (const [key, value] of parseSetCookies(raw)) jar.set(key, value)
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
}

/** The CAS `execution` token, in either attribute order. */
export function parseExecution(html) {
  const source = String(html ?? '')
  return (
    /name=["']?execution["']?[^>]*value=["']([^"']+)["']/i.exec(source)?.[1] ??
    /value=["']([^"']+)["'][^>]*name=["']?execution["']?/i.exec(source)?.[1] ??
    ''
  )
}

/** The form the CAS login POST carries. */
export function buildLoginForm({ username, encryptedPassword, execution, extraForm = {} }) {
  return {
    ...extraForm,
    username: String(username ?? ''),
    password: String(encryptedPassword ?? ''),
    execution: String(execution ?? ''),
    _eventId: 'submit',
    captcha: String(extraForm.captcha ?? ''),
  }
}

/** Fetch the PEM at the CAS key endpoint and encrypt the password with it. */
export function encryptPassword(publicKeyPem, password) {
  const pem = String(publicKeyPem ?? '').trim()
  if (!/BEGIN (?:RSA )?PUBLIC KEY/.test(pem)) throw new Error('CAS 公钥格式无法识别')
  const encrypted = publicEncrypt({ key: pem, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(String(password ?? ''), 'utf8'))
  return '__RSA__' + encrypted.toString('base64')
}

export function createSchoolLogin(options = {}) {
  const logger = options.logger
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  const now = () => (typeof options.now === 'function' ? options.now() : new Date())

  const note = (line) => logger?.info?.('[orbit-time] timetable login: ' + line)
  const warn = (line) => logger?.warn?.('[orbit-time] timetable login: ' + line)

  async function request(url, options2 = {}) {
    const method = options2.method === 'POST' ? 'POST' : 'GET'
    const headers = {
      'user-agent': UA,
      referer: url,
      accept: 'text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5',
    }
    if (typeof options2.cookie === 'string' && options2.cookie !== '') headers.cookie = options2.cookie
    let body
    if (options2.form !== null && options2.form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(options2.form).toString()
    }
    let signal
    try {
      signal = AbortSignal.timeout(Number(options2.timeoutMs) || 20_000)
    } catch {
      signal = undefined
    }
    const response = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal })
    const text = await response.text()
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : response.headers.get('set-cookie')
    return {
      status: response.status,
      location: response.headers.get('location') ?? '',
      setCookies,
      text,
    }
  }

  function absolute(url, base) {
    try {
      return new URL(url, base).href
    } catch {
      return ''
    }
  }

  /**
   * Login + read, in one call. Never returns the password or the cookie jar:
   * the caller only gets pages to parse (the plan/commit pipeline) and a
   * sentence for the user.
   */
  async function login({ school, username, password, termId = '' } = {}) {
    if (school === null || typeof school !== 'object') return { ok: false, error: '没有学校适配器。' }
    const recipe = school.login
    if (recipe === null || recipe === undefined) return { ok: false, error: `「${school.name}」的适配器没有配置直连登录，请用窗口登录。` }
    if (String(username ?? '').trim() === '' || String(password ?? '') === '') return { ok: false, error: '账号和密码都要填。' }

    const attempts = []
    let cookie = ''
    try {
      // 1. login page → execution + CAS cookie
      const loginUrl = recipe.casBase + recipe.loginPath
      const page = await request(loginUrl)
      cookie = mergeCookies(cookie, page.setCookies)
      const execution = parseExecution(page.text)
      attempts.push({ step: 'cas-page', status: page.status, execution: execution !== '', length: page.text.length })
      if (execution === '') return { ok: false, error: 'CAS 登录页解析失败（可能需要验证码，或学校换了登录页）；请改用窗口登录。' }
      if (page.status >= 400) return { ok: false, error: `CAS 登录页打不开（HTTP ${page.status}）。` }

      // 2. public key → encrypted password
      const keyResponse = await request(recipe.casBase + recipe.publicKeyPath)
      cookie = mergeCookies(cookie, keyResponse.setCookies)
      let encryptedPassword = ''
      try {
        encryptedPassword = encryptPassword(keyResponse.text, password)
      } catch (error) {
        attempts.push({ step: 'cas-key', status: keyResponse.status, error: String(error?.message ?? error) })
        return { ok: false, error: 'CAS 公钥读取失败：' + (error?.message ?? error) }
      }
      attempts.push({ step: 'cas-key', status: keyResponse.status })

      // 3. POST credentials
      const form = buildLoginForm({ username, encryptedPassword, execution, extraForm: recipe.extraForm })
      const posted = await request(loginUrl, { method: 'POST', form, cookie })
      cookie = mergeCookies(cookie, posted.setCookies)
      const failed =
        posted.text.includes(recipe.successRedirectMarker) !== true &&
        !(posted.status >= 300 && posted.status < 400 && posted.location !== '' && /login/i.test(posted.location) !== true)
      attempts.push({ step: 'cas-post', status: posted.status, redirect: posted.location !== '', marker: posted.text.includes(recipe.successRedirectMarker) })
      if (failed) {
        // The site draws its own refusal; giving the user the same words is more
        // useful than "login failed".
        const feedback = /(密码错误|用户名或密码|账号不存在|验证码|账户锁定|已锁定)/.exec(posted.text)
        return { ok: false, error: `CAS 登录没有成功${feedback ? '：' + feedback[0] : ''}。请检查账号密码；需要验证码时请改用窗口登录。` }
      }
      const studentId = /<strong><span>(.*?)<\/span>/.exec(posted.text)?.[1] ?? ''

      // 4. 教务 SSO: follow the redirect chain, merging cookies
      let ssoUrl = recipe.ssoPath
      let ssoOk = false
      for (let index = 0; index < MAX_REDIRECTS; index += 1) {
        const hop = await request(ssoUrl, { cookie })
        cookie = mergeCookies(cookie, hop.setCookies)
        if (hop.location === '') {
          ssoOk = cookie.includes(recipe.sessionCookie)
          break
        }
        const next = absolute(hop.location, ssoUrl)
        if (next === '') break
        ssoUrl = next
        if (/\/cas\/login/i.test(next) && index > 2) break
      }
      attempts.push({ step: 'sso', cookie: cookie.includes(recipe.sessionCookie), url: ssoUrl })
      if (ssoOk !== true) return { ok: false, error: '教务 SSO 没有拿到会话（CAS 登录成功但教务没放行）；请改用窗口登录。' }

      // 5. main page + same-origin frames: the current-week marker lives here
      const pages = []
      const main = await request(school.mainUrl, { cookie })
      attempts.push({ step: 'main', status: main.status, redirect: main.location !== '' })
      if (main.status >= 300 && main.status < 400 && /cas|login/i.test(main.location)) {
        return { ok: false, error: '进入教务主页时被重定向回登录页；请改用窗口登录。' }
      }
      pages.push({ via: 'document', url: school.mainUrl, title: '教务主页', html: main.text })
      const frameSources = []
      for (const match of String(main.text).matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)) {
        const src = absolute(match[1], school.mainUrl)
        if (src !== '' && sameOrigin(src, school.mainUrl) && !frameSources.includes(src)) frameSources.push(src)
        if (frameSources.length >= MAX_FRAMES) break
      }
      for (const frameUrl of frameSources) {
        try {
          const frame = await request(frameUrl, { cookie })
          if (frame.text.length > 100) pages.push({ via: 'frame', url: frameUrl, title: '教务主框架', html: frame.text })
        } catch {
          /* a frame that fails is optional: the week marker may be on another one */
        }
      }

      // 6. the school's own timetable request, term candidates first
      const terms = []
      if (isTermId(termId)) terms.push(String(termId).trim())
      for (const candidate of termIdCandidates(now())) {
        if (!terms.includes(candidate)) terms.push(candidate)
        if (terms.length >= MAX_TERMS) break
      }
      const requests = timetableRequests(school, school.mainUrl, terms)
      let used = null
      for (const entry of requests) {
        try {
          const response = await request(entry.url, {
            method: entry.method === 'GET' ? 'GET' : 'POST',
            form: entry.method === 'GET' ? null : entry.form,
            cookie,
          })
          cookie = mergeCookies(cookie, response.setCookies)
          const usedHere = looksLikeTimetable(response.text)
          attempts.push({ step: 'timetable', term: entry.term ?? '', status: response.status, length: response.text.length, used: usedHere })
          if (usedHere) {
            used = { ...entry, html: response.text }
            break
          }
        } catch (error) {
          attempts.push({ step: 'timetable', term: entry.term ?? '', error: String(error?.message ?? error) })
        }
      }
      if (used === null) return { ok: false, error: '登录成功，但没有读到课表：教务返回的不是课表页。请改用窗口读取（窗口里能确认页面）。', attempts }
      pages.push({
        via: 'direct',
        url: used.url,
        title: used.term ? '课表 ' + used.term : '课表',
        term: used.term ?? '',
        html: used.html,
      })
      note(`direct login ok (${school.id}, ${pages.length} pages)`)
      return {
        ok: true,
        pages,
        termUsed: used.term ?? '',
        studentId: String(studentId).slice(0, 40),
        attempts,
      }
    } catch (error) {
      warn('direct login failed: ' + (error?.message ?? error))
      return { ok: false, error: '直连登录失败：' + (error?.message ?? error) + '。可以改用窗口登录。' , attempts }
    }
  }

  return { login }
}
