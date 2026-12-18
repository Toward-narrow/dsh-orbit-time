/** Orbit Time client — reusable presentation atoms. */

var util = require('./util.js')
var React = util.React
var h = util.h

/** Inline glyphs kept as text so the bundle stays dependency-free. */
function glyph(name, size) {
  var common = {
    width: size || 14,
    height: size || 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: { flex: 'none' },
  }
  var paths = {
    play: [h('path', { key: 'p', d: 'M7 4.5 19 12 7 19.5z', fill: 'currentColor', stroke: 'none' })],
    pause: [
      h('rect', { key: 'a', x: 7, y: 5, width: 3.6, height: 14, rx: 1.2, fill: 'currentColor', stroke: 'none' }),
      h('rect', { key: 'b', x: 13.4, y: 5, width: 3.6, height: 14, rx: 1.2, fill: 'currentColor', stroke: 'none' }),
    ],
    reset: [h('path', { key: 'p', d: 'M3.5 12a8.5 8.5 0 1 0 2.6-6.1M3.5 5v5h5' })],
    skip: [
      h('path', { key: 'p', d: 'M6 5.5 16 12 6 18.5z', fill: 'currentColor', stroke: 'none' }),
      h('path', { key: 'l', d: 'M19 5v14' }),
    ],
    check: [h('path', { key: 'p', d: 'M4.5 12.5 9.5 17.5 19.5 6.5' })],
    clock: [
      h('circle', { key: 'c', cx: 12, cy: 12, r: 8.5 }),
      h('path', { key: 'p', d: 'M12 7.5V12l3.2 2' }),
    ],
    pin: [
      h('path', { key: 'p', d: 'M12 21s6.5-5.7 6.5-10.5A6.5 6.5 0 0 0 5.5 10.5C5.5 15.3 12 21 12 21z' }),
      h('circle', { key: 'c', cx: 12, cy: 10.4, r: 2.4 }),
    ],
    bell: [
      h('path', { key: 'p', d: 'M6 9.5a6 6 0 0 1 12 0c0 4 1.5 5.5 1.5 5.5h-15S6 13.5 6 9.5z' }),
      h('path', { key: 'q', d: 'M10 18.5a2 2 0 0 0 4 0' }),
    ],
    calendar: [
      h('rect', { key: 'r', x: 3.5, y: 5, width: 17, height: 15.5, rx: 2.5 }),
      h('path', { key: 'p', d: 'M3.5 10h17M8 3.5v3.5M16 3.5v3.5' }),
    ],
    sheet: [
      h('rect', { key: 'r', x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }),
      h('path', { key: 'p', d: 'M3.5 9.5h17M9.5 9.5v10M15 9.5v10' }),
    ],
    spark: [
      h('path', { key: 'p', d: 'M12 3.5 13.9 9.6 20 11.5l-6.1 1.9L12 19.5l-1.9-6.1L4 11.5l6.1-1.9z' }),
    ],
    robot: [
      h('rect', { key: 'r', x: 4.5, y: 7.5, width: 15, height: 11, rx: 3 }),
      h('path', { key: 'p', d: 'M12 3.5v4M8.5 12.5v1.5M15.5 12.5v1.5' }),
    ],
    file: [
      h('path', { key: 'p', d: 'M6.5 3.5h7L18 8v12.5H6.5z' }),
      h('path', { key: 'q', d: 'M13.5 3.5V8H18' }),
    ],
    image: [
      h('rect', { key: 'r', x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }),
      h('circle', { key: 'c', cx: 8.6, cy: 9.6, r: 1.6 }),
      h('path', { key: 'p', d: 'M4 17.2 9 12.6l3.8 3.4 2.8-2.4 4.4 3.8' }),
    ],
    close: [h('path', { key: 'p', d: 'M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5' })],
    // A pen for "correct this row". Distinct from `refresh` (re-read the file),
    // which is a different promise: this one changes one line, that one redoes all.
    pen: [
      h('path', { key: 'p', d: 'M15.5 4.6 19.4 8.5 9 18.9l-4.8 1 1-4.8z' }),
      h('path', { key: 'q', d: 'M13.6 6.5 17.5 10.4' }),
    ],
    // "This one has no end and is still running" — an open bracket, not a clock,
    // because a clock face means a number is being counted somewhere.
    ongoing: [
      h('path', { key: 'p', d: 'M12 4.5a7.5 7.5 0 1 0 7.5 7.5' }),
      h('circle', { key: 'c', cx: 12, cy: 12, r: 2, fill: 'currentColor', stroke: 'none' }),
    ],
    expand: [h('path', { key: 'p', d: 'M14 4.5h5.5V10M10 19.5H4.5V14M19.5 4.5 13 11M4.5 19.5 11 13' })],
    minus: [h('path', { key: 'p', d: 'M6 12h12' })],
    plus: [h('path', { key: 'p', d: 'M12 6v12M6 12h12' })],
    refresh: [h('path', { key: 'p', d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5.5V11h-5.5' })],
    flame: [
      h('path', {
        key: 'p',
        d: 'M12 3s5 4.2 5 8.6a5 5 0 0 1-10 0C7 9.4 9 7.6 9 7.6s.6 2 1.8 2c1.4 0 1.2-4.6 1.2-6.6z',
      }),
    ],
    target: [
      h('circle', { key: 'c', cx: 12, cy: 12, r: 8 }),
      h('circle', { key: 'd', cx: 12, cy: 12, r: 3.4 }),
    ],
    trending: [h('path', { key: 'p', d: 'M4 16.5 9 11l3.6 3.6L20 7M20 7h-4.6M20 7v4.6' })],
    'chevron-left': [h('path', { key: 'p', d: 'M14.5 5.5 8 12l6.5 6.5' })],
    'chevron-right': [h('path', { key: 'p', d: 'M9.5 5.5 16 12l-6.5 6.5' })],
    orbit: [
      h('circle', { key: 'c', cx: 12, cy: 12, r: 3.6, fill: 'currentColor', stroke: 'none' }),
      h('ellipse', { key: 'e', cx: 12, cy: 12, rx: 8.6, ry: 4.3, transform: 'rotate(-28 12 12)' }),
      h('circle', { key: 'd', cx: 19.4, cy: 8.6, r: 1.5, fill: 'currentColor', stroke: 'none' }),
    ],
    // Six dots: the universal "this bit moves the window" mark, and the only
    // place on the card where a drag starts.
    grip: [
      h('circle', { key: 'a', cx: 9, cy: 6.5, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'b', cx: 15, cy: 6.5, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'c', cx: 9, cy: 12, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'd', cx: 15, cy: 12, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'e', cx: 9, cy: 17.5, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      h('circle', { key: 'f', cx: 15, cy: 17.5, r: 1.7, fill: 'currentColor', stroke: 'none' }),
    ],
  }
  return h('svg', common, paths[name] || paths.spark)
}

/**
 * The Pomodoro / countdown ring — and, with `segments`, the day ring.
 *
 * Two geometries, one component:
 *
 *   progress only   one arc filling clockwise. Used by the pomodoro and by every
 *                   countdown; `progress` is a fraction of the whole.
 *   segments        the circle cut into `segments` cells — one per day of a
 *                   multi-day task. `doneIndex` says which cell is today: the
 *                   ones before it are drawn solid, today is drawn dimmed (the
 *                   day is not over yet), the rest stay as track.
 *
 * The day ring exists because a five-day task has no meaningful countdown: an
 * arc that sweeps 1/120th of a turn per hour reads as broken, while "three of
 * five cells are lit" reads as "day three" without a legend. Both shapes keep
 * their centre free for the number that names the same fact.
 */
function ring(props) {
  var size = props.size || 208
  var stroke = props.stroke || 10
  var radius = (size - stroke) / 2
  var circumference = 2 * Math.PI * radius
  var progress = util.clamp(props.progress || 0, 0, 1)
  var offset = circumference * (1 - progress)
  var gradientId = props.gradientId || 'ot-ring-gradient'
  var altId = gradientId + '-break'
  var center = size / 2
  var segments = Math.max(0, Math.floor(Number(props.segments) || 0))
  var doneIndex = Number(props.doneIndex)
  if (!Number.isFinite(doneIndex)) doneIndex = -1

  var arcs = []
  if (segments > 0) {
    // The CSS rule that recolours a continuous arc on a break cannot reach an
    // inline `url(...)`, so the last-day colour is chosen here.
    var arcGradient = props.break ? altId : gradientId
    // A small gap between cells turns the fill into countable beads: a solid
    // half-ring says "50%", five separate cells say "day three".
    var gap = circumference * 0.016
    var cell = circumference / segments - gap
    for (var index = 0; index < segments; index += 1) {
      var state = index < doneIndex ? 'done' : index === doneIndex ? 'now' : 'todo'
      arcs.push(
        h('circle', {
          key: 'seg-' + index,
          className: 'ot-ring-seg ot-ring-seg-' + state,
          cx: center,
          cy: center,
          r: radius,
          strokeWidth: stroke,
          strokeDasharray: String(cell) + ' ' + String(circumference),
          strokeDashoffset: String(-(index * circumference / segments + gap / 2)),
          style:
            state === 'todo'
              ? { stroke: 'color-mix(in srgb, var(--ot-text) 12%, transparent)' }
              : { stroke: 'url(#' + arcGradient + ')', opacity: state === 'now' ? 0.4 : 1 },
        }),
      )
    }
  }

  /**
   * Notches for what is coming *inside* the interval the arc describes.
   *
   * A progress ring can only say how far through you are; it cannot say that a
   * 15:00 meeting sits in the middle of a 12:00–18:00 block. Each mark is a
   * fraction of the same interval, drawn as a rounded dash on the track, so the
   * arc reaches the notch exactly when that row starts. Marks share the accent
   * on purpose — they are the same kind of thing as the arc (your schedule),
   * just ahead of it.
   */
  var marks = Array.isArray(props.marks) ? props.marks : []
  var markArcs = []
  if (segments === 0 && marks.length > 0) {
    var tick = Math.max(3.4, circumference * 0.04)
    var notch = Math.max(1.6, circumference * 0.02)
    for (var markIndex = 0; markIndex < marks.length; markIndex += 1) {
      var at = Number(marks[markIndex] && marks[markIndex].at)
      if (!Number.isFinite(at)) continue
      at = util.clamp(at, 0.004, 0.996)
      // Two strokes: a cut in the track, then the mark inside it. A single dash
      // on the small capsule ring read as a loose fragment of arc; the cut is what makes it
      // a notch — a place, not a piece.
      markArcs.push(
        h('circle', {
          key: 'mark-cut-' + markIndex,
          className: 'ot-ring-mark-cut',
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          strokeWidth: stroke,
          strokeDasharray: String(tick + notch * 2) + ' ' + String(circumference),
          strokeDashoffset: String(-(at * circumference - (tick + notch * 2) / 2)),
        }),
        h('circle', {
          key: 'mark-' + markIndex,
          className: 'ot-ring-mark',
          cx: center,
          cy: center,
          r: radius,
          fill: 'none',
          strokeWidth: stroke,
          strokeDasharray: String(tick) + ' ' + String(circumference),
          strokeDashoffset: String(-(at * circumference - tick / 2)),
        }),
      )
    }
  }

  return h(
    'div',
    {
      className: util.cx('ot-ring', props.className, props.break ? 'ot-ring-break' : null, props.running ? 'running' : null),
      style: { width: size, height: size },
    },
    h(
      'svg',
      { className: 'ot-ring-svg', viewBox: '0 0 ' + size + ' ' + size, role: 'img', 'aria-label': props.label || '计时进度' },
      h(
        'defs',
        null,
        h(
          'linearGradient',
          { id: gradientId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
          h('stop', { offset: '0%', stopColor: 'var(--ot-accent)' }),
          h('stop', { offset: '100%', stopColor: 'var(--ot-accent-2)' }),
        ),
        h(
          'linearGradient',
          { id: altId, x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
          h('stop', { offset: '0%', stopColor: 'var(--ot-accent-3)' }),
          h('stop', { offset: '100%', stopColor: 'var(--ot-accent)' }),
        ),
      ),
      h('circle', { className: 'ot-ring-track', cx: center, cy: center, r: radius, strokeWidth: stroke }),
      segments > 0
        ? arcs
        : h('circle', {
            className: 'ot-ring-arc',
            cx: center,
            cy: center,
            r: radius,
            strokeWidth: stroke,
            strokeDasharray: String(circumference),
            strokeDashoffset: String(offset),
            // Inline, like the day segments: the stylesheet can only name one
            // gradient id, and the floating card is its own page with its own id
            // (`ot-mini-gradient`). Without this its arc resolved to a gradient
            // that does not exist and painted nothing.
            style: { stroke: 'url(#' + (props.break ? altId : gradientId) + ')' },
          }),
      markArcs.length > 0 ? markArcs : null,
    ),
    h('div', { className: 'ot-ring-center' }, props.children),
  )
}

function stat(props) {
  return h(
    'div',
    { className: util.cx('ot-stat', util.animationClass(props.animKey, null)) },
    h('div', { className: 'ot-stat-label' }, props.icon ? h('span', { style: { marginRight: 5, verticalAlign: '-2px' } }, glyph(props.icon, 13)) : null, props.label),
    h('div', { className: 'ot-stat-value' }, props.value),
    props.foot ? h('div', { className: 'ot-stat-foot' }, props.foot) : null,
  )
}

/**
 * Build one button element.
 *
 * `createElement('button', config, icon, label)` looks obviously correct and is
 * not: the label is silently dropped, leaving icon-only buttons all over the
 * panel. Whatever the cause — a React build quirk, a bundler interaction — the
 * fix is to stop depending on it. The label is placed in the config's own
 * `children` array, and every call site goes through `ui.button`, which is a
 * plain function returning this element rather than a component.
 */
function createButtonElement(props, children) {
  var extra = {}
  if (props.title) extra.title = props.title
  /**
   * A ref handed to `ui.button` belongs to the `<button>` it builds.
   *
   * This function *is* the component: call sites write `ui.button({ ... })`, a
   * plain call, so React never inspects `props.ref` and a dropped ref is silent.
   * That is exactly how the small card's drag handle became a null ref — the dot
   * accepted a press and never moved, while the pill (an element ref on a
   * `<span>`) dragged fine. Copying it onto the element config is what makes
   * `ref` mean what every caller already assumed it meant.
   */
  if (props.ref !== undefined && props.ref !== null) extra.ref = props.ref
  // Same reason as `ref`: this is a plain function call, so React never sees the
  // config object. Without copying `key` every button inside a `.map` — and every
  // fixed action row built as an array — logs a missing-key warning.
  if (props.key !== undefined && props.key !== null) extra.key = props.key
  var label = children === undefined || children === null ? props.children : children
  // `children` is an array because that is the only shape that keeps the label
  // (see above), and React asks every array child for a key. A keyed Fragment
  // carries the label without adding a wrapper element to the button.
  var iconElement = props.icon ? glyph(props.icon, props.small ? 12 : 14) : null
  return h(
    'button',
    Object.assign(
      {
        type: 'button',
        className: util.cx('ot-btn', props.variant === 'primary' ? 'ot-btn-primary' : null, props.variant === 'ghost' ? 'ot-btn-ghost' : null, props.small ? 'ot-btn-sm' : null, props.iconOnly ? 'ot-btn-icon' : null, props.className),
        onClick: props.onClick,
        disabled: props.disabled === true,
        title: props.title,
        'aria-label': props.ariaLabel || props.title,
        children: [
          iconElement === null ? null : React.cloneElement(iconElement, { key: 'icon' }),
          label === undefined || label === null ? null : h(React.Fragment, { key: 'label' }, label),
        ],
      },
      extra,
    ),
  )
}

function button(props, children) {
  return createButtonElement(props, children)
}

button.displayName = 'OrbitButton'

function switchRow(props) {
  return h(
    'label',
    { className: 'ot-switch' },
    h('input', {
      type: 'checkbox',
      checked: props.checked === true,
      onChange: function (event) {
        props.onChange(event.target.checked)
      },
    }),
    h('span', { className: 'ot-sub' }, props.label),
  )
}

function numberField(props) {
  return h(
    'div',
    { className: 'ot-field' },
    h('span', { className: 'ot-field-label' }, props.label),
    h('input', {
      className: 'ot-input ot-input-num',
      type: 'number',
      min: props.min === undefined ? 1 : props.min,
      max: props.max === undefined ? 999 : props.max,
      value: props.value,
      onChange: function (event) {
        var next = Number(event.target.value)
        if (Number.isFinite(next)) props.onChange(next)
      },
    }),
    props.suffix ? h('span', { className: 'ot-sub' }, props.suffix) : null,
  )
}

function textField(props) {
  return h(
    'div',
    { className: 'ot-field' },
    h('span', { className: 'ot-field-label' }, props.label),
    h('input', {
      className: 'ot-input',
      type: 'text',
      value: props.value === undefined || props.value === null ? '' : props.value,
      placeholder: props.placeholder || '',
      onChange: function (event) {
        props.onChange(event.target.value)
      },
      onKeyDown: props.onKeyDown,
    }),
  )
}

/**
 * Whether a value can be handed to React as children.
 *
 * This exists because of a trap that cost the whole page: React calls a function
 * component as `Component(props, legacyContext)`, where the second argument is an
 * *empty object* when the legacy context API is not in use. `note` takes an
 * optional second argument as a convenience, so under `h(ui.note, props, text)`
 * it read that context object as the message and rendered `{}` — and React
 * answers "Objects are not valid as a React child" by unmounting the tree. The
 * panel went blank, the calendar being opened was all it took.
 *
 * So the second argument only counts when it is actually something React can
 * render: a string, a number, a real element, or an array of them.
 */
function isRenderable(value) {
  if (value === null || value === undefined) return false
  var kind = typeof value
  if (kind === 'string' || kind === 'number') return true
  if (kind !== 'object') return false
  if (Array.isArray(value)) return true
  // React elements carry `$$typeof`; the context object React passes does not.
  return value.$$typeof !== undefined
}

/**
 * A neutral block for a message that belongs in the page.
 *
 * Two call shapes exist in this codebase — `note({ variant, children })` and
 * `note({ variant }, text)` — and the second one used to render an empty box,
 * which is exactly how a failed action came to look like a no-op. Accepting both
 * is cheaper than auditing every call site, and it cannot regress the first.
 *
 * The second argument is filtered through `isRenderable` rather than a plain
 * `undefined` test: see there for the `{}` that React passes in its place.
 */
function note(props, children) {
  var content = isRenderable(children) ? children : props.children
  return h('div', { className: util.cx('ot-note', props.variant ? 'ot-note-' + props.variant : null) }, content)
}

function card(props) {
  return h(
    'section',
    { className: util.cx('ot-card', props.pad === false ? null : 'ot-card-pad', props.className) },
    props.title ? h('h3', { className: 'ot-card-title' }, h('i', { className: 'ot-dot' }), props.title, props.aside || null) : null,
    props.children,
  )
}

exports.glyph = glyph
exports.ring = ring
exports.stat = stat
exports.createButtonElement = createButtonElement
exports.button = button
exports.switchRow = switchRow
exports.numberField = numberField
exports.textField = textField
exports.note = note
exports.card = card
