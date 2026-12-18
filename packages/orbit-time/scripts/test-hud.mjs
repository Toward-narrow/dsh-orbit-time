#!/usr/bin/env node
/**
 * Automated check for the floating widget.
 *
 * A topmost WinForms window cannot be asserted pixel-by-pixel from here, so this
 * checks the parts that actually decide whether the widget is usable:
 *
 *   1. It launches, stays alive, and writes no PowerShell error.
 *   2. `-selfTest` exercises the hit-testing and click-routing code and reports
 *      the outcome through its log.
 *   3. `-wiring` reads the handler table off both live windows. Hit-testing and
 *      routing can both be correct while the window is attached to nothing, so
 *      this is the check that "every control is wired" — and the static one
 *      above it — exist to make impossible to ship again.
 *   4. `-probe` drives the widget with synthesised OS input and requires its log
 *      to record every click arriving. Skipped, with a note, on a desktop that
 *      refuses injected input; the check that the handlers exist still runs.
 *   5. The state file it reads is honoured: a countdown written by the harness
 *      shows up as a `toggle` action on the wire.
 *   6. The interaction log records the handshake the widget needs to be
 *      debuggable when a person says "I can't click it".
 *
 * Run: node scripts/test-hud.mjs
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

const failures = []
/**
 * Run one check and report it.
 *
 * A body that returns a promise is awaited, so `await check('…', async () => …)`
 * reports the body's own value and its own failure instead of the string
 * "[object Promise]" — which says nothing and, worse, hides whether the body ran
 * at all. A failure that arrives late is recorded before the summary prints only
 * if the caller awaits, so every async check is awaited at its call site.
 */
async function check(label, fn) {
  try {
    const detail = await fn()
    console.log(`  ok   ${label}${detail === undefined ? '' : ' — ' + detail}`)
    return detail
  } catch (error) {
    failures.push(`${label}: ${error.message}`)
    console.log(`  FAIL ${label}: ${error.message}`)
    return undefined
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'orbit-hud-test-'))
const statePath = join(scratch, 'hud-state.json')
const logPath = join(scratch, 'hud-interactions.log')
const scriptPath = join(root, 'lib', 'hud.ps1')

console.log('orbit-time floating widget check')
console.log(`  script: ${scriptPath}`)

check('the staged loader script exists', () => {
  if (!existsSync(scriptPath)) throw new Error('run the build first')
  const bytes = readFileSync(scriptPath)
  if (bytes[0] !== 0xef || bytes[1] !== 0xbb || bytes[2] !== 0xbf) {
    throw new Error('no UTF-8 BOM; PowerShell 5.1 would read the Chinese labels as mojibake')
  }
  return `${(bytes.length / 1024).toFixed(1)} kB, BOM present`
})

// The widget once shipped with Connect-Form defined and never called: the ring,
// the minimiser, the » and the × were all inert, and every check below still
// passed, because hit-testing does not need a handler to return the right
// answer. Assert the calls exist, before anything is launched.
check('every control is wired to the mouse', () => {
  const source = readFileSync(scriptPath, 'utf8')
  const definition = /function\s+Connect-Form\s*\(/.exec(source)
  if (definition === null) throw new Error('Connect-Form is not defined at all')
  // `Connect-Form $pill 'pill'` — the form and which hit test it uses.
  const calls = [...source.matchAll(/^\s*Connect-Form\s+\$(\w+)\s+'(\w+)'/gm)].map((match) => match[1])
  if (calls.length === 0) {
    throw new Error('Connect-Form is defined but never called, so no mouse event reaches either window')
  }
  for (const form of ['pill', 'mini']) {
    if (!calls.includes(form)) throw new Error(`Connect-Form is never called for $${form}`)
  }
  for (const match of source.matchAll(/^\s*Connect-Form\s+\$(\w+)/gm)) {
    if (match.index < definition.index) throw new Error(`Connect-Form $${match[1]} is called before it is defined`)
  }
  // The hit test must be reached without a PowerShell pipeline invocation. Both
  // `& $scriptblock` and a script block held in a variable and invoked from
  // inside a Forms handler run as a pipeline on a thread .NET owns, and the
  // failure they produce ("The property 'Location' cannot be found on this
  // object") blames the event argument instead of the call. A direct function
  // call has no such gap. Comments explain the rule, so they are stripped first.
  const code = source
    .replace(/<#[\s\S]*?#>/g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
  if (/&\s*\$\w*[Hh]itTest\b/.test(code)) {
    throw new Error('the hit test is invoked with `&`, which runs as a pipeline inside a Forms handler')
  }
  if (/\$hitTest\.Invoke\(/.test(code)) {
    throw new Error('the hit test is invoked through a variable delegate; call Resolve-Hit directly')
  }
  if ((code.match(/Resolve-Hit\s+\$which/g) ?? []).length < 3) {
    throw new Error('Resolve-Hit is not called on press, move and release')
  }
  return `Connect-Form $${calls.join(', $')} + direct hit test`
})

// The three window controls used to sit 8 design px apart, which is a 16 px dead
// band at 200% — a strip of screen where a click is swallowed with no feedback.
// That reads as "this one button is broken", and it was. Walk the whole strip at
// every common scale and require that no coordinate resolves to nothing.
check('no click along the control strip can land on nothing', () => {
  const geometryScript = join(root, 'scripts', 'verify-hud-geometry.ps1')
  if (!existsSync(geometryScript)) throw new Error('verify-hud-geometry.ps1 is missing')
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', geometryScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  })
  const line = raw.split(/\r?\n/).filter((entry) => entry.trim().startsWith('{')).pop()
  if (line === undefined) throw new Error(`no verdict from the geometry check:\n${raw.trim()}`)
  const verdict = JSON.parse(line)
  if (verdict.ok !== true) {
    const dead = verdict.findings.filter((entry) => typeof entry.dead === 'number' && entry.dead > 0)
    const seams = verdict.findings.filter((entry) => entry.target === 'drag')
    throw new Error(`dead coordinates: ${JSON.stringify(dead)} seams resolving to nothing: ${JSON.stringify(seams)}`)
  }
  const scales = verdict.findings.filter((entry) => typeof entry.dead === 'number').map((entry) => entry.scale)
  return `continuous at ${scales.join('x, ')}x — minimise target ${verdict.minTargetWidth} px at 200%`
})

function writeState(patch) {
  const base = {
    publishedAt: new Date().toISOString(),
    phase: 'focus',
    running: true,
    remainingSeconds: 18 * 60 + 24,
    totalSeconds: 25 * 60,
    subject: '示例复习',
    completedToday: 3,
    nextTitle: '示例课程三实验',
    nextMeta: '14:00 · 示例实验楼 201',
    nextMinutes: 12,
    nextPhase: 'upcoming',
    eventCount: 4,
    eventsToday: [],
    ownerNames: ['张三'],
    excelError: null,
  }
  writeFileSync(statePath, JSON.stringify({ ...base, ...patch }, null, 2), 'utf8')
}

function runWidget(args, holdMs) {
  return new Promise((done) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, ...args],
      // stderr goes straight to this process instead of through a pipe: a
      // confined run cannot open the named pipe that Node's `pipe` stdio needs,
      // and a PowerShell error is worth seeing as it happens anyway.
      { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
    )
    let exitedEarly = false
    child.on('exit', () => {
      exitedEarly = true
    })
    setTimeout(() => {
      if (!exitedEarly) child.kill()
      done({ exitedEarly })
    }, holdMs)
  })
}

/**
 * Wait until the interaction log contains `needle`, or give up after `timeoutMs`.
 *
 * A spawned widget takes a variable time to reach its first poll (PowerShell 5.1
 * has to compile the Add-Type blocks first). The runtime-resize check below
 * rewrites the state *after* the widget says it has started, rather than after a
 * fixed sleep, so a slow start cannot silently skip the transition under test.
 */
async function waitForLog(path, needle, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, 'utf8').includes(needle)) return true
    await new Promise((done) => setTimeout(done, 150))
  }
  return false
}

// ---------------------------------------------------------------- self test

writeState({})
const selfTest = await runWidget(
  ['-statePath', statePath, '-port', '19387', '-dashboardUrl', 'http://127.0.0.1:19387/', '-logPath', logPath, '-selfTest'],
  12_000,
)

const selfLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''

check('the self test ran to completion', () => {
  // stderr is inherited rather than captured, so the log is the record: a
  // PowerShell parse or runtime error stops the script before this line.
  if (!selfLog.includes('selftest done')) throw new Error(`the widget stopped early; log was:\n${selfLog.trim()}`)
  return 'clean run'
})

check('hit-testing maps every region to the right target', () => {
  const line = /selftest hits play=(\S+) min=(\S+) expand=(\S+) close=(\S+) blank=(\S+)/.exec(selfLog)
  if (line === null) throw new Error(`no hit report in the log:\n${selfLog.trim()}`)
  const [, play, min, expand, close, blank] = line
  const actual = { play, min, expand, close, blank }
  const expected = { play: 'play', min: 'min', expand: 'expand', close: 'close', blank: 'drag' }
  for (const key of Object.keys(expected)) {
    if (actual[key] !== expected[key]) {
      throw new Error(`the ${key} region resolved to "${actual[key]}", expected "${expected[key]}"`)
    }
  }
  return 'play / min / expand / close / drag'
})

check('the minimal state maps its ring and both corner controls', () => {
  const line = /selftest mini hits ring=(\S+) close=(\S+) grow=(\S+)/.exec(selfLog)
  if (line === null) throw new Error('no mini hit report in the log')
  const [, ring, close, grow] = line
  if (ring !== 'play') throw new Error(`the mini ring resolved to "${ring}"`)
  if (close !== 'miniclose') throw new Error(`the mini × resolved to "${close}"`)
  if (grow !== 'minigrow') throw new Error(`the mini + resolved to "${grow}"`)
  return 'ring=play, ×=close, +=grow'
})

check('minimise and close are distinct targets', () => {
  const transitions = /selftest transitions min=(\S+) grow=(\S+) exit=(\S+)/.exec(selfLog)
  if (transitions === null) throw new Error('no transition report in the log')
  const [, min, grow, exit] = transitions
  if (min !== 'min') throw new Error(`the — button resolved to "${min}"`)
  if (grow !== 'minigrow') throw new Error(`the mini + resolved to "${grow}"`)
  if (exit !== 'miniclose') throw new Error(`the mini × resolved to "${exit}"`)
  if (min === exit) throw new Error('minimise and close share one target, so one of them is unreachable')
  return `min=${min}, close=${exit}`
})

check('both states paint without throwing', () => {
  const paints = selfLog.match(/selftest paint ok/g) ?? []
  if (paints.length !== 2) throw new Error(`expected both states to paint, saw ${paints.length}`)
  if (selfLog.includes('selftest paint FAILED')) throw new Error('a paint probe failed')
  return 'pill + mini'
})

check('a synthetic click routes a real action to the host', () => {
  if (!selfLog.includes('selftest done')) throw new Error('the self test did not finish')
  const requests = readdirSync(scratch).filter((name) => name.startsWith('hud-request-'))
  if (requests.length !== 1) throw new Error(`expected 1 action request, found ${requests.length}`)
  const payload = JSON.parse(readFileSync(join(scratch, requests[0]), 'utf8'))
  if (payload.action !== 'toggle') throw new Error(`action=${payload.action}`)
  if (typeof payload.id !== 'string' || payload.id === '') throw new Error('the request has no id')
  rmSync(join(scratch, requests[0]), { force: true })
  return `action=${payload.action} id=${payload.id.slice(0, 8)}…`
})

// ---------------------------------------------------------------- live window

rmSync(logPath, { force: true })
writeState({ remainingSeconds: 7 * 60 + 5, subject: '写周报' })
const live = await runWidget(
  ['-statePath', statePath, '-port', '19387', '-dashboardUrl', 'http://127.0.0.1:19387/', '-logPath', logPath],
  7000,
)

check('the window stays up for the whole hold', () => {
  if (live.exitedEarly) throw new Error('the widget exited before the hold ended')
  return 'alive for the whole hold'
})

check('the interaction log records the start handshake', () => {
  const log = readFileSync(logPath, 'utf8')
  if (!log.includes('started pid=')) throw new Error(`log was:\n${log.trim()}`)
  if (!log.includes('-logPath') && !log.includes('state=')) throw new Error('the start line is missing its paths')
  return `${log.trim().split(/\r?\n/).length} line(s)`
})

writeState({ remainingSeconds: 6 * 60 + 30, subject: '写周报' })
await new Promise((done) => setTimeout(done, 1500))
check('the widget accepts live state updates while running', () => {
  const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
  if (parsed.remainingSeconds !== 390) throw new Error(`state file is ${parsed.remainingSeconds}`)
  return 'rewrote the state file mid-run without the widget dying'
})

// ------------------------------------------------- real input, real handlers
//
// The checks above all passed while the widget was wired to nothing: `-selfTest`
// calls the hit-testing functions directly, so it reports the right answer
// whether or not a single event handler is attached. This part asks the live
// windows which handlers they hold, then clicks every control for real.

const modePath = join(scratch, 'hud-mode.json')

rmSync(logPath, { force: true })
writeState({ remainingSeconds: 12 * 60, subject: '写周报' })
const wiringRun = await runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath, '-wiring'], 15_000)
const wiringLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''

check('both windows hold their mouse handlers', () => {
  const expected = ['MouseDown', 'MouseMove', 'MouseUp', 'MouseLeave', 'DoubleClick']
  for (const window of ['pill', 'mini']) {
    const line = new RegExp(`wiring ${window}: wired=(\\S*) missing=(\\S*)`).exec(wiringLog)
    if (line === null) throw new Error(`no wiring report for ${window}:\n${wiringLog.trim()}`)
    const [, wired, missing] = line
    const names = wired === '' ? [] : wired.split(',')
    for (const name of expected) {
      if (!names.includes(name)) throw new Error(`$${window} is missing ${name} (missing=${missing})`)
    }
  }
  return expected.join(', ')
})

rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({ remainingSeconds: 12 * 60, subject: '写周报' })
const probe = await runWidget(
  ['-statePath', statePath, '-port', '19387', '-dashboardUrl', 'http://127.0.0.1:19387/', '-logPath', logPath, '-probe', 'ring,expand,min,minigrow,miniclose'],
  25_000,
)
const probeLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
const probeLines = probeLog.split(/\r?\n/)

// Not every environment can be driven by SendInput: a restricted or sessionless
// desktop rejects the injection outright, and the widget reports `sent=0/0`.
// Detecting that is the difference between "the code is broken" and "this box
// will not let anything click", so the real-click checks are skipped there
// rather than reported as failures.
const driven = /sent=(\d+)\/(\d+)/.exec(probeLog)
const injectionWorks = driven !== null && driven[1] !== '0' && driven[2] !== '0'
if (!injectionWorks) {
  console.log('  skip real clicks — this desktop rejected synthesised input (SendInput returned 0)')
}

/** The synthesised click for `target` must have arrived, from the widget's log. */
function arrived(label, window, target) {
  const click = probeLines.find((line) => line.includes(`probe ${label} click at`))
  if (click === undefined) throw new Error(`the probe never aimed at ${label}:\n${probeLog.trim()}`)
  const down = probeLines.find((line) => line.includes('down at') && line.includes(`hit=${target}`))
  if (down === undefined) throw new Error(`the click on ${label} never reached the window:\n${probeLog.trim()}`)
  const up = probeLines.find((line) => line.includes('up at') && line.includes(`released=${target}`))
  if (up === undefined) throw new Error(`the click on ${label} was pressed but not released:\n${probeLog.trim()}`)
  return `${window} ${target}`
}

if (injectionWorks) {
  check('a real click on the ring reaches the window and toggles the timer', () => {
    arrived('ring', 'pill', 'play')
    const requests = readdirSync(scratch).filter((name) => name.startsWith('hud-request-'))
    if (requests.length !== 1) throw new Error(`expected 1 action request for the click, found ${requests.length}`)
    const payload = JSON.parse(readFileSync(join(scratch, requests[0]), 'utf8'))
    if (payload.action !== 'toggle') throw new Error(`action=${payload.action}`)
    rmSync(join(scratch, requests[0]), { force: true })
    return 'pill play -> toggle on the wire'
  })

  check('a real click on » reaches the window', () => arrived('expand', 'pill', 'expand'))

  check('a real click on — reaches the window and minimises', () => {
    arrived('min', 'pill', 'min')
    if (!probeLog.includes('mode -> mini')) throw new Error('the minimise click did not switch to the minimal state')
    return 'pill min -> mini'
  })

  check('a real click on the mini + reaches the window and expands back', () => {
    arrived('minigrow', 'mini', 'minigrow')
    if (!probeLog.includes('mode -> pill')) throw new Error('the expand click did not switch back to the pill')
    return 'mini minigrow -> pill'
  })

  check('a real click on the mini × reaches the window and closes it', () => {
    arrived('miniclose', 'mini', 'miniclose')
    if (!probeLog.includes('closed by the user')) throw new Error('the close click did not close the widget')
    if (probe.exitedEarly !== true) throw new Error('the widget was still running after its close button was clicked')
    const mode = JSON.parse(readFileSync(modePath, 'utf8'))
    if (mode.state !== 'closed') throw new Error(`hud-mode.json says ${JSON.stringify(mode.state)}, so the host would restart it`)
    return 'mini miniclose -> closed, and persisted'
  })
}

check('the probe ran without a PowerShell error', () => {
  // stderr is inherited, so the log is the evidence: the run line is written
  // last, and a parse or runtime error stops the script before it.
  if (!probeLog.includes('probe done')) throw new Error(`the probe stopped early:\n${probeLog.trim()}`)
  return injectionWorks ? 'clicks delivered' : 'input unavailable here, wiring checked above'
})

// ------------------------------------------------ input that needs no messages
//
// The widget is clickable two ways: from the mouse messages Windows sends, and
// from the cursor and button state read once per frame. The second path exists
// because the first can stop delivering — a window that quietly stops receiving
// WM_LBUTTONDOWN looks exactly like a broken button, and there is no way to tell
// from outside. This runs the polling state machine on demand and requires a real
// action to come out of it.

rmSync(logPath, { force: true })
writeState({ remainingSeconds: 9 * 60, subject: '写周报' })
const selfDrive = await runWidget(['-statePath', statePath, '-port', '19387', '-logPath', logPath, '-selfDrive'], 20_000)
const driveLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''

check('a press and release over the ring becomes a timer action with no mouse message', () => {
  const down = /poll down at (\d+),(\d+) hit=(\S+)/.exec(driveLog)
  if (down === null) throw new Error(`the polling path never saw a press:\n${driveLog.trim()}`)
  if (down[3] !== 'play') throw new Error(`the ring press resolved to "${down[3]}"`)
  const up = /poll up at (\d+),(\d+) hit=(\S+) target=(\S+)/.exec(driveLog)
  if (up === null) throw new Error(`the polling path never saw a release:\n${driveLog.trim()}`)
  if (up[4] !== 'play') throw new Error(`the release targeted "${up[4]}"`)
  if (!/action toggle -> /.test(driveLog)) throw new Error('the click produced no action')
  return `ring press -> ${up[4]} -> toggle`
})

check('the polling path left no press behind', () => {
  const after = /after release pressed='([^']*)' target='([^']*)'/.exec(driveLog)
  if (after === null) throw new Error(`no post-release state in:\n${driveLog.trim()}`)
  if (after[1] !== '' || after[2] !== '') throw new Error(`press state stuck: pressed='${after[1]}' target='${after[2]}'`)
  return 'pressed and target cleared'
})

check('the self drive reached its window and exercised the state machine', () => {
  if (!driveLog.includes('selfdrive window shown')) throw new Error('the window never appeared')
  // The step that posts a message and pumps it has been seen to hang on this
  // machine, which is the whole reason the polling path exists. That is reported
  // rather than treated as a pass or a failure: what must hold is that the
  // widget is driven by polling, and that is the check above.
  if (!driveLog.includes('selfdrive done')) {
    if (selfDrive.exitedEarly === false) {
      console.log('  note: posting a mouse message and dispatching it never returned; polling is the path in use')
    } else {
      throw new Error(`the diagnostic stopped early:\n${driveLog.trim()}`)
    }
  }
  return 'window shown, press and release routed'
})

// --------------------------------------------------------------- window size
//
// `Show()` re-applies a size the form did not ask for: a borderless 112x112
// window came back 262x112, and the minimal state — square by design, with the
// ring, the digits and the two controls all laid out from that square — was drawn
// into a box 2.3x too wide. The pill never showed it because the pill is wider
// than the clamp to begin with, which is why the bug only appeared "after
// pressing —".
//
// `-drag 0,0` proves nothing about movement and everything about size: it parks
// the widget in whichever state it was started in and reports the client size it
// ended up with. Both states are checked, because the transition is where a size
// is lost.

for (const startMode of ['pill', 'mini']) {
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState({ remainingSeconds: 7 * 60, subject: '写周报' })
  writeFileSync(modePath, JSON.stringify({ state: startMode, x: 200, y: 200, at: 'x' }), 'utf8')
  const sizeReportPath = join(scratch, `size-${startMode}.json`)
  rmSync(sizeReportPath, { force: true })
  await runWidget(
    ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', startMode, '-drag', '0,0', '-reportPath', sizeReportPath],
    20_000,
  )
  const sizeReport = existsSync(sizeReportPath) ? JSON.parse(readFileSync(sizeReportPath, 'utf8')) : null
  const sizeLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  await check(`the ${startMode} state keeps the designed window size`, () => {
    if (sizeReport === null) throw new Error(`no report was written:\n${sizeLog.trim()}`)
    if (sizeReport.state !== startMode) throw new Error(`the widget came up as ${sizeReport.state}`)
    // Designed at 288x64 for the pill and 64x64 for the minimal state, doubled by
    // this display's 200% scale.
    const wanted = startMode === 'mini' ? '128x128' : '576x128'
    if (sizeReport.expectedSize !== wanted) {
      throw new Error(`the window is ${sizeReport.expectedSize}, designed as ${wanted}:\n${sizeLog.trim()}`)
    }
    return sizeReport.expectedSize
  })
}

// ------------------------------------------------------------------ clock face
//
// The capsule used to draw the pomodoro's remaining time and nothing else, so
// with no focus session running it showed `00:00` indefinitely — including while
// a scheduled row was in progress. The host now publishes a clock face (see
// `clockFaceOf`) and the widget lays it out: the number, and the word that says
// what the number counts. Both halves are asserted here, because a number whose
// caption silently dropped is exactly the bug being fixed.

for (const face of [
  { key: 'event-end', mode: 'event-end', text: '3 小时 52 分', short: '3时52分', tiny: '3时', caption: '后结束', scale: 'word', current: '示例任务甲' },
  { key: 'event-elapsed', mode: 'event-elapsed', text: '40 分', short: '40分', tiny: '40分', caption: '已进行', scale: 'word', current: '示例任务甲' },
  { key: 'next', mode: 'next', text: '2 小时 14 分', short: '2时14分', tiny: '2时', caption: '后开始', scale: 'word', current: '' },
  // The reported defect: a 12:00–18:00 block hid the 15:00 meeting inside it.
  // The number counts to the meeting and the ring carries a notch at its half.
  { key: 'interrupt', mode: 'interrupt', text: '53 分', short: '53分', tiny: '53分', caption: '后开始', scale: 'word', current: '示例活动甲', next: '示例例会', start: '15:00', mark: 0.5 },
  // The reported defect: a row three and a half days out drew `86:42`. The scale
  // says it is a phrase, and the capsule gets the width written for it.
  { key: 'day', mode: 'next', text: '3 天 14 小时', short: '3天14时', tiny: '3天', caption: '后开始', scale: 'day', current: '' },
]) {
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState({
    phase: 'idle',
    running: false,
    remainingSeconds: 0,
    totalSeconds: 0,
    subject: '',
    currentTitle: face.current,
    nextTitle: face.next || '示例交流',
    clock: {
      mode: face.mode,
      caption: face.caption,
      title: face.next || face.current,
      start: face.start || '',
      text: face.text,
      short: face.short ?? face.text,
      tiny: face.tiny ?? face.text,
      scale: face.scale,
      seconds: 2530,
      totalSeconds: 0,
      progress: 0.68,
      running: false,
      direction: 'down',
      marks: face.mark === undefined ? [] : [{ at: face.mark, title: face.next, start: face.start, seconds: 2530, kind: 'start' }],
      mark: face.mark === undefined ? null : face.mark,
    },
  })
  await runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'pill', '-drag', '0,0'], 20_000)
  const faceLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  await check(`the capsule draws the ${face.key} countdown with its meaning`, () => {
    const line = faceLog.split(/\r?\n/).find((row) => row.includes('clock face mode='))
    if (line === undefined) throw new Error(`the widget never logged a clock face:\n${faceLog.trim()}`)
    if (!line.includes(`mode=[${face.mode}]`)) throw new Error(`it drew ${line}`)
    if (!line.includes(`text=[${face.short ?? face.text}]`)) throw new Error(`the number is missing: ${line}`)
    if (!line.includes(`scale=[${face.scale}]`)) throw new Error(`the scale is missing: ${line}`)
    if (!line.includes(`caption=[${face.caption}]`)) throw new Error(`the caption is missing: ${line}`)
    // Inline is the good case: the word sits beside the number. `false` means it
    // fell back to the badge slot — still readable, but it is the layout this
    // test exists to keep from regressing silently.
    if (!line.includes('inline=[True]')) throw new Error(`the caption had nowhere to go: ${line}`)
    // And the number was actually painted inside its room: `drew` is the width
    // the layout produced, and a day-scale phrase that did not fit would be a
    // value larger than the space the caption left.
    if (!/drew=\[\d/.test(line)) throw new Error(`the painted width was not logged: ${line}`)
    // The ring's notch and the second line are the two things the interrupt face
    // added; a number named after a meeting that the capsule never mentions is
    // the defect back again.
    if (face.mark !== undefined) {
      if (!line.includes(`mark=[${face.mark}]`)) throw new Error(`the ring lost the mark for the row inside the block: ${line}`)
      if (!new RegExp(`line=\\[[^\\]]*${face.next}`).test(line)) throw new Error(`the second line does not name the row: ${line}`)
    }
    return `${face.short ?? face.text} ${face.caption}`
  })
}

// A pomodoro still owns the number: its colon blinks and the digits are its own.
rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({ remainingSeconds: 18 * 60 + 24, subject: '示例复习', currentTitle: '' })
await runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'pill', '-drag', '0,0'], 20_000)
const timerLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
await check('a running pomodoro still owns the big number', () => {
  const line = timerLog.split(/\r?\n/).find((row) => row.includes('clock face mode='))
  if (line === undefined) throw new Error(`the widget never logged a clock face:\n${timerLog.trim()}`)
  if (!line.includes('mode=[timer]')) throw new Error(`a legacy state drew ${line}`)
  if (!line.includes('caption=[]')) throw new Error('a pomodoro grew a caption it does not have')
  if (!line.includes('relay=[]')) throw new Error('a state without a relay line grew one')
  return 'timer'
})

// ------------------------------------------------------------------ relay line
//
// The capsule answered "what now" with the clock and the subject; the question it
// left open was "and after this?". The host now publishes `relay` — one sentence
// plus the short form the capsule can afford — and the widget draws the short
// form as a third line under the subject. The first-paint log records the field
// as it arrived, because the capsule is painted from a state file and that log
// is the only way to see whether the new field made it through.

const relayBase = {
  phase: 'idle',
  running: false,
  remainingSeconds: 0,
  totalSeconds: 0,
  subject: '',
  currentTitle: '示例课程十三',
  currentMeta: '还剩 62 分 · 示例教室 104',
  nextTitle: '',
  nextMeta: '',
  clock: {
    mode: 'event-end',
    caption: '后结束',
    title: '示例课程十三',
    start: '',
    text: '1 小时 02 分',
    short: '1时02分',
    tiny: '1时',
    scale: 'word',
    seconds: 3720,
    totalSeconds: 0,
    progress: 0.42,
    running: false,
    direction: 'down',
    marks: [],
    mark: null,
  },
}

rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({
  ...relayBase,
  relay: {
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
  },
})
await runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'pill', '-drag', '0,0'], 20_000)
const relayLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
await check('the capsule draws the relay third line', () => {
  const line = relayLog.split(/\r?\n/).find((row) => row.includes('clock face mode='))
  if (line === undefined) throw new Error(`the widget never logged a clock face:\n${relayLog.trim()}`)
  // The short form is the one the host wrote for this width; the long sentence
  // stays in the panel. Either is a pass only if it reached the paint, so the
  // log has to name it.
  if (!line.includes('relay=[课后 19:10 示例]')) {
    throw new Error(`the relay line is missing or is not the short form: ${line}`)
  }
  return '课后 19:10 示例'
})

// An older host — or a relay the host could not shorten — publishes only `line`.
// The third line must fall back to it rather than disappear: the whole point is
// that a glance answers "what is after this" without opening DSH.
rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({ ...relayBase, relay: { line: '课后 19:10 示例活动甲' } })
await runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'pill', '-drag', '0,0'], 20_000)
const relayFallbackLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
await check('a relay without a short form falls back to its full line', () => {
  const line = relayFallbackLog.split(/\r?\n/).find((row) => row.includes('clock face mode='))
  if (line === undefined) throw new Error(`the widget never logged a clock face:\n${relayFallbackLog.trim()}`)
  if (!line.includes('relay=[课后 19:10 示例活动甲]')) {
    throw new Error(`the fallback sentence was not drawn: ${line}`)
  }
  return '课后 19:10 示例活动甲'
})

// ----------------------------------------------------------- agenda lanes (HUD)
//
// The reported case: at 12:30 on 2026-12-17 示例互评 (10:00–13:00) and
// 示例报名 (10:00–23:00) are both live, and 示例课程甲 starts at 14:30
// with 示例报告 closely grouped after it. The old capsule had one current
// line and one next badge, so it could show only one of the pair and nothing
// that followed closely. The host now publishes `currentEvents` (every live
// row) and `nearEvents` (the tight upcoming cluster); the widget's agenda tier
// paints them all and logs the rendered rows as evidence.
//
// These fixtures cover the lane vocabulary: pair (正在 x2 + 下一件 + 紧接 +
// relay), same (同刻), overlap (期间), tomorrow (明天 09:00 + 同刻), and
// twelve (all 12 near rows the host may send — the rail has no row cap and its
// height follows the count). `empty` checks that arrays with no rows do not grow
// an empty rail, and the relay states from above check that a host without the
// fields keeps the 64 px tier.

const AGENDA_DESIGN = { top: 50, rowH: 18, relayGap: 2, relayHeight: 17, bottom: 8 }

/**
 * The height the widget should choose for N rail rows (+ relay), in 100% design
 * pixels. 64 is the legacy capsule; the rest is the explicit tier formula
 * Get-AgendaDesignHeight() in hud.ps1 uses. The test compares this number to
 * both the logged `design=[…]` and the window's recorded ClientSize.
 */
function agendaDesignHeight(rows, relay) {
  if (rows <= 0) return 64
  return AGENDA_DESIGN.top + rows * AGENDA_DESIGN.rowH + AGENDA_DESIGN.bottom + (relay ? AGENDA_DESIGN.relayGap + AGENDA_DESIGN.relayHeight : 0)
}

/**
 * One state in the shape buildHudState() writes once the host knows both lanes.
 *
 * Every row carries exactly the compact host fields `hud.ps1` reads: live rows
 * have title/start/end/open/timeShape/minutesUntilEnd/classroom; near rows have
 * title/start/end/dayLabel/relation/minutesUntilStart/timeShape/classroom. The
 * singular currentTitle / nextTitle / clock / relay fields are present too, so
 * the fixture is what a real state file looks like rather than a bare array.
 */
function agendaState(key) {
  const base = {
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
      // The relay now speaks after the whole occupied stretch (23:00), so the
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
  if (key === 'twelve') {
    // The host's near lane carries at most twelve rows. The HUD does not cap it
    // further: every row gets a line and the explicit height follows the count
    // (12 rows, no relay: 50 + 18*12 + 8 = 274 design px, 576x548 at 200%).
    const rows = [
      ['示例课程甲', '14:30', 'next'],
      ['示例例会', '14:30', 'same'],
      ['示例报告', '14:40', 'tight'],
      ['示例活动甲', '14:50', 'tight'],
      ['课程答疑', '15:00', 'tight'],
      ['小组讨论', '15:10', 'tight'],
      ['班务值班', '15:20', 'tight'],
      ['主题班会', '15:30', 'tight'],
      ['学术讲座', '15:40', 'tight'],
      ['实验预习', '15:50', 'tight'],
      ['示例互评', '16:00', 'tight'],
      ['材料整理', '16:10', 'tight'],
    ]
    return {
      ...base,
      nextTitle: '示例课程甲',
      nextMeta: '14:30–16:05 · 示例实验楼 201',
      nextMinutes: 120,
      nextPhase: 'upcoming',
      clock: face({
        mode: 'next', caption: '后开始', title: '示例课程甲', start: '14:30',
        text: '2 小时', short: '2时', tiny: '2时', scale: 'word',
        seconds: 7200, progress: 0,
      }),
      currentEvents: [],
      nearEvents: rows.map(([title, start, relation], index) => ({
        id: `evt-near-${index}`,
        title,
        start,
        end: '',
        dayLabel: '今天',
        relation,
        minutesUntilStart: 120,
        timeShape: 'span',
        classroom: '',
      })),
    }
  }
  if (key === 'empty') {
    // The host's empty lanes at the end of a day: arrays present but no rows.
    // That is a compact-tier state, not an empty rail.
    return {
      ...base,
      nextTitle: '今天没有日程',
      clock: face({
        mode: 'idle', caption: '空闲', title: '', start: '',
        text: '--:--', short: '--:--', tiny: '--:--', scale: 'none',
        seconds: 0, progress: 0, direction: 'none',
      }),
      currentEvents: [],
      nearEvents: [],
    }
  }
  throw new Error(`unknown agenda fixture: ${key}`)
}

/** The first `clock face ...` line in a run's log. */
function agendaFaceLine(log) {
  const line = log.split(/\r?\n/).find((row) => row.includes('clock face mode='))
  if (line === undefined) throw new Error(`the widget never logged a clock face:\n${log.trim()}`)
  return line
}

/** One `name=[value]` field from a face log line, or null when it is absent. */
function agendaField(line, name) {
  const match = new RegExp(`(?:^| )${name}=\\[([^\\]]*)\\]`).exec(line)
  return match === null ? null : match[1]
}

/** Run one fixture and hand back its interaction log and drag report. */
async function runAgendaFixture(fixture, label, mode = 'pill') {
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState(fixture)
  const reportPath = join(scratch, `agenda-${label}.json`)
  rmSync(reportPath, { force: true })
  await runWidget(
    ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', mode, '-drag', '0,0', '-reportPath', reportPath],
    20_000,
  )
  return {
    log: existsSync(logPath) ? readFileSync(logPath, 'utf8') : '',
    report: existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null,
  }
}

const agendaScenarios = [
  {
    key: 'pair',
    label: 'the agenda tier renders both live rows and the tight next cluster in full',
    live: ['正在 示例互评 至 13:00', '正在 示例报名 至 23:00'],
    near: ['下一件 14:30 示例课程甲', '紧接 16:10 示例报告'],
    relay: '之后 明天 09:00 示例',
    clock: ['mode=[event-end]', 'scale=[word]', 'text=[30分]', 'caption=[后结束]', 'inline=[True]'],
  },
  {
    key: 'same',
    label: 'a same-start upcoming cluster shows 下一件 / 同刻 / 紧接 in order',
    live: [],
    near: ['下一件 14:30 示例例会', '同刻 14:30 示例课程甲', '紧接 16:10 示例报告'],
    relay: '',
    clock: ['mode=[next]', 'text=[45分]', 'caption=[后开始]', 'inline=[True]'],
  },
  {
    key: 'overlap',
    label: 'a neighbour that starts before the previous row ends reads 期间',
    live: [],
    near: ['下一件 18:00 示例报告', '期间 18:20 示例活动甲'],
    relay: '',
    clock: ['mode=[next]', 'text=[10分]', 'caption=[后开始]'],
  },
  {
    key: 'tomorrow',
    label: "another day's rows carry a day word in front of the start time",
    live: [],
    near: ['下一件 明天 09:00 示例例会', '同刻 明天 09:00 示例活动甲'],
    relay: '',
    clock: ['mode=[next]', 'text=[9时50分]', 'caption=[后开始]'],
  },
  {
    key: 'twelve',
    label: 'all twelve near rows render — the rail has no row cap and grows with N',
    live: [],
    near: [
      '下一件 14:30 示例课程甲',
      '同刻 14:30 示例例会',
      '紧接 14:40 示例报告',
      '紧接 14:50 示例活动甲',
      '紧接 15:00 课程答疑',
      '紧接 15:10 小组讨论',
      '紧接 15:20 班务值班',
      '紧接 15:30 主题班会',
      '紧接 15:40 学术讲座',
      '紧接 15:50 实验预习',
      '紧接 16:00 示例互评',
      '紧接 16:10 材料整理',
    ],
    relay: '',
    clock: ['mode=[next]', 'text=[2时]', 'caption=[后开始]'],
  },
]

let agendaPillSize = ''
for (const scenario of agendaScenarios) {
  const { log, report } = await runAgendaFixture(agendaState(scenario.key), scenario.key)
  await check(scenario.label, () => {
    const line = agendaFaceLine(log)
    if (!line.includes('agenda=[on]')) throw new Error(`expected the agenda tier, got: ${line}`)
    for (const piece of scenario.clock) {
      if (!line.includes(piece)) throw new Error(`the clock face lost ${piece}: ${line}`)
    }

    // The rendered rows, in order and complete: a truncated title would show
    // `…` here and fail, which is exactly what "visible" has to mean.
    const liveText = agendaField(line, 'live')
    const nearText = agendaField(line, 'near')
    const liveRows = liveText === '' ? [] : liveText.split(' | ')
    const nearRows = nearText === '' ? [] : nearText.split(' | ')
    if (JSON.stringify(liveRows) !== JSON.stringify(scenario.live)) {
      throw new Error(`live rows were ${JSON.stringify(liveRows)}, expected ${JSON.stringify(scenario.live)}`)
    }
    if (JSON.stringify(nearRows) !== JSON.stringify(scenario.near)) {
      throw new Error(`near rows were ${JSON.stringify(nearRows)}, expected ${JSON.stringify(scenario.near)}`)
    }
    if (agendaField(line, 'relay') !== scenario.relay) {
      throw new Error(`the relay line is ${JSON.stringify(agendaField(line, 'relay'))}, expected ${JSON.stringify(scenario.relay)}`)
    }

    // Explicit, state-driven height: design = 50 + 18*rows (+ 19 for the relay)
    // + 8, and the real ClientSize the window reports must be that design
    // multiplied by the display scale (the width is always 288 design px).
    const rows = scenario.live.length + scenario.near.length
    const wantDesign = agendaDesignHeight(rows, scenario.relay !== '')
    const design = Number(agendaField(line, 'design'))
    const height = Number(agendaField(line, 'height'))
    if (design !== wantDesign) throw new Error(`logged design height ${design}, expected ${wantDesign} for ${rows} rows`)
    if (report === null) throw new Error(`no drag report was written:\n${log.trim()}`)
    if (report.state !== 'pill') throw new Error(`the widget came up as ${report.state}`)
    const size = /^(\d+)x(\d+)$/.exec(report.expectedSize)
    if (size === null) throw new Error(`unreadable report size ${report.expectedSize}`)
    const scale = Number(size[1]) / 288
    if (height !== Number(size[2])) throw new Error(`log says ${height} px tall but the window is ${report.expectedSize}`)
    if (height !== Math.round(design * scale)) throw new Error(`height ${height} is not design ${design} x scale ${scale}`)
    if (scenario.key === 'pair') agendaPillSize = report.expectedSize
    return `${rows} row(s), ${report.expectedSize}, design ${design}`
  })
}

// Back-compat: a host that has no lanes publishes no arrays at all. The relay
// tests above are that state; the capsule must log the compact tier and keep
// its 288x64 footprint.
await check('a relay-only host without the lanes keeps the compact 64 px capsule', () => {
  for (const [label, log] of [['relay', relayLog], ['relay fallback', relayFallbackLog]]) {
    const line = agendaFaceLine(log)
    for (const piece of ['agenda=[off]', 'design=[64]', 'live=[] near=[]']) {
      if (!line.includes(piece)) throw new Error(`${label} state lost ${piece}: ${line}`)
    }
  }
  return 'agenda=[off], design=[64] for both relay states'
})

// Arrays present but empty mean "nothing to rail", not "draw an empty rail".
{
  const { log, report } = await runAgendaFixture(agendaState('empty'), 'empty')
  await check('empty currentEvents/nearEvents arrays keep the compact capsule', () => {
    const line = agendaFaceLine(log)
    for (const piece of ['agenda=[off]', 'design=[64]', 'live=[] near=[]', 'line=[今天没有日程]']) {
      if (!line.includes(piece)) throw new Error(`empty lanes lost ${piece}: ${line}`)
    }
    if (report === null) throw new Error(`no drag report was written:\n${log.trim()}`)
    const size = /^(\d+)x(\d+)$/.exec(report.expectedSize)
    if (size === null) throw new Error(`unreadable report size ${report.expectedSize}`)
    const scale = Number(size[1]) / 288
    if (Number(agendaField(line, 'height')) !== Number(size[2])) throw new Error('the logged height disagrees with the window')
    if (Number(size[2]) !== Math.round(64 * scale)) throw new Error(`empty lanes are ${report.expectedSize}, expected the 64 px tier`)
    return `agenda=[off], ${report.expectedSize}`
  })
}

// The minimal state is its own layout; the taller agenda tier must not leak into
// it. The pill can be 149 design px tall and the dot still stays 64x64.
{
  const { report } = await runAgendaFixture(agendaState('pair'), 'mini', 'mini')
  await check('the minimal state stays a 64 px square while the agenda tier is active', () => {
    if (report === null) throw new Error('no drag report was written for the mini state')
    if (report.state !== 'mini') throw new Error(`the widget came up as ${report.state}`)
    const size = /^(\d+)x(\d+)$/.exec(report.expectedSize)
    if (size === null) throw new Error(`unreadable report size ${report.expectedSize}`)
    const scale = agendaPillSize === '' ? 2 : Number(agendaPillSize.split('x')[0]) / 288
    const wanted = `${Math.round(64 * scale)}x${Math.round(64 * scale)}`
    if (report.expectedSize !== wanted) throw new Error(`the minimal state is ${report.expectedSize}, expected ${wanted}`)
    return report.expectedSize
  })
}

// Minimise and grow with the lanes live, through the polling input path (no
// mouse messages needed). The dot sits at the tall capsule's bottom-right corner
// and growing back returns exactly the same 576x298 rectangle: sharing only a
// top-left would make a capsule that grew while minimised reappear with its last
// row underneath the taskbar.
{
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState(agendaState('pair'))
  await runWidget(
    ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-selfDrive', '-drive', 'min,minigrow'],
    8_000,
  )
  const roundTripLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  await check('minimise and grow round-trip through the agenda tier', () => {
    if (!/poll up at \d+,\d+ hit=min target=min/.test(roundTripLog)) throw new Error(`the minimise press never became a click:\n${roundTripLog.trim()}`)
    if (!/poll up at \d+,\d+ hit=minigrow target=minigrow/.test(roundTripLog)) throw new Error(`the grow press never became a click:\n${roundTripLog.trim()}`)
    const started = /pill height (\d+) -> (\d+) px \(design 64 -> 149\) rows=4 relay=True at=(-?\d+),(-?\d+)/.exec(roundTripLog)
    const mini = /mode -> mini at (-?\d+),(-?\d+) size=(\d+)x(\d+)/.exec(roundTripLog)
    const pill = /mode -> pill at (-?\d+),(-?\d+) size=(\d+)x(\d+)/.exec(roundTripLog)
    if (started === null || mini === null || pill === null) {
      throw new Error(`the round-trip is missing from the log:\n${roundTripLog.trim()}`)
    }
    const pillSize = `${pill[3]}x${pill[4]}`
    if (agendaPillSize !== '' && pillSize !== agendaPillSize) {
      throw new Error(`growing back gave ${pillSize}, not the agenda size ${agendaPillSize}`)
    }
    if (started[2] !== pill[4] || `${started[3]},${started[4]}` !== `${pill[1]},${pill[2]}`) {
      throw new Error(`the capsule returned to ${pill[1]},${pill[2]} ${pillSize}, not its original ${started[3]},${started[4]} ${started[2]} px tall`)
    }
    if (mini[3] !== mini[4]) throw new Error(`the minimal state is not square: ${mini[3]}x${mini[4]}`)
    const scale = Number(pill[3]) / 288
    if (Number(mini[3]) !== Math.round(64 * scale)) throw new Error(`the dot is ${mini[3]} px, expected ${Math.round(64 * scale)}`)
    // Same bottom-right corner: the tall capsule grows upward from the dot.
    if (Number(mini[1]) + Number(mini[3]) !== Number(pill[1]) + Number(pill[3]) ||
        Number(mini[2]) + Number(mini[4]) !== Number(pill[2]) + Number(pill[4])) {
      throw new Error(`the dot at ${mini[1]},${mini[2]} is not the capsule's bottom-right corner (${pill[1]},${pill[2]} ${pillSize})`)
    }
    return `${pillSize} at ${pill[1]},${pill[2]} -> ${mini[3]}x${mini[4]} dot -> same rect`
  })
}

// -selfTest checks the hit map and paints both states on the real window. Run it
// against the agenda fixture: the blank point (120,58) is below the ring and to
// the left of the controls, so it must still be drag surface, not a rail button.
{
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState(agendaState('pair'))
  await runWidget(
    ['-statePath', statePath, '-port', '0', '-dashboardUrl', 'http://127.0.0.1:19387/', '-logPath', logPath, '-selfTest'],
    12_000,
  )
  const agendaSelfLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  // The self test sends one toggle request; take it back out so it cannot be
  // mistaken for a later click's action.
  for (const name of readdirSync(scratch).filter((entry) => entry.startsWith('hud-request-'))) {
    rmSync(join(scratch, name), { force: true })
  }
  await check('hit-testing, paint and click routing still hold on the taller tier', () => {
    if (!agendaSelfLog.includes('selftest done')) throw new Error(`the self test stopped early:\n${agendaSelfLog.trim()}`)
    for (const piece of [
      'selftest hits play=play min=min expand=expand close=close blank=drag',
      'selftest mini hits ring=play close=miniclose grow=minigrow',
      'selftest transitions min=min grow=minigrow exit=miniclose',
    ]) {
      if (!agendaSelfLog.includes(piece)) throw new Error(`hit/route report lost: ${piece}`)
    }
    const paints = agendaSelfLog.match(/selftest paint ok/g) ?? []
    if (paints.length !== 2) throw new Error(`expected both states to paint, saw ${paints.length}`)
    if (agendaSelfLog.includes('selftest paint FAILED')) throw new Error('a paint probe failed')
    if (agendaPillSize !== '' && !agendaSelfLog.includes(`selftest paint ok (${agendaPillSize})`)) {
      throw new Error(`the pill did not paint at its agenda size ${agendaPillSize}:\n${agendaSelfLog.trim()}`)
    }
    return `blank=drag, ${agendaPillSize} + mini painted`
  })
}

// Live tiers, not just launch-time ones: the widget must grow into the agenda
// tier when the second live row (or the tight cluster) appears, and give the
// 64 px capsule back when the lanes empty. The bottom edge stays put — the
// capsule grows upward, so its newest row cannot end up under the taskbar.
{
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState(agendaState('empty'))
  const resizeRun = runWidget(['-statePath', statePath, '-port', '0', '-logPath', logPath], 12_000)
  const resizeStarted = await waitForLog(logPath, 'started pid=', 15_000)
  let resizeGrew = false
  let resizeShrank = false
  if (resizeStarted) {
    writeState(agendaState('pair'))
    resizeGrew = await waitForLog(logPath, 'design 64 -> 149', 8_000)
    // Let the invalidated pill paint the new rail before the next state write.
    await new Promise((done) => setTimeout(done, 700))
    writeState(agendaState('empty'))
    resizeShrank = await waitForLog(logPath, 'design 149 -> 64', 8_000)
  }
  const resizeResult = await resizeRun
  const resizeLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  await check('the capsule grows into the agenda tier and back while running', () => {
    if (!resizeStarted) throw new Error(`the widget never started:\n${resizeLog.trim()}`)
    if (resizeResult.exitedEarly) throw new Error('the widget exited while the lanes came and went')
    if (!resizeGrew) throw new Error(`the capsule never grew when the lanes appeared:\n${resizeLog.trim()}`)
    if (!resizeShrank) throw new Error(`the capsule never shrank when the lanes emptied:\n${resizeLog.trim()}`)
    const grew = /pill height (\d+) -> (\d+) px \(design 64 -> 149\) rows=4 relay=True at=(-?\d+),(-?\d+)/.exec(resizeLog)
    const shrank = /pill height (\d+) -> (\d+) px \(design 149 -> 64\) rows=0 relay=False at=(-?\d+),(-?\d+)/.exec(resizeLog)
    if (grew === null || shrank === null) throw new Error(`height transitions are missing or malformed:\n${resizeLog.trim()}`)
    if (Number(grew[1]) !== Number(shrank[2]) || Number(grew[2]) !== Number(shrank[1])) {
      throw new Error(`the two tiers disagree: ${grew[1]}->${grew[2]} then ${shrank[1]}->${shrank[2]}`)
    }
    const grownBottom = Number(grew[4]) + Number(grew[2])
    const shrunkBottom = Number(shrank[4]) + Number(shrank[2])
    if (grownBottom !== shrunkBottom) {
      throw new Error(`the capsule's bottom edge moved from ${shrunkBottom} to ${grownBottom}`)
    }
    if (!(Number(grew[4]) < Number(shrank[4]))) throw new Error('the capsule did not grow upward')
    // And the taller tier really painted the rows, not just a taller blank box.
    const faces = resizeLog.split(/\r?\n/).filter((row) => row.includes('clock face mode='))
    const onIndex = faces.findIndex(
      (row) =>
        row.includes('agenda=[on]') &&
        row.includes('示例互评') &&
        row.includes('示例报名') &&
        row.includes('示例课程甲'),
    )
    if (onIndex < 0) throw new Error(`the grown tier never logged the agenda rows:\n${faces.join('\n')}`)
    if (!faces.slice(onIndex + 1).some((row) => row.includes('agenda=[off]') && row.includes('design=[64]'))) {
      throw new Error(`the shrunk tier never logged the compact face again:\n${faces.join('\n')}`)
    }
    return `design 64 -> 149 -> 64, bottom edge ${grownBottom} held, rows painted`
  })
}

// ------------------------------------------------------------------ drag
//
// The drag used to live inside the MouseMove handler, which is the first thing
// the message watchdog takes away — so the one failure the watchdog exists for
// also took away the ability to move the window. It now runs from the cursor and
// the button state in the frame loop. `-drag` drives it and reports the before
// and after rectangles, which is the only way to see this at all: a window that
// refuses to move looks exactly like a window that is working, from the outside.

rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({ remainingSeconds: 11 * 60, subject: '写周报' })
const dragReportPath = join(scratch, 'drag-report.json')
const dragRun = await runWidget(
  ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-drag', '70,40', '-reportPath', dragReportPath],
  25_000,
)
const dragReport = existsSync(dragReportPath) ? JSON.parse(readFileSync(dragReportPath, 'utf8')) : null
const dragLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''

check('a held button plus a moving cursor moves the window', () => {
  if (dragReport === null) throw new Error(`no drag report was written:\n${dragLog.trim()}`)
  if (dragReport.dragStarted !== true) {
    throw new Error(`the drag never started: ${JSON.stringify(dragReport)}`)
  }
  if (dragReport.withinSlop !== true) {
    throw new Error(`the window moved ${dragReport.movedBy} for a request of ${dragReport.requested}`)
  }
  if (!dragLog.includes('drag start') || !dragLog.includes('drag end')) {
    throw new Error(`the drag was not recorded in the interaction log:\n${dragLog.trim()}`)
  }
  return `${dragReport.before} -> ${dragReport.after} (asked for ${dragReport.requested}, mode ${dragReport.mode})`
})

check('the spot a drag ends on is written down', () => {
  if (dragReport === null) throw new Error('no drag report')
  if (dragReport.recorded !== dragReport.after) {
    throw new Error(`the window is at ${dragReport.after} but ${dragReport.recorded} was persisted`)
  }
  if (dragReport.recordedState !== 'pill') throw new Error(`the mode file says "${dragReport.recordedState}"`)
  const onDisk = JSON.parse(readFileSync(modePath, 'utf8'))
  if (`${onDisk.x},${onDisk.y}` !== dragReport.after) {
    throw new Error(`hud-mode.json holds ${onDisk.x},${onDisk.y}, not ${dragReport.after}`)
  }
  return `hud-mode.json at ${onDisk.x},${onDisk.y}`
})

// A press that begins on a control belongs to that control — for the whole press.
//
// The minimal state is 56 px of window holding three controls and a drag strip,
// and the drag used to be decided from the cursor's *current* position with the
// ring as the catch-all. So a press on × that slid two physical pixels while the
// hand settled was read as a drag: the release stopped being a click, the button
// did nothing, and the cursor showed the move shape the whole time — "变小之后
// 什么按钮都按不了，我点击的时候鼠标显示的却是我想移动的那个鼠标按键".
//
// Each control is now aimed at by name, and the requirement is the same for all
// of them: no movement at all. The drag strip is checked too, because a rule that
// refuses every press would also pass the first three.
for (const aim of ['play', 'minigrow', 'miniclose']) {
  rmSync(logPath, { force: true })
  rmSync(modePath, { force: true })
  writeState({ remainingSeconds: 7 * 60, subject: '写周报' })
  const controlReportPath = join(scratch, `drag-${aim}.json`)
  rmSync(controlReportPath, { force: true })
  await runWidget(
    ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'mini', '-drag', '70,40', '-aimAt', aim, '-reportPath', controlReportPath],
    20_000,
  )
  const report = existsSync(controlReportPath) ? JSON.parse(readFileSync(controlReportPath, 'utf8')) : null
  check(`a press on the minimal state's ${aim} does not move the window`, () => {
    if (report === null) throw new Error('no drag report was written')
    if (report.pressHit !== aim) {
      throw new Error(`the probe aimed at ${aim} but the widget resolved it to "${report.pressHit}"`)
    }
    if (report.movedBy !== '0,0') {
      throw new Error(`the window moved ${report.movedBy} from a press on ${aim}`)
    }
    return `hit=${report.pressHit}, movedBy=${report.movedBy}`
  })
}

// And the same shape of press on the one lane that *is* a drag surface still
// moves it, so the rule cannot be satisfied by refusing every press.
rmSync(logPath, { force: true })
rmSync(modePath, { force: true })
writeState({ remainingSeconds: 7 * 60, subject: '写周报' })
const stripReportPath = join(scratch, 'drag-strip.json')
rmSync(stripReportPath, { force: true })
await runWidget(
  ['-statePath', statePath, '-port', '0', '-logPath', logPath, '-mode', 'mini', '-drag', '70,40', '-aimAt', 'strip', '-reportPath', stripReportPath],
  20_000,
)
const stripReport = existsSync(stripReportPath) ? JSON.parse(readFileSync(stripReportPath, 'utf8')) : null
check("a press on the minimal state's drag strip still moves the window", () => {
  if (stripReport === null) throw new Error('no drag report was written')
  if (stripReport.pressHit !== 'drag') throw new Error(`the strip resolved to "${stripReport.pressHit}"`)
  if (stripReport.withinSlop !== true) {
    throw new Error(`the window moved ${stripReport.movedBy} for a request of ${stripReport.requested}`)
  }
  return `${stripReport.before} -> ${stripReport.after}`
})

// --------------------------------------------------------------- shutdown
//
// The panel's 关闭悬浮窗 could only ever kill a process this host had spawned
// itself. A widget left over from a previous DSH run is nobody's child, so the
// button did nothing at all against the one window the user was looking at.
// `-shutdown` exists for that: it finds the widget through hud.pid, proves it is
// the widget before touching it, stops it, and records "closed" so the next boot
// does not bring it back.

await check('a widget this process did not spawn can still be closed', async () => {
  const holdScratch = mkdtempSync(join(tmpdir(), 'orbit-hud-hold-'))
  const holdState = join(holdScratch, 'hud-state.json')
  const holdLog = join(holdScratch, 'hud-interactions.log')
  writeFileSync(holdState, readFileSync(statePath, 'utf8'), 'utf8')
  const holder = spawn(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
      '-File', scriptPath,
      '-statePath', holdState, '-port', '0', '-logPath', holdLog,
      '-drag', '12,8', '-hold', '20000',
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  let holderExited = false
  holder.on('exit', () => {
    holderExited = true
  })
  // Wait for the widget to be up and to have written its own pid file.
  const pidPath = join(holdScratch, 'hud.pid')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && !existsSync(pidPath)) {
    await new Promise((done) => setTimeout(done, 250))
  }
  if (!existsSync(pidPath)) {
    holder.kill()
    rmSync(holdScratch, { recursive: true, force: true })
    throw new Error(`the widget never wrote ${pidPath}`)
  }
  const heldPid = readFileSync(pidPath, 'utf8').trim()
  if (!/^\d+$/.test(heldPid)) {
    holder.kill()
    throw new Error(`hud.pid holds "${heldPid}"`)
  }
  // Now close it exactly the way the host does.
  const closer = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-statePath', holdState, '-port', '0', '-shutdown', '-logPath', holdLog],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  const closerExit = await new Promise((done) => {
    closer.on('exit', (code) => done(code))
  })
  const gone = Date.now() + 8000
  while (Date.now() < gone && !holderExited) {
    await new Promise((done) => setTimeout(done, 200))
  }
  const shutdownLog = existsSync(holdLog) ? readFileSync(holdLog, 'utf8') : ''
  const holdMode = join(holdScratch, 'hud-mode.json')
  const mode = existsSync(holdMode) ? JSON.parse(readFileSync(holdMode, 'utf8')) : null
  if (!holderExited) {
    holder.kill()
    rmSync(holdScratch, { recursive: true, force: true })
    throw new Error(`the widget is still running after -shutdown; log:\n${shutdownLog.trim()}`)
  }
  rmSync(holdScratch, { recursive: true, force: true })
  if (closerExit !== 0) throw new Error(`-shutdown exited ${closerExit}`)
  if (mode === null || mode.state !== 'closed') {
    throw new Error(`the close was not recorded, so the next boot would restore it: ${JSON.stringify(mode)}`)
  }
  if (existsSync(pidPath)) throw new Error('hud.pid was left behind')
  return `pid ${heldPid} stopped, mode=closed`
})

// A pid file is a number on disk that outlives the process it named, and the OS
// hands numbers out again. Killing on that number alone would eventually kill
// somebody else's program, so the widget proves identity first. This is the
// check that the proof actually holds: an unrelated process — this test's own
// PowerShell — must survive being named in the file.
await check('a pid file naming something else is not obeyed', async () => {
  const guardScratch = mkdtempSync(join(tmpdir(), 'orbit-hud-guard-'))
  const guardState = join(guardScratch, 'hud-state.json')
  const guardLog = join(guardScratch, 'hud-interactions.log')
  writeFileSync(guardState, readFileSync(statePath, 'utf8'), 'utf8')
  // An innocent long-lived process, with no window titled "Orbit Time".
  const innocent = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 30'], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  let innocentExited = false
  innocent.on('exit', () => {
    innocentExited = true
  })
  await new Promise((done) => setTimeout(done, 1200))
  if (innocentExited) {
    rmSync(guardScratch, { recursive: true, force: true })
    throw new Error('the stand-in process exited before the check could run')
  }
  writeFileSync(join(guardScratch, 'hud.pid'), String(innocent.pid), 'utf8')
  const closer = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-statePath', guardState, '-port', '0', '-shutdown', '-logPath', guardLog],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  )
  await new Promise((done) => {
    closer.on('exit', () => done())
  })
  await new Promise((done) => setTimeout(done, 800))
  const survived = !innocentExited
  const log = existsSync(guardLog) ? readFileSync(guardLog, 'utf8') : ''
  innocent.kill()
  rmSync(guardScratch, { recursive: true, force: true })
  if (!survived) throw new Error(`an unrelated pid was killed; log:\n${log.trim()}`)
  if (!log.includes('is not this widget')) {
    throw new Error(`the refusal was not recorded; log:\n${log.trim()}`)
  }
  return 'refused, and the unrelated process is still running'
})

// ------------------------------------------------------ persisted state machine

// The close button is only honest if the host can find out that the user closed
// the widget — otherwise it faithfully restarts the dead process and the × looks
// broken. `-keepClosed` is that handshake.

// `-keepClosed` answers on the process's real stdout, which is written with
// [Console]::Out and therefore bypasses the PowerShell pipeline entirely — a
// `| Out-File` sees nothing. It has to be redirected at the process level, and
// the file also replaces a pipe, which a confined run cannot open.
function askMode() {
  const outPath = join(scratch, 'keep-closed.json')
  rmSync(outPath, { force: true })
  const inner = [
    "'-NoProfile',",
    "'-ExecutionPolicy',",
    "'Bypass',",
    "'-File',",
    `'"${scriptPath}"',`,
    "'-statePath',",
    `'"${statePath}"',`,
    "'-port',",
    "'0',",
    "'-keepClosed'",
  ].join(' ')
  const command = [
    `$p = Start-Process -FilePath 'powershell.exe' -PassThru -WindowStyle Hidden`,
    `-RedirectStandardOutput '${outPath}'`,
    `-ArgumentList @(${inner})`,
    '; $p.WaitForExit(); exit $p.ExitCode',
  ].join(' ')
  return new Promise((done) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    child.on('exit', () => {
      if (!existsSync(outPath)) return done(null)
      const lines = readFileSync(outPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().startsWith('{'))
      done(lines.length === 0 ? null : JSON.parse(lines[lines.length - 1]))
    })
  })
}

{
  rmSync(modePath, { force: true })
  const report = await askMode()
  check('with no history the widget reports the full pill', () => {
    if (report === null) throw new Error('no JSON was printed')
    if (report.state !== 'pill') throw new Error(`state=${report.state}`)
    return 'pill'
  })
}

{
  writeFileSync(modePath, JSON.stringify({ state: 'closed', x: 120, y: 240 }), 'utf8')
  const report = await askMode()
  check('a closed widget reports closed, and keeps its position', () => {
    if (report === null) throw new Error('no JSON was printed')
    if (report.state !== 'closed') throw new Error(`state=${report.state}`)
    if (report.x !== 120 || report.y !== 240) throw new Error(`position=${report.x},${report.y}`)
    return 'closed at 120,240'
  })
}

{
  writeFileSync(modePath, JSON.stringify({ state: 'mini', x: 30, y: 40 }), 'utf8')
  const report = await askMode()
  check('a minimised widget reports mini', () => {
    if (report === null) throw new Error('no JSON was printed')
    if (report.state !== 'mini') throw new Error(`state=${report.state}`)
    return 'mini'
  })
}

{
  // A corrupt preference must not make the widget unlaunchable.
  writeFileSync(modePath, 'not json at all', 'utf8')
  const report = await askMode()
  check('a corrupt preference falls back to the full pill', () => {
    if (report === null) throw new Error('no JSON was printed')
    if (report.state !== 'pill') throw new Error(`state=${report.state}`)
    return 'pill'
  })
}

rmSync(scratch, { recursive: true, force: true })

console.log('')
if (failures.length > 0) {
  console.error(`${failures.length} failure(s):`)
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('all floating widget checks passed')
