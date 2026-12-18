#!/usr/bin/env node
/**
 * Render the floating widget to a PNG so its design can be reviewed.
 *
 * A topmost layered WinForms window cannot be grabbed from the outside — a
 * screen capture of it comes back black — so `hud.ps1` takes the picture itself
 * via PrintWindow. This script just feeds it a state file and collects the
 * result, and refuses to call it a success when the frame came out empty.
 *
 * Usage:
 *   node scripts/capture-hud.mjs                       # running focus phase
 *   node scripts/capture-hud.mjs --phase=idle
 *   node scripts/capture-hud.mjs --clock=relay         # the relay third line
 *   node scripts/capture-hud.mjs --agenda=pair         # two live rows + tight next cluster
 *   node scripts/capture-hud.mjs --agenda=same         # a same-start upcoming cluster
 *   node scripts/capture-hud.mjs --agenda=overlap      # an overlapping neighbour
 *   node scripts/capture-hud.mjs --agenda=tomorrow     # tomorrow's rows, day word shown
 *   node scripts/capture-hud.mjs --out=my.png --delay=900
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`))
  return hit === undefined ? fallback : hit.slice(name.length + 3)
}

const phase = option('phase', 'focus')
const mode = option('mode', 'pill')
/**
 * Which countdown the big number is showing.
 *
 * `idle` used to mean one thing only — the pomodoro's `00:00` — and that is the
 * shape this renders to prove it is gone. The other faces are the schedule faces
 * that replaced it, and they are reviewed as pictures because the question is
 * whether the caption fits beside the number, which no assertion can answer.
 *
 * `day` is the one from the report: a row three and a half days out, which the
 * widget used to draw as `86:42` because hours were the only unit it had.
 */
const clock = option('clock', '')
/**
 * The agenda-tier scenarios.
 *
 * These are the states the host publishes once it knows every live row
 * (`currentEvents`) and the tight upcoming cluster (`nearEvents`), shaped exactly
 * as buildHudState() writes them. They exist because the interesting question is
 * a picture: do two simultaneous rows, the next class, and the relay all read as
 * one hierarchy in a 288 px capsule, and does the last title still fit?
 *
 *   pair      12:30 — 示例互评 and 示例报名 both live; 示例课程甲 is
 *             next at 14:30 and 示例报告 closely follows; relay is tomorrow.
 *   same      13:45 — nothing live; 示例例会 and 示例课程甲 both start at
 *             14:30, 示例报告 follows closely. Tests 同刻 + 紧接.
 *   overlap   17:50 — 示例报告 opens at 18:00 and 示例活动甲 starts at 18:20,
 *             before the first ends. Tests 期间.
 *   tomorrow  23:10 — the next pair is tomorrow morning, so the day word has to
 *             be in front of the start time (`明天 09:00`).
 */
const agenda = option('agenda', '')
const delayMs = Number(option('delay', '780'))
const outPath = resolve(
  option('out', join(root, 'preview', agenda !== '' ? `hud-agenda-${agenda}.png` : clock === '' ? 'hud.png' : `hud-${clock}.png`)),
)

const scratch = mkdtempSync(join(tmpdir(), 'orbit-hud-capture-'))
const statePath = join(scratch, 'hud-state.json')
const logPath = join(scratch, 'hud.log')
const scriptPath = join(root, 'lib', 'hud.ps1')

if (!existsSync(scriptPath)) {
  console.error(`hud.ps1 not found at ${scriptPath}; run the build first`)
  process.exit(1)
}

const idle = phase === 'idle'
let state = {
  publishedAt: new Date().toISOString(),
  phase,
  running: !idle,
  remainingSeconds: idle ? 0 : phase === 'focus' ? 18 * 60 + 24 : 5 * 60,
  totalSeconds: idle ? 0 : phase === 'focus' ? 25 * 60 : 5 * 60,
  // An idle widget shows what is coming up, not a finished round's subject.
  subject: idle ? '' : '示例复习',
  completedToday: 3,
  nextTitle: '示例课程三实验',
  nextMeta: '14:00 · 示例实验楼 201',
  nextMinutes: 28,
  eventCount: 7,
  eventsToday: [],
  ownerNames: ['张三'],
  excelError: null,
}

/**
 * One agenda-tier fixture, written the way buildHudState() writes its lanes.
 *
 * Every row carries the host's own compact fields (title, start, end, open,
 * timeShape, minutesUntilEnd, classroom for live rows; dayLabel, relation,
 * minutesUntilStart, timeShape, classroom for upcoming rows), because those are
 * the fields `hud.ps1` reads. The singular currentTitle / nextTitle / clock /
 * relay fields are kept too so the fixture is what a real state file looks like.
 */
function agendaState(key) {
  const base = {
    publishedAt: new Date().toISOString(),
    phase: 'idle',
    running: false,
    remainingSeconds: 0,
    totalSeconds: 0,
    subject: '',
    completedToday: 2,
    currentTitle: '',
    currentMeta: '',
    currentOpen: false,
    nextTitle: '',
    nextMeta: '',
    nextMinutes: null,
    nextPhase: null,
    eventCount: 6,
    eventsToday: [],
    ownerNames: ['张三'],
    excelError: null,
  }
  const face = (fields) => ({
    totalSeconds: 0,
    running: false,
    direction: 'down',
    marks: [],
    mark: null,
    ...fields,
  })
  if (key === 'pair') {
    return {
      ...base,
      currentTitle: '示例互评',
      currentMeta: '还剩 30 分 · 示例教室 105',
      nextTitle: '示例课程甲',
      nextMeta: '14:30–16:05 · 示例实验楼 201',
      nextMinutes: 120,
      nextPhase: 'upcoming',
      clock: face({
        mode: 'event-end', caption: '后结束', title: '示例互评', start: '',
        text: '30 分', short: '30分', tiny: '30分', scale: 'word',
        seconds: 1800, progress: 0.83,
      }),
      currentEvents: [
        { id: 'evt-fd', title: '示例互评', start: '10:00', end: '13:00', open: false, timeShape: 'span', minutesUntilEnd: 30, classroom: '示例教室 105' },
        { id: 'evt-lq', title: '示例报名', start: '10:00', end: '23:00', open: false, timeShape: 'span', minutesUntilEnd: 630, classroom: '' },
      ],
      nearEvents: [
        { id: 'evt-cz', title: '示例课程甲', start: '14:30', end: '16:05', dayLabel: '今天', relation: 'next', minutesUntilStart: 120, timeShape: 'span', classroom: '示例实验楼 201' },
        { id: 'evt-sy', title: '示例报告', start: '16:10', end: '17:00', dayLabel: '今天', relation: 'tight', minutesUntilStart: 220, timeShape: 'span', classroom: '' },
      ],
      // The relay now speaks after the *whole* occupied stretch (23:00), so the
      // next thing it can name is tomorrow morning's meeting.
      relay: {
        label: '之后',
        anchorTitle: '示例报名',
        anchorCourse: false,
        runEnd: '23:00',
        gapMinutes: 600,
        items: [
          { id: 'relay-1', title: '示例例会', start: '09:00', end: '09:30', dayLabel: '明天', minutesUntilStart: 600, timeShape: 'span', phase: 'upcoming', origin: 'import', isCourse: false, place: '示例楼 302' },
        ],
        line: '之后 明天 09:00 示例例会',
        lineShort: '之后 明天 09:00 示例',
      },
    }
  }
  if (key === 'same') {
    return {
      ...base,
      nextTitle: '示例例会',
      nextMeta: '14:30–15:00 · 会议室 A',
      nextMinutes: 45,
      nextPhase: 'upcoming',
      clock: face({
        mode: 'next', caption: '后开始', title: '示例例会', start: '14:30',
        text: '45 分', short: '45分', tiny: '45分', scale: 'word',
        seconds: 2700, progress: 0,
      }),
      currentEvents: [],
      nearEvents: [
        { id: 'evt-meet', title: '示例例会', start: '14:30', end: '15:00', dayLabel: '今天', relation: 'next', minutesUntilStart: 45, timeShape: 'span', classroom: '会议室 A' },
        { id: 'evt-cz', title: '示例课程甲', start: '14:30', end: '16:05', dayLabel: '今天', relation: 'same', minutesUntilStart: 45, timeShape: 'span', classroom: '示例实验楼 201' },
        { id: 'evt-sy', title: '示例报告', start: '16:10', end: '17:00', dayLabel: '今天', relation: 'tight', minutesUntilStart: 145, timeShape: 'span', classroom: '' },
      ],
    }
  }
  if (key === 'overlap') {
    return {
      ...base,
      nextTitle: '示例报告',
      nextMeta: '18:00–19:30 · 线上提交',
      nextMinutes: 10,
      nextPhase: 'upcoming',
      clock: face({
        mode: 'next', caption: '后开始', title: '示例报告', start: '18:00',
        text: '10 分', short: '10分', tiny: '10分', scale: 'word',
        seconds: 600, progress: 0,
      }),
      currentEvents: [],
      nearEvents: [
        { id: 'evt-report', title: '示例报告', start: '18:00', end: '19:30', dayLabel: '今天', relation: 'next', minutesUntilStart: 10, timeShape: 'span', classroom: '线上提交' },
        { id: 'evt-club', title: '示例活动甲', start: '18:20', end: '19:00', dayLabel: '今天', relation: 'overlap', minutesUntilStart: 30, timeShape: 'span', classroom: '示例楼 302' },
      ],
    }
  }
  if (key === 'tomorrow') {
    return {
      ...base,
      nextTitle: '示例例会',
      nextMeta: '明天 09:00–09:30 · 会议室 A',
      nextMinutes: 590,
      nextPhase: 'upcoming',
      clock: face({
        mode: 'next', caption: '后开始', title: '示例例会', start: '09:00',
        text: '9 小时 50 分', short: '9时50分', tiny: '9时', scale: 'word',
        seconds: 35_400, progress: 0,
      }),
      currentEvents: [],
      nearEvents: [
        { id: 'evt-meet', title: '示例例会', start: '09:00', end: '09:30', dayLabel: '明天', relation: 'next', minutesUntilStart: 590, timeShape: 'span', classroom: '会议室 A' },
        { id: 'evt-club', title: '示例活动甲', start: '09:00', end: '10:00', dayLabel: '明天', relation: 'same', minutesUntilStart: 590, timeShape: 'span', classroom: '示例楼 302' },
      ],
    }
  }
  throw new Error(`unknown agenda scenario: ${key} (try pair, same, overlap, tomorrow)`)
}

/**
 * The idle state, as the schedule sees it: a row in progress and no pomodoro.
 *
 * This is the case from the report — the capsule sat on `00:00` with "示例任务甲"
 * underneath it, so the only number on screen answered a question nobody asked.
 */
if (clock !== '') {
  state.phase = 'idle'
  state.running = false
  state.remainingSeconds = 0
  state.totalSeconds = 0
  state.subject = ''
  state.currentTitle = '示例任务甲'
  state.currentMeta = '还剩 42 分 · 示例处室'
  state.currentOpen = false
  const faces = {
    // A schedule countdown with units: the face that replaced `3:52`.
    'event-end': { mode: 'event-end', caption: '后结束', title: '示例任务甲', text: '3 小时 52 分', short: '3时52分', tiny: '3时', scale: 'word', seconds: 2530 * 6, totalSeconds: 0, progress: 0.35, running: false, direction: 'down', marks: [], mark: null },
    // The case from the report: a 12:00–18:00 block with a 15:00 meeting inside
    // it. The number counts to the meeting and the ring carries a notch at the
    // halfway point, where the arc will meet it.
    interrupt: { mode: 'interrupt', caption: '后开始', title: '示例例会', start: '15:00', text: '53 分', short: '53分', tiny: '53分', scale: 'word', seconds: 3180, totalSeconds: 0, progress: 0.35, running: false, direction: 'down', marks: [{ at: 0.5, title: '示例例会', start: '15:00', seconds: 3180, kind: 'start' }], mark: 0.5 },
    // A six-day run with a quiz inside it: the ring still has the day cells (the
    // widget draws them as a continuous arc), the number counts to the quiz.
    guard: { mode: 'guard', caption: '后开始', title: '第二章 示例课程测验', start: '13:00', when: '后天 13:00', text: '1 天 22 小时', short: '1天22时', tiny: '1天', scale: 'day', seconds: 168_780, totalSeconds: 0, progress: 1 / 6, running: false, direction: 'down', days: { index: 1, total: 6, left: 5 }, span: { title: '示例活动甲', dayIndex: 1, totalDays: 6, leftDays: 5, progress: 1 / 6, last: false }, guard: { title: '第二章 示例课程测验', start: '13:00', when: '后天 13:00', seconds: 168_780, kind: 'start' }, marks: [], mark: null },
    'event-elapsed': { mode: 'event-elapsed', caption: '已进行', title: '示例任务甲', text: '40 分', short: '40分', tiny: '40分', scale: 'word', seconds: 2400, totalSeconds: 0, progress: 0, running: false, direction: 'up', marks: [], mark: null },
    next: { mode: 'next', caption: '后开始', title: '示例交流', start: '15:30', text: '2 小时 14 分', short: '2时14分', tiny: '2时', scale: 'word', seconds: 8040, totalSeconds: 0, progress: 0, running: false, direction: 'down', marks: [], mark: null },
    idle: { mode: 'idle', caption: '空闲', title: '', text: '--:--', short: '--:--', tiny: '--:--', scale: 'none', seconds: 0, totalSeconds: 0, progress: 0, running: false, direction: 'none', marks: [], mark: null },
    // Three and a half days out: the shape that used to read `86:42`.
    day: { mode: 'next', caption: '后开始', title: '示例值班甲', text: '3 天 14 小时', short: '3天14时', tiny: '3天', scale: 'day', seconds: 3 * 86_400 + 14 * 3600, totalSeconds: 0, progress: 0, running: false, direction: 'down', marks: [], mark: null },
    // The third line: the capsule keeps its clock and subject and adds what
    // happens after this run. The host words the sentence, so the preview is
    // reviewing the layout — the small line under the subject — not the wording.
    relay: { mode: 'event-end', caption: '后结束', title: '示例课程十三', text: '1 小时 02 分', short: '1时02分', tiny: '1时', scale: 'word', seconds: 3720, totalSeconds: 0, progress: 0.42, running: false, direction: 'down', marks: [], mark: null },
  }
  state.clock = faces[clock]
  if (clock === 'day') {
    state.currentTitle = ''
    state.currentMeta = ''
    state.nextTitle = '示例值班甲'
    state.nextMeta = '07:00–07:30'
  }
  if (clock === 'next') {
    state.currentTitle = ''
    state.currentMeta = ''
    state.nextTitle = '示例交流'
    state.nextMeta = '15:30–17:00 · 会议室 A'
  }
  if (clock === 'interrupt') {
    // The block is still happening; the row inside it is what comes next. The
    // widget shows both, which is the whole point of the new face.
    state.currentTitle = '示例活动甲'
    state.currentMeta = '还剩 233 分 · 示例楼 302'
    state.nextTitle = '示例例会'
    state.nextMeta = '15:00–16:00 · 会议室 A'
  }
  if (clock === 'guard') {
    // The six-day run is the second line; the quiz is what the number counts.
    state.currentTitle = '示例活动甲'
    state.currentMeta = '第 1/6 天 · 还剩 5 天'
    state.nextTitle = '第二章 测验'
    state.nextMeta = '13:00–13:30 · 示例教室 104'
  }
  if (clock === 'idle') {
    state.currentTitle = ''
    state.currentMeta = ''
    state.nextTitle = '今天没有日程'
  }
  if (clock === 'relay') {
    // A late-afternoon class and the club review after it: the case the third
    // line exists for. `lineShort` is what the capsule draws; `line` is what the
    // panel shows, and both are worded by the host.
    // No `nextTitle`: the club review is what the relay names (it comes from a
    // source the schedule's own "next row" does not see), so the subject keeps
    // its full width instead of making room for a badge that repeats the line.
    state.currentTitle = '示例课程十三'
    state.currentMeta = '还剩 62 分 · 示例教室 104'
    state.nextTitle = ''
    state.nextMeta = ''
    state.relay = {
      label: '课后',
      anchorTitle: '示例课程十三',
      anchorCourse: true,
      runEnd: '18:00',
      gapMinutes: 70,
      items: [
        { id: 'relay-1', title: '示例活动甲', start: '19:10', end: '20:40', dayLabel: '今天', minutesUntilStart: 70, timeShape: 'clock', phase: 'upcoming', origin: 'manual', isCourse: false, place: '示例楼 302' },
      ],
      line: '课后 19:10 示例活动甲',
      lineShort: '课后 19:10 示例',
    }
  }
}
if (agenda !== '') {
  state = agendaState(agenda)
}
writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
mkdirSync(dirname(outPath), { recursive: true })

const child = spawn(
  'powershell.exe',
  [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-STA',
    '-File',
    scriptPath,
    '-statePath',
    statePath,
    '-port',
    '19387',
    '-capturePath',
    outPath,
    '-mode',
    mode,
    '-logPath',
    logPath,
  ],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ORBIT_HUD_CAPTURE_DELAY_MS: String(delayMs) } },
)

let stderr = ''
child.stderr.on('data', (chunk) => {
  stderr += chunk
})

await new Promise((done) => child.on('exit', done))

const log = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim() : ''
console.log(`capture: phase=${phase}${agenda === '' ? '' : ` agenda=${agenda}`} delay=${delayMs}ms`)
if (log !== '') for (const line of log.split(/\r?\n/)) console.log('  ' + line)

const noise = stderr
  .split(/\r?\n/)
  .filter((line) => line.trim() !== '' && !line.includes('defines no public methods'))
if (noise.length > 0) console.log('  stderr: ' + noise[0])

rmSync(scratch, { recursive: true, force: true })

if (!existsSync(outPath)) {
  console.error('FAILED: no PNG was written')
  process.exit(1)
}
const bytes = statSync(outPath).size
// A few hundred bytes means a blank frame: the same size as the widget area with
// nothing drawn in it.
if (bytes < 1200) {
  console.error(`FAILED: ${outPath} is only ${bytes} B — the frame came out blank`)
  process.exit(1)
}
console.log(`wrote ${outPath} (${bytes} B)`)
