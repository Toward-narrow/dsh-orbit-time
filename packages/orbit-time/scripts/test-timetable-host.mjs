#!/usr/bin/env node
/**
 * 课表导入 —— 宿主半的端到端测试。
 *
 * 上半部分（`test-timetable.mjs`）验证解析器；这一份验证「课程如何变成宿主状态」：
 * 路由表、parse → commit 物化、重复 commit 不重复、删一节课写 skips 且重排不复活、
 * Excel 导入不冲掉课程行、课程增改删、快照里的摘要与设置、runtime.json 持久化、
 * 以及同一进程里 dispose 后用同一个 DSH_HOME 重新 apply 时状态能恢复。
 *
 * 做法照 `test-netddl-host.mjs`：用 mock ctx 以 Cordis 加载器的姿势 boot `lib/index.js`，
 * 再起一个真实的 node:http 服务器，把 route 表里的 handler 挂上去，全程走真实 HTTP。
 *
 * 三个前置说明：
 *   - `DSH_HOME` 指向 `mkdtempSync` 出来的临时目录，不碰真实 profile；
 *   - 课表 HTML fixture 内联在本文件里（`QIANGZHI_HTML`），不依赖外部 fixture 文件，
 *     这样这份测试单独拷走也能跑；
 *   - `/import` 的 Excel 解析走 `orbitTimeSpawn` 脚本化（同 test-host.mjs 的做法）：
 *     沙箱里不能给子进程接管道，而这里要断言的是「导入重建 events 之后课程行还在」，
 *     不是 openpyxl 本身。route 表、合并逻辑、`课程表` 这个来源桶都是真的。
 *
 * Run: node scripts/test-timetable-host.mjs
 */
import { createServer } from 'node:http'
import { constants as cryptoConstants, generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..') // packages/orbit-time
const repoRoot = resolve(root, '..', '..') // 仓库根
const sampleWorkbook = join(repoRoot, 'samples', 'sample-schedule.xlsx')

// ------------------------------------------------------------------ test harness

let passed = 0
const failures = []

async function check(label, fn) {
  try {
    const detail = await fn()
    passed += 1
    console.log(`  ok   ${label}${detail === undefined ? '' : ' — ' + detail}`)
    return detail
  } catch (error) {
    // Node 把连接级失败包成一句 "fetch failed"，真正原因在 cause 里。
    const cause = error?.cause
    const extra = cause === undefined ? '' : ` (cause: ${cause?.code ?? ''} ${cause?.message ?? String(cause)})`
    failures.push(`${label}: ${error.message}${extra}`)
    console.log(`  FAIL ${label}: ${error.message}${extra}`)
    return undefined
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function localDayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// 临时 DSH_HOME：插件状态（runtime.json / config.json）都落在它下面，
// 跑完删掉，所以这份测试既不读也不写用户真实课表。
const scratch = mkdtempSync(join(tmpdir(), 'orbit-timetable-host-'))
process.env.DSH_HOME = scratch

// ------------------------------------------------------------------ mock CAS + 教务
//
// 一个最小但形状真实的「CAS + 教务 SSO + 课表接口」：
//   /cas/login        带 execution 和 CAS cookie 的登录页
//   /cas/jwt/publicKey RSA 公钥（真实 2048 位，测试里能解回来）
//   POST /cas/login   校验 `__RSA__` 密码，成功后返回 successRedirectUrl
//   /sso/login.jsp    302 到教务主页 + JSESSIONID
//   主页/iframe        带「教学第 N 周」
//   /jsxsd/xskb/...   课表 HTML
// 这样「记住账号 + 直连 + 一键更新」整条链路可以在没有浏览器、没有真实密码的情况下测。

const casKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
})

const MOCK_TIMETABLE_HTML = `<html><body><table id="timetable">
<tr><th></th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th></tr>
<tr><th>第一二节</th>
<td><div class="kbcontent1">课程甲<br/>1-16(周)<br/>A101</div>
<div class="kbcontent"><font>课程甲</font><br/><font title="教师">教师甲</font><br/><font title="周次(节次)">1-16(周)[01-02节]</font><br/><font title="教室">A101</font></div>
<div class="kbcontent"></div></td>
<td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
</table></body></html>`

const mockSchoolServer = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers })
    res.end(body)
  }
  if (url.pathname === '/cas/login' && req.method === 'GET') {
    send(200, '<html><form><input type="hidden" name="execution" value="e1s1" /></form></html>', {
      'set-cookie': 'CASSESSION=abc123; Path=/',
    })
    return
  }
  if (url.pathname === '/cas/jwt/publicKey' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(casKeys.publicKey)
    return
  }
  if (url.pathname === '/cas/login' && req.method === 'POST') {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      const form = new URLSearchParams(body)
      const username = form.get('username') ?? ''
      const password = form.get('password') ?? ''
      const encrypted = password.startsWith('__RSA__') ? password.slice('__RSA__'.length) : ''
      let plain = ''
      try {
        plain = privateDecrypt({ key: casKeys.privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, Buffer.from(encrypted, 'base64')).toString('utf8')
      } catch {
        plain = ''
      }
      if (username === 'u2026' && plain === 'secret' && form.get('execution') === 'e1s1') {
        send(200, '<html><body><a href="successRedirectUrl">ok</a></body></html>')
      } else {
        send(200, '<html><body>用户名或密码错误</body></html>')
      }
    })
    return
  }
  if (url.pathname === '/sso/login.jsp') {
    send(302, '', { location: '/jsxsd/framework/xsMainV.htmlx', 'set-cookie': 'JSESSIONID=js-xyz; Path=/' })
    return
  }
  if (url.pathname === '/jsxsd/framework/xsMainV.htmlx') {
    send(200, '<html><body>教务主页<iframe src="/main-frame"></iframe></body></html>')
    return
  }
  if (url.pathname === '/main-frame') {
    send(200, '<html><body>教学第1周 2026年12月</body></html>')
    return
  }
  if (url.pathname === '/jsxsd/xskb/xskb_list.do') {
    send(200, MOCK_TIMETABLE_HTML, { 'set-cookie': 'JSESSIONID=js-xyz; Path=/' })
    return
  }
  send(404, 'not found')
})
await new Promise((done) => mockSchoolServer.listen(0, '127.0.0.1', done))
const mockSchoolBase = `http://127.0.0.1:${mockSchoolServer.address().port}`

// ------------------------------------------------------------------ mock ctx

const routes = new Map()
const logs = []
const handles = []
const disposers = []

/**
 * 脚本化的 Excel 解析子进程。
 *
 * `runPython()` 只要 stdout/stderr 流、error/close 监听和 kill()，模拟出这些就够把
 * `/import` 的完整路径走完。这里只「解析」仓库里的 sample-schedule.xlsx，返回一行
 * 未来日期 —— 目的是让导入真的重建一次 `runtime.events`，再看课程行有没有被冲掉。
 */
function scriptedPython() {
  return function spawn(command, args) {
    const script = String(args[0] ?? '')
    const workbookPath = String(args[1] ?? '')
    const handlers = {}
    const child = {
      pid: 424242,
      killed: false,
      stdout: { on: (event, fn) => { if (event === 'data') handlers.stdout = fn } },
      stderr: { on: (event, fn) => { if (event === 'data') handlers.stderr = fn } },
      on: (event, fn) => {
        handlers[event] = fn
        return child
      },
      kill() {
        this.killed = true
      },
    }
    setTimeout(() => {
      if (!script.endsWith('parse-xlsx.py') || !workbookPath.endsWith('sample-schedule.xlsx')) {
        handlers.stderr?.(`脚本化解析不认识 ${workbookPath}\n`)
        handlers.close?.(1)
        return
      }
      // 一行「张三 · 值班」：person 与 profile 同名，日期取未来几天，保证落进导入窗口。
      const day = localDayKey(new Date(Date.now() + 3 * 86_400_000))
      const rows = [{
        _row: 2,
        date: day,
        start: '07:00',
        end: '07:30',
        title: '值班',
        person: '张三',
        teacher: '',
        notes: '',
        location: '',
        course: '',
        classroom: '',
        weekday: '周一',
        extras: {},
        _warnings: [],
      }]
      handlers.stdout?.(JSON.stringify({
        ok: true,
        file: workbookPath,
        sheet: 'Sheet1',
        sheets: ['Sheet1'],
        layout: 'records',
        headerRow: 1,
        mapping: { date: '日期', start: '开始时间', end: '结束时间', title: '事项', person: '姓名' },
        unmapped: [],
        headers: [],
        rowCount: rows.length,
        rows,
        preview: rows,
        warnings: [],
      }))
      handlers.close?.(0)
    }, 0)
    return child
  }
}

const services = {
  orbitTimeSpawn: scriptedPython(),
  agentDefaultModel: {
    currentSelection: () => ({ provider: 'mock', model: 'mock' }),
  },
}

const ctx = {
  get: (name) => services[name],
  logger: {
    info: (...args) => logs.push(['info', args.join(' ')]),
    warn: (...args) => logs.push(['warn', args.join(' ')]),
    error: (...args) => logs.push(['error', args.join(' ')]),
  },
  webServer: {
    port: 0,
    register(route) {
      if (route.kind !== 'exact') throw new Error(`unexpected route kind ${route.kind}`)
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  },
  interval(callback, delay) {
    const handle = setInterval(callback, delay)
    // 真实 interval 会吊住进程：测试打完结论却挂住，读起来像卡死而不是通过。
    handles.push(handle)
    return () => {
      clearInterval(handle)
      const at = handles.indexOf(handle)
      if (at !== -1) handles.splice(at, 1)
    }
  },
  timeout(callback, delay) {
    const handle = setTimeout(callback, delay)
    handles.push(handle)
    return () => {
      clearTimeout(handle)
      const at = handles.indexOf(handle)
      if (at !== -1) handles.splice(at, 1)
    }
  },
  /** 宿主注册的清理函数：重启测试要显式调用它们，模拟 Cordis 卸载插件。 */
  effect(factory) {
    const dispose = factory()
    disposers.push(dispose)
    return () => {}
  },
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const handler = routes.get(url.pathname)
  if (handler === undefined) {
    // 路由表就是 plugin 注册的那些；找不到就是 404，这正是下面「路由已注册」的对照面。
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'no route ' + url.pathname }))
    return
  }
  void handler(req, res)
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}/api/orbit-time`

const hostModule = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)

/**
 * 加载器配置。`assistant.useModel: false` 是有意的：没有 llm 服务时模型降级路径
 * 会多给一条 warning，关掉以后「垃圾文本 → ok:false + warning」断言的是确定性层，
 * 不受模型组合影响。`workbook.watch: false` 保证没有文件监视定时器。
 */
const HOST_CONFIG = {
  profile: { name: '张三' },
  workbook: { path: '', watch: false, sources: [] },
  reminders: { enabled: false },
  ui: { showFloatingWidget: false },
  assistant: { useModel: false },
  // A custom school lives in config only; it must reach the panel's defaults
  // without a code change, alongside the built-in 示例大学 preset.
  timetable: {
    schools: [
      {
        id: 'demo',
        name: '示例大学',
        hosts: ['jw.demo.edu.cn'],
        mainUrl: 'https://jw.demo.edu.cn/main',
        timetable: { url: '/kb/list.do', method: 'POST', form: { term: '{term}' } },
      },
      {
        id: 'mock',
        name: '模拟大学',
        hosts: ['127.0.0.1'],
        mainUrl: `${mockSchoolBase}/jsxsd/framework/xsMainV.htmlx`,
        timetable: { url: '/jsxsd/xskb/xskb_list.do', method: 'POST', form: { xnxq01id: '{term}' } },
        login: {
          strategy: 'cas-rsa',
          casBase: `${mockSchoolBase}/cas`,
          loginPath: '/login',
          publicKeyPath: '/jwt/publicKey',
          ssoPath: `${mockSchoolBase}/sso/login.jsp`,
          successRedirectMarker: 'successRedirectUrl',
          sessionCookie: 'JSESSIONID',
          extraForm: { rememberMe: 'true', currentMenu: '1', failN: '0' },
        },
      },
    ],
  },
}

hostModule.apply(ctx, HOST_CONFIG)

async function call(path, options) {
  const response = await fetch(base + path, options)
  const text = await response.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`${path} 返回的不是 JSON：${text.slice(0, 160)}`)
  }
  return { status: response.status, payload }
}

const get = (path) => call(path)
const post = (path, body) => call(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body ?? {}),
})

/** 课表物化出来的日程行：来源标记是第五个「自己生成的」桶。 */
async function courseRows() {
  const { payload } = await get('/events')
  return (payload.events ?? []).filter((event) => event.source?.sheet === '课程表')
}

// ------------------------------------------------------------------ fixture

/**
 * 真实强智 / 青果式课表页的骨架（`jsxsd/xskb/xskb_list.do` 那一类）。
 *
 * 覆盖解析器最依赖的几个结构：
 *   - `<table id="timetable">` + 表头「星期一…星期日」，列 → 星期、行 → 节次；
 *   - `div.kbcontent` 里 `<font title="教师">` / `<font title="周次(节次)">` 藏字段；
 *   - `1-16(周)[01-02节]` 这种周次 + 节次一体的写法；
 *   - 单周（示例课程九 `1-16周(单)`）与双周（示例课程七 `2-16(双周)`）；
 *   - 一格两门课（两个 `div.kbcontent1`）；
 *   - 没有 font title、只有纯文本行的格子（示例课程四）。
 *
 * 内联而不是读 fixture 文件：这份宿主测试要能单独拷走运行。
 */
const QIANGZHI_HTML = `<!DOCTYPE html>
<html>
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8" /><title>2026-2027学年第一学期课表</title></head>
<body>
<div class="tit">2026-2027学年第一学期课表</div>
<div class="sub">学生：张三 &nbsp;&nbsp; 学号：2026010101 &nbsp;&nbsp; 当前第 12 周 &nbsp;&nbsp; 共 16 周</div>
<table id="timetable" class="table table-bordered">
  <tr>
    <th class="kbrow">节次/时间</th>
    <th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th>
  </tr>
  <tr>
    <td class="kbrow">第1-2节<br />08:00-09:40</td>
    <td><div class="kbcontent">示例课程二<br /><font title="教师">张三</font><br /><font title="周次(节次)">1-16(周)[01-02节]</font><br /><font title="教室">A201</font></div></td>
    <td>&nbsp;</td>
    <td><div class="kbcontent"><div class="kbcontent1">示例课程九<br /><font title="教师">赵六</font><br /><font title="周次(节次)">1-16周(单)</font><br /><font title="教室">A3-101</font></div><div class="kbcontent1">示例课程七<br /><font title="教师">钱七</font><br /><font title="周次(节次)">2-16(双周)[01-02节]</font><br /><font title="教室">A3-102</font></div></div></td>
    <td>&nbsp;</td>
    <td><div class="kbcontent">程序设计基础<br /><font title="教师">刘老师</font><br /><font title="周次(节次)">1-8(周)[01-02节]</font><br /><font title="教室">图书馆机房</font></div></td>
    <td>&nbsp;</td><td>&nbsp;</td>
  </tr>
  <tr>
    <td class="kbrow">第3-4节<br />10:00-11:40</td>
    <td><div class="kbcontent">示例课程八<br /><font title="教师">李四</font><br /><font title="周次(节次)">3-5,7-14(周)[03-04节]</font><br /><font title="教室">示例区综合楼D-101</font></div></td>
    <td>&nbsp;</td><td>&nbsp;</td>
    <td>示例课程四<br />王五<br />1-8周<br />A209</td>
    <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
  </tr>
</table>
</body>
</html>`

// 学期锚点：2026-09-07 是周一。18 周；今天的日期由 buildTimetableSessions 按未来过滤。
const TERM = { name: '2026-2027 学年第一学期', weekOneMonday: '2026-09-07', totalWeeks: 18 }

// 跨 check 传递的状态。
let plan = null
let commitBody = null
let skippedRow = null
let skipKey = ''
let sportId = ''

console.log('orbit-time timetable host test')
console.log(`  server: ${base}`)
console.log(`  DSH_HOME: ${scratch}`)
console.log('')

// ------------------------------------------------------------------ checks

await check('路由表里挂上了 /timetable* 的十条路由', async () => {
  const wanted = [
    '/timetable',
    '/timetable/parse',
    '/timetable/document',
    '/timetable/commit',
    '/timetable/course',
    '/timetable/clear',
    '/timetable/browser/open',
    '/timetable/browser/status',
    '/timetable/browser/capture',
    '/timetable/browser/close',
  ]
  for (const path of wanted) {
    if (!routes.has('/api/orbit-time' + path)) throw new Error(`缺少路由 ${path}`)
  }
  return `${wanted.length} 条`
})

await check('没注册的路径落回 404，证明上面查的是 server 的真实 route 表', async () => {
  const { status, payload } = await get('/timetable-not-a-route')
  assert(status === 404, `HTTP ${status}`)
  assert(payload.ok === false && String(payload.error).includes('no route'), JSON.stringify(payload))
  return '404 no route'
})

await check('空状态：timetable 为 null、summary 说没有课表、默认教务地址还在', async () => {
  // 面板靠这三个字段决定显示「导入向导」还是「周课表」；timetable 为 null 而不是
  // 空课表，是因为「没导入」和「导入了但一门课都没有」对用户是两件事。
  const { status, payload } = await get('/timetable')
  assert(status === 200, `HTTP ${status}`)
  assert(payload.timetable === null, `timetable=${JSON.stringify(payload.timetable)}`)
  assert(payload.summary.hasTimetable === false, 'summary 说已经有课表了')
  assert(payload.summary.courseCount === 0, `courseCount=${payload.summary.courseCount}`)
  assert(typeof payload.defaults.browserUrl === 'string' && payload.defaults.browserUrl !== '', '默认教务地址是空的')
  // The address box offers the adapters it knows: built-in campus + the one the
  // profile's config declared. This is what makes "add a school" a configuration
  // change instead of a release.
  const schools = Array.isArray(payload.defaults.schools) ? payload.defaults.schools : []
  assert(schools.some((school) => school.id === 'demo'), `没有内置学校：${JSON.stringify(schools)}`)
  assert(schools.some((school) => school.id === 'demo' && school.custom === true), `自定义学校没出现：${JSON.stringify(schools)}`)
  return `browserUrl=${payload.defaults.browserUrl} · ${schools.length} 个学校适配器`
})

await check('POST /timetable/parse 解析真实强智式 HTML：课程字段正确', async () => {
  const { status, payload } = await post('/timetable/parse', {
    html: QIANGZHI_HTML,
    kind: 'html',
    label: '粘贴的网页源码',
  })
  assert(status === 200, `HTTP ${status}: ${payload?.error ?? ''}`)
  assert(payload.ok === true, `ok=${payload.ok} warnings=${JSON.stringify(payload.plan?.warnings)}`)
  plan = payload.plan
  assert(Array.isArray(plan.courses) && plan.courses.length >= 3, `只读到 ${plan.courses?.length} 门课`)
  assert(plan.evidence?.tableId === 'timetable', `evidence.tableId=${plan.evidence?.tableId}`)

  const byName = (name) => plan.courses.find((course) => course.name === name)
  const math = byName('示例课程二')
  assert(math !== undefined, '没读到「示例课程二」')
  assert(math.weekday === 1, `示例课程二 weekday=${math.weekday}`)
  assert(JSON.stringify(math.sections) === '[1,2]', `示例课程二 sections=${JSON.stringify(math.sections)}`)
  assert(math.weeks.length === 16 && math.weeks[0] === 1 && math.weeks.at(-1) === 16, `示例课程二 weeks=${JSON.stringify(math.weeks)}`)
  assert(math.teacher === '张三', `示例课程二 teacher=${math.teacher}`)
  assert(math.location === 'A201', `示例课程二 location=${math.location}`)

  const odd = byName('示例课程九')
  assert(odd !== undefined, '没读到「示例课程九」')
  assert(odd.parity === 'odd' && odd.weeks.every((week) => week % 2 === 1), `示例课程九 parity=${odd.parity} weeks=${JSON.stringify(odd.weeks)}`)
  const even = byName('示例课程七')
  assert(even !== undefined, '没读到「示例课程七」')
  assert(even.parity === 'even' && even.weeks.every((week) => week % 2 === 0), `示例课程七 parity=${even.parity} weeks=${JSON.stringify(even.weeks)}`)
  assert(odd.weekday === even.weekday && odd.sections.join(',') === even.sections.join(','), '一格两门课没有落在同一格')

  const english = byName('示例课程八')
  assert(english !== undefined, '没读到「示例课程八」')
  assert(JSON.stringify(english.weeks) === '[3,4,5,7,8,9,10,11,12,13,14]', `示例课程八 weeks=${JSON.stringify(english.weeks)}`)
  assert(JSON.stringify(english.sections) === '[3,4]', `示例课程八 sections=${JSON.stringify(english.sections)}`)

  return `${plan.courses.length} 门 / ${plan.stats?.sessionCount} 节 / ${plan.stats?.weekdayCount} 天`
})

await check('parse 空 HTML：ok:false 且有 warnings，不是 500', async () => {
  // 「页面是空的」和「你这学期没课」必须分开：前者要提示重贴，后者会真的清课表。
  const { status, payload } = await post('/timetable/parse', { html: '' })
  assert(status === 200, `HTTP ${status}`)
  assert(payload.ok === false, `ok=${payload.ok}`)
  assert(Array.isArray(payload.plan?.warnings) && payload.plan.warnings.length > 0, '空 HTML 没给 warning')
  return payload.plan.warnings[0]
})

await check('parse 垃圾文本：ok:false 且有 warnings，不是 500', async () => {
  const { status, payload } = await post('/timetable/parse', { text: '今天天气不错，晚饭吃面。' })
  assert(status === 200, `HTTP ${status}`)
  assert(payload.ok === false, `ok=${payload.ok}`)
  assert(Array.isArray(payload.plan?.warnings) && payload.plan.warnings.length > 0, '垃圾文本没给 warning')
  return payload.plan.warnings[0].slice(0, 40)
})

await check('POST /timetable/commit 入库并物化出课程行', async () => {
  // commit 是唯一写入口：parser 只是建议，用户确认后才变成学期锚点 + 课程 + 日程行。
  commitBody = {
    courses: plan.courses,
    term: TERM,
    periods: plan.periods,
    source: 'html',
    sourceLabel: '粘贴的网页源码',
    sourceUrl: 'https://jw.example.edu.cn/jsxsd/xskb/xskb_list.do',
    warnings: [],
  }
  const { status, payload } = await post('/timetable/commit', commitBody)
  assert(status === 200, `HTTP ${status}: ${payload?.error ?? ''}`)
  assert(payload.ok === true, `ok=${payload.ok}`)
  assert(payload.timetable !== null, 'commit 后 timetable 还是 null')
  assert(payload.timetable.courses.length === plan.courses.length, `入库 ${payload.timetable.courses.length} 门，解析出 ${plan.courses.length} 门`)
  assert(payload.timetable.term.weekOneMonday === TERM.weekOneMonday, `term.weekOneMonday=${payload.timetable.term.weekOneMonday}`)
  assert(payload.added > 0, `added=${payload.added}`)
  const rows = await courseRows()
  assert(rows.length === payload.added, `events 里课程行 ${rows.length} 条，但 added=${payload.added}`)
  return `${payload.timetable.courses.length} 门 · 排了 ${payload.added} 节`
})

await check('GET /snapshot 的某一天能看到课：source.sheet、extras.courseId、摘要与设置', async () => {
  // 课程必须是「普通日程」：时间轴、月历、提醒读的是同一条行，所以快照里要能按
  // 课名查到它，来源标记是「课程表」，并且 extras.courseId 指回课程表本身。
  const rows = await courseRows()
  assert(rows.length > 0, '没有课程行可以查')
  const first = rows[0]
  const courseDay = first.date
  // 这份学期锚点下，第一条就是 2026-12-14 周一那一节示例课程二（今天 2026-12-11 周五）。
  assert(new Date(`${courseDay}T00:00:00`).getDay() === 1, `第一条课不在周一：${courseDay}`)
  const { payload } = await get(`/snapshot?day=${courseDay}`)
  const classEvent = (payload.day?.events ?? []).find((event) => event.source?.sheet === '课程表')
  assert(classEvent !== undefined, `${courseDay} 的快照里找不到课程行`)
  assert(classEvent.title === first.title, `快照里课名 ${classEvent.title}，期望 ${first.title}`)
  assert(typeof classEvent.extras?.courseId === 'string' && classEvent.extras.courseId !== '', 'extras.courseId 缺失')
  assert(payload.timetable.hasTimetable === true, 'snapshot.timetable.hasTimetable 不是 true')
  assert(payload.timetable.courseCount === plan.courses.length, `courseCount=${payload.timetable.courseCount}`)
  assert(payload.timetable.thisWeekCount >= 1 && payload.timetable.thisWeekCount <= plan.courses.length, `thisWeekCount=${payload.timetable.thisWeekCount}`)
  // 学期锚点写进 settings，导入确认卡下次打开时才是预填好的。
  assert(payload.settings.timetable.weekOneMonday === TERM.weekOneMonday, `settings.timetable.weekOneMonday=${payload.settings.timetable.weekOneMonday}`)
  return `${courseDay} · ${classEvent.title} · 本周 ${payload.timetable.thisWeekCount} 节`
})

await check('重复 commit 同一份课表：课程行不翻倍', async () => {
  // 用户重新导入一份没变的课表是常事；如果每次 commit 都追加行，时间轴上会出现
  // 两倍的课。ids 稳定 + 全量重建是契约，这里直接数行。
  const before = (await courseRows()).length
  const { status, payload } = await post('/timetable/commit', commitBody)
  assert(status === 200, `HTTP ${status}: ${payload?.error ?? ''}`)
  assert(payload.timetable.courses.length === plan.courses.length, `课程数变成 ${payload.timetable.courses.length}`)
  assert(payload.added === before, `重排后 added=${payload.added}，之前 ${before} 条`)
  const after = (await courseRows()).length
  assert(after === before, `课程行从 ${before} 变成 ${after}`)
  return `${before} 条不变`
})

await check('删掉一节课：写进 skips，重排不复活', async () => {
  // 「删除」对重复日程和课程都必须是「跳过这一次」，否则重启 / 重导就把用户刚删的
  // 那一节变回来 —— 那就是「删除没用」。
  const rows = await courseRows()
  assert(rows.length > 1, `课程行只有 ${rows.length} 条，删不出结果`)
  skippedRow = rows.find((row) => row.title === '示例课程二') ?? rows[0]
  skipKey = `${skippedRow.courseId}|${skippedRow.date}`

  const removed = await post('/events', { action: 'remove', id: skippedRow.id })
  assert(removed.status === 200, `HTTP ${removed.status}`)
  const afterRemove = await courseRows()
  assert(afterRemove.length === rows.length - 1, `删完还有 ${afterRemove.length} 条，期望 ${rows.length - 1}`)
  assert(!afterRemove.some((row) => row.id === skippedRow.id), '删掉的行还在')

  const table = await get('/timetable')
  assert(Array.isArray(table.payload.timetable.skips), 'timetable.skips 不是数组')
  assert(table.payload.timetable.skips.includes(skipKey), `skips=${JSON.stringify(table.payload.timetable.skips)}`)

  const recommitted = await post('/timetable/commit', commitBody)
  assert(recommitted.payload.added === rows.length - 1, `重排后 added=${recommitted.payload.added}，期望 ${rows.length - 1}`)
  assert(!(await courseRows()).some((row) => row.id === skippedRow.id), '被删的课又回来了')
  return `skips 记住 ${skipKey}`
})

await check('runtime.json 落盘：term、courses、skips 都在', async () => {
  // 重启恢复靠的是这份文件，不是内存里的对象；persistSoon 有 800ms 防抖，所以轮询。
  const statePath = join(scratch, 'storages', 'orbit-time', 'runtime.json')
  let stored = null
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      if (parsed.timetable !== null && Array.isArray(parsed.timetable?.courses) && parsed.timetable.courses.length === plan.courses.length) {
        stored = parsed
        break
      }
    } catch {
      /* 可能正在写 */
    }
    await sleep(100)
  }
  assert(stored !== null, 'runtime.json 里没等到 timetable')
  assert(stored.timetable.term.weekOneMonday === TERM.weekOneMonday, `term.weekOneMonday=${stored.timetable.term.weekOneMonday}`)
  assert(stored.timetable.courses.length === plan.courses.length, `courses=${stored.timetable.courses.length}`)
  assert(Array.isArray(stored.timetable.skips) && stored.timetable.skips.includes(skipKey), `skips=${JSON.stringify(stored.timetable.skips)}`)
  const manualCourseRows = (stored.manualEvents ?? []).filter((row) => row.source?.sheet === '课程表')
  assert(manualCourseRows.length > 0, 'manualEvents 里没有课程行（Excel 导入会把它冲掉）')
  return `courses=${stored.timetable.courses.length} · manualEvents 里 ${manualCourseRows.length} 节课`
})

await check('Excel 导入重建日程后，课程行仍在', async () => {
  // 导入会重建 runtime.events；课程行必须待在 isSelfMadeSheet 认得的那一桶里，
  // 否则下一次 /import 就把整学期课冲掉。
  //
  // 为什么脚本化：沙箱不能给子进程接管道，而这条断言验的是「导入的合并逻辑」，
  // 不是 openpyxl；/import 的 route、事件重建、manualEvents 合并都是真实代码。
  // 真实文件存在性仍然检查，路径也是仓库根的真实 sample-schedule.xlsx。
  assert(existsSync(sampleWorkbook), `缺少样例文件 ${sampleWorkbook}`)
  const before = (await courseRows()).length
  const imported = await post('/import', { path: sampleWorkbook, includePast: true })
  assert(imported.status === 200, `HTTP ${imported.status}`)
  assert(imported.payload.ok === true, `import 失败：${imported.payload.error ?? ''}`)
  assert(Number(imported.payload.excel?.rowCount) >= 1, `rowCount=${imported.payload.excel?.rowCount}`)
  const titles = (await get('/events')).payload.events.map((event) => event.title)
  assert(titles.includes('值班'), '脚本化 Excel 行没进日程，这条测试没验到合并路径')
  const after = (await courseRows()).length
  assert(after === before, `导入后课程行从 ${before} 变成 ${after}`)
  // 把 /import 顺手写进 config.json 的 Excel 路径清掉：否则下面的重启会触发一次
  // 真实的启动导入，干扰「重启后课程行还在」这条断言。只清配置，不动课表。
  const restored = await post('/settings', { settings: { workbook: { path: '', sources: [] } } })
  assert(restored.status === 200, `恢复 workbook 设置失败：HTTP ${restored.status}`)
  return `导入 ${imported.payload.excel.rowCount} 行 · 课程行 ${after} 条不变`
})

await check('POST /timetable/course add：多一门「体育」，快照里能找到', async () => {
  // 手加一门课是「页面版式没认出来」时的兜底：它必须和导入的课长得一样、排得进课表。
  const added = await post('/timetable/course', {
    action: 'add',
    course: { name: '体育', weekdayText: '周五', sectionsText: '9-10', weeksText: '1-18', location: '操场' },
  })
  assert(added.status === 200, `HTTP ${added.status}: ${added.payload?.error ?? ''}`)
  assert(added.payload.ok === true, `ok=${added.payload.ok}`)
  const cover = added.payload.timetable?.courses?.length
  assert(cover === plan.courses.length + 1, `课程数 ${cover}，期望 ${plan.courses.length + 1}`)
  const sport = added.payload.timetable.courses.find((course) => course.name === '体育')
  assert(sport !== undefined, '「体育」没加进课表')
  assert(sport.weekday === 5, `体育 weekday=${sport.weekday}`)
  assert(JSON.stringify(sport.sections) === '[9,10]', `体育 sections=${JSON.stringify(sport.sections)}`)
  assert(sport.weeks.length === 18, `体育 weeks=${JSON.stringify(sport.weeks)}`)
  sportId = sport.id

  const sportRows = (await courseRows()).filter((row) => row.courseId === sportId)
  assert(sportRows.length > 0, '「体育」一门课都没排出日期')
  const day = sportRows[0].date
  const { payload } = await get(`/snapshot?day=${day}`)
  assert(
    (payload.day?.events ?? []).some((event) => event.title === '体育' && event.extras?.courseId === sportId),
    `${day} 的快照里找不到「体育」`,
  )
  return `${sportId} · ${sportRows.length} 节 · ${day}`
})

await check('POST /timetable/course update：改地点对课程和已排的行都生效', async () => {
  // 改一门课要重排它的行，否则周课表的块还写着旧教室。
  const updated = await post('/timetable/course', {
    action: 'update',
    id: sportId,
    course: { id: sportId, location: '体育馆' },
  })
  assert(updated.status === 200, `HTTP ${updated.status}: ${updated.payload?.error ?? ''}`)
  assert(updated.payload.timetable.courses.length === plan.courses.length + 1, '更新不该改变课程数')
  const sport = updated.payload.timetable.courses.find((course) => course.id === sportId)
  assert(sport !== undefined, '更新后找不到「体育」')
  assert(sport.location === '体育馆', `location=${sport.location}`)
  const rows = (await courseRows()).filter((row) => row.courseId === sportId)
  assert(rows.length > 0, '更新后「体育」的行全没了')
  assert(rows.every((row) => row.location === '体育馆'), `仍有行的 location=${rows.map((row) => row.location).join(',')}`)
  return `location=体育馆 · ${rows.length} 行同步`
})

await check('POST /timetable/course remove：删一门课，课程数和行都回来', async () => {
  const removed = await post('/timetable/course', { action: 'remove', id: sportId })
  assert(removed.status === 200, `HTTP ${removed.status}: ${removed.payload?.error ?? ''}`)
  const courses = removed.payload.timetable?.courses ?? []
  assert(courses.length === plan.courses.length, `课程数 ${courses.length}，期望 ${plan.courses.length}`)
  assert(!courses.some((course) => course.id === sportId), '「体育」还在课程表里')
  assert(!(await courseRows()).some((row) => row.courseId === sportId), '「体育」的日程行还在')
  return `剩 ${courses.length} 门`
})

await check('重启恢复：dispose 旧 host、清 route 表，用同一个 DSH_HOME 重新 apply', async () => {
  // Cordis 卸载插件时走的是 effect 的 dispose。这里模拟一次「DSH 重载插件」：
  // 状态只在磁盘上，新 host 必须从 runtime.json 把课表和它的行读回来。
  const expectedRows = (await courseRows()).length
  for (const dispose of disposers.splice(0, disposers.length)) {
    try {
      dispose()
    } catch {
      /* 单个清理失败不影响重启模拟 */
    }
  }
  for (const handle of handles.splice(0, handles.length)) {
    clearInterval(handle)
    clearTimeout(handle)
  }
  routes.clear()

  hostModule.apply(ctx, HOST_CONFIG)

  const table = await get('/timetable')
  assert(table.status === 200, `重启后 HTTP ${table.status}`)
  assert(table.payload.timetable !== null, '重启后 timetable 丢了')
  assert(table.payload.timetable.courses.length === plan.courses.length, `重启后 ${table.payload.timetable.courses.length} 门课`)
  // 学期锚点来自 config.json（rememberTimetableSettings 写的），不是内存。
  assert(table.payload.defaults.weekOneMonday === TERM.weekOneMonday, `重启后默认锚点=${table.payload.defaults.weekOneMonday}`)
  // 删除记录也要还在：不然重启就等于把用户删掉的课又请回来。
  assert(table.payload.timetable.skips.includes(skipKey), '重启后 skips 丢了')

  const rows = await courseRows()
  assert(rows.length === expectedRows, `重启后课程行 ${rows.length} 条，期望 ${expectedRows}`)
  assert(rows.every((row) => row.source?.sheet === '课程表'), '重启后课程行丢了来源标记')
  return `${table.payload.timetable.courses.length} 门 · ${rows.length} 节 · skips 还在`
})

await check('POST /timetable/clear：课表和课程行清空，手动加的日程不受影响', async () => {
  // 清课表只清自己的桶；用户自己加的日程如果跟着消失，就是「清课表把日程删了」。
  const today = localDayKey()
  const manualAdd = await post('/events', {
    action: 'add',
    event: { title: '自己加的体检', date: today, start: '15:00', person: '张三' },
  })
  assert(manualAdd.status === 200, `加手动日程失败：HTTP ${manualAdd.status}`)

  const cleared = await post('/timetable/clear', {})
  assert(cleared.status === 200, `HTTP ${cleared.status}: ${cleared.payload?.error ?? ''}`)
  assert(cleared.payload.timetable === null, `timetable=${JSON.stringify(cleared.payload.timetable)}`)
  assert(cleared.payload.summary.hasTimetable === false, 'summary 说课表还在')
  assert(cleared.payload.cleared === true, 'cleared 标记不对')
  const rows = await courseRows()
  assert(rows.length === 0, `还剩 ${rows.length} 条课程行`)
  const titles = (await get('/events')).payload.events.map((event) => event.title)
  assert(titles.includes('自己加的体检'), '清课表把手动加的日程也删了')
  return '课表 null · 0 节课 · 手动日程还在'
})

await check('坏 commit：缺 weekOneMonday → 非 2xx，错误文案可读', async () => {
  // 第一周周一是整学期日期的唯一来源，猜错会整学期错一周；宁可拒绝并让用户填。
  const { status, payload } = await post('/timetable/commit', {
    courses: plan.courses,
    term: { name: TERM.name, totalWeeks: TERM.totalWeeks },
  })
  assert(status >= 400, `HTTP ${status}（应当是错误）`)
  assert(payload.ok === false, `ok=${payload.ok}`)
  assert(typeof payload.error === 'string' && payload.error.trim() !== '', 'error 是空的，client 没东西可显示')
  assert(payload.error.includes('周一'), `error=${payload.error}`)
  return `HTTP ${status} · ${payload.error.slice(0, 30)}`
})

await check('坏 commit：weekOneMonday 不是周一 → 非 2xx', async () => {
  const { status, payload } = await post('/timetable/commit', {
    courses: plan.courses,
    term: { name: TERM.name, weekOneMonday: '2026-09-08', totalWeeks: TERM.totalWeeks },
  })
  assert(status >= 400, `HTTP ${status}（2026-09-08 是周二）`)
  assert(payload.ok === false, `ok=${payload.ok}`)
  assert(String(payload.error).includes('周一'), `error=${payload.error}`)
  return `HTTP ${status} · ${payload.error.slice(0, 30)}`
})

await check('坏 commit：courses 为空 → 非 2xx，不是静默清空课表', async () => {
  const { status, payload } = await post('/timetable/commit', {
    courses: [],
    term: { name: TERM.name, weekOneMonday: TERM.weekOneMonday, totalWeeks: TERM.totalWeeks },
  })
  assert(status >= 400, `HTTP ${status}（空课程应当拒绝）`)
  assert(payload.ok === false, `ok=${payload.ok}`)
  assert(String(payload.error).includes('课程'), `error=${payload.error}`)
  // 三次坏 commit 之后状态仍是「没有课表」：坏输入不能留下半份状态。
  const table = await get('/timetable')
  assert(table.payload.timetable === null, '坏 commit 之后 timetable 不是 null')
  return `HTTP ${status} · 状态没被改动`
})

// ------------------------------------------------------------------ reader
//
// The live 正方 V9 path: a timetable fragment that has no week marker, plus a
// shell/frame page that says "教学第15周". The reader has to take the week from
// the page that knows it and parse the fragment that has the courses — that is
// exactly what the browser capture hands over, and what the real campus page
// needed before it could place the term without asking a human.

await check('浏览器抓取的课表片段 + 主框架的「教学第N周」→ 自动算出第一周周一', async () => {
  const { createTimetableReader } = await import(pathToFileURL(join(root, 'lib', 'timetable', 'index.js')).href)
  const fragment = `<html><body><table id="timetable">
    <tr><th></th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th></tr>
    <tr><th>第一二节</th>
      <td><div class="kbcontent1">课程甲<br/>1-5(周)<br/>A101</div>
          <div class="kbcontent"><font>课程甲</font><br/><font title="教师">教师甲</font><br/><font title="周次(节次)">1-5(周)[01-02节]</font><br/><font title="教室">A101</font></div>
          <div class="kbcontent"></div></td>
      <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr></table></body></html>`
  const mainPage = '<html><body>教学第15周 2026年12月</body></html>'
  const reader = createTimetableReader({
    stateDir: scratch,
    ai: false,
    now: () => new Date('2026-12-11T21:00:00'),
  })
  const plan = await reader.analyzeCapture(
    {
      ok: true,
      loginWall: false,
      page: { url: 'https://jw.example.edu/jsxsd/xskb/xskb_list.do', title: '课表' },
      pages: [
        { via: 'post', url: 'https://jw.example.edu/jsxsd/xskb/xskb_list.do', title: '课表', html: fragment },
        { via: 'frame', url: 'https://jw.example.edu/jsxsd/framework/xsMainV_new.htmlx', title: '个人中心', html: mainPage },
      ],
      attempts: [],
      notes: [],
      // The capture reports which adapter matched and which term the page
      // offered; the plan has to carry both, or the confirmation card cannot say
      // what it is about to import.
      school: { id: 'demo', name: '示例大学', custom: false },
      semesters: ['2026-2027-2', '2026-2027-1'],
      selectedTerm: '2026-2027-1',
      termUsed: '2026-2027-1',
    },
    {},
  )
  assert(plan.ok === true, `plan.ok=${plan.ok} warnings=${JSON.stringify(plan.warnings)}`)
  assert(plan.courses.length === 1, `courses=${plan.courses.length}（简版/详版/空版只能算一门）`)
  assert(plan.term.weekOneMonday === '2026-08-31', `weekOneMonday=${plan.term.weekOneMonday}（第15周应从 2026-12-07 倒推）`)
  assert(plan.courses[0].teacher === '教师甲', `teacher=${plan.courses[0].teacher}`)
  assert(String(plan.source.label).includes('示例大学'), `source=${plan.source.label}`)
  assert(plan.term.name === '2026-2027-1', `term.name=${plan.term.name}（页面学期列表要兜底学期名）`)
  assert(Array.isArray(plan.evidence.semesters) && plan.evidence.semesters.length === 2, '学期列表没进 evidence')
  await reader.dispose()
  return `1 门 · ${plan.source.label} · ${plan.term.name} · 第 1 周周一 ${plan.term.weekOneMonday}`
})

// ------------------------------------------------------------------ remember account
//
// The optional path: DPAPI-encrypted credential → direct CAS login → same plan
// pipeline → one-click update → clear. Runs against the mock CAS above, so no
// browser and no real password are involved.

await check('记住账号：直连登录 → DPAPI 保存 → 一键更新 → 清除', async () => {
  const credentialPath = join(scratch, 'storages', 'orbit-time', 'timetable', 'credentials.json')
  if (existsSync(credentialPath)) throw new Error('测试开始时不该有 credentials.json')

  const login = await post('/timetable/account/login', {
    schoolId: 'mock',
    username: 'u2026',
    password: 'secret',
    remember: true,
  })
  assert(login.status === 200, `HTTP ${login.status}`)
  const plan = login.payload.plan
  assert(login.payload.ok === true, `login.ok=${login.payload.ok} error=${login.payload.error}`)
  assert(plan && plan.courses.length >= 1, `plan.courses=${plan && plan.courses.length}`)
  assert(typeof login.payload.note === 'string' && login.payload.note.includes('DPAPI'), `note=${login.payload.note}`)

  // The file must exist and must not contain the plaintext password.
  assert(existsSync(credentialPath), 'credentials.json 没写出来')
  const stored = readFileSync(credentialPath, 'utf8')
  assert(stored.includes('u2026'), '账号名没存')
  assert(stored.includes('dpapi'), '没有 dpapi 密文')
  assert(stored.includes('secret') !== true, '密码竟然以明文出现在状态目录里')

  // Confirm once so the term anchor is known, then the one-click path can place courses.
  const committed = await post('/timetable/commit', {
    courses: plan.courses,
    term: { name: plan.term.name, weekOneMonday: plan.term.weekOneMonday, totalWeeks: plan.term.totalWeeks },
    periods: plan.periods,
    source: 'web',
    sourceLabel: plan.source.label,
    sourceUrl: plan.source.url,
  })
  assert(committed.status === 200, `commit HTTP ${committed.status}`)
  assert(committed.payload.timetable.courses.length >= 1, '首轮入库没有课程')

  const quick = await post('/timetable/quick', {})
  assert(quick.status === 200, `quick HTTP ${quick.status} ${JSON.stringify(quick.payload).slice(0, 200)}`)
  assert(quick.payload.ok === true, `quick.ok=${quick.payload.ok}`)
  assert(String(quick.payload.note).includes('已用记住的账号更新'), `note=${quick.payload.note}`)
  assert(plan.term.name === '2026-2027-1' || /^\d{4}-\d{4}-[12]$/.test(plan.term.name), `term.name=${plan.term.name}`)

  const account = await get('/timetable/account')
  assert(account.payload.accounts.some((entry) => entry.schoolId === 'mock' && entry.username === 'u2026'), '账号列表里没有 mock')

  const cleared = await post('/timetable/account/clear', {})
  assert(cleared.payload.accounts.length === 0, `清除后还有 ${cleared.payload.accounts.length} 个账号`)
  if (existsSync(credentialPath)) {
    const remaining = JSON.parse(readFileSync(credentialPath, 'utf8'))
    assert(Object.keys(remaining.accounts ?? {}).length === 0, '清除后文件里仍有账号')
  }
  const noAccount = await post('/timetable/quick', {})
  assert(noAccount.status >= 400, `没有账号时 quick 仍是 HTTP ${noAccount.status}`)
  return `${plan.courses.length} 门 · DPAPI 密文 · 一键更新 · 清除`
})

// ------------------------------------------------------------------ teardown

for (const dispose of disposers.splice(0, disposers.length)) {
  try {
    dispose()
  } catch {
    /* ignore */
  }
}
for (const handle of handles.splice(0, handles.length)) {
  clearInterval(handle)
  clearTimeout(handle)
}
// 关监听 + 掐掉 keep-alive 连接：只 close() 时空闲连接会让进程多活几秒，看起来像挂住。
await new Promise((done) => {
  server.close(done)
  server.closeAllConnections?.()
})
await new Promise((done) => {
  mockSchoolServer.close(done)
  mockSchoolServer.closeAllConnections?.()
})
try {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
} catch {
  /* 被锁住的临时目录不算失败 */
}

console.log('')
if (failures.length > 0) {
  console.log(`timetable-host: ${failures.length} 项失败 / 共 ${passed + failures.length} 项`)
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
console.log(`timetable-host: ${passed} 项全部通过`)
