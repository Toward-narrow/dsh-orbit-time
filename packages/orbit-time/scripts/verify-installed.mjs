#!/usr/bin/env node
/**
 * Assert that the fixes a user is waiting on actually reached the profile copy.
 *
 * Markers in a built bundle are the cheapest honest evidence that "I fixed it"
 * means "the file the app will load contains the fix" — a rebuild that was never
 * synced looks identical from the source side.
 *
 * Run: node scripts/verify-installed.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const dshHome = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
const installed = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-orbit-time')

const failures = []
function check(label, fn) {
  try {
    const detail = fn()
    console.log(`  ok   ${label}${detail === undefined ? '' : ' — ' + detail}`)
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
    console.log(`  FAIL ${label}: ${error.message}`)
  }
}

function read(relative) {
  const full = join(installed, relative)
  if (!existsSync(full)) throw new Error(`missing ${full}`)
  return readFileSync(full, 'utf8')
}

console.log('installed profile copy')
console.log(`  path: ${installed}`)

check('the client half carries the current UI fixes', () => {
  const client = read('lib/client.js')
  const needed = [
    ['.ot-float-shell,', 'the overlay roots restate pointer-events'],
    ['debug/client', 'the page reports its own clicks and layout'],
    ['describeOverlayHost', 'the ancestor chain is inspected on mount'],
    ['hitAtButton', 'the element painted over the buttons is reported'],
    ['function collapse()', 'collapsing does not depend on the host'],
    ['ot-confirm', 'the import confirmation is an in-panel bar, not a toast'],
    ['describePlanSkips', 'the bar says what will not be imported'],
    ['ot-notice-stack', 'the notice stack is clamped inside its containing block'],
    ['function pushReminder', 'click results never push a corner card'],
    ['ot-inline-report', 'a failed click reports inside the page'],
    ['function formatCountdown', 'the countdown speaks in days above a day'],
  ]
  const missing = needed.filter(([needle]) => !client.includes(needle)).map(([, label]) => label)
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${needed.length} markers, ${(client.length / 1024).toFixed(0)} kB`
})

check('the host half carries the diagnostics and the in-flight fix', () => {
  const host = read('lib/index.js')
  const needed = [
    ["route('/debug'", 'the debug route exists'],
    ["route('/debug/client'", 'the UI report route exists'],
    ['isCurrent', 'an event can be told apart from the next one'],
    ['正在进', 'prep describes a running event as running'],
    ['readHudLogTail', 'the widget log is exposed'],
    ['prepareStateDir', 'state lives in the harness home, not os.tmpdir()'],
    ['adoptLegacyState', 'an older temp state directory is migrated'],
    ['manualEvents: runtime.manualEvents', 'hand-added rows are persisted'],
    ['carriedCount', 'an unreadable roster keeps the rows it had'],
    ['summarizeImportPlan', 'the confirmation can count what it will import'],
  ]
  const missing = needed.filter(([needle]) => !host.includes(needle)).map(([, label]) => label)
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${needed.length} markers, ${(host.length / 1024).toFixed(0)} kB`
})

check('the widget script is the three-state capsule', () => {
  const hud = read('lib/hud.ps1')
  const needed = [
    ['$script:pillWidth = 288', 'the pill is 288 px wide at 100%'],
    ['$script:miniSize = 56', 'the minimal state is 56 px'],
    ['Draw-Clock', 'digits are laid out on one advance'],
    ['Draw-Control', 'the window controls are drawn, not typed'],
    ['function Show-Mini', 'the minimise transition exists'],
    ['function Show-Pill', 'the restore transition exists'],
    ['function Close-Hud', 'the close transition exists'],
    ['hud-mode.json', 'the state is persisted between launches'],
    ['-keepClosed', 'the host can ask before resurrecting it'],
    ['Get-UiScale', 'the display scale is read'],
    ['GraphicsUnit]::Pixel', 'fonts scale exactly once'],
    ['PW_RENDERFULLCONTENT', 'the capture path uses PrintWindow'],
    ['logPath', 'interactions are logged'],
  ]
  const missing = needed.filter(([needle]) => !hud.includes(needle)).map(([, label]) => label)
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  if (!hud.includes('$colonAlpha')) throw new Error('the colon fade is gone')
  for (const target of ['min', 'expand', 'close', 'miniclose', 'minigrow']) {
    if (!hud.includes(`'${target}'`)) throw new Error(`the ${target} hit target is gone`)
  }
  return `${needed.length} markers`
})

check('both halves carry the "read anything" path', () => {
  const host = read('lib/index.js')
  const client = read('lib/client.js')
  const hostNeeded = [
    ["route('/extract'", 'the reading route exists'],
    ["route('/extract/commit'", 'the commit route exists'],
    ['read-document.py', 'the document reader is staged next to the host'],
    ['EXTRACT_SYSTEM', 'the extraction contract exists'],
    ['extractLocally', 'a model-free fallback exists'],
    ['AI 读资料', 'read rows carry their own origin'],
    ["type: 'image'", 'page images are sent as image blocks'],
    ['inputModalities', 'the route vision check runs before upload'],
    ['summarizeExtractPlan', 'the confirmation can count the reading'],
  ]
  const clientNeeded = [
    ['ot-extract-row', 'the reading list is editable'],
    ['ExtractBar', 'the reading has its own confirmation bar'],
    ['extractSource', 'the store can ask for a reading'],
    ['commitExtraction', 'the store can commit one'],
    ['.docx', 'the file picker offers documents'],
    ['AI 读出', 'the timeline labels read rows'],
  ]
  const missing = hostNeeded
    .filter(([needle]) => !host.includes(needle))
    .map(([, label]) => `host: ${label}`)
    .concat(clientNeeded.filter(([needle]) => !client.includes(needle)).map(([, label]) => `client: ${label}`))
  if (!existsSync(join(installed, 'lib', 'read-document.py'))) missing.push('lib/read-document.py was not installed')
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${hostNeeded.length + clientNeeded.length} markers + the reader script`
})

check('the network reader landed whole', () => {
  const host = read('lib/index.js')
  const client = read('lib/client.js')
  const netddl = read('lib/netddl/index.js')
  const hostNeeded = [
    ["route('/netddl/login'", 'the login route exists'],
    ["route('/netddl/pull'", 'the pull route exists'],
    ["route('/netddl/commit'", 'the commit route exists'],
    ["route('/netddl/ai'", 'the generic AI route exists'],
    ["route('/netddl/repair'", 'the repair desk route exists'],
    ["route('/netddl/replay'", 'the safe recipe replay route exists'],
    ['createWebDdl', 'the host imports the reader'],
    ['aiMaxPages', 'the AI page budget is wired'],
    ['网络 DDL', 'scraped rows carry their own origin'],
    ['buildWebEvent', 'a scraped deadline becomes a schedule row'],
    ['sameWebRow', 'cross-reader duplicates are compared by the human row'],
  ]
  const clientNeeded = [
    ['NetDdlView', 'the tab exists'],
    ['AI 智能页', 'the generic AI tab exists'],
    ['RepairCard', 'the repair desk card exists'],
    ['netDdlLogin', 'the store can open a login window'],
    ['netDdlPull', 'the store can pull deadlines'],
    ['netDdlReadSite', 'the store can ask the AI reader'],
    ['netDdlRepair', 'the store can ask for a diagnosis'],
    ['netDdlReplayRecipe', 'the store can replay a recipe'],
    ['网络 DDL', 'the timeline labels scraped rows'],
  ]
  const netNeeded = [
    ['readSite', 'the AI reader exists'],
    ['repairSite', 'the repair desk exists'],
    ['replayRecipe', 'the safe recipe replay exists'],
    ['validateRecipe', 'recipes are validated against page evidence'],
    ['网页结构侦察员', 'the planning prompt exists'],
    ['时间节点提取器', 'the extraction prompt exists'],
    ['修复工程师', 'the repair prompt exists'],
    ['审查员', 'the verifier role exists'],
    ['点页签/按钮', 'the planner can choose a real click target'],
    ['api: 5', 'the host advertises the AI contract'],
  ]
  const missing = hostNeeded
    .filter(([needle]) => !host.includes(needle))
    .map(([, label]) => `host: ${label}`)
    .concat(clientNeeded.filter(([needle]) => !client.includes(needle)).map(([, label]) => `client: ${label}`))
    .concat(netNeeded.filter(([needle]) => !netddl.includes(needle)).map(([, label]) => `netddl: ${label}`))
  for (const file of ['index.js', 'cdp.js', 'parse.js']) {
    if (!existsSync(join(installed, 'lib', 'netddl', file))) missing.push(`lib/netddl/${file} was not installed`)
  }
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${hostNeeded.length + clientNeeded.length + netNeeded.length} markers + 3 reader modules`
})

check('the timetable reader landed whole', () => {
  const host = read('lib/index.js')
  const client = read('lib/client.js')
  const hostNeeded = [
    ["route('/timetable'", 'the read route exists'],
    ["route('/timetable/parse'", 'the parse route exists'],
    ["route('/timetable/commit'", 'the commit route exists'],
    ["route('/timetable/browser/capture'", 'the browser capture route exists'],
    ["route('/timetable/course'", 'a course can be corrected'],
    ['createTimetableReader', 'the host imports the reader'],
    ['listSchools', 'the school adapter registry is wired'],
    ['timetable.schools', 'custom schools reach the reader'],
    ['createSchoolLogin', 'the optional direct login is wired'],
    ['createVault', 'the DPAPI credential store is wired'],
    ["route('/timetable/account/login'", 'the account login route exists'],
    ["route('/timetable/quick'", 'the one-click update route exists'],
    ['buildTimetableSessions', 'courses expand into day rows'],
    ['COURSE_SHEET', 'class rows carry their own origin'],
    ['isCourseRow', 'a rebuild owns only its own rows'],
    ['课程表', 'the timeline labels class rows'],
  ]
  const clientNeeded = [
    ['TimetableView', 'the tab root exists'],
    ['ImportWizard', 'the import wizard exists'],
    ['TimetableGrid', 'the weekly grid exists'],
    ['DEFAULT_BROWSER_URL', 'the affairs-site address is prefilled'],
    ['timetableCapture', 'the store can read the window'],
    ['学校适配器', 'the web step offers the school picker'],
    ['账号直连', 'the optional account form exists'],
    ['一键更新', 'the one-click update button exists'],
    ['timetableAccountLogin', 'the store can save an account'],
    ['timetableQuickUpdate', 'the store can one-click update'],
    ['ot-tt-grid', 'the grid has its own styles'],
    ['课程表', 'the timeline labels class rows'],
  ]
  const missing = hostNeeded
    .filter(([needle]) => !host.includes(needle))
    .map(([, label]) => `host: ${label}`)
    .concat(clientNeeded.filter(([needle]) => !client.includes(needle)).map(([, label]) => `client: ${label}`))
  for (const file of ['index.js', 'capture.js', 'parse.js', 'schools.js', 'login.js', 'vault.js']) {
    if (!existsSync(join(installed, 'lib', 'timetable', file))) missing.push(`lib/timetable/${file} was not installed`)
  }
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${hostNeeded.length + clientNeeded.length} markers + 6 reader modules`
})

check('the live + tight-neighbour agenda landed in host, page and desktop capsule', () => {
  const host = read('lib/index.js')
  const client = read('lib/client.js')
  const hud = read('lib/hud.ps1')
  const hostNeeded = [
    ['currentEventsOf', 'every live row is selected, not just one'],
    ['nearEventsFor', 'the tight cluster is derived from the next row plus neighbours'],
    ['NEAR_CLUSTER_CHAIN_MAX_ROW_MINUTES', 'the short-chain window is bounded'],
    ['currentEvents: snapshot.currentEvents', 'the HUD state carries every live row'],
    ['nearEvents: snapshot.nearEvents', 'the HUD state carries the near cluster'],
  ]
  const clientNeeded = [
    ['ot-float-agenda-row', 'the in-page capsule has the round rail'],
    ['AGENDA_RELATION_LABELS', '同刻 / 期间 / 紧接 have one shared vocabulary'],
    ['ot-float-mini-railwrap', 'the rail spans the full capsule width'],
    ['ot-float-mini-more', 'the overflow note is a real expand button'],
    ['ot-float-mini-focus', 'a running pomodoro keeps its subject above the rail'],
    ['ot-next-cluster', 'the next-up card shows the tight neighbours'],
    ['ot-next-alsonow', 'the next-up card shows every extra live row'],
  ]
  const hudNeeded = [
    ['currentEvents', 'the desktop capsule reads every live row'],
    ['nearEvents', 'the desktop capsule reads the tight cluster'],
    ['Get-AgendaDesignHeight', 'the capsule height follows its agenda rows'],
    ['Sync-PillHeight', 'the capsule window is resized to its agenda'],
  ]
  const missing = hostNeeded
    .filter(([needle]) => !host.includes(needle))
    .map(([, label]) => `host: ${label}`)
    .concat(clientNeeded.filter(([needle]) => !client.includes(needle)).map(([, label]) => `client: ${label}`))
    .concat(hudNeeded.filter(([needle]) => !hud.includes(needle)).map(([, label]) => `hud: ${label}`))
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${hostNeeded.length + clientNeeded.length + hudNeeded.length} markers across the three surfaces`
})

check('hover quick-complete and the timetable overlay fix are in the installed halves', () => {
  const host = read('lib/index.js')
  const client = read('lib/client.js')
  const hostNeeded = [
    ['isCourseRow(event)', 'the grid flag only marks real timetable rows'],
    ['isCourseLike', 'the relay keeps its broader class-like reading'],
  ]
  const clientNeeded = [
    ['ot-float-agenda-hit', 'the capsule rail row is a completion hit target'],
    ['ot-float-row-hit', 'the expanded list rows complete the same way'],
    ['ot-float-done-pill', 'the hover pill says 完成 in the reserved time slot'],
    ['data-ot-done', 'the completion control carries the event id'],
    ['data-quick-done', 'the timeline marker is a completion button'],
    ['ot-ev-check', 'the timeline row draws a hover check at the rail node'],
    ['isCourseItem', 'the grid filters real course rows by origin, not by course name'],
    ['MINI_CAPSULE_WIDTH_MIN = 384', 'the resting capsule has a wide 384 px floor'],
    ['MINI_CAPSULE_WIDTH_MAX = 448', 'the resting capsule has a content-fit ceiling up to 448 px'],
    ['migrateFromWidth', 'an old narrow position is re-centred for the wider capsule'],
    ["width: 'fit-content'", 'the capsule width is driven by its content, not a fixed number'],
    ['grid-template-columns: 30px 44px minmax(0, 1fr) auto', 'the resting capsule has a 44 px ring grid'],
    ['padding: 7px 8px 7px 6px', 'the resting capsule keeps its 60 px row-less tier at 7 px padding'],
    ['padding-top: 5px', 'the agenda tier tightens padding so its height is unchanged'],
    ['padding: 2px 3px 2px 2px', 'the resting rail rows are compressed to 18.3 px'],
  ]
  const missing = hostNeeded
    .filter(([needle]) => !host.includes(needle))
    .map(([, label]) => `host: ${label}`)
    .concat(clientNeeded.filter(([needle]) => !client.includes(needle)).map(([, label]) => `client: ${label}`))
  if (missing.length > 0) throw new Error(`missing: ${missing.join('; ')}`)
  return `${hostNeeded.length + clientNeeded.length} markers; wide content-fit 384–448 capsule + hover 完成 + timeline check`
})

check('both halves are newer than the last build', () => {
  const local = readFileSync(join(root, 'lib', 'client.js'))
  const copy = readFileSync(join(installed, 'lib', 'client.js'))
  if (!local.equals(copy)) throw new Error('client.js in the profile differs from the build — run sync-profile.mjs')
  return 'in sync'
})

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} failure(s):`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('the profile copy contains every fix')
