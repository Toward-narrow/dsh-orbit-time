#!/usr/bin/env node
/**
 * 课表解析器测试。
 *
 * 解析器是这份功能里唯一「输入千奇百怪、输出必须整齐」的一层，所以这里用真实
 * 结构的 fixture（强智 / 正方 kbtable / 列表表）把每一种写法都跑一遍，而不是
 * 只喂能过测试的最小 HTML：
 *
 *   - 强智：font title 藏教师/教室/周次、一格多课（破折号 + 多个 kbcontent1）、
 *     rowspan 跨节、单双周、纯文本格、脚本里的伪标签；
 *   - 正方 kbtable：每行一节课、左侧「第N节 08:00-08:45」、上午/下午跨列分组、
 *     rowspan 两节连上；
 *   - 列表表：中文列头映射；
 *   - 纯文本：竖线行、全角竖线、两空格、Tab 网格；
 *   - ICS：RRULE/BYDAY/UNTIL/COUNT、EXDATE 排除、date-only 降级、同课合并、折行；
 *   - 坏数据：空页面、只有 script、垃圾表格、截断 HTML、坏 plan。
 *
 * Run: node scripts/test-timetable.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  courseIdOf,
  defaultPeriods,
  guessWeekOneMonday,
  normalisePlan,
  parseSections,
  parseSemesterSelection,
  parseTimetableHtml,
  parseTimetableIcs,
  parseTimetableJson,
  parseTimetableText,
  parseWeeks,
} from '../src/host/timetable/parse.js'
import { listSchools, normaliseSchool, resolveSchool, timetableRequests } from '../src/host/timetable/schools.js'
import { buildLoginForm, encryptPassword, mergeCookies, parseExecution, parseSetCookies } from '../src/host/timetable/login.js'
import { constants as cryptoConstants, generateKeyPairSync, privateDecrypt } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, 'fixtures', 'timetable')

const failures = []
let checks = 0
function check(label, fn) {
  checks += 1
  try {
    const detail = fn()
    console.log(`  ok   ${label}${detail === undefined ? '' : ' — ' + detail}`)
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
    console.log(`  FAIL ${label}: ${error.message}`)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertEqual(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

function assertDeep(actual, expected, what) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new Error(`${what}: 期望 ${right}，实际 ${left}`)
}

function need(value, what) {
  if (value === null || value === undefined) throw new Error(`前置检查没有结果：${what}`)
  return value
}

function readFixture(name) {
  return readFileSync(join(fixtures, name), 'utf8')
}

/** 2026-12-07 是周一；用本地时间构造，避免测试机的时区把日期挪一天。 */
const NOW = new Date(2026, 11, 7, 9, 0, 0)
const MONDAY = '2026-12-07'

function coursesNamed(plan, name) {
  const found = plan.courses.filter((course) => course.name === name)
  if (found.length === 0) throw new Error(`没读到课程「${name}」；读到的是：${plan.courses.map((course) => course.name).join(' / ')}`)
  return found
}

function courseOf(plan, name, weekday) {
  const found = coursesNamed(plan, name).filter((course) => weekday === undefined || course.weekday === weekday)
  if (found.length === 0) throw new Error(`课程「${name}」不在星期 ${weekday}；实际在 ${coursesNamed(plan, name).map((course) => course.weekday).join(',')}`)
  return found[0]
}

function weekRange(from, to) {
  const weeks = []
  for (let week = from; week <= to; week += 1) weeks.push(week)
  return weeks
}

function parityWeeks(from, to, parity) {
  return weekRange(from, to).filter((week) => (parity === 'odd' ? week % 2 === 1 : week % 2 === 0))
}

/** 所有 plan 都必须有这套契约字段，缺一个就说明解析器违约了。 */
function assertPlanContract(plan, layout) {
  assert(plan !== null && typeof plan === 'object', 'plan 不是对象')
  assertEqual(typeof plan.ok, 'boolean', 'plan.ok 类型')
  assert(typeof plan.layout === 'string', 'plan.layout 不是字符串')
  if (layout !== undefined) assertEqual(plan.layout, layout, 'plan.layout')
  assert(plan.source !== null && typeof plan.source === 'object', 'plan.source 缺失')
  assert(typeof plan.source.kind === 'string', 'plan.source.kind 缺失')
  assert(typeof plan.source.label === 'string', 'plan.source.label 缺失')
  assert(typeof plan.source.url === 'string', 'plan.source.url 缺失')
  assert(plan.term !== null && typeof plan.term === 'object', 'plan.term 缺失')
  assertEqual(typeof plan.term.name, 'string', 'plan.term.name 类型')
  assertEqual(typeof plan.term.weekOneMonday, 'string', 'plan.term.weekOneMonday 类型')
  assert(['options', 'page', 'ics', 'none'].includes(plan.term.weekOneMondaySource), `plan.term.weekOneMondaySource=${plan.term.weekOneMondaySource}`)
  assert(Number.isFinite(plan.term.totalWeeks), 'plan.term.totalWeeks 不是数字')
  assert(Array.isArray(plan.periods), 'plan.periods 不是数组')
  assert(Array.isArray(plan.courses), 'plan.courses 不是数组')
  assert(Array.isArray(plan.warnings), 'plan.warnings 不是数组')
  assert(Array.isArray(plan.skipped), 'plan.skipped 不是数组')
  assert(plan.stats !== null && typeof plan.stats === 'object', 'plan.stats 缺失')
  for (const field of ['courseCount', 'sessionCount', 'weekdayCount', 'tableCount']) {
    assert(Number.isFinite(plan.stats[field]), `plan.stats.${field} 不是数字`)
  }
  assert(plan.evidence !== null && typeof plan.evidence === 'object', 'plan.evidence 缺失')
  assertEqual(typeof plan.evidence.usedAi, 'boolean', 'plan.evidence.usedAi 类型')
  for (const course of plan.courses) {
    for (const field of ['id', 'name', 'teacher', 'location', 'parity', 'color', 'notes']) {
      assertEqual(typeof course[field], 'string', `课程字段 ${field} 类型`)
    }
    assert(/^crs_[a-z0-9]+$/.test(course.id), `课程 id 形状：${course.id}`)
    assert(/^#[0-9a-f]{6}$/.test(course.color), `课程颜色：${course.color}`)
    assert(Number.isInteger(course.weekday) && course.weekday >= 1 && course.weekday <= 7, `课程 weekday=${course.weekday}`)
    assert(Array.isArray(course.sections) && course.sections.every((section) => Number.isInteger(section) && section >= 1 && section <= 20), `课程 sections=${JSON.stringify(course.sections)}`)
    assert(Array.isArray(course.weeks) && course.weeks.every((week) => Number.isInteger(week) && week >= 1 && week <= 30), `课程 weeks=${JSON.stringify(course.weeks)}`)
    assert(['all', 'odd', 'even'].includes(course.parity), `课程 parity=${course.parity}`)
  }
}

console.log('orbit-time 课表解析器检查')

// ---------------------------------------------------------------------------
// 强智网格：整个文件里最杂的一张表
// ---------------------------------------------------------------------------

console.log('\n[强智网格]')

let qiangzhi = null

check('强智课表能被识别为网格，并读出全部课程', () => {
  qiangzhi = parseTimetableHtml(readFixture('qiangzhi.html'), { now: NOW })
  assertPlanContract(qiangzhi, 'grid')
  assertEqual(qiangzhi.ok, true, 'ok')
  assertEqual(qiangzhi.courses.length, 12, '课程门数')
  assertEqual(qiangzhi.stats.tableCount, 1, '表格数')
  assertEqual(qiangzhi.evidence.tableId, 'kbtable', '表格 id')
  return `${qiangzhi.courses.length} 门 / ${qiangzhi.stats.sessionCount} 节 / ${qiangzhi.stats.weekdayCount} 天有课`
})

check('学期、第一周周一、总周数从页面读出来（不是猜的）', () => {
  const plan = need(qiangzhi, '强智 plan')
  assertEqual(plan.term.name, '2026-2027 学年第一学期', '学期名')
  assertEqual(plan.term.weekOneMonday, '2026-09-21', '第一周周一（当前第 12 周反推）')
  assertEqual(plan.term.weekOneMondaySource, 'page', '第一周周一来源')
  assertEqual(plan.term.totalWeeks, 16, '总周数')
  return `${plan.term.weekOneMonday} · ${plan.term.totalWeeks} 周`
})

check('font title 读教师 / 教室 / 周次节次', () => {
  const course = courseOf(need(qiangzhi, '强智 plan'), '示例课程二', 1)
  assertEqual(course.teacher, '张三', '教师')
  assertEqual(course.location, 'A201', '教室')
  assertDeep(course.sections, [1, 2], '节次')
  assertDeep(course.weeks, weekRange(1, 16), '周次')
  assertEqual(course.parity, 'all', '单双周')
  return `${course.name} ${course.teacher} ${course.location} [${course.sections}]`
})

check('一格多课：破折号分隔出两门，单双周各自展开', () => {
  const plan = need(qiangzhi, '强智 plan')
  const odd = courseOf(plan, '示例课程九', 3)
  const even = courseOf(plan, '示例课程七', 3)
  assertEqual(odd.parity, 'odd', '示例课程九 parity')
  assertEqual(even.parity, 'even', '示例课程七 parity')
  assertDeep(odd.weeks, parityWeeks(1, 16, 'odd'), '示例课程九周次')
  assertDeep(even.weeks, parityWeeks(1, 16, 'even'), '示例课程七周次')
  assertEqual(odd.teacher, '赵六', '示例课程九教师')
  assertEqual(odd.location, 'A3-101', '示例课程九教室')
  assertEqual(even.location, 'A3-102', '示例课程七教室')
  assertDeep(odd.sections, [1, 2], '示例课程九节次')
  return `单周 ${odd.weeks.length} 次 / 双周 ${even.weeks.length} 次`
})

check('一格多课：多个 kbcontent 元素各自成课', () => {
  const plan = need(qiangzhi, '强智 plan')
  const english = courseOf(plan, '示例课程八', 1)
  const listening = courseOf(plan, '英语听说', 1)
  assertDeep(english.weeks, [3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14], '示例课程八周次')
  assertDeep(listening.weeks, [1, 2], '英语听说周次')
  assertDeep(english.sections, [3, 4], '示例课程八节次')
  assertEqual(english.location, '示例区综合楼D-101', '示例课程八教室')
  assertEqual(listening.location, '示例区综合楼D-102', '英语听说教室')
  return `${english.name} + ${listening.name} 都从同一个格子拆出来`
})

check('无 title 的纯文本格子也能读（课程/教师/周次/教室）', () => {
  const plan = need(qiangzhi, '强智 plan')
  const physics = courseOf(plan, '示例课程四', 4)
  assertEqual(physics.teacher, '王五', '教师')
  assertEqual(physics.location, 'A209', '教室')
  assertDeep(physics.weeks, weekRange(1, 8), '周次')
  assertDeep(physics.sections, [3, 4], '节次来自行首列')
  return `${physics.name} ${physics.teacher} ${physics.location}`
})

check('rowspan 跨两行 = 一门课上四节', () => {
  const course = courseOf(need(qiangzhi, '强智 plan'), '示例课程四实验', 2)
  assertDeep(course.sections, [9, 10, 11, 12], 'rowspan 合并节次')
  assertDeep(course.weeks, weekRange(1, 8), '周次')
  assertEqual(course.teacher, '孙八', '教师')
  assertEqual(course.location, '实验楼B-204', '实验楼')
  return `第 ${course.sections.join('/')} 节`
})

check('双周写法（2-16(双周)）按偶数周展开', () => {
  const course = courseOf(need(qiangzhi, '强智 plan'), '示例课程三', 4)
  assertEqual(course.parity, 'even', 'parity')
  assertDeep(course.weeks, parityWeeks(1, 16, 'even'), '周次')
  assertDeep(course.sections, [5, 6], '节次')
  assertEqual(course.location, 'A203', '教室')
  return `${course.weeks.length} 个双周`
})

check('教师名里的「周」不会被当成周次', () => {
  const plan = need(qiangzhi, '强智 plan')
  const sport = courseOf(plan, '体育', 6)
  assertEqual(sport.teacher, '周教练', '教师')
  assertEqual(sport.location, '示例区运动场', '场地')
  assertDeep(sport.weeks, weekRange(1, 16), '周次')
  const policy = courseOf(plan, '形势与政策', 4)
  assertEqual(policy.teacher, '周老师', '教师')
  return `${sport.teacher} / ${policy.teacher}`
})

check('星期日列（第 7 天）不会因为「日」被漏掉', () => {
  const course = courseOf(need(qiangzhi, '强智 plan'), '心理健康教育', 7)
  assertDeep(course.sections, [3, 4], '节次')
  assertDeep(course.weeks, [1, 2, 3, 4], '周次')
  assertEqual(course.location, '示例活动中心305', '教室')
  return `${course.name} 在星期 ${course.weekday}`
})

check('id 稳定：同一份页面解析两次，课程 id 完全一致', () => {
  const again = parseTimetableHtml(readFixture('qiangzhi.html'), { now: NOW })
  const first = need(qiangzhi, '强智 plan').courses.map((course) => `${course.name}:${course.id}`)
  const second = again.courses.map((course) => `${course.name}:${course.id}`)
  assertDeep(second, first, '两次解析的 id')
  const unique = new Set(first.map((entry) => entry.split(':')[1]))
  assertEqual(unique.size, first.length, 'id 唯一性')
  return `${unique.size} 个稳定 id`
})

check('默认节次表补齐到 12 节', () => {
  const plan = need(qiangzhi, '强智 plan')
  assertEqual(plan.periods.length, 12, '节次数')
  for (const period of plan.periods) {
    assert(/^\d{2}:\d{2}$/.test(period.start), `第 ${period.index} 节开始时间`)
    assert(/^\d{2}:\d{2}$/.test(period.end), `第 ${period.index} 节结束时间`)
  }
  return `${plan.periods[0].start}-${plan.periods[0].end} … ${plan.periods[11].start}-${plan.periods[11].end}`
})

check('stats 与课程对得上', () => {
  const plan = need(qiangzhi, '强智 plan')
  const expectedSessions = plan.courses.reduce((sum, course) => sum + course.weeks.length, 0)
  assertEqual(plan.stats.courseCount, plan.courses.length, 'courseCount')
  assertEqual(plan.stats.sessionCount, expectedSessions, 'sessionCount')
  assertEqual(plan.stats.weekdayCount, 7, 'weekdayCount')
  assertEqual(plan.stats.sessionCount, 113, 'sessionCount 具体值')
  return `${plan.stats.courseCount} 门 / ${plan.stats.sessionCount} 节 / ${plan.stats.weekdayCount} 天`
})

check('课程名清洗：简称(全称) 取全称、课程代码与 [必修] 去掉', () => {
  const html = [
    '<table><tr><th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th></tr>',
    '<tr><td>第1-2节</td>',
    '<td><div class="kbcontent">示例课程二<br><font title="教师">张三</font><br><font title="周次(节次)">1-16(周)[01-02节]</font><br><font title="教室">A201</font></div></td>',
    '<td><div class="kbcontent">示例课程四(012345)[必修]<br><font title="教师">王五</font><br><font title="周次(节次)">1-8(周)[01-02节]</font><br><font title="教室">A209</font></div></td>',
    '<td><font title="教师">无名氏</font><br><font title="教室">A101</font></td>',
    '<td></td></tr></table>',
  ].join('')
  const plan = parseTimetableHtml(html, { now: NOW })
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.courses.length, 2, '课程门数')
  assertEqual(coursesNamed(plan, '示例课程二')[0].location, 'A201', '简称取全称')
  assertEqual(coursesNamed(plan, '示例课程四')[0].teacher, '王五', '去掉课程代码和 [必修]')
  assert(plan.skipped.some((entry) => entry.reason === '没有课程名'), `没有跳过项：${JSON.stringify(plan.skipped)}`)
  return `${plan.courses.map((course) => course.name).join(' / ')} + 跳过 ${plan.skipped.length} 项`
})

// ---------------------------------------------------------------------------
// 正方 kbtable：每行一节，行首列是「第N节 08:00-08:45」
// ---------------------------------------------------------------------------

console.log('\n[正方 kbtable]')

let zhengfang = null

check('正方课表：行首列节次 + 上午/下午分组行都能跳对', () => {
  zhengfang = parseTimetableHtml(readFixture('zhengfang-kbtable.html'), { now: NOW, weekOneMonday: '2026-09-07' })
  assertPlanContract(zhengfang, 'grid')
  assertEqual(zhengfang.ok, true, 'ok')
  assertEqual(zhengfang.courses.length, 4, '课程门数')
  assertEqual(zhengfang.term.weekOneMonday, '2026-09-07', '第一周周一')
  assertEqual(zhengfang.term.weekOneMondaySource, 'options', 'options 优先')
  assertEqual(zhengfang.term.name, '2026-2027 学年第一学期', '学期名')
  return zhengfang.courses.map((course) => `${course.name}@${course.weekday}`).join(' ')
})

check('正方：单节课（第1节）只占 1 节', () => {
  const course = courseOf(need(zhengfang, '正方 plan'), '大学语文', 1)
  assertDeep(course.sections, [1], '节次')
  assertEqual(course.teacher, '钱老师', '教师')
  assertEqual(course.location, 'A101', '教室')
  assertDeep(course.weeks, weekRange(1, 16), '周次')
  return `${course.name} 第 ${course.sections.join('/')} 节`
})

check('正方：rowspan 跨第 3、4 节，节次来自两行的行首列', () => {
  const course = courseOf(need(zhengfang, '正方 plan'), '示例课程二', 3)
  assertDeep(course.sections, [3, 4], '节次')
  assertEqual(course.location, 'A201', '教室')
  return `第 ${course.sections.join('/')} 节`
})

check('正方：第 5 节的纯文本格 + 第 7/8 节 rowspan', () => {
  const plan = need(zhengfang, '正方 plan')
  const physics = courseOf(plan, '示例课程四', 5)
  assertDeep(physics.sections, [5], '示例课程四节次')
  assertEqual(physics.teacher, '王五', '示例课程四教师')
  const sport = courseOf(plan, '体育', 1)
  assertDeep(sport.sections, [7, 8], '体育节次')
  assertEqual(sport.teacher, '周教练', '体育教师')
  assertEqual(sport.location, '示例区运动场', '体育场地')
  return `${physics.name} / ${sport.name}`
})

// ---------------------------------------------------------------------------
// 正方 V9：同一格渲染三份 + 一格多段（真实 CDT 教务页面结构）
// ---------------------------------------------------------------------------

console.log('\n[正方 V9 真实结构]')

/**
 * The shape a real 正方 V9 page ships: every cell is written three times —
 * `kbcontent1` (short: name/weeks/room), `kbcontent` (long: + teacher/sections/
 * building) and an empty `kbcontent` — and one cell can hold several runs of the
 * same or different classes separated by a row of dashes. Names are invented on
 * purpose; the personal data from the page that revealed this structure does not
 * belong in a fixture.
 */
const zhengfangV9Html = `<!doctype html><html><body>
<table id="timetable">
<tr><th></th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th></tr>
<tr><th>第一二节</th>
  <td>
    <div class="kbcontent1">课程甲<br/>1-5(周)<br/>A101</div>
    <div class="kbcontent"><font>课程甲</font><br/><font title="教师">教师甲</font><br/><font title="周次(节次)">1-5(周)[01-02节]</font><br/><font title="教室">A101</font></div>
    <div class="kbcontent"></div>
  </td>
  <td>
    <div class="kbcontent1">课程乙<br/>6(周)<br/>B201<br/>-----------<br/>课程乙<br/>8(周)<br/>B201</div>
    <div class="kbcontent"><font>课程乙</font><br/><font title="教师">教师乙</font><br/><font title="周次(节次)">6(周)[01-02节]</font><br/><font title="教室">B201</font><br/>----------------------<br/><font>课程乙</font><br/><font title="教师">教师乙</font><br/><font title="周次(节次)">8(周)[01-02节]</font><br/><font title="教室">B201</font></div>
    <div class="kbcontent"></div>
  </td>
  <td>
    <div class="kbcontent"><font>课程丙</font><br/><font title="教师">教师丙</font><br/><font title="周次(节次)">9(周)[01-02节]</font><br/><font title="教室">C101</font><br/>----------------------<br/><font>课程丙</font><br/><font title="教师">教师丙</font><br/><font title="周次(节次)">10(周)[01-02节]</font><br/><font title="教室">C202</font></div>
    <div class="kbcontent"></div>
  </td>
  <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
</tr>
<tr><th>第三四节</th>
  <td>&nbsp;</td>
  <td>&nbsp;</td>
  <td>
    <div class="kbcontent"><font>课程丁</font><br/><font title="教师">教师丁</font><br/><font title="周次(节次)">1-3(周)[03-04节]</font><br/><font title="教室">D101</font></div>
    <div class="kbcontent"></div>
  </td>
  <td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td>
</tr>
</table></body></html>`

const v9Plan = parseTimetableHtml(zhengfangV9Html, { now: NOW, weekOneMonday: '2026-08-31' })

check('正方 V9：简版 / 详版 / 空版三份渲染只算一门课', () => {
  const plan = need(v9Plan, '正方 V9 plan')
  assertEqual(plan.courses.filter((course) => course.name === '课程甲').length, 1, '课程甲只有一条')
  const a = courseOf(plan, '课程甲', 1)
  assertDeep(a.sections, [1, 2], '节次来自详版的 [01-02节]')
  assertEqual(a.teacher, '教师甲', '教师')
  assertEqual(a.location, 'A101', '教室')
  assert(!plan.warnings.some((warning) => warning.includes('没有节次列')), `不应出现节次推断警告：${plan.warnings.join('；')}`)
  return `${a.name} · 第 ${a.sections.join('/')} 节 · ${a.teacher}`
})

check('正方 V9：一格多段按 ------ 拆开，同教室的段合并周次、换教室的段各留一条', () => {
  const plan = need(v9Plan, '正方 V9 plan')
  const b = plan.courses.filter((course) => course.name === '课程乙')
  assertEqual(b.length, 1, '课程乙同教室的两段合并成一门')
  assertDeep(b[0].weeks, [6, 8], '周次是两段的并集')
  const c = plan.courses.filter((course) => course.name === '课程丙')
  assertEqual(c.length, 2, '课程丙换了教室，保留两条')
  assertDeep(c.map((course) => course.location).sort(), ['C101', 'C202'], '两条各自保留教室')
  const d = courseOf(plan, '课程丁', 3)
  assertDeep(d.sections, [3, 4], '第二节次的课不受影响')
  return `${b[0].name} 第 ${b[0].weeks.join('/')} 周 · 课程丙 2 段`
})

// ---------------------------------------------------------------------------
// 列表表
// ---------------------------------------------------------------------------

console.log('\n[列表表]')

let listTable = null

check('列表表：中文列头映射，一行一门课', () => {
  listTable = parseTimetableHtml(readFixture('list-table.html'), { now: NOW })
  assertPlanContract(listTable, 'list')
  assertEqual(listTable.ok, true, 'ok')
  assertEqual(listTable.courses.length, 4, '课程门数（空行不算课）')
  const math = courseOf(listTable, '示例课程二', 1)
  assertDeep(math.sections, [1, 2], '节次')
  assertDeep(math.weeks, weekRange(1, 16), '周次')
  assertEqual(math.teacher, '张三', '教师')
  assertEqual(math.location, 'A201', '地点')
  return `${listTable.courses.length} 门`
})

check('列表表：单双周列也能按真实周次过滤', () => {
  const plan = need(listTable, '列表表 plan')
  const sport = courseOf(plan, '体育', 6)
  assertEqual(sport.parity, 'odd', '体育 parity')
  assertDeep(sport.weeks, [1, 3, 5, 7], '体育周次')
  assertDeep(sport.sections, [5, 6], '体育节次')
  const physics = courseOf(plan, '示例课程四', 4)
  assertEqual(physics.parity, 'even', '示例课程四 parity')
  assertDeep(physics.weeks, [2, 4, 6, 8, 10, 12, 14, 16], '示例课程四周次')
  return `${sport.weeks.length} 个单周 / ${physics.weeks.length} 个双周`
})

// ---------------------------------------------------------------------------
// 纯文本
// ---------------------------------------------------------------------------

console.log('\n[纯文本]')

check('竖线行：课程 | 周一 1-2节 | 1-16周 | 地点 | 教师', () => {
  const text = [
    '示例课程二 | 周一 1-2节 | 1-16周 | A201 | 张三',
    '示例课程八 | 周三 3-4节 | 3-5,7-14周 | 示例区综合楼D-101 | 李四',
    '体育 | 周六 5-6节 | 1-8周(单) | 示例区运动场 | 周教练',
  ].join('\n')
  const plan = parseTimetableText(text, { now: NOW })
  assertPlanContract(plan, 'text')
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.courses.length, 3, '课程门数')
  const math = courseOf(plan, '示例课程二', 1)
  assertDeep(math.sections, [1, 2], '节次')
  assertDeep(math.weeks, weekRange(1, 16), '周次')
  assertEqual(math.teacher, '张三', '教师')
  assertEqual(math.location, 'A201', '地点')
  assertDeep(courseOf(plan, '体育', 6).weeks, [1, 3, 5, 7], '单周')
  return `${plan.courses.length} 门 / totalWeeks=${plan.term.totalWeeks}`
})

check('全角竖线 / 两空格分隔的文本行也认', () => {
  const fullWidth = parseTimetableText('示例课程九｜周一 3-4节｜1-16周｜A3-101｜赵六', { now: NOW })
  assertEqual(fullWidth.ok, true, '全角竖线 ok')
  assertEqual(courseOf(fullWidth, '示例课程九', 1).teacher, '赵六', '全角竖线教师')
  const spaces = parseTimetableText('示例课程四  周四 3-4节  1-8周  A209  王五', { now: NOW })
  assertEqual(spaces.ok, true, '两空格 ok')
  assertEqual(courseOf(spaces, '示例课程四', 4).location, 'A209', '两空格地点')
  return '两种分隔符都读到了'
})

check('Tab 网格：表头星期 + 行首节次 + 单元格里的课程/教室/教师', () => {
  const text = [
    '节次\t星期一\t星期二\t星期三\t星期四\t星期五',
    '第1-2节\t示例课程二 A201 张三\t\t示例课程八 A101 李四\t\t',
    '第3-4节\t\t示例课程九 A3-101 赵六\t\t示例课程四 A209 王五\t',
  ].join('\n')
  const plan = parseTimetableText(text, { now: NOW })
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.courses.length, 4, '课程门数')
  const math = courseOf(plan, '示例课程二', 1)
  assertDeep(math.sections, [1, 2], '节次来自行首')
  assertEqual(math.location, 'A201', '教室')
  assertEqual(math.teacher, '张三', '教师')
  assertDeep(courseOf(plan, '示例课程四', 4).sections, [3, 4], '第二行的节次')
  return plan.courses.map((course) => `${course.name}@${course.weekday}`).join(' ')
})

check('文本里带表格 HTML 时走 HTML 路径', () => {
  const html = [
    '<table><tr><th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th></tr>',
    '<tr><td>第1-2节</td><td>示例课程二<br>张三<br>1-16周<br>A201</td><td></td><td></td><td></td></tr></table>',
  ].join('')
  const plan = parseTimetableText(html, { now: NOW })
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.layout, 'grid', 'layout')
  assertEqual(courseOf(plan, '示例课程二', 1).teacher, '张三', '教师')
  return plan.layout
})

check('认不出的文字：ok:false 并给出建议', () => {
  const plan = parseTimetableText('今天下午开会，记得带笔记本。', { now: NOW })
  assertEqual(plan.ok, false, 'ok')
  assert(plan.warnings.some((warning) => warning.includes('网页源码')), `warnings=${JSON.stringify(plan.warnings)}`)
  return plan.warnings[0]
})

// ---------------------------------------------------------------------------
// ICS
// ---------------------------------------------------------------------------

console.log('\n[ICS]')

/** 折行的 DESCRIPTION / SUMMARY 是真实导出文件的样子。 */
const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Orbit Time//Timetable//CN',
  'X-WR-CALNAME:2026-2027学年第一学期课表',
  'BEGIN:VEVENT',
  'UID:hs-1',
  'SUMMARY:示例课程二',
  'LOCATION:A201',
  'DESCRIPTION:教师：张三\\n教学班：01班',
  'DTSTART;TZID=Asia/Shanghai:20260907T081000',
  'DTEND;TZID=Asia/Shanghai:20260907T094500',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260930T235959Z',
  'EXDATE;TZID=Asia/Shanghai:20260914T081000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:report-1',
  'SUMMARY:新生报到',
  'DTSTART;VALUE=DATE:20260911',
  'DTEND;VALUE=DATE:20260912',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:la-1',
  'SUMMARY:示例课程九',
  'LOCATION:A3-101',
  'DTSTART;TZID=Asia/Shanghai:20260908T162500',
  'DTEND;TZID=Asia/Shanghai:20260908T180000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:la-2',
  'SUMMARY:示例课程九',
  'LOCATION:A3-101',
  'DTSTART;TZID=Asia/Shanghai:20260915T162500',
  'DTEND;TZID=Asia/Shanghai:20260915T180000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:pe-1',
  'SUMMARY:体育',
  'LOCATION:示例区运动场',
  'DTSTART;TZID=Asia/Shanghai:20260911T191000',
  'DTEND;TZID=Asia/Shanghai:20260911T204500',
  'RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=4',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:phy-1',
    'SUMMARY:示',
    ' 例课程四',
  'LOCATION:A209',
  'DTSTART;TZID=Asia/Shanghai:20260910T100000',
  'DTEND;TZID=Asia/Shanghai:20260910T114000',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

let ics = null

check('ICS：第一节课所在周的周一 + 日历名做学期名', () => {
  ics = parseTimetableIcs(ICS, { now: NOW })
  assertPlanContract(ics, 'ics')
  assertEqual(ics.ok, true, 'ok')
  assertEqual(ics.term.weekOneMonday, '2026-09-07', '第一周周一')
  assertEqual(ics.term.weekOneMondaySource, 'ics', '来源')
  assertEqual(ics.term.name, '2026-2027学年第一学期课表', '日历名')
  assertEqual(ics.courses.length, 6, '课程门数（示例课程二占两个星期）')
  return `${ics.courses.length} 门 / 周一 ${ics.term.weekOneMonday}`
})

check('ICS：RRULE BYDAY=MO,WE + UNTIL，按真实周次展开', () => {
  const plan = need(ics, 'ICS plan')
  const monday = courseOf(plan, '示例课程二', 1)
  const wednesday = courseOf(plan, '示例课程二', 3)
  assertDeep(monday.weeks, [1, 3, 4], '周一（第 2 周被 EXDATE 排除）')
  assertDeep(wednesday.weeks, [1, 2, 3, 4], '周三')
  assertDeep(monday.sections, [1, 2], '节次由 08:10-09:45 匹配')
  assertEqual(monday.teacher, '张三', '教师从 DESCRIPTION 读')
  assertEqual(monday.location, 'A201', '地点')
  return `周一 ${monday.weeks.join('/')} · 周三 ${wednesday.weeks.join('/')}`
})

check('ICS：EXDATE 的那一周不生成', () => {
  const monday = courseOf(need(ics, 'ICS plan'), '示例课程二', 1)
  assert(!monday.weeks.includes(2), `第 2 周应被排除：${monday.weeks.join(',')}`)
  assertEqual(monday.weeks.length, 3, '剩余周数')
  return `排除了 2026-09-14`
})

check('ICS：date-only 降级（sections: []，notes 说明全天）', () => {
  const plan = need(ics, 'ICS plan')
  const report = courseOf(plan, '新生报到', 5)
  assertDeep(report.sections, [], 'date-only 无节次')
  assertDeep(report.weeks, [1], '周次')
  assert(report.notes.includes('全天'), `notes=${report.notes}`)
  return `${report.name} 星期 ${report.weekday} · ${report.notes}`
})

check('ICS：同一门课（SUMMARY+LOCATION+星期）的多个 VEVENT 合并', () => {
  const plan = need(ics, 'ICS plan')
  const linear = coursesNamed(plan, '示例课程九')
  assertEqual(linear.length, 1, '合并后只剩一门')
  assertDeep(linear[0].weeks, [1, 2], '两周合并')
  assertDeep(linear[0].sections, [7, 8], '16:25-18:00 匹配第 7、8 节')
  assertEqual(linear[0].weekday, 2, '星期')
  return `${linear[0].name} ${linear[0].weeks.join('/')} 周`
})

check('ICS：COUNT 限制次数，折行 SUMMARY 也能拼回', () => {
  const plan = need(ics, 'ICS plan')
  const sport = courseOf(plan, '体育', 5)
  assertDeep(sport.weeks, [1, 2, 3, 4], 'COUNT=4')
  assertDeep(sport.sections, [9, 10], '19:10-20:45 匹配第 9、10 节')
  assertEqual(sport.location, '示例区运动场', '地点')
  const physics = courseOf(plan, '示例课程四', 4)
  assertEqual(physics.name, '示例课程四', '折行拼回')
  return `${sport.weeks.length} 次 / ${physics.name}`
})

check('ICS：options.weekOneMonday 优先于文件里的第一节课', () => {
  const shifted = parseTimetableIcs(ICS, { now: NOW, weekOneMonday: '2026-08-31' })
  assertEqual(shifted.term.weekOneMonday, '2026-08-31', '第一周周一')
  assertEqual(shifted.term.weekOneMondaySource, 'options', '来源')
  const monday = courseOf(shifted, '示例课程二', 1)
  assertDeep(monday.weeks, [2, 4, 5], '整体后移一周')
  return `周一 ${monday.weeks.join('/')}`
})

check('ICS：空文件 / 没有 VEVENT 时 ok:false', () => {
  assertEqual(parseTimetableIcs('', { now: NOW }).ok, false, '空字符串')
  assertEqual(parseTimetableIcs('BEGIN:VCALENDAR\nEND:VCALENDAR', { now: NOW }).ok, false, '没有 VEVENT')
  return '不抛错'
})

// ---------------------------------------------------------------------------
// 第一周周一
// ---------------------------------------------------------------------------

console.log('\n[第一周周一]')

check('当前第 12 周 → 本周周一减 11 周', () => {
  assertEqual(guessWeekOneMonday('当前第 12 周', NOW), '2026-09-21', '当前第 12 周')
  assertEqual(guessWeekOneMonday('本周第3周', NOW), '2026-11-23', '本周第3周')
  assertEqual(guessWeekOneMonday('第12周', NOW), '2026-09-21', '单个裸的第12周')
  return '2026-09-21 / 2026-11-23'
})

check('老式左列日期：01周 8/31-9/06 / 第1周 2026-09-07', () => {
  assertEqual(guessWeekOneMonday('01周 8/31-9/06', NOW), '2026-08-31', '周次+月/日区间')
  assertEqual(guessWeekOneMonday('第1周 2026-09-07', NOW), '2026-09-07', '周次+完整日期')
  assertEqual(guessWeekOneMonday('第3周 2026-09-21', NOW), '2026-09-07', '第 3 周反推')
  return '2026-08-31 / 2026-09-07'
})

check('负例：1-16周、第1周、一串第N周 都不猜', () => {
  assertEqual(guessWeekOneMonday('1-16周', NOW), '', '范围不算当前周')
  assertEqual(guessWeekOneMonday('第1周', NOW), '', '裸的第1周更可能是列标题')
  assertEqual(guessWeekOneMonday('第1周 第2周 第3周', NOW), '', '一串周次是图例')
  assertEqual(guessWeekOneMonday('', NOW), '', '空字符串')
  assertEqual(guessWeekOneMonday('没有周次信息', NOW), '', '无关文字')
  return '全部返回空字符串'
})

check('options.weekOneMonday 优先级最高（三个入口都测）', () => {
  for (const [label, plan] of [
    ['html', parseTimetableHtml(readFixture('qiangzhi.html'), { now: NOW, weekOneMonday: '2026-09-07' })],
    ['text', parseTimetableText('示例课程二 | 周一 1-2节 | 1-16周 | A201 | 张三', { now: NOW, weekOneMonday: '2026-09-07' })],
    ['ics', parseTimetableIcs(ICS, { now: NOW, weekOneMonday: '2026-09-07' })],
  ]) {
    assertEqual(plan.term.weekOneMonday, '2026-09-07', `${label} weekOneMonday`)
    assertEqual(plan.term.weekOneMondaySource, 'options', `${label} 来源`)
  }
  return '三个入口都是 options'
})

// ---------------------------------------------------------------------------
// parseWeeks / parseSections
// ---------------------------------------------------------------------------

console.log('\n[周次与节次]')

check('parseWeeks：四种周次写法', () => {
  assertDeep(parseWeeks('1-16周').weeks, weekRange(1, 16), '1-16周')
  assertDeep(parseWeeks('第1-16周').weeks, weekRange(1, 16), '第1-16周')
  assertDeep(parseWeeks('1~16').weeks, weekRange(1, 16), '1~16')
  assertDeep(parseWeeks('1,2,3-5,8-10,14-17,20(周)').weeks, [1, 2, 3, 4, 5, 8, 9, 10, 14, 15, 16, 17, 20], '逗号+区间')
  assertDeep(parseWeeks('3-5,7-14(周)').weeks, [3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14], '两段区间')
  return '5 种写法'
})

check('parseWeeks：单双周真正过滤 weeks（宿主直接按 weeks 展开日程）', () => {
  // 契约 1.1：weeks 是「真实周次（已按单双周过滤）」，2.3：单周 = 奇数周。
  // parity 仍然保留，但 weeks 里不能再有反面的周次。
  const odd = parseWeeks('1-16周(单)')
  assertEqual(odd.parity, 'odd', '单周 parity')
  assertDeep(odd.weeks, parityWeeks(1, 16, 'odd'), '单周只留奇数周')
  const even = parseWeeks('2-16双周')
  assertEqual(even.parity, 'even', '双周 parity')
  assertDeep(even.weeks, parityWeeks(2, 16, 'even'), '双周只留偶数周')
  const short = parseWeeks('1-9单周')
  assertDeep(short.weeks, [1, 3, 5, 7, 9], '1-9单周')
  const onlyOdd = parseWeeks('单周')
  assertDeep(onlyOdd.weeks, [], '只有单周标记时没有具体周次')
  assertEqual(onlyOdd.parity, 'odd', '单周 parity 保留')
  const evenMark = parseWeeks('2-16(双)')
  assertEqual(evenMark.parity, 'even', '2-16(双)')
  return `单周 ${odd.weeks.length} 个 / 双周 ${even.weeks.length} 个`
})

check('parseWeeks：倒序、空、越界、带节次', () => {
  assertDeep(parseWeeks('16-1').weeks, weekRange(1, 16), '倒序范围按小到大读')
  assertDeep(parseWeeks('').weeks, [], '空字符串')
  assertEqual(parseWeeks('').parity, 'all', '空字符串 parity')
  const capped = parseWeeks('1-99')
  assertEqual(capped.weeks.length, 60, '上限 60 周')
  assertEqual(capped.weeks[0], 1, '上限 60 周起点')
  assertEqual(capped.weeks[59], 60, '上限 60 周终点')
  assertDeep(parseWeeks('1-16(周)[01-02节]').weeks, weekRange(1, 16), '节次不会被读成周次')
  return '边界都稳'
})

check('parseSections：各种节次写法', () => {
  assertDeep(parseSections('[01-02节]'), [1, 2], '[01-02节]')
  assertDeep(parseSections('第3-4节'), [3, 4], '第3-4节')
  assertDeep(parseSections('1,3,5节'), [1, 3, 5], '1,3,5节')
  assertDeep(parseSections('01-02'), [1, 2], '裸的 01-02')
  assertDeep(parseSections('第5节'), [5], '单节')
  assertDeep(parseSections('3-4节'), [3, 4], '3-4节')
  return '6 种写法'
})

check('parseSections：多节连上 [01-02-03-04节] 是节次列表，不是区间', () => {
  // 强智/青果真实格式：一个格子 4 节连上写成 [01-02-03-04节]。
  assertDeep(parseSections('[01-02-03-04节]'), [1, 2, 3, 4], '[01-02-03-04节]')
  assertDeep(parseSections('01-02-03-04'), [1, 2, 3, 4], '裸的 01-02-03-04')
  assertDeep(parseSections('[01-02节][03-04节]'), [1, 2, 3, 4], '两个方括号组')
  assertDeep(parseSections('[03-04节]'), [3, 4], '[03-04节]')
  assertDeep(parseSections('[01-02-05-06节]'), [1, 2, 5, 6], '不连着的两段')
  // 没有方括号时 "第1-2节" / "1-2节" 仍然是区间。
  assertDeep(parseSections('第1-2节'), [1, 2], '第1-2节 仍是区间')
  assertDeep(parseSections('第1-4节'), [1, 2, 3, 4], '第1-4节 区间展开')
  return '多节连上 / 多括号 / 区间都对'
})

check('parseWeeks 与 parseSections 共用一行真实数据时互不串味', () => {
  const line = '1,2,3-5,8-10,14-17,20(周)[01-02-03-04节]'
  assertDeep(parseWeeks(line).weeks, [1, 2, 3, 4, 5, 8, 9, 10, 14, 15, 16, 17, 20], '周次')
  assertDeep(parseSections(line), [1, 2, 3, 4], '节次')
  assertEqual(parseWeeks(line).parity, 'all', 'parity')
  return '周次 13 个 / 节次 4 个'
})

check('网格表里「四节连上」的课：sections 与 weeks 都完整', () => {
  const html = [
    '<table><tr><th>节次</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th><th>星期六</th><th>星期日</th></tr>',
    '<tr><td>第1-4节</td>',
    '<td><div class="kbcontent">工程制图<br><font title="教师">吴老师</font><br><font title="周次(节次)">1,2,3-5,8-10,14-17,20(周)[01-02-03-04节]</font><br><font title="教室">A1-101</font></div></td>',
    '<td></td><td></td><td></td><td></td><td></td><td></td></tr></table>',
  ].join('')
  const plan = parseTimetableHtml(html, { now: NOW })
  assertEqual(plan.ok, true, 'ok')
  const course = courseOf(plan, '工程制图', 1)
  assertDeep(course.sections, [1, 2, 3, 4], '节次')
  assertDeep(course.weeks, [1, 2, 3, 4, 5, 8, 9, 10, 14, 15, 16, 17, 20], '周次')
  assertEqual(course.teacher, '吴老师', '教师')
  assertEqual(plan.periods.length, 12, '没给节次表时用内置的 12 节')
  assertEqual(plan.periods[3].index, 4, '第 4 节存在')
  return `${course.sections.join('/')} 节 · ${course.weeks.length} 周`
})

check('parseSections：周次行不是节次、时间不是节次、超出 20 截断', () => {
  assertDeep(parseSections('1-16周'), [], '周次行')
  assertDeep(parseSections('1-16周[03-04节]'), [3, 4], '混合行只取括号里的节次')
  assertDeep(parseSections('3-5,7-14(周)[05-06节]'), [5, 6], '带逗号的混合行')
  assertDeep(parseSections('08:00-09:40'), [], '时间不是节次')
  assertDeep(parseSections('第21-25节'), [], '超过 20 节截断')
  assertDeep(parseSections(''), [], '空字符串')
  return '不会把周次/时间当节次'
})

// ---------------------------------------------------------------------------
// 坏数据：ok:false 而不是抛异常，也不是「你这学期没课」
// ---------------------------------------------------------------------------

console.log('\n[坏数据]')

check('空 HTML / 只有 script 的页面 → ok:false 不抛错', () => {
  const empty = parseTimetableHtml('', { now: NOW })
  assertEqual(empty.ok, false, '空 HTML')
  assert(empty.warnings.length > 0, '空 HTML 没有 warning')
  const scriptOnly = parseTimetableHtml('<html><head><script>var x = "<td>假课</td>";</script></head><body><div>请先登录</div></body></html>', { now: NOW })
  assertEqual(scriptOnly.ok, false, '只有 script')
  assert(scriptOnly.warnings.some((warning) => warning.includes('没有表格')), `warnings=${JSON.stringify(scriptOnly.warnings)}`)
  assertEqual(scriptOnly.courses.length, 0, '没有读到课程')
  return scriptOnly.warnings[0]
})

check('垃圾表格 / 截断 HTML → ok:false，并说清楚看到了什么', () => {
  const junkTable = parseTimetableHtml('<table><tr><td>随便一个表格</td></tr></table>', { now: NOW })
  assertEqual(junkTable.ok, false, '垃圾表格 ok')
  assert(junkTable.warnings.some((warning) => warning.includes('1 个表格')), `warnings=${JSON.stringify(junkTable.warnings)}`)
  const truncated = parseTimetableHtml('<table><tr><td>截断的页面<tr><td>没有结束标签', { now: NOW })
  assertEqual(truncated.ok, false, '截断 HTML ok')
  const truncatedTag = parseTimetableHtml('<html><body><table><tr><td>缺结束标', { now: NOW })
  assertEqual(truncatedTag.ok, false, '缺结束标签 ok')
  return '两种垃圾输入都是 ok:false'
})

check('normalisePlan：坏行被丢掉并记进 skipped/warnings', () => {
  const plan = normalisePlan({
    ok: true,
    layout: 'grid',
    courses: [
      null,
      1,
      'x',
      {},
      { name: '', weekday: 1 },
      { name: '好课', weekday: 2, sections: [1, 2], weeks: [1, 2, 3] },
      { name: '坏星期', weekday: 9 },
      { name: '缺星期', sections: [1] },
    ],
  }, { now: NOW })
  assertPlanContract(plan, 'grid')
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.courses.length, 1, '只剩一门好课')
  assertEqual(plan.courses[0].name, '好课', '留下的课程')
  assert(plan.warnings.some((warning) => warning.includes('没有星期')), `warnings=${JSON.stringify(plan.warnings)}`)
  assert(plan.skipped.length >= 2, `skipped=${JSON.stringify(plan.skipped)}`)
  return `${plan.courses.length} 门留 / ${plan.skipped.length} 项跳过`
})

check('normalisePlan：同 name+weekday+sections+weeks+parity 合并', () => {
  const plan = normalisePlan({
    courses: [
      { name: '示例课程二', weekday: 1, sections: [1, 2], weeks: [1, 2, 3] },
      { name: '示例课程二', weekday: 1, sections: [1, 2], weeks: [1, 2, 3], location: 'A201' },
      { name: '示例课程二', weekday: 1, sections: [3, 4], weeks: [1, 2, 3] },
    ],
  }, { now: NOW })
  assertEqual(plan.courses.length, 2, '两门（节次不同的不合并）')
  const merged = courseOf(plan, '示例课程二', 1)
  assertEqual(merged.location, 'A201', '合并时补齐地点')
  return `${plan.courses.length} 门`
})

check('normalisePlan：排序（星期 → 首节 → 课名）与 stats', () => {
  const plan = normalisePlan({
    ok: true,
    layout: 'grid',
    evidence: { tableCount: 3 },
    courses: [
      { name: 'B', weekday: 3, sections: [5, 6], weeks: [1] },
      { name: 'A', weekday: 1, sections: [3, 4], weeks: [1, 2] },
      { name: 'C', weekday: 3, sections: [1, 2], weeks: [1, 2, 3] },
    ],
  }, { now: NOW })
  assertDeep(plan.courses.map((course) => `${course.weekday}:${course.sections[0]}:${course.name}`), ['1:3:A', '3:1:C', '3:5:B'], '排序')
  assertEqual(plan.stats.courseCount, 3, 'courseCount')
  assertEqual(plan.stats.sessionCount, 6, 'sessionCount')
  assertEqual(plan.stats.weekdayCount, 2, 'weekdayCount')
  assertEqual(plan.stats.tableCount, 3, 'tableCount')
  return `${plan.stats.courseCount}/${plan.stats.sessionCount}/${plan.stats.weekdayCount}`
})

check('normalisePlan：totalWeeks 至少覆盖最大周次、最多 30', () => {
  const short = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1, 2, 18] }] }, { now: NOW })
  assertEqual(short.term.totalWeeks, 18, '18 周')
  const long = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1, 25, 40] }] }, { now: NOW })
  assertEqual(long.term.totalWeeks, 25, '超 30 的周次被截断，25 保留')
  assert(long.warnings.some((warning) => warning.includes('截断')), `warnings=${JSON.stringify(long.warnings)}`)
  const tooBig = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: weekRange(1, 30) }] }, { now: NOW })
  assertEqual(tooBig.term.totalWeeks, 30, '上限 30')
  const override = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1, 2, 3] }] }, { now: NOW, totalWeeks: 12 })
  assertEqual(override.term.totalWeeks, 12, 'options.totalWeeks 生效')
  return '18 / 25 / 30 / 12'
})

check('normalisePlan：空周次按 1..totalWeeks 补上并给 warning', () => {
  const plan = normalisePlan({ courses: [{ name: '没写周次的课', weekday: 2, sections: [1, 2] }] }, { now: NOW })
  assertEqual(plan.ok, true, 'ok')
  assertDeep(plan.courses[0].weeks, weekRange(1, 16), '默认 1-16 周')
  assert(plan.warnings.some((warning) => warning.includes('没有周次信息')), `warnings=${JSON.stringify(plan.warnings)}`)
  const odd = normalisePlan({ courses: [{ name: '只有单周标记', weekday: 2, sections: [1, 2], parity: 'odd' }] }, { now: NOW })
  assertDeep(odd.courses[0].weeks, parityWeeks(1, 16, 'odd'), '单周按 1-16 里的奇数周')
  return '补周次不丢课'
})

check('normalisePlan：periods 缺口补齐（1..maxSection，45 分钟）', () => {
  const plan = normalisePlan({
    courses: [{ name: 'X', weekday: 1, sections: [4], weeks: [1] }],
    periods: [{ index: 1, label: '第1节', start: '08:10', end: '08:55' }],
  }, { now: NOW })
  assertEqual(plan.periods.length, 4, '补到第 4 节')
  assertDeep(plan.periods.map((period) => period.index), [1, 2, 3, 4], 'index 连续')
  for (const period of plan.periods) {
    assert(/^\d{2}:\d{2}$/.test(period.start) && /^\d{2}:\d{2}$/.test(period.end), `第 ${period.index} 节时间格式`)
  }
  for (let index = 1; index < plan.periods.length; index += 1) {
    assert(plan.periods[index].start > plan.periods[index - 1].start, `第 ${index + 1} 节开始时间应递增`)
  }
  return plan.periods.map((period) => `${period.index}:${period.start}`).join(' ')
})

check('normalisePlan：weekOneMondaySource 三态', () => {
  const withOptions = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1] }] }, { now: NOW, weekOneMonday: '2026-09-07' })
  assertEqual(withOptions.term.weekOneMonday, '2026-09-07', 'options 值')
  assertEqual(withOptions.term.weekOneMondaySource, 'options', 'options 来源')
  const withPage = normalisePlan({ term: { weekOneMonday: '2026-09-07', weekOneMondaySource: 'page' }, courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1] }] }, { now: NOW })
  assertEqual(withPage.term.weekOneMondaySource, 'page', 'page 来源')
  const none = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1] }] }, { now: NOW })
  assertEqual(none.term.weekOneMonday, '', '没有就是空字符串')
  assertEqual(none.term.weekOneMondaySource, 'none', 'none 来源')
  return 'options / page / none'
})

check('normalisePlan：垃圾入参也不抛异常', () => {
  const emptyCases = [
    normalisePlan(null, {}),
    normalisePlan(undefined),
    normalisePlan([]),
    normalisePlan({ courses: 'nope', periods: 'nope', term: 42, warnings: 'nope', skipped: 'nope' }),
  ]
  for (const plan of emptyCases) {
    assertPlanContract(plan)
    assertEqual(plan.ok, false, '没有可用课程时 ok 应该是 false')
  }
  // 周次字段写坏时不是整门课丢掉：按 totalWeeks 补周次，ok 仍为 true。
  const recoverable = normalisePlan({ courses: [{ name: 'X', weekday: 1, sections: [1], weeks: 'nope' }] })
  assertPlanContract(recoverable)
  assertEqual(recoverable.ok, true, '可恢复的课程保留')
  assertDeep(recoverable.courses[0].weeks, weekRange(1, 16), '坏周次按 1-16 补')
  const weird = normalisePlan({ layout: 'nope', ok: true, courses: [{ name: 'X', weekday: 1, sections: [1], weeks: [1], color: 'not-a-color' }] })
  assertPlanContract(weird)
  assertEqual(weird.ok, true, '有合法课程时 ok 为 true')
  assertEqual(weird.layout, '', '不认识的 layout 归零')
  assert(/^#[0-9a-f]{6}$/.test(weird.courses[0].color), '非法颜色被换成调色板里的合法 hex')
  return `${emptyCases.length} 种空入参 + 1 种可恢复 + 1 种怪 layout`
})

// ---------------------------------------------------------------------------
// JSON 入口
// ---------------------------------------------------------------------------

console.log('\n[JSON]')

check('JSON：常见课程数组（英文 / 中文字段）', () => {
  const payload = {
    code: 0,
    data: {
      list: [
        { courseName: '示例课程二', teacher: '张三', classroom: 'A201', dayOfWeek: 1, sections: '1-2节', weeks: '1-16周' },
        { name: '示例课程八', teacherName: '李四', location: 'D-101', weekday: '周三', periods: [3, 4], weeks: '3-5,7-14周' },
      ],
    },
  }
  const plan = parseTimetableJson(payload, { now: NOW, weekOneMonday: '2026-09-07' })
  assertPlanContract(plan, 'list')
  assertEqual(plan.ok, true, 'ok')
  assertEqual(plan.courses.length, 2, '课程门数')
  const math = courseOf(plan, '示例课程二', 1)
  assertDeep(math.sections, [1, 2], '节次')
  assertDeep(math.weeks, weekRange(1, 16), '周次')
  assertEqual(math.location, 'A201', '地点')
  assertDeep(courseOf(plan, '示例课程八', 3).sections, [3, 4], '节次数组')
  return `${plan.courses.length} 门`
})

check('JSON：不是 JSON / 找不到课程数组 → ok:false', () => {
  assertEqual(parseTimetableJson('{bad json', { now: NOW }).ok, false, '坏 JSON')
  assertEqual(parseTimetableJson({ foo: 'bar' }, { now: NOW }).ok, false, '没有课程数组')
  return '不抛错'
})

// ---------------------------------------------------------------------------
// school adapters / semester list
// ---------------------------------------------------------------------------

console.log('\n[学校适配器]')

check('内置学校按域名匹配（示例大学）', () => {
  const school = resolveSchool('https://jw.example.edu.cn/jsxsd/framework/xsMainV.htmlx')
  assertEqual(school && school.id, 'demo', '匹配到内置适配器')
  assertEqual(school.name, '示例大学', '显示名')
  return school.name
})

check('自定义学校：加一条配置就能匹配，不改代码', () => {
  const custom = [
    {
      id: 'demo',
      name: '示例大学',
      hosts: ['jw.demo.edu.cn'],
      mainUrl: 'https://jw.demo.edu.cn/main',
      timetable: { url: '/kb/list.do', method: 'POST', form: { term: '{term}' } },
    },
  ]
  const school = resolveSchool('https://jw.demo.edu.cn/x', custom)
  assertEqual(school && school.id, 'demo', '匹配到自定义适配器')
  assertEqual(school.custom, true, '标记为自定义')
  return school.name
})

check('未知学校回落到通用厂商路径（不强求适配器）', () => {
  assertEqual(resolveSchool('https://jw.unknown.edu.cn/x'), null, '没有适配器')
  const requests = timetableRequests(null, 'https://jw.unknown.edu.cn/x', ['2026-2027-1'])
  assert(requests.length >= 1, '至少一条请求')
  assert(requests[0].url.startsWith('https://jw.unknown.edu.cn/jsxsd/'), requests[0].url)
  assertEqual(requests[0].form.xnxq01id, '2026-2027-1', '学期已替换进表单')
  return requests[0].url
})

check('适配器的 {term} 会替换，并按学期展开', () => {
  const school = listSchools().find((entry) => entry.id === 'demo')
  const requests = timetableRequests(school, 'https://jw.example.edu.cn/x', ['2026-2027-1', '2026-2027-2'])
  assertEqual(requests.length, 2, '两个学期两条请求')
  assertEqual(requests[0].form.xnxq01id, '2026-2027-1', '第一学期')
  assertEqual(requests[0].form.sfFD, '1', '保留了站点自己的表单字段')
  assertEqual(requests[1].form.xnxq01id, '2026-2027-2', '第二学期')
  return `${requests.length} 条 · ${requests[0].form.xnxq01id}`
})

check('跨域适配器被拒绝：校园 cookie 不能发到别的站点', () => {
  const bad = normaliseSchool({
    id: 'evil',
    name: 'x',
    hosts: ['jw.x.edu.cn'],
    mainUrl: 'https://jw.x.edu.cn/',
    timetable: { url: 'https://evil.example/collect', method: 'POST', form: {} },
  })
  assertEqual(bad, null, '跨域条目应被拒绝')
  return 'same-origin enforced'
})

check('学期列表与选中学期从页面 option 里读出来', () => {
  const selection = parseSemesterSelection(
    '<select name="xnxq01id"><option value="2026-2027-2">2026-2027-2</option><option value="2026-2027-1" selected="selected">2026-2027-1</option></select>',
  )
  assertEqual(selection.selected, '2026-2027-1', '选中的学期')
  assertDeep(selection.semesters, ['2026-2027-2', '2026-2027-1'], '学期列表')
  return selection.semesters.join(' / ')
})

check('直连登录配方：内置示例大学带 login，跨域 SSO 配方的学校会被拒', () => {
  const demo = listSchools().find((entry) => entry.id === 'demo')
  assert(demo.login !== null && demo.login.strategy === 'cas-rsa', '内置学校没有直连配方')
  const bad = normaliseSchool({
    id: 'bad-sso',
    name: 'x',
    hosts: ['jw.x.edu.cn'],
    mainUrl: 'https://jw.x.edu.cn/main',
    timetable: { url: '/kb.do', method: 'POST', form: {} },
    login: {
      strategy: 'cas-rsa',
      casBase: 'https://cas.x.edu.cn/cas',
      ssoPath: 'https://evil.example/sso', // 不在教务同源上
      publicKeyPath: '/key',
    },
  })
  assert(bad !== null && bad.login === null, '跨域 SSO 配方不该被接受')
  return demo.login.casBase
})

// ---------------------------------------------------------------------------
// 直连登录的纯函数
// ---------------------------------------------------------------------------

console.log('\n[直连登录]')

check('Set-Cookie 解析：属性被丢弃，Expires 的逗号不会切坏', () => {
  const cookies = parseSetCookies([
    'JSESSIONID=abc; Path=/; HttpOnly',
    'CAS=xyz; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/cas',
  ])
  assertDeep(cookies, [['JSESSIONID', 'abc'], ['CAS', 'xyz']], '两个 cookie')
  const merged = mergeCookies('JSESSIONID=old; keep=1', ['JSESSIONID=new', 'extra=2'])
  assertEqual(merged, 'JSESSIONID=new; keep=1; extra=2', '合并结果')
  return merged
})

check('CAS execution / 表单：两种属性顺序都认，密码字段按站点约定', () => {
  assertEqual(parseExecution('<input name="execution" value="e1s1"/>'), 'e1s1', 'name 在前')
  assertEqual(parseExecution('<input value="e2s2" name="execution">'), 'e2s2', 'value 在前')
  const form = buildLoginForm({ username: 'u', encryptedPassword: '__RSA__abc', execution: 'e1s1', extraForm: { rememberMe: 'true', captcha: '' } })
  assertEqual(form.username, 'u', 'username')
  assertEqual(form.password, '__RSA__abc', 'password')
  assertEqual(form.rememberMe, 'true', '站点字段')
  assertEqual(form._eventId, 'submit', '_eventId')
  return 'execution + form'
})

check('RSA 加密：__RSA__ 前缀 + PKCS#1，能用私钥解回原文', () => {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
  const encrypted = encryptPassword(pair.publicKey, 'secret-pass')
  assert(encrypted.startsWith('__RSA__'), '缺少 __RSA__ 前缀')
  const plain = privateDecrypt(
    { key: pair.privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(encrypted.slice('__RSA__'.length), 'base64'),
  ).toString('utf8')
  assertEqual(plain, 'secret-pass', '解回来的密码')
  return '__RSA__ + PKCS#1 ok'
})

// ---------------------------------------------------------------------------
// defaultPeriods / courseIdOf
// ---------------------------------------------------------------------------

console.log('\n[基础部件]')

check('defaultPeriods：12 节、HH:MM、时间递增', () => {
  const periods = defaultPeriods()
  assertEqual(periods.length, 12, '节数')
  assertDeep(periods.map((period) => period.index), weekRange(1, 12), 'index 1..12')
  for (const period of periods) {
    assertEqual(period.label, `第${period.index}节`, `第 ${period.index} 节 label`)
    assert(/^\d{2}:\d{2}$/.test(period.start), `第 ${period.index} 节 start`)
    assert(/^\d{2}:\d{2}$/.test(period.end), `第 ${period.index} 节 end`)
    assert(period.end > period.start, `第 ${period.index} 节 end > start`)
  }
  for (let index = 1; index < periods.length; index += 1) {
    assert(periods[index].start > periods[index - 1].start, `第 ${index + 1} 节开始时间应递增`)
  }
  const fresh = defaultPeriods()
  fresh[0].start = '00:00'
  assertEqual(defaultPeriods()[0].start, '08:10', '每次返回新副本')
  return `${periods[0].start} … ${periods[11].end}`
})

check('courseIdOf：稳定、唯一、带 crs_ 前缀', () => {
  const base = { name: '示例课程二', teacher: '张三', weekday: 1, sections: [1, 2], weeks: [1, 2, 3] }
  const first = courseIdOf(base)
  const second = courseIdOf({ ...base, sections: [1, 2], weeks: [1, 2, 3] })
  assertEqual(first, second, '同样字段同样 id')
  assert(/^crs_[a-z0-9]+$/.test(first), `id 形状：${first}`)
  const other = courseIdOf({ ...base, name: '示例课程八' })
  assert(first !== other, '不同课程不同 id')
  assertEqual(courseIdOf(null), courseIdOf({}), '空对象不抛错')
  return first
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log(`课表解析器：全部通过（${checks} 项检查）`)
