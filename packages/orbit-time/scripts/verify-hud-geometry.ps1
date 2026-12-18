# Can a click anywhere along the widget's control strip land on nothing?
#
# The strip used to be three 26 px buttons with 8 px between them: at 200% that
# is a 16 px dead band at each seam, and a click there is swallowed silently --
# which is exactly what "this button does not respond" looks like. This walks the
# whole strip, including the seams, and reports any coordinate that resolves to
# no control.
#
# Since the capsule grew an agenda rail, the strip also has to stay inside the
# fixed 64 px header band for every taller tier. The pill is 288 px wide and its
# height follows the row count the host publishes (50 + 18*N + 8, plus 19 for a
# relay): 94, 112, 131, 149 ... up to 293 with the host's 12 near rows and a relay.
# The window controls must still be the three targets at the top, and the rail
# rows below them must stay plain drag surface. This checks both.
#
# Design constants mirror Scale-Ui() in src/host/hud.ps1: pillWidth 288, header
# band 64 (the ring, clock and controls live there; `pillHeight` is the tier).
#
# Prints one JSON line for the calling test.
# ASCII only.

$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Drawing

$findings = New-Object System.Collections.ArrayList
$ok = $true

# Sample taller tiers at 100%. 64 is the legacy/relay-only capsule; 94/112/130/
# 131/149 are 2-4 rail rows +/- the relay line, and 220/293 are 8 near rows and
# the host's maximum of 12 near rows, each with a relay. The control rects are
# height-independent, so the same strip walk covers every tier; the tier list
# exists to prove the points below the header stay drag surface even at the top.
$tiers = @(64, 94, 112, 130, 131, 149, 220, 293)
$minTargetAt200 = 0

foreach ($scale in @(1.0, 1.25, 1.5, 2.0)) {
  $s = { param([double]$v) [int][Math]::Round($v * $scale) }
  $pillWidth = & $s 288
  # The header band, not the whole pill: this is what the control strip is built
  # from, so growing the agenda rail cannot stretch the buttons down over it.
  $headerHeight = & $s 64
  $button = & $s 26
  $gap = & $s 8
  $edge = & $s 6
  $arm = [Math]::Max(3, (& $s 4))
  $stripTop = & $s 16
  $stripHeight = $headerHeight - 2 * $stripTop

  $closeRight = $pillWidth - $edge
  $closeLeft = $closeRight - $button
  $expandLeft = $closeLeft - $button - $gap
  $minLeft = $expandLeft - $button - $gap

  $hitClose = New-Object System.Drawing.Rectangle ($closeLeft - $arm), $stripTop, (($closeRight + $arm) - ($closeLeft - $arm)), $stripHeight
  $hitExpand = New-Object System.Drawing.Rectangle $expandLeft, $stripTop, ($hitClose.X - $expandLeft), $stripHeight
  $hitMin = New-Object System.Drawing.Rectangle $minLeft, $stripTop, ($hitExpand.X - $minLeft), $stripHeight
  $hitPlay = New-Object System.Drawing.Rectangle (& $s 10), ([int](($headerHeight - (& $s 44)) / 2)), (& $s 44), (& $s 44)

  # Same order as Get-PillHit in hud.ps1.
  function Resolve-Target($point) {
    if ($hitClose.Contains($point)) { return 'close' }
    if ($hitMin.Contains($point)) { return 'min' }
    if ($hitExpand.Contains($point)) { return 'expand' }
    if ($hitPlay.Contains($point)) { return 'play' }
    return 'drag'
  }

  # Walk the whole strip: from the left edge of the minimise region to the right
  # edge of the close region, at three heights. The rects are the same for every
  # agenda tier (they are built from the header band), so one walk covers them all.
  $startX = $hitMin.X
  $endX = $hitClose.Right - 1
  $dead = New-Object System.Collections.ArrayList
  foreach ($y in @($hitMin.Y, [int]($hitMin.Y + $hitMin.Height / 2), ($hitMin.Bottom - 1))) {
    for ($x = $startX; $x -le $endX; $x++) {
      $target = Resolve-Target (New-Object System.Drawing.Point $x, $y)
      if ($target -eq 'drag') { [void]$dead.Add("$x,$y") }
    }
  }

  # The seam coordinates are the ones that used to be dead, so name them.
  $seams = @($hitExpand.X, $hitClose.X)
  $seamY = $hitMin.Y + 1
  foreach ($sx in $seams) {
    $target = Resolve-Target (New-Object System.Drawing.Point $sx, $seamY)
    [void]$findings.Add(@{ scale = $scale; seam = $sx; target = $target })
    if ($target -eq 'drag') { $ok = $false }
  }

  [void]$findings.Add(@{
      scale = $scale
      dead = $dead.Count
      min = "$($hitMin.X)..$($hitMin.Right)"
      expand = "$($hitExpand.X)..$($hitExpand.Right)"
      close = "$($hitClose.X)..$($hitClose.Right)"
      minWidth = $hitMin.Width
    })
  if ($dead.Count -gt 0) { $ok = $false }
  if ($scale -eq 2.0) { $minTargetAt200 = $hitMin.Width }

  # On the taller tiers, points below the header strip are rail / drag surface.
  # If the control rects were stretched with the pill these would resolve to
  # close or expand and the right-hand ends of the agenda rows would be buttons.
  foreach ($tier in $tiers) {
    if ($tier -le 64) { continue }
    $pillHeight = & $s $tier
    foreach ($pt in @(@(200, 60), @(260, 60), @(80, 100), @(260, 100))) {
      $px = & $s $pt[0]
      $py = & $s $pt[1]
      if ($py -ge $pillHeight) { continue }
      $target = Resolve-Target (New-Object System.Drawing.Point $px, $py)
      [void]$findings.Add(@{ scale = $scale; tier = $tier; at = "$px,$py"; rail = $target })
      if ($target -ne 'drag') { $ok = $false }
    }
  }
}

@{
  ok = $ok
  findings = $findings
  # The minimise target at 200%: the old 26 px glyph sat in a 68 px wide slot.
  minTargetWidth = $minTargetAt200
} | ConvertTo-Json -Depth 5 -Compress
