<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  computeSpectrogram,
  freqToUnit,
  midiToFreq,
  mixToMono,
  noteTicks,
  spectrumColor,
  unitToFreq,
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
}>()

const emit = defineEmits<{
  (event: 'update:selection', value: RxSelection | null): void
  (event: 'seek', seconds: number): void
}>()

const MIN_HZ = 30
const RULER_W = 108
const TIME_H = 26
const HEIGHT = 460

const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const spec = shallowRef<Spectrogram | null>(null)
const width = ref(800)

let offscreen: HTMLCanvasElement | null = null
let offscreenKey = ''
let resizeObserver: ResizeObserver | null = null
let dragging = false
let dragMoved = false
let dragStartX = 0
let dragStartY = 0
let dragStartSample = 0
let dragStartHz = 0

const maxHz = computed(() => Math.min(props.sampleRate / 2, 20000))
const nyquist = computed(() => props.sampleRate / 2)

function freqToY(freq: number, plotH: number): number {
  const clamped = Math.max(MIN_HZ, Math.min(maxHz.value, freq))
  return (1 - freqToUnit(clamped, MIN_HZ, maxHz.value)) * plotH
}

function yToFreq(y: number, plotH: number): number {
  const unit = Math.max(0, Math.min(1, 1 - y / plotH))
  return unitToFreq(unit, MIN_HZ, maxHz.value)
}

function xToTime(x: number, plotW: number): number {
  return Math.max(0, Math.min(1, (x - RULER_W) / plotW)) * props.duration
}

function timeToX(seconds: number, plotW: number): number {
  return RULER_W + (Math.max(0, Math.min(props.duration, seconds)) / Math.max(1e-6, props.duration)) * plotW
}

function formatTick(seconds: number, withTenths: boolean): string {
  if (withTenths) {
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

/** Pick rulers ticks that don't collide vertically: octaves and A4 first. */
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
  const key = `${current.data.length}:${current.frames}:${current.bins}:${plotW}:${plotH}:${dpr}`
  if (offscreen && offscreenKey === key) return offscreen

  const iw = Math.max(1, Math.round(plotW * dpr))
  const ih = Math.max(1, Math.round(plotH * dpr))
  const target = document.createElement('canvas')
  target.width = iw
  target.height = ih
  const octx = target.getContext('2d')
  if (!octx) return null
  const image = octx.createImageData(iw, ih)
  const pixels = image.data
  const { frames, bins, data } = current

  // Precompute bin index for each pixel row (log frequency axis).
  const rowBin = new Int32Array(ih)
  for (let py = 0; py < ih; py += 1) {
    const unit = 1 - (py + 0.5) / ih
    const freq = unitToFreq(unit, MIN_HZ, maxHz.value)
    rowBin[py] = Math.max(0, Math.min(bins - 1, Math.round((freq / nyquist.value) * (bins - 1))))
  }
  for (let px = 0; px < iw; px += 1) {
    const frame = Math.min(frames - 1, Math.floor(((px + 0.5) / iw) * frames))
    const base = frame * bins
    for (let py = 0; py < ih; py += 1) {
      const value = data[base + rowBin[py]!]!
      const [r, g, b] = spectrumColor(value)
      // Very quiet bins fade into the black background.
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
  const cssH = HEIGHT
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
  ctx.fillStyle = '#020203'
  ctx.fillRect(RULER_W, 0, plotW, plotH)
  const image = buildOffscreen(plotW, plotH, dpr)
  if (image) ctx.drawImage(image, RULER_W, 0, plotW, plotH)

  // Frequency grid lines at note positions.
  const ticks = noteTicks(MIN_HZ, maxHz.value)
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

  // Time grid.
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const minSeconds = (64 / Math.max(1, plotW)) * props.duration
  const step = steps.find((value) => value >= minSeconds) ?? 600
  const withTenths = step < 1
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.09)'
  ctx.lineWidth = 1
  for (let t = 0; t <= props.duration + 1e-6; t += step) {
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
  for (let t = 0; t <= props.duration + 1e-6; t += step) {
    const x = timeToX(t, plotW)
    ctx.strokeStyle = 'rgba(255,255,255,0.4)'
    ctx.beginPath()
    ctx.moveTo(Math.round(x) + 0.5, plotH)
    ctx.lineTo(Math.round(x) + 0.5, plotH + 6)
    ctx.stroke()
    ctx.textAlign = t === 0 ? 'left' : 'center'
    ctx.fillText(formatTick(t, withTenths), t === 0 ? Math.max(RULER_W + 4, x) : x, plotH + TIME_H / 2 + 3)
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
  const playX = timeToX(props.playhead, plotW)
  if (props.playhead > 0.0005) {
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(playX, 0)
    ctx.lineTo(playX, plotH + 8)
    ctx.stroke()
  }
}

function render() {
  draw()
}

function onPointerDown(event: PointerEvent) {
  const el = canvas.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const plotW = rect.width - RULER_W
  const plotH = HEIGHT - TIME_H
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
  if (!dragging) return
  const el = canvas.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const plotW = rect.width - RULER_W
  const plotH = HEIGHT - TIME_H
  if (Math.hypot(x - dragStartX, y - dragStartY) > 5) dragMoved = true
  if (!dragMoved) return
  const sample = Math.round(xToTime(x, plotW) * props.sampleRate)
  const hz = yToFreq(Math.max(0, Math.min(plotH, y)), plotH)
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
      spec.value = null
    } else {
      const mono = mixToMono(channels)
      spec.value = computeSpectrogram(mono, props.sampleRate, { frameSize: 2048, maxFrames: 1400 })
    }
    offscreenKey = ''
    draw()
  },
  { immediate: true },
)

watch(
  () => [props.selection, props.playhead, props.duration, props.sampleRate],
  () => draw(),
  { deep: true },
)

onMounted(() => {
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
  draw()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  offscreen = null
})

defineExpose({ redraw: draw })
</script>

<template>
  <div ref="wrap" class="rx-spectro" :style="{ height: `${HEIGHT}px` }">
    <canvas
      ref="canvas"
      class="rx-canvas"
      role="img"
      aria-label="Спектрограмма: линейка частот с нотами слева, время снизу"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
    />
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
  height: 100%;
  cursor: crosshair;
  touch-action: none;
  user-select: none;
}
</style>
