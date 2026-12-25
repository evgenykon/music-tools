<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  computeSpectrogram,
  mixToMono,
  noteTicks,
  spectrumColor,
  type NoteTick,
  type RxSelection,
  type Spectrogram,
} from '~/composables/useSpectrum'

const props = defineProps<{
  channels: Float32Array[]
  sampleRate: number
  duration: number
  selection: RxSelection | null
  playhead: number
  playing?: boolean
}>()

const emit = defineEmits<{
  (event: 'update:selection', value: RxSelection | null): void
  (event: 'seek', seconds: number): void
}>()

const MIN_HZ = 30
const RULER_W = 108
const TIME_H = 26
const HEIGHT_MIN = 460
const HEIGHT_MAX = 760
const SCROLL_H = 14
/** Smallest visible time window, seconds. */
const MIN_SPAN_SECONDS = 0.02
/** Smallest visible frequency window, ratio of its bounds. */
const MIN_HZ_RATIO = 1.06

const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
/** Plot height follows the viewport: about three quarters of the window, 460…760 px. */
const height = ref(620)
const scrollbar = ref<HTMLDivElement | null>(null)
const spec = shallowRef<Spectrogram | null>(null)
const width = ref(800)

/** Visible time window, seconds. */
const t0 = ref(0)
const t1 = ref(1)
/** Visible frequency window, Hz. */
const fLo = ref(MIN_HZ)
const fHi = ref(1000)

let mono: Float32Array | null = null
let offscreen: HTMLCanvasElement | null = null
let offscreenKey = ''
/** Bumped on every spectrogram recompute so the cached image can never go stale. */
let specVersion = 0
/**
 * The spectrogram is computed for a window wider than what is visible
 * (`specFromSec…specFromSec + specSpanSec`), so panning and playback follow
 * only blit a sub-rectangle of the cached image instead of running an FFT
 * on every animation frame.
 */
let specFromSec = 0
let specSpanSec = 1
let resizeObserver: ResizeObserver | null = null
let dragging = false
let dragMoved = false
let dragStartX = 0
let dragStartY = 0
let dragStartSample = 0
let dragStartHz = 0
/** Last pointer position over the plot, fractions 0..1: zoom buttons anchor here. */
let pointerAnchorX: number | null = null
let pointerAnchorY: number | null = null
let scrollDragging = false
let scrollPointerId = -1
/**
 * After a zoom the point under the cursor sits in the centre, so the same
 * screen position no longer points at it. The anchor time (s) and frequency
 * (Hz) stay pinned for the rest of the gesture; `null` means "take the point
 * under the pointer again" (the pointer moved or the view was scrolled).
 */
let timeAnchorTime: number | null = null
let freqAnchorHz: number | null = null

const maxHz = computed(() => Math.min(props.sampleRate / 2, 20000))

const zoomTime = computed(() => {
  const span = Math.max(1e-9, t1.value - t0.value)
  return Math.max(1, (props.duration || span) / span)
})

const zoomFreq = computed(() => {
  const full = Math.log(maxHz.value / MIN_HZ)
  const span = Math.log(fHi.value / fLo.value)
  return full > 0 ? Math.max(1, full / span) : 1
})

const zoomLabel = computed(() => {
  const parts: string[] = []
  if (zoomTime.value > 1.005) parts.push(`время ×${zoomTime.value.toFixed(zoomTime.value >= 10 ? 0 : 1)}`)
  if (zoomFreq.value > 1.005) parts.push(`частота ×${zoomFreq.value.toFixed(zoomFreq.value >= 10 ? 0 : 1)}`)
  return parts.join(' · ')
})

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function freqToUnit(freq: number): number {
  return Math.log(freq / fLo.value) / Math.log(fHi.value / fLo.value)
}

function freqToY(freq: number, plotH: number): number {
  const clamped = clamp(freq, fLo.value, fHi.value)
  return (1 - freqToUnit(clamped)) * plotH
}

function yToFreq(y: number, plotH: number): number {
  const unit = clamp(1 - y / plotH, 0, 1)
  return fLo.value * Math.pow(fHi.value / fLo.value, unit)
}

function xToTime(x: number, plotW: number): number {
  const fraction = clamp((x - RULER_W) / plotW, 0, 1)
  return t0.value + fraction * (t1.value - t0.value)
}

function timeToX(seconds: number, plotW: number): number {
  const span = Math.max(1e-9, t1.value - t0.value)
  return RULER_W + ((clamp(seconds, t0.value, t1.value) - t0.value) / span) * plotW
}

function formatTick(seconds: number, step: number): string {
  if (step < 0.1) {
    const total = Math.round(seconds * 100)
    return `${Math.floor(total / 100)}.${String(total % 100).padStart(2, '0')}`
  }
  if (step < 1) {
    const total = Math.round(seconds * 10)
    return `${Math.floor(total / 10)}.${total % 10}`
  }
  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  return `${minutes}:${String(total % 60).padStart(2, '0')}`
}

function formatHz(freq: number): string {
  if (freq >= 1000) return `${(freq / 1000).toFixed(freq >= 10000 ? 1 : 2)}k`
  return `${Math.round(freq)}`
}

/** Pick ruler ticks that don't collide vertically: octaves and A4 first. */
function pickLabels(ticks: NoteTick[], plotH: number): Set<number> {
  const labelled = new Set<number>()
  const placed: number[] = []
  const priority = [...ticks]
    .filter((tick) => tick.octave || tick.midi === 69)
    .sort((a, b) => b.midi - a.midi)
  for (const tick of priority) {
    const y = freqToY(tick.freq, plotH)
    if (placed.every((other) => Math.abs(other - y) >= 10)) {
      labelled.add(tick.midi)
      placed.push(y)
    }
  }
  const rest = [...ticks].sort((a, b) => b.midi - a.midi)
  for (const tick of rest) {
    if (labelled.has(tick.midi)) continue
    const y = freqToY(tick.freq, plotH)
    if (placed.every((other) => Math.abs(other - y) >= 21)) {
      labelled.add(tick.midi)
      placed.push(y)
    }
  }
  return labelled
}

function buildOffscreen(plotW: number, plotH: number, dpr: number): HTMLCanvasElement | null {
  const current = spec.value
  if (!current) return null
  const viewSpan = Math.max(1e-9, t1.value - t0.value)
  const widthRatio = clamp(specSpanSec / viewSpan, 1, 2)
  const iw = Math.max(1, Math.round(plotW * dpr * widthRatio))
  const ih = Math.max(1, Math.round(plotH * dpr))
  const key = `${specVersion}:${iw}:${ih}:${fLo.value.toFixed(2)}:${fHi.value.toFixed(2)}`
  if (offscreen && offscreenKey === key) return offscreen
  const target = document.createElement('canvas')
  target.width = iw
  target.height = ih
  const octx = target.getContext('2d')
  if (!octx) return null
  const image = octx.createImageData(iw, ih)
  const pixels = image.data
  const { frames, bins, data, sampleRate, hop } = current
  const srcLo = fLo.value
  const srcHi = fHi.value
  const nyquist = sampleRate / 2
  const frameSeconds = hop / sampleRate

  // Precompute bin index for each pixel row (log frequency axis).
  const rowBin = new Int32Array(ih)
  for (let py = 0; py < ih; py += 1) {
    const unit = 1 - (py + 0.5) / ih
    const freq = srcLo * Math.pow(srcHi / srcLo, unit)
    rowBin[py] = clamp(Math.round((freq / nyquist) * (bins - 1)), 0, bins - 1)
  }
  for (let px = 0; px < iw; px += 1) {
    // Pixel → time inside the cached window → frame index (interpolated, so a deep zoom stays smooth).
    const time = specFromSec + ((px + 0.5) / iw) * specSpanSec
    const fpos = clamp((time - specFromSec) / frameSeconds, 0, frames - 1)
    const fa = Math.max(0, Math.min(frames - 1, Math.floor(fpos)))
    const fb = Math.min(frames - 1, fa + 1)
    const fw = fpos - fa
    const baseA = fa * bins
    const baseB = fb * bins
    for (let py = 0; py < ih; py += 1) {
      const bin = rowBin[py]!
      const value = data[baseA + bin]! * (1 - fw) + data[baseB + bin]! * fw
      const [r, g, b] = spectrumColor(value)
      // Very quiet bins fade into the background.
      const alpha = value < 0.04 ? 0 : 255
      const at = (py * iw + px) * 4
      pixels[at] = alpha ? r : 0
      pixels[at + 1] = alpha ? g : 0
      pixels[at + 2] = alpha ? b : 0
      pixels[at + 3] = 255
    }
  }
  octx.putImageData(image, 0, 0)
  offscreen = target
  offscreenKey = key
  return target
}

function draw() {
  const el = canvas.value
  if (!el) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const cssW = Math.max(320, width.value)
  const cssH = height.value
  if (el.width !== Math.round(cssW * dpr) || el.height !== Math.round(cssH * dpr)) {
    el.width = Math.round(cssW * dpr)
    el.height = Math.round(cssH * dpr)
  }
  const ctx = el.getContext('2d')
  if (!ctx) return
  const plotW = cssW - RULER_W
  const plotH = cssH - TIME_H

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  // Spectrogram image.
  ctx.fillStyle = '#0a0c14'
  ctx.fillRect(RULER_W, 0, plotW, plotH)
  const image = buildOffscreen(plotW, plotH, dpr)
  if (image) {
    // The cached image covers a wider window than the view: blit just the visible slice.
    const viewSpan = Math.max(1e-9, t1.value - t0.value)
    const scale = image.width / Math.max(1e-9, specSpanSec)
    const sx = clamp((t0.value - specFromSec) * scale, 0, Math.max(0, image.width - 1))
    const sw = Math.max(1, Math.min(image.width - sx, viewSpan * scale))
    ctx.drawImage(image, sx, 0, sw, image.height, RULER_W, 0, plotW, plotH)
  }

  // Frequency grid lines at note positions.
  const ticks = noteTicks(Math.max(MIN_HZ, fLo.value), Math.min(maxHz.value, fHi.value))
  const labelled = pickLabels(ticks, plotH)
  ctx.save()
  for (const tick of ticks) {
    if (!labelled.has(tick.midi)) continue
    const y = Math.round(freqToY(tick.freq, plotH)) + 0.5
    ctx.strokeStyle = tick.octave ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.07)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(RULER_W, y)
    ctx.lineTo(cssW, y)
    ctx.stroke()
  }
  ctx.restore()

  // Time grid over the visible window.
  const span = Math.max(1e-9, t1.value - t0.value)
  const steps = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const minSeconds = (64 / Math.max(1, plotW)) * span
  const step = steps.find((value) => value >= minSeconds) ?? 600
  const firstTick = Math.ceil((t0.value - step * 1e-6) / step) * step
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.09)'
  ctx.lineWidth = 1
  for (let t = firstTick; t <= t1.value + step * 1e-6; t += step) {
    const x = Math.round(timeToX(t, plotW)) + 0.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, plotH)
    ctx.stroke()
  }
  ctx.restore()

  // Left frequency ruler background.
  ctx.fillStyle = '#0d0f11'
  ctx.fillRect(0, 0, RULER_W, cssH)
  ctx.strokeStyle = 'rgba(255,255,255,0.22)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(RULER_W + 0.5, 0)
  ctx.lineTo(RULER_W + 0.5, plotH)
  ctx.stroke()

  ctx.textBaseline = 'middle'
  for (const tick of ticks) {
    const y = freqToY(tick.freq, plotH)
    const major = labelled.has(tick.midi)
    ctx.strokeStyle = major ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.22)'
    ctx.beginPath()
    ctx.moveTo(RULER_W - (major ? 9 : 4), Math.round(y) + 0.5)
    ctx.lineTo(RULER_W, Math.round(y) + 0.5)
    ctx.stroke()
    if (!major) continue
    ctx.fillStyle = tick.octave ? '#f1f5f9' : '#cbd5e1'
    ctx.font = `${tick.octave ? '600' : '500'} 11px ui-sans-serif, system-ui, sans-serif`
    ctx.textAlign = 'left'
    ctx.fillText(tick.label, 6, y)
    ctx.fillStyle = '#7f8a96'
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.textAlign = 'right'
    ctx.fillText(formatHz(tick.freq), RULER_W - 12, y)
  }

  // Time ruler background.
  ctx.fillStyle = '#0d0f11'
  ctx.fillRect(0, plotH, cssW, TIME_H)
  ctx.strokeStyle = 'rgba(255,255,255,0.22)'
  ctx.beginPath()
  ctx.moveTo(0, plotH + 0.5)
  ctx.lineTo(cssW, plotH + 0.5)
  ctx.stroke()

  ctx.fillStyle = '#9aa4af'
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
  ctx.textBaseline = 'middle'
  for (let t = firstTick; t <= t1.value + step * 1e-6; t += step) {
    const x = timeToX(t, plotW)
    ctx.strokeStyle = 'rgba(255,255,255,0.4)'
    ctx.beginPath()
    ctx.moveTo(Math.round(x) + 0.5, plotH)
    ctx.lineTo(Math.round(x) + 0.5, plotH + 6)
    ctx.stroke()
    const nearLeft = x < RULER_W + 30
    ctx.textAlign = nearLeft ? 'left' : 'center'
    ctx.fillText(formatTick(t, step), nearLeft ? Math.max(RULER_W + 4, x) : x, plotH + TIME_H / 2 + 3)
  }
  // Corner label.
  ctx.fillStyle = '#64707c'
  ctx.font = '9px ui-sans-serif, system-ui, sans-serif'
  ctx.textAlign = 'left'
  ctx.fillText('Гц · ноты', 6, plotH + TIME_H / 2 + 3)

  // Selection rectangle.
  const selection = props.selection
  if (selection) {
    const sr = props.sampleRate
    const x1 = timeToX(selection.startSample / sr, plotW)
    const x2 = timeToX(selection.endSample / sr, plotW)
    const y1 = freqToY(selection.highHz, plotH)
    const y2 = freqToY(selection.lowHz, plotH)
    ctx.fillStyle = 'rgba(34, 211, 238, 0.16)'
    ctx.fillRect(x1, y1, x2 - x1, y2 - y1)
    ctx.strokeStyle = '#22d3ee'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x1 + 0.5, y1 + 0.5, Math.max(0, x2 - x1 - 1), Math.max(0, y2 - y1 - 1))
  }

  // Playhead.
  if (props.playhead >= t0.value && props.playhead <= t1.value) {
    const playX = timeToX(props.playhead, plotW)
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(playX, 0)
    ctx.lineTo(playX, plotH + 8)
    ctx.stroke()
  }
}

/** Compute the spectrogram for a window ~2.5× wider than the view (centred on it). */
function computeBuffer() {
  const sr = props.sampleRate
  if (!mono || !sr) return
  const duration = Math.max(1e-3, props.duration)
  const span = Math.max(1e-9, t1.value - t0.value)
  const bufferSpan = Math.min(duration, span * 2.5)
  const centre = (t0.value + t1.value) / 2
  const b0 = clamp(centre - bufferSpan / 2, 0, Math.max(0, duration - bufferSpan))
  const from = clamp(Math.floor(b0 * sr), 0, Math.max(0, mono.length - 1))
  const to = clamp(Math.ceil((b0 + bufferSpan) * sr), from + 64, mono.length)
  // Zoomed in: shorter frames give more frames per second, so the window stays sharp.
  const frameSize = bufferSpan <= 0.5 ? 1024 : bufferSpan <= 2 ? 2048 : 4096
  specVersion += 1
  const next = computeSpectrogram(mono.subarray(from, to), sr, { frameSize, maxFrames: 1400 })
  spec.value = next
  specFromSec = from / sr
  specSpanSec = Math.min(((next.frames - 1) * next.hop) / sr, (to - from) / sr)
  offscreenKey = ''
}

/** Redraw; the spectrogram itself is recomputed only when the cached window no longer fits. */
function rebuild() {
  const sr = props.sampleRate
  if (!mono || !sr) {
    spec.value = null
    offscreenKey = ''
    draw()
    return
  }
  const span = Math.max(1e-9, t1.value - t0.value)
  const covers = t0.value >= specFromSec - 1e-9
    && t1.value <= specFromSec + specSpanSec + 1e-9
  const fresh = specSpanSec >= span * 1.05 && specSpanSec <= span * 3.5
  if (!spec.value || !covers || !fresh) computeBuffer()
  draw()
}

function resetView() {
  t0.value = 0
  t1.value = Math.max(1e-3, props.duration)
  fLo.value = MIN_HZ
  fHi.value = maxHz.value
}

/** Zoom the time window by `factor`, keeping `targetTime` (seconds) in the centre. */
function zoomTimeAbout(factor: number, targetTime: number, redraw = true): boolean {
  const duration = Math.max(1e-3, props.duration)
  const span = t1.value - t0.value
  const minSpan = Math.min(duration, MIN_SPAN_SECONDS)
  const nextSpan = clamp(span / factor, minSpan, duration)
  if (nextSpan >= duration - 1e-9) {
    t0.value = 0
    t1.value = duration
    if (redraw) rebuild()
    return false
  }
  const start = clamp(targetTime - nextSpan / 2, 0, duration - nextSpan)
  t0.value = start
  t1.value = start + nextSpan
  if (redraw) rebuild()
  return true
}

/** Zoom the frequency window by `factor`, keeping `targetHz` in the centre. */
function zoomFreqAbout(factor: number, targetHz: number, redraw = true): boolean {
  const minHz = MIN_HZ
  const maxFreq = maxHz.value
  const lMin = Math.log(minHz)
  const lMax = Math.log(maxFreq)
  const full = lMax - lMin
  const l0 = Math.log(fLo.value)
  const l1 = Math.log(fHi.value)
  const span = l1 - l0
  const nextSpan = clamp(span / factor, Math.log(MIN_HZ_RATIO), full)
  if (nextSpan >= full - 1e-9) {
    fLo.value = minHz
    fHi.value = maxFreq
    if (redraw) rebuild()
    return false
  }
  const targetLog = Math.log(targetHz)
  const start = clamp(targetLog - nextSpan / 2, lMin, lMax - nextSpan)
  fLo.value = Math.exp(start)
  fHi.value = Math.exp(start + nextSpan)
  if (redraw) rebuild()
  return true
}

/** Zoom time around the pointer, or around the pinned anchor of the running gesture. */
function zoomTimeTo(factor: number, pointerFx: number, redraw = true) {
  const target = timeAnchorTime ?? t0.value + pointerFx * (t1.value - t0.value)
  const zoomed = zoomTimeAbout(factor, target, redraw)
  timeAnchorTime = zoomed ? target : null
}

/** Zoom frequency around the pointer, or around the pinned anchor of the running gesture. */
function zoomFreqTo(factor: number, pointerFy: number, redraw = true) {
  const target = freqAnchorHz ?? fLo.value * Math.pow(fHi.value / fLo.value, pointerFy)
  const zoomed = zoomFreqAbout(factor, target, redraw)
  freqAnchorHz = zoomed ? target : null
}

function scrollTime(delta: number) {
  const duration = Math.max(1e-3, props.duration)
  const span = t1.value - t0.value
  if (span >= duration - 1e-9) return
  const shift = (delta / 800) * span * 0.5
  const start = clamp(t0.value + shift, 0, duration - span)
  if (start === t0.value) return
  t0.value = start
  t1.value = start + span
  timeAnchorTime = null
  rebuild()
}

/** Alt + Shift + wheel: pan the frequency window (log scale). */
function panFreq(delta: number) {
  const lMin = Math.log(MIN_HZ)
  const lMax = Math.log(maxHz.value)
  const l0 = Math.log(fLo.value)
  const l1 = Math.log(fHi.value)
  const span = l1 - l0
  if (span >= lMax - lMin - 1e-9) return
  const shift = (delta / 800) * span * 0.5
  const start = clamp(l0 + shift, lMin, lMax - span)
  if (start === l0) return
  fLo.value = Math.exp(start)
  fHi.value = Math.exp(start + span)
  freqAnchorHz = null
  rebuild()
}

// Buttons zoom around the cursor (the playhead) when it is visible, otherwise
// around the centre of the window: the pointer has to leave the plot to reach
// the button, so its last position is the edge, not a target.
function buttonTarget(): number {
  const centre = t0.value + (t1.value - t0.value) / 2
  const playhead = props.playhead
  const hasCursor = playhead > 0.0005
  return hasCursor && playhead >= t0.value && playhead <= t1.value ? playhead : centre
}

function zoomTimeByButton(factor: number) {
  const target = buttonTarget()
  const zoomed = zoomTimeAbout(factor, target)
  timeAnchorTime = zoomed ? target : null
}

function zoomInTime() {
  zoomTimeByButton(1.5)
}

function zoomOutTime() {
  zoomTimeByButton(1 / 1.5)
}

/** Pointer left the plot: forget its position so the next wheel picks its own. */
function onPointerLeave() {
  pointerAnchorX = null
  pointerAnchorY = null
  timeAnchorTime = null
  freqAnchorHz = null
}

function resetZoom() {
  resetView()
  timeAnchorTime = null
  freqAnchorHz = null
  rebuild()
}

// ---- horizontal scrollbar ---------------------------------------------------

const thumbStyle = computed(() => {
  const duration = Math.max(1e-3, props.duration)
  const plotW = Math.max(1, width.value - RULER_W)
  const span = Math.min(duration, Math.max(1e-9, t1.value - t0.value))
  const thumbW = Math.max(24, (span / duration) * plotW)
  const maxStart = Math.max(0, duration - span)
  const left = maxStart > 0 ? (t0.value / maxStart) * (plotW - thumbW) : 0
  return { width: `${thumbW}px`, transform: `translateX(${left}px)` }
})

/** Centre the visible window on `fraction` of the whole file. */
function scrollToFraction(fraction: number) {
  const duration = Math.max(1e-3, props.duration)
  const span = t1.value - t0.value
  if (span >= duration - 1e-9) return
  const start = clamp(fraction * duration - span / 2, 0, duration - span)
  if (start === t0.value) return
  t0.value = start
  t1.value = start + span
  timeAnchorTime = null
  rebuild()
}

function scrollFromEvent(event: PointerEvent) {
  const el = scrollbar.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  scrollToFraction(clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1))
}

function onScrollPointerDown(event: PointerEvent) {
  const el = scrollbar.value
  if (!el) return
  scrollDragging = true
  scrollPointerId = event.pointerId
  timeAnchorTime = null
  el.setPointerCapture(event.pointerId)
  scrollFromEvent(event)
  event.preventDefault()
}

function onScrollPointerMove(event: PointerEvent) {
  if (!scrollDragging || event.pointerId !== scrollPointerId) return
  scrollFromEvent(event)
}

function onScrollPointerUp(event: PointerEvent) {
  if (!scrollDragging) return
  scrollDragging = false
  const el = scrollbar.value
  if (el?.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId)
  scrollPointerId = -1
}

/** Where the pointer is on the plot, as fractions of the visible window (0..1). */
function pointerFractions(event: WheelEvent | PointerEvent): { fx: number; fy: number } {
  const el = canvas.value
  if (!el) return { fx: 0.5, fy: 0.5 }
  const rect = el.getBoundingClientRect()
  const plotW = rect.width - RULER_W
  const plotH = height.value - TIME_H
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  return { fx: clamp((x - RULER_W) / plotW, 0, 1), fy: clamp(1 - y / plotH, 0, 1) }
}

function onWheel(event: WheelEvent) {
  if (!canvas.value) return
  const { fx, fy } = pointerFractions(event)
  if (!event.altKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) && Math.abs(event.deltaX) > 0.5) {
    // Trackpad swipe: pan along time.
    event.preventDefault()
    scrollTime(event.deltaX)
    return
  }
  const factor = Math.pow(1.0015, -event.deltaY)
  if (event.altKey) {
    // Alt + wheel: pan — time, or frequency with Shift held too.
    event.preventDefault()
    if (event.shiftKey) panFreq(event.deltaY)
    else scrollTime(event.deltaY)
    return
  }
  event.preventDefault()
  if (event.shiftKey) zoomFreqTo(factor, fy)
  else if (event.ctrlKey || event.metaKey) {
    zoomTimeTo(factor, fx, false)
    zoomFreqTo(factor, fy, false)
    rebuild()
  } else zoomTimeTo(factor, fx)
}

function onPointerDown(event: PointerEvent) {
  const el = canvas.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const plotW = rect.width - RULER_W
  const plotH = height.value - TIME_H
  if (x < RULER_W || x > rect.width || y < 0 || y > plotH) return
  dragging = true
  dragMoved = false
  dragStartX = x
  dragStartY = y
  dragStartSample = Math.round(xToTime(x, plotW) * props.sampleRate)
  dragStartHz = yToFreq(y, plotH)
  el.setPointerCapture(event.pointerId)
  event.preventDefault()
}

function onPointerMove(event: PointerEvent) {
  const anchor = pointerFractions(event)
  if (
    pointerAnchorX !== null && pointerAnchorY !== null
    && (Math.abs(anchor.fx - pointerAnchorX) > 0.002 || Math.abs(anchor.fy - pointerAnchorY) > 0.002)
  ) {
    // The pointer moved: the next wheel step anchors on the new point again.
    timeAnchorTime = null
    freqAnchorHz = null
  }
  pointerAnchorX = anchor.fx
  pointerAnchorY = anchor.fy
  if (!dragging) return
  const el = canvas.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const plotW = rect.width - RULER_W
  const plotH = height.value - TIME_H
  if (Math.hypot(x - dragStartX, y - dragStartY) > 5) dragMoved = true
  if (!dragMoved) return
  const sample = Math.round(xToTime(x, plotW) * props.sampleRate)
  const hz = yToFreq(clamp(y, 0, plotH), plotH)
  emit('update:selection', {
    startSample: Math.min(dragStartSample, sample),
    endSample: Math.max(dragStartSample, sample),
    lowHz: Math.min(dragStartHz, hz),
    highHz: Math.max(dragStartHz, hz),
  })
}

function onPointerUp(event: PointerEvent) {
  if (!dragging) return
  dragging = false
  const el = canvas.value
  if (!el) return
  if (el.hasPointerCapture(event.pointerId)) el.releasePointerCapture(event.pointerId)
  if (!dragMoved) {
    const rect = el.getBoundingClientRect()
    const x = event.clientX - rect.left
    const plotW = rect.width - RULER_W
    emit('update:selection', null)
    emit('seek', xToTime(x, plotW))
  }
}

function onPointerCancel() {
  dragging = false
}

watch(
  () => props.channels,
  (channels) => {
    if (!channels.length || !props.sampleRate) {
      mono = null
      spec.value = null
    } else {
      mono = mixToMono(channels)
    }
    resetView()
    rebuild()
  },
  { immediate: true },
)

// Playback follow: the cursor stays in the centre and the spectrogram slides under it.
watch(
  () => props.playhead,
  (playhead) => {
    const duration = Math.max(1e-3, props.duration)
    const span = t1.value - t0.value
    if (props.playing && span < duration - 1e-9) {
      const start = clamp(playhead - span / 2, 0, duration - span)
      if (Math.abs(start - t0.value) > 1e-9) {
        t0.value = start
        t1.value = start + span
        rebuild()
        return
      }
    }
    draw()
  },
)

watch(
  () => [props.selection, props.duration, props.sampleRate],
  () => draw(),
  { deep: true },
)

/** A taller plot follows the viewport so more of the frequency range is readable. */
function updateHeight() {
  const target = clamp(Math.round(window.innerHeight * 0.74), HEIGHT_MIN, HEIGHT_MAX)
  if (target === height.value) return
  height.value = target
  draw()
}

onMounted(() => {
  updateHeight()
  if (wrap.value) {
    width.value = wrap.value.clientWidth
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        width.value = Math.max(320, entry.contentRect.width)
      }
      draw()
    })
    resizeObserver.observe(wrap.value)
  }
  window.addEventListener('resize', updateHeight)
  draw()
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', updateHeight)
  resizeObserver?.disconnect()
  resizeObserver = null
  offscreen = null
})

defineExpose({ redraw: draw })
</script>

<template>
  <div ref="wrap" class="rx-spectro" :style="{ height: `${height + SCROLL_H}px` }">
    <canvas
      ref="canvas"
      class="rx-canvas"
      :style="{ height: `${height}px` }"
      role="img"
      aria-label="Спектрограмма: линейка частот с нотами слева, время снизу"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @pointerleave="onPointerLeave"
      @wheel="onWheel"
    />
    <div class="zoom-bar">
      <span v-if="zoomLabel" class="zoom-value">{{ zoomLabel }}</span>
      <button type="button" class="zoom-btn" title="Уменьшить по времени" @click="zoomOutTime">−</button>
      <button type="button" class="zoom-btn" title="Увеличить по времени" @click="zoomInTime">+</button>
      <button type="button" class="zoom-btn zoom-btn--text" title="Показать весь файл" @click="resetZoom">
        Весь файл
      </button>
    </div>
    <div
      ref="scrollbar"
      class="scrollbar"
      role="scrollbar"
      aria-label="Положение по времени"
      aria-orientation="horizontal"
      @pointerdown="onScrollPointerDown"
      @pointermove="onScrollPointerMove"
      @pointerup="onScrollPointerUp"
      @pointercancel="onScrollPointerUp"
    >
      <div class="scroll-thumb" :class="{ 'scroll-thumb--full': zoomTime <= 1.005 }" :style="thumbStyle" />
    </div>
  </div>
</template>

<style scoped>
.rx-spectro {
  position: relative;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  background: #0d0f11;
}

.rx-canvas {
  display: block;
  width: 100%;
  cursor: crosshair;
  touch-action: none;
  user-select: none;
}

.scrollbar {
  position: absolute;
  left: 108px;
  right: 0;
  bottom: 0;
  height: 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
  background: #0d0f11;
  cursor: pointer;
  touch-action: none;
}

.scroll-thumb {
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 0;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.28);
}

.scroll-thumb:hover {
  background: rgba(255, 255, 255, 0.42);
}

.scroll-thumb--full {
  background: rgba(255, 255, 255, 0.12);
  cursor: default;
}

.zoom-bar {
  position: absolute;
  top: 8px;
  right: 10px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 9px;
  background: rgba(13, 15, 17, 0.82);
  backdrop-filter: blur(4px);
}

.zoom-value {
  padding: 0 6px;
  font-size: 11px;
  color: #cbd5e1;
  font-variant-numeric: tabular-nums;
}

.zoom-btn {
  min-width: 26px;
  height: 24px;
  padding: 0 7px;
  font: inherit;
  font-size: 13px;
  line-height: 1;
  color: #e2e8f0;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  cursor: pointer;
  touch-action: manipulation;
}

.zoom-btn:hover {
  background: rgba(255, 255, 255, 0.18);
}

.zoom-btn--text {
  font-size: 11px;
}
</style>
