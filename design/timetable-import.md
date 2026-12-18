# 课表导入与课表视图

Orbit Time 以前的输入是「一张表 / 一份通知 / 一个截止时间页面」，输出的都是**一条一条的日程**。
课表是另一种东西：它的最小单位是「第 N 周、星期 X、第 a–b 节」的重复课，而人看它的时候需要的
不是一条条时间轴，而是一张**周课表**。所以这件事分两半：

1. **导入**：从教务网站（例如示例大学的 `jw.example.edu.cn`，强智 / 正方 / 青果一类系统）、
   粘贴的网页源码、ICS 日历文件、截图或文档、一段结构化文字里，读出一门门课；
2. **呈现**：把课变成课表（周 × 节次的网格、周次翻页、本周高亮），同时每一节课仍然是一条
   普通日程 —— 提醒、番茄、完成、就地在时间轴上改，全都照旧。

**只有用户确认过的课程才会入库**，和 Excel / 文档 / 网页 DDL 的规矩一致。

---

## 1. 数据模型

### 1.1 课程（存进 `runtime.timetable`）

```js
{
  id: 'crs_ab12cd',        // 由课程字段算出的稳定 id，重导不变
  name: '示例课程二',
  teacher: '张三',
  location: 'A201',
  weekday: 1,              // 1 = 周一 … 7 = 周日
  sections: [1, 2],        // 第几节，升序
  weeks: [1, 2, ..., 16],  // 真实周次（已按单双周过滤）
  parity: 'all',           // all | odd | even，只用于显示与重算
  color: '#5b8def',        // 由课程名散列到调色板
  notes: '',               // 教学班 / 学时 / 原始周次文本里剩下的东西
}
```

### 1.2 课表（`runtime.timetable`）

```js
{
  version: 1,
  importedAt: '2026-12-11T10:00:00.000Z',
  source: 'web' | 'html' | 'paste' | 'ics' | 'document' | 'manual' | 'ai',
  sourceLabel: '从教务处网页读取',
  sourceUrl: 'https://jw.example.edu.cn/jsxsd/xskb/xskb_list.do',
  term: {
    name: '2026-2027 学年第一学期',
    weekOneMonday: '2026-09-07',   // 第 1 周的周一
    totalWeeks: 18,
  },
  periods: [
    { index: 1, label: '第1节', start: '08:10', end: '08:55' },
    // …
  ],
  courses: [ /* 1.1 */ ],
  skips: ['crs_ab12cd|2026-12-08'],  // 用户删掉的某一次课，重排时不复活
  warnings: [],
}
```

`runtime.timetable` 必须跟着 `runtime.json` 一起持久化，和 `spans` / `series` / `manualEvents`
并列；读取时按 `normaliseTimetable()` 过一遍，坏数据丢掉而不是让整个状态读不出来。

### 1.3 每一节课 = 一条普通日程

导入时按周展开成真实的日程行（和 `materialiseSeries` 同一个思路：能够单独完成、单独改、
单独跳过），而不是在周课表里现算：

```js
{
  id: 'cs_<hash>',                 // 稳定 id：course.id + date + start
  date: '2026-12-08',
  start: '08:10',
  end: '09:45',                    // 第 1–2 节的起止
  timeShape: 'span',
  title: '示例课程二',
  course: '示例课程二',
  classroom: 'A201',
  teacher: '张三',
  location: 'A201',
  notes: '',
  link: 'https://jw.example.edu.cn/...',
  courseId: 'crs_ab12cd',
  extras: {
    courseId: 'crs_ab12cd',
    courseColor: '#5b8def',
    courseWeekday: 1,
    courseSections: [1, 2],
    weekIndex: 12,
    weeksLabel: '1-16周',
  },
  source: { sheet: '课程表', path: '', row: null },
}
```

- `课程表` 是第五个「自己生成的」来源标记（前四个：手动添加 / AI 读资料 / 网络 DDL / 重复日程），
  必须加进 `isSelfMadeSheet()`，否则下一次 Excel 导入会把课全部冲掉；
- 展开范围：`term.totalWeeks` 内、所有 `course.weeks`；`skips` 里的日期不生成；
- 重新导入课表 = 删掉所有 `source.sheet === '课程表'` 的行，再按新课表重排；用户对某节课的
  `done` / 改时间 / 删除（记进 `skips`）仍然生效；
- 修改一门课的课表（增删一门、改周次）= 把整张课表再过一遍 `normaliseTimetable` 后重排课程行；
  行的 id 是确定性的，没变的课行等价，`done` / 改时间 / 跳过照旧生效。

---

## 2. 解析器（`src/host/timetable/parse.js`，纯函数）

不依赖 Node API，和 `netddl/parse.js` 一样可以单独测。导出：

```js
export function parseTimetableHtml(html, options)
export function parseTimetableText(text, options)
export function parseTimetableIcs(text, options)
export function parseTimetableJson(value, options)
export function normalisePlan(raw, options)      // 统一收口：排序、去重、校验
export function defaultPeriods()                  // 内置节次时间（内置口径为主）
export function courseIdOf(course)
export function guessWeekOneMonday(text, now)     // 'YYYY-MM-DD' | ''
export function parseWeeks(text)                  // { weeks: number[], parity: 'all'|'odd'|'even' }
export function parseSections(text)               // number[]
```

`options` 可用字段：`{ now?: Date, weekOneMonday?: string, totalWeeks?: number, periods?: [] }`。

### 2.1 统一的输出（plan）

```js
{
  ok: true,
  layout: 'grid' | 'list' | 'ics' | 'text' | 'ai',
  source: { kind: 'html', label: '粘贴的网页内容', url: '' },
  term: {
    name: '2026-2027 学年第一学期',
    weekOneMonday: '2026-09-07',
    weekOneMondaySource: 'options' | 'page' | 'ics' | 'ai' | 'none',
    totalWeeks: 18,
  },
  periods: [{ index: 1, label: '第1节', start: '08:10', end: '08:55' }],
  courses: [{ id, name, teacher, location, weekday, sections, weeks, parity, color, notes }],
  warnings: ['…'],
  skipped: [{ reason: '没有课程名', sample: '…' }],
  stats: { courseCount: 6, sessionCount: 48, weekdayCount: 5, tableCount: 1 },
  evidence: { layout: 'grid', tableId: 'timetable', tableCount: 1, htmlLength: 12000, usedAi: false },
}
```

### 2.2 HTML：三层识别，越靠前越可信

1. **网格表**（首选）：找出表头含「星期一…星期日 / 周一…周日」的表。列 → 星期，
   行 → 节次；`rowspan` / `colspan` 要展开成逻辑网格（空格子 = 这个时段没课）。
   格子里读：
   - `<font title="教师|老师">`、`<font title="教室|地点|场地">`、
     `<font title="周次(节次)|周次">` —— 强智 / 青果一类系统的课表格就是这个结构，
     这是最可靠的一条路；
   - 普通文本行：课程名 / 教师 / 教室 / `1-16(周)[01-02节]` / `1-5,7-14周` / `单周` / `双周`；
   - 一个格子里有多门课（`---------------------` 分隔，或多个 `.kbcontent` / `.kbcontent1..N`）；
  正方 V9 的**同一个格子会渲染三份**（`kbcontent1` 简版 / `kbcontent` 详版 / 空的 `kbcontent`），
  只能取详版一份，否则同一门课会变成两三条、且简版没有节次会让行序猜测覆盖真实节次；
  详版里用 `------` 分隔的同一门课（不同周次/教室/教师）按「教室相同则合并周次与教师、
  教室不同则各留一条」处理（真实教务页面也是这样，原始记录往往多于课程数）；
     要拆成多门课；
   - 一行里没有「节次」信息时：如果左侧一列有 `第1-2节` / `01-02` / `08:00-09:40` 就按它，
     否则按行序（11–12 行 = 每行一节；5–6 行 = 每行两节）推断。
2. **列表表**：表头含「课程/名称 + 星期 + 节次 + 周次」等列名的表，按列映射，一行一门课。
3. **兜底**：把整页文字交给模型（`layout: 'ai'`），要求严格 JSON。模型不可用时返回
   `ok: false` 并说清楚原因，而不是假装「你这学期没课」。

HTML 解析器要自己写（不引第三方依赖）：一个小型标签树 + 实体解码 + `<br>`/块级标签换行，
再在树上找 table、按 `rowspan/colspan` 铺网格。**不要**用正则直接切 `<td>`。

### 2.3 周次

认得这些写法（同一格可能混用）：

- `1-16周` / `第1-16周` / `1~16` / `1,2,3-5,8-10,14-17,20(周)`
- `3-5,7-14(周)` + `[01-02节]`
- `1-16周(单)` / `2-16(双)` / `单周` / `双周` / `1-16单周`

`parseWeeks` 返回展开后的真实周次 + `parity`。范围反了按从小到大读；单周 = 奇数周，
双周 = 偶数周。上限 60 周、每门课 1..20 节，多了截断并给 warning。

### 2.4 第一周周一是哪一天

按可信度：

1. 调用方给的 `options.weekOneMonday`；
2. 页面里能读出来：`当前周：第 12 周` / `第12周` 这类「当前周」标记 → 本周周一 − (12−1)×7；
   老式课表左列的 `01周 8/31-9/06` 也能直接反推；
3. ICS：第一节课所在周的周一；
4. 模型兜底读出来的页面里给了开学日期/当前周时，模型返回的周一标成 `ai`（在
   `lib/timetable/index.js` 里补；`parse.js` 本身只产出 `options` / `page` / `ics` / `none`）；
5. 都没有 → 空字符串，由导入确认卡让用户填（**不猜当前周一**：猜错会把整学期挪一周）。

`totalWeeks`：页面/ICS 能给出就用，否则取课程里最大周次（至少 16，最多 30）。

### 2.5 ICS

- 支持 `VEVENT`：`DTSTART/DTEND`、`SUMMARY`、`LOCATION`、`DESCRIPTION`、`RRULE`
  （`FREQ=WEEKLY`，`BYDAY`，`COUNT` / `UNTIL`）、`EXDATE`；
- 带时间的：星期取 `BYDAY` 或 DTSTART，节次按时间匹配 `periods`；
- 只有日期（`VALUE=DATE`）：没有节次，课程按「全天」入库（`sections: []`），网格里放在
  「未排节次」一行，文档里说明这是诚实的降级；
- 同一门课（SUMMARY + LOCATION + 星期相同）的多个 VEVENT 合并成一门课。

### 2.6 文本

- 先看是不是 HTML（含 `<table` / `<td` / `<font`），是就转 HTML 路径；
- 再试结构化行：`课程 | 周一 1-2节 | 1-16周 | 地点 | 教师`（分隔符 `|`、Tab、两空格以上）；
- 再试「表头 + Tab 分隔的网格」；
- 都不行就交给模型（如果允许），否则报错并给出「贴网页源码 / 存成 .html」的建议。

---

## 3. 宿主路由（`lib/index.js`）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/timetable` | `{ ok, timetable, summary, stale }`；没有课表时 `timetable: null` |
| POST | `/timetable/parse` | `{ html?, text?, ics?, url?, kind?, term?, periods? }` → `{ ok, plan }` |
| POST | `/timetable/document` | `{ fileName, base64 }` → 读图/PDF/Word 后交给模型 → `{ ok, plan }` |
| POST | `/timetable/browser/open` | `{ url }` 打开有窗口的浏览器（共用网络 DDL 的档案目录，登录一次就够） |
| GET | `/timetable/browser/status` | `{ running, url, title, busy }` 给页面显示进度 |
| POST | `/timetable/browser/capture` | `{ url?, term? }` 读当前页 / 自动找课表 → `{ ok, plan, page }` |
| POST | `/timetable/browser/close` | 关掉这个读取用的窗口 |
| POST | `/timetable/commit` | `{ courses, term, periods, source, sourceLabel, sourceUrl }` → 入库并重排 |
| POST | `/timetable/course` | `{ action: 'add'\|'update'\|'remove', course }` |
| POST | `/timetable/clear` | 清空课表与它的日程行 |
| GET | `/timetable/account` | `{ ok, accounts, selectedSchoolId, canQuick, termId }`；只有账号名，没有密码/密文 |
| POST | `/timetable/account/login` | `{ schoolId, username, password, remember }` → 直连登录 + 同一个 plan（勾选 remember 才写 DPAPI） |
| POST | `/timetable/account/clear` | `{ schoolId? }` 清除记住的账号（省略 = 全部） |
| POST | `/timetable/quick` | 用记住的账号 + 已确认的学期锚点重新登录、解析并整体更新（不弹确认）；失败不改状态 |

安全：沿用 `route()` 的入口校验（`Sec-Fetch-Site` / `Origin`），只监听回环地址。

### 3.1 浏览器读取（复用 `lib/netddl/cdp.js`）

- 档案目录：`<stateDir>/webddl/browser`（和网络 DDL 共用，因此教务和课程平台**只登录一次**，
  cookie 复用）；
- 有窗口（headful）：CAS / 验证码 / 短信都留给窗口前的人，插件不碰密码；
- **学校适配器**（`lib/timetable/schools.js`，借鉴 ITDC 的 `shared/schools.ts`）：学校 = 一份数据
  （`hosts` / `mainUrl` / `timetable{url, method, form, termField}`），不是一段流程代码。内置示例大学；
  用户在 `config.json` 的 `timetable.schools` 里可以加任意学校，抓取器按域名匹配后照它的表单发请求。
  适配器只能同源（带 cookie 的浏览器请求不许发到别的 origin），这是安全边界；
- `/timetable/browser/capture` 做四件事，按顺序：
  1. 把当前主文档 + 同源 iframe 的 `outerHTML` 取回来；
  2. 扫页面里的链接，`课表 / 课程表 / 我的课表 / xskb / schedule / timetable` 命中就尝试打开；
  3. 用命中的学校适配器（没有则用通用厂商路径 `/jsxsd/xskb/xskb_list.do`）在页面里 `fetch`，
     按候选学期（当前学年 + 上下邻近年，秋/春两学期）循环，返回第一份含课程表格的 HTML；
     同时从返回页 `<select name="xnxq01id">` 读出**学期列表 + 当前选中学期**；
  4. 解析；解析不到时把「看到什么」（标题、URL、表格数、几行文字）写进 `warnings`，
     而不是返回空课表。
- 读取窗口空闲 **1 小时**自动关（教务的 CAS 登录态多是会话 cookie，窗口一关就要重登；
  一小时 ≫ 一次课，够当天复用）；状态目录里记 `lastCapture`。

### 3.2 可选直连登录（记住账号 + 一键更新）

窗口登录仍是默认、且不需要把密码交给插件。下面这条是用户明确同意后才可用的旁路：

- 适配器可带一份 `login` 配方（当前只实现 `cas-rsa`；内置示例大学）：CAS 登录页取 `execution`、
  `/jwt/publicKey` 取 RSA 公钥、密码加密为 `__RSA__` + PKCS#1、POST 成功后走教务 `/sso/login.jsp`
  手动跟随跳转合并 cookie，直到拿到 `JSESSIONID`；然后取教务主页 + 同源 iframe（周次标记在这里）、
  再按适配器的表单请求课表。**只读页面，不执行任何站点脚本**。
- 密码存储：仅当请求里 `remember: true` 时写入 `<stateDir>/timetable/credentials.json`，
  用 PowerShell DPAPI（`ConvertFrom-SecureString`，无额外密钥）加密；PowerShell 不可用时
  **拒绝保存**而不是退化成明文。面板只回显账号名；清除账号即删条目。
- 一键更新（`POST /timetable/quick`）：用记住的账号重新登录，按 `settings.timetable.termId` 请求学期，
  **用上次确认过的 `weekOneMonday` 作学期锚点**（直连拿不到「教学第 N 周」也仍能排日期），
  解析成功后走和手动导入相同的 `saveTimetableFromPlan`；失败（账号失效、验证码、页面变了）
  返回 422 且不改任何状态。没有后台自动同步：一键更新只在你点的时候发生。

---

## 4. 客户端

### 4.1 课表区（在「日程时间轴」里）

课表不再单独占一个页签：时间轴页的工具栏上有「课表」按钮（还没有课表时叫「导入课表」），点开就在
「然后」卡下面展开同一页的课表区，再点收起。默认在已有课表时展开——日视图回答「现在/接下来」，
周网格回答「这一周」，两者是同一件事的两面，不该靠切换页签才能拼起来。

- 空状态：一张说明卡 + 四个来源按钮（教务网站 / 粘贴网页源码 / 导入 ICS / 截图或文档）
  +「手动加一门课」；
- 网页来源：地址框上方是**学校适配器下拉**（宿主把内置 + config 自定义的学校一起发过来），
  选一个学校就填好它的入口地址；只有一个适配器时显示「内置学校适配器：示例大学」和
  「换学校加一行 config / 或用粘贴网页源码」的提示；识别出学校后在窗口状态行写「已识别：…」；
- 有课表时：
  - 顶部：学期名 · 第 N 周 · ‹ › 翻周 · 「本周」· 导入/更新 · 课程门数；
  - 网格：周一至周五 × 节次行（有周末的课时才多出周六、周日两列），左侧是节次与时间；课程块按课程颜色着色，显示课名 + 地点，
    多门课同格时上下堆叠；今天那一列高亮；「未排节次」的课单独一行；
  - 点课程块：下方详情卡（教师 / 地点 / 周次 / 节次 / 第几周），带「去这一天的时间轴」；
  - 翻周是**本地**的，不再请求宿主；
  - 窄面板：网格横向滚动（`min-width`），不是把字压成两行。
- 导入向导（同一个课表区内，分步）：
  1. 选来源；
  2. 网页：填网址 → 打开窗口 → 用户登录 →「读取课表」（轮询 status 显示当前页面）；
     同一张卡下面还有**可选的「账号直连」**（仅当适配器带 `login` 配方）：账号 / 密码 /
     「记住账号」复选框（默认不勾）/「登录并读取」；已保存账号显示「已记住：账号名」和「清除账号」；
     粘贴：文本框监听 `paste` 事件拿 `text/html`（从浏览器复制的课表就是真的 HTML 表格），
     也接受 `.html` / `.ics` / `.txt` 文件；
  3. 预览：确认卡列出「读到 N 门课 / M 节」，逐门勾选；学期、第一周周一、总周数可改；
     节次时间可展开修改；警告与跳过项摊开；
  4. 入库：「导入」→ 回到网格，显示「这周 N 节」。
- 课表区工具栏：有记住的账号且已有学期锚点时多一个「一键更新」按钮（不弹确认，更新已确认的课表）。

### 4.2 时间轴与日历

- 时间轴上课程行加一个 `课程表` 标签（颜色点用课程色），删除按钮对 `课程表` 行可用
  （删除 = 跳过这一次，写进 `timetable.skips`）；
- 顶部信息条加「课表 N 门 · 本周 M 节」；
- 日历不用改：课程已经是普通日程，会照常出现在月历里。

---

## 5. 测试

| 套件 | 覆盖 |
| --- | --- |
| `test-timetable.mjs` | 解析器：强智网格（font title / 单双周 / 一格多课 / rowspan）、正方 kbtable 变体、列表表、纯文本、ICS（含 RRULE/EXDATE）、周次与节次、第一周周一推断、坏数据 |
| `test-timetable-host.mjs` | 路由 + 状态：parse → commit 物化、重复 commit 不重复、删除某次课记 skip、Excel 导入不冲掉课程、快照计数、设置持久化 |
| `smoke-client.mjs` | 课表区（时间轴内嵌）：空状态、网格行列、翻周、课程块、导入向导首屏、时间轴「课表」开关 |

## 6. 边界（诚实地说清楚）

- **登录默认不代劳，可选记住账号**：窗口登录仍然是默认，CAS / 验证码 / 短信 / 滑块都留给窗口前的人，
  插件默认不持有密码。用户主动勾选「记住账号」后，密码才以 DPAPI 密文存本机、绑定当前 Windows 账户，
  供「一键更新」重新登录；默认关、无后台自动同步、可随时清除。**需要验证码的账号仍然只能用窗口**；
  直连只对适配器里带 `login` 配方的学校有效（当前内置示例大学）。
  没有完整采纳 ITDC 的「保存密码 + 每日静默同步」：同步只在你点「一键更新」时发生。
- **不是每所学校都能自动认**：强智 / 正方 / 青果一类标准网格 + 列表表能直接读；内置学校适配器
  目前只有示例大学，别的学校在 `timetable.schools` 加一条配置（同源、声明式），或者
  「粘贴网页源码」/截图交给模型。这是兜底，不是承诺。
- **课程是普通日程**：提醒节奏沿用设置里的 30/10/5/0；一天很多节课时提醒也多，这一点和
  重复日程一样，README 里写明。
- **第一周周一错了，整学期都会错一周**：读不出来时必须让用户确认，不自动猜。

---

## 7. 实现落点

宿主（`lib/`，构建时 stage 进 profile）：

- `lib/timetable/parse.js` —— 纯函数解析器（HTML / 文本 / ICS / JSON → plan），不依赖 Node API，可直接单测；
- `lib/timetable/schools.js` —— **学校适配器注册表**（纯函数）：内置 `demo`、`GENERIC_REQUESTS`
  通用厂商回落、`normaliseSchool` 校验（只保留声明式字段、强制同源）、`resolveSchool` 按域名匹配、
  `timetableRequests` 把 `{term}` 填进站点表单并按学期展开；
- `lib/timetable/capture.js` —— 复用 `lib/netddl/cdp.js` 的浏览器读取；档案目录 `<stateDir>/webddl/browser`，
  和网络 DDL 共用；抓取请求由适配器生成，窗口闲置 **1 小时**自动关；
- `lib/timetable/vault.js` —— 可选的 DPAPI 凭据仓库（PowerShell `ConvertFrom-SecureString`，
  无额外密钥；PowerShell 不可用时拒绝保存而不是明文落盘）；
- `lib/timetable/login.js` —— 可选直连登录（只实现适配器声明的 `cas-rsa`）：CAS execution +
  RSA-PKCS#1 密码 + SSO 跳转合并 cookie + 教务主页/iframe/课表请求；纯函数（cookie 解析、
  execution、RSA 加密）可单测；
- `lib/timetable/index.js` —— 编排：`normaliseTimetable` / `changeTimetableCourses` /
  `buildTimetableSessions` / `timetableSummary` / `COURSE_SHEET` / `isCourseRow`；模型只作最后兜底；
- 路由（`lib/index.js`，共 14 条，形状见 §3）：`GET /timetable`、`POST /timetable/parse`、
  `POST /timetable/document`、`POST /timetable/commit`、`POST /timetable/course`、`POST /timetable/clear`、
  `POST /timetable/browser/{open,status,capture,close}`、
  `GET /timetable/account`、`POST /timetable/account/{login,clear}`、`POST /timetable/quick`；
- 构建：`scripts/build-host.mjs` 把 `src/host/{netddl,timetable}` 两个目录整体 stage 到 `lib/`；
  `scripts/sync-profile.mjs` 递归复制 `lib/timetable` 进 profile（`package.json` 的 `files` 也列了它）。

客户端：

- `src/client/timetable.js`（构建进 `lib/client.js`）导出 `TimetableView`（课表区根：空状态向导 / 周网格，
  `embedded` 时作为时间轴页的一节）、`TimetableGrid`（节次 × 星期的纯展示网格）、`ImportWizard`
  （四来源 + 确认卡）、`CourseDetail` / `CourseForm`、`WEEK_LABELS`、`DEFAULT_BROWSER_URL`；
  由 `timeline.js` 渲染在「日程时间轴」里（`panel.js` 只传 `state.timetable`，不再有独立页签）；
- store 里是 `state.timetable`：`data.timetable` / `data.summary` / `data.defaults` / `account`
  来自 `GET /timetable`，`plan` / `step` / `busy` / `browser` / `account` / `weekOverride` /
  `selectedCourseId` 是本页状态；翻周只改 `weekOverride`，不再请求宿主。

状态：

- `runtime.timetable` 跟 `runtime.json` 一起落盘（和 `manualEvents` / `overrides` / `feed` 并列）；
  启动时 `normaliseTimetable()` 过一遍，再 `materialiseTimetable()` 补上新一周的课；
- 课程行 `source.sheet === COURSE_SHEET`（`'课程表'`）且 `extras.timetable === true`；`isSelfMadeSheet`
  认得它，所以 Excel 导入不会把课冲掉；
- 删掉的某一次课写进 `timetable.skips`（`<courseId>|<date>`，最多 600 条），重排时跳过；
  `done` / 改时间 / 稍后提醒写进 `runtime.overrides`（按稳定行 id），重排后仍生效；
- 确认后的学期锚点 / 节次 / 总周数 / 学期 id（`termId`）写回 `settings.timetable`（`config.json`）；
  选择「记住账号」时还会写 `settings.timetable.accountSchoolId`，供「一键更新」选账号。
  凭据本身不在 `settings` 里，只在 `<stateDir>/timetable/credentials.json`（DPAPI）。

### 7.1 实现与设计的差异（以代码为准）

- `weekOneMondaySource` 还可能是 `ai`：模型兜底时由 `lib/timetable/index.js` 标上；`parse.js` 只产出
  `options` / `page` / `ics` / `none`，设计稿原先写的 `guess` 并不存在。
- 文档导入（截图 / PDF / Word）已实现整条链路：`POST /timetable/document` →
  `read-document.py` 取文字与页面图 → 模型 → 同一个 plan；客户端把它列为第四种来源。
- 浏览器与网络 DDL 共用档案目录 `<stateDir>/webddl/browser`，教务和课程平台只登录一次。
- **学校适配器是对 ITDC（`ADA-quart/ITDC`）`shared/schools.ts` 的借鉴**：它把「学校 = 数据」，
  我们保留了这个分层（`hosts / mainUrl / timetable 表单`），并采纳了它的 CAS 直连登录思路
  （`login` 配方 + `__RSA__` + SSO 跳转），但做成**默认关闭、按账号显式记住**的可选项，
  且只有声明了 `login` 配方的学校可用；解析/兜底层仍是我们更宽的那一套。
  适配器请求允许用 `GET` 或 `POST`，`{term}` / `{year}` / `{semester}` 都会替换；跨域适配器在
  `normaliseSchool` 就被拒绝（带校园 cookie 的请求只准同源）。
- 抓取结果里带 `school` / `semesters` / `selectedTerm` / `termUsed`：确认卡因此能写出
  「从教务网页读取 · 示例大学」和这次导入的学期，而不用从页面文字里猜。
- `term.totalWeeks` 读不到时**至少 16 周**（`MIN_TERM_WEEKS = 16`，最多 30），不是只到课程里最大周次。
- 课程日程只物化「今天及以后」的课（`buildTimetableSessions` 默认 `includePast: false`），导入不会
  回头填满过去；周网格仍按 `courses` 画过去周。
- `/timetable/commit` 与 `/timetable/course` 的输入校验错误回 **422**（缺 `weekOneMonday`、不是周一、
  没勾课程等），确认卡原样显示这句话；`route()` 的 500 留给真正的故障。
- 改一门课会重排整张课表的课程行（确定性 id 保证未变行等价），不是设计稿原先写的「只重排这门课的行」。
- 浏览器抓取时，**第一周周一从「另一个页面」反推**：课表片段本身没有周次标记，正方/强智把
  「教学第15周」画在同窗口的主框架里，`analyzeCapture` 逐页找标记（不能把多页文字拼起来——
  课表页自己那份「第1周…第30周」下拉会把标记淹掉），命中后作为 `options.weekOneMonday` 传给解析。
- 内置节次时间改为示例大学 2026 口径（08:10 / 09:00 / 10:15 / 11:05 / 14:30 / 15:20 / 16:25 /
  17:15 / 19:10 / 20:00 / 20:50 / 21:40）；真实页面上一个 `HH:MM` 都没有，所以这是兜底，
  确认卡可改。

## 8. 测试现状

| 套件 | 数量 | 覆盖（一句话） |
| --- | --- | --- |
| `scripts/test-timetable.mjs` | 71 项 | 纯解析器 + 适配器 + 直连纯函数：强智 / 青果网格、正方 V9 三份渲染 / 一格多段、列表表、文本、ICS、第一周周一、坏输入；**学校匹配 / {term} 替换 / 跨域拒绝 / 学期列表；Set-Cookie 解析（Expires 逗号）、execution、`__RSA__` PKCS#1 加解密、CAS 表单字段** |
| `scripts/test-timetable-host.mjs` | 22 项 | 宿主端到端 + **mock CAS**：路由、parse → commit、去重/跳过/Excel 不冲、课程增改删、坏输入 422、重启恢复、快照、学校适配器默认值、抓取片段自动周次；**直连登录 → DPAPI 保存（文件里无明文）→ 一键更新 → 清除账号** |
| `scripts/smoke-client.mjs` | 83 项 | 真实 React 渲染：课表区 / 周网格 / 确认卡 / 时间轴开关 / 学校适配器下拉；**账号直连表单（login 门槛、记住账号、已记住与清除）、一键更新按钮门槛、quick 更新后的 data/account/note** |

§5 是设计时定下的覆盖分工，上面的数量是落地后实测（`node scripts/test-timetable.mjs`、
`node scripts/test-timetable-host.mjs`、`node scripts/smoke-client.mjs` 的输出）。

