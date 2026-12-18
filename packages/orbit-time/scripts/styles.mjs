/**
 * Read the client stylesheet the way the bundle ships it.
 *
 * The client's CSS used to be one `styles.css`. It is now split by surface —
 * the base sheet plus one file per feature (`styles-timetable.css`,
 * `styles-relay.css`, …) — because two features landing in one appending region
 * is how a stylesheet grows conflicts. The split is authoring-only: the bundle,
 * the preview sheets and the import-panel test all inline the same concatenation,
 * so what a preview shows is what the page loads.
 *
 * `styles.css` stays first: it carries the tokens and base rules every later
 * sheet builds on. The rest are ordered by filename, which is why the feature
 * sheets are named with a common prefix rather than "extra.css".
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function styleFiles(srcDir) {
  const names = readdirSync(srcDir).filter((name) => /^styles.*\.css$/.test(name))
  names.sort((left, right) => {
    if (left === 'styles.css') return -1
    if (right === 'styles.css') return 1
    return left.localeCompare(right)
  })
  return names
}

export function readClientStyles(srcDir) {
  const parts = styleFiles(srcDir).map((name) => {
    const body = readFileSync(join(srcDir, name), 'utf8').replace(/\r\n/g, '\n')
    // One banner per file, so a rule seen in devtools can be traced back to the
    // authoring file without opening the bundle.
    return `/* ---- ${name} ---- */\n${body}`
  })
  return parts.join('\n')
}
