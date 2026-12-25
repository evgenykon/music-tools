<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { encodeWav } from '~/composables/useWaveform'
import {
  biquadFilter,
  cloneChannels,
  computeNoiseProfile,
  dbToGain,
  declickChannels,
  denoiseChannels,
  gainChannels,
  gainToDb,
  normalizeChannels,
  analyzeSelection,
  peakOf,
  silenceRange,
  spectralRepair,
  trimSilence,
  type FilterType,
  type NoiseProfile,
  type RxSelection,
  type SelectionAnalysis,
} from '~/composables/useSpectrum'
import {
  detectChordFromPitchClasses,
  type PitchClassChord,
} from '~/composables/useChordDetector'

useHead({ title: 'Анализатор частот — music-tools' })

const fileInput = ref<HTMLInputElement | null>(null)
const loaded = ref(false)
const loading = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const notice = ref('')
const fileName = ref('')
const sampleRate = ref(0)
const channels = shallowRef<Float32Array[]>([])
const original = shallowRef<Float32Array[]>([])
const selection = ref<RxSelection | null>(null)
const playhead = ref(0)

type Snapshot = { channels: Float32Array[]; label: string }
const history = shallowRef<Snapshot[]>([])
const future = shallowRef<Snapshot[]>([])

const noiseProfile = shallowRef<NoiseProfile | null>(null)
const noiseSeconds = ref(0)

const reductionDb = ref(18)
const sensitivity = ref(1.5)
const smoothing = ref(0.5)
const repairDb = ref(50)
const declickThreshold = ref(6)
const filterType = ref<FilterType>('highpass')
const filterFreq = ref(80)
const filterQ = ref(0.707)
const gainDb = ref(0)

const playing = ref(false)
const compareOriginal = ref(false)

// ---- dominant frequencies / chord ---------------------------------------------

const analysis = ref<SelectionAnalysis | null>(null)
const chord = ref<PitchClassChord | null>(null)
const hideOvertones = ref(true)

const visiblePartials = computed(() => {
  const current = analysis.value
  if (!current) return []
  return hideOvertones.value ? current.partials.filter((partial) => !partial.overtone) : current.partials
})

const duration = computed(() => {
  const first = channels.value[0]
  return first && sampleRate.value ? first.length / sampleRate.value : 0
})

const peakDb = computed(() => {
  const peak = peakOf(channels.value)
  return peak > 0 ? gainToDb(peak) : -Infinity
})

const selectionInfo = computed(() => {
  const current = selection.value
  if (!current || !sampleRate.value) return ''
  return `${formatTime(current.startSample / sampleRate.value)} – ${formatTime(current.endSample / sampleRate.value)} · ${formatHz(current.lowHz)}–${formatHz(current.highHz)}`
})

const channelLabel = computed(() => (channels.value.length > 1 ? `${channels.value.length} канала` : 'моно'))

const canUndo = computed(() => history.value.length > 0)
const canRedo = computed(() => future.value.length > 0)

// ---- audio context + playback ----------------------------------------------

let audioCtx: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let raf = 0
let playStartCtx = 0
let playStartOffset = 0
let playStopAt = 0

function ensureContext(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

function stopPlayback() {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  if (source) {
    source.onended = null
    try {
      source.stop()
    } catch {
      // already finished
    }
    source = null
  }
  playing.value = false
}

async function togglePlay() {
  if (playing.value) {
    stopPlayback()
    return
  }
  const data = compareOriginal.value ? original.value : channels.value
  if (!data.length || !sampleRate.value) return
  try {
    const ctx = ensureContext()
    if (ctx.state === 'suspended') await ctx.resume()
    const buffer = ctx.createBuffer(data.length, data[0]!.length, sampleRate.value)
    data.forEach((channel, index) => buffer.copyToChannel(channel, index))

    const selected = selection.value
    let start = selected ? selected.startSample / sampleRate.value : playhead.value
    let end = selected ? selected.endSample / sampleRate.value : duration.value
    end = Math.min(end, duration.value)
    if (start >= duration.value - 0.01 || start >= end) start = 0
    if (end <= start) end = duration.value

    const node = ctx.createBufferSource()
    node.buffer = buffer
    node.connect(ctx.destination)
    source = node
    playStartCtx = ctx.currentTime + 0.05
    playStartOffset = start
    playStopAt = end
    node.start(playStartCtx, start, end - start)
    playing.value = true
    playhead.value = start
    node.onended = () => {
      if (source !== node) return
      stopPlayback()
      playhead.value = end
    }
    const tick = () => {
      if (!playing.value || !audioCtx) return
      const elapsed = Math.max(0, audioCtx.currentTime - playStartCtx)
      playhead.value = Math.min(playStopAt, playStartOffset + elapsed)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
  } catch (e: any) {
    error.value = e?.message || 'Не удалось воспроизвести звук'
  }
}

function onSeek(seconds: number) {
  stopPlayback()
  playhead.value = Math.max(0, Math.min(duration.value, seconds))
}

// ---- dominant frequencies / chord ---------------------------------------------

function runAnalysis() {
  const current = selection.value
  if (!current || !sampleRate.value) return
  error.value = null
  try {
    const result = analyzeSelection(channels.value, sampleRate.value, current)
    analysis.value = result
    chord.value = detectChordFromPitchClasses(result.pitchClasses, result.bassPitchClass)
    const fundamentals = result.partials.filter((partial) => !partial.overtone).length
    notice.value = `Проанализировано: нот ${fundamentals}, разрешение ${result.binHz.toFixed(1)} Гц`
  } catch (e: any) {
    analysis.value = null
    chord.value = null
    error.value = e?.message || 'Не удалось проанализировать выделение'
  }
}

function playDetectedNotes() {
  const current = analysis.value
  if (!current) return
  const notes = current.partials.filter((partial) => !partial.overtone).slice(0, 8)
  if (!notes.length) return
  const ctx = ensureContext()
  void ctx.resume()
  const start = ctx.currentTime + 0.05
  const level = 0.18 / Math.sqrt(notes.length)
  for (const note of notes) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'triangle'
    osc.frequency.value = note.freq
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(level, start + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.6)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(start)
    osc.stop(start + 1.7)
  }
}

function formatCents(cents: number): string {
  const rounded = Math.round(cents)
  return `${rounded > 0 ? '+' : ''}${rounded}`
}

function onCompareChange() {
  if (!playing.value) return
  stopPlayback()
  togglePlay()
}

watch(channels, () => {
  stopPlayback()
  analysis.value = null
  chord.value = null
})

// ---- file loading ------------------------------------------------------------

const acceptPattern = /\.(wav|wave|mp3|ogg|oga|m4a|aac|flac|opus|webm|aiff?|mp4)$/i
const dragOver = ref(false)

async function openFile(file: File) {
  if (loading.value) return
  loading.value = true
  error.value = null
  notice.value = ''
  try {
    stopPlayback()
    const ctx = ensureContext()
    const array = await file.arrayBuffer()
    const buffer = await ctx.decodeAudioData(array)
    if (buffer.duration > 600) throw new Error('Файл длиннее 10 минут — не поддерживается')
    const list: Float32Array[] = []
    for (let i = 0; i < buffer.numberOfChannels; i += 1) {
      list.push(new Float32Array(buffer.getChannelData(i)))
    }
    sampleRate.value = buffer.sampleRate
    channels.value = list
    original.value = cloneChannels(list)
    fileName.value = file.name
    loaded.value = true
    selection.value = null
    noiseProfile.value = null
    history.value = []
    future.value = []
    playhead.value = 0
    notice.value = `Загружено: ${formatTime(buffer.duration)}, ${buffer.sampleRate} Гц, ${list.length > 1 ? `${list.length} канала` : 'моно'}`
  } catch (e: any) {
    error.value = e?.message || 'Не удалось прочитать аудиофайл'
  } finally {
    loading.value = false
  }
}

function onPick(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (file) openFile(file)
  target.value = ''
}

function onDrop(event: DragEvent) {
  dragOver.value = false
  const file = event.dataTransfer?.files?.[0]
  if (!file) return
  if (!acceptPattern.test(file.name) && !file.type.startsWith('audio/')) {
    error.value = 'Поддерживаются WAV, MP3, OGG, FLAC, M4A, AAC, Opus'
    return
  }
  openFile(file)
}

function chooseFile() {
  fileInput.value?.click()
}

// ---- edit history ------------------------------------------------------------

function pushHistory(label: string) {
  const snapshot: Snapshot = { channels: cloneChannels(channels.value), label }
  history.value = [...history.value.slice(-9), snapshot]
  future.value = []
}

function undo() {
  const previous = history.value[history.value.length - 1]
  if (!previous) return
  stopPlayback()
  future.value = [...future.value, { channels: cloneChannels(channels.value), label: previous.label }]
  history.value = history.value.slice(0, -1)
  channels.value = previous.channels
  selection.value = null
  notice.value = `Отменено: ${previous.label}`
}

function redo() {
  const next = future.value[future.value.length - 1]
  if (!next) return
  stopPlayback()
  history.value = [...history.value, { channels: cloneChannels(channels.value), label: next.label }]
  future.value = future.value.slice(0, -1)
  channels.value = next.channels
  selection.value = null
  notice.value = `Возвращено: ${next.label}`
}

async function run(label: string, operation: () => Float32Array[], after?: () => void) {
  if (busy.value || !channels.value.length) return
  busy.value = true
  error.value = null
  notice.value = `${label}…`
  await new Promise((resolve) => setTimeout(resolve, 30))
  try {
    const result = operation()
    pushHistory(label)
    channels.value = result
    if (after) after()
    else notice.value = `${label}: готово`
  } catch (e: any) {
    error.value = e?.message || `${label}: ошибка обработки`
    notice.value = ''
  } finally {
    busy.value = false
  }
}

// ---- tools ---------------------------------------------------------------------

function captureNoise() {
  const current = selection.value
  if (!current || !sampleRate.value) {
    error.value = 'Выделите на спектрограмме участок, где только шум'
    return
  }
  error.value = null
  try {
    noiseProfile.value = computeNoiseProfile(channels.value, sampleRate.value, current.startSample, current.endSample)
    noiseSeconds.value = (current.endSample - current.startSample) / sampleRate.value
    notice.value = `Профиль шума снят с ${formatTime(noiseSeconds.value)}`
  } catch (e: any) {
    error.value = e?.message || 'Не удалось построить профиль шума'
  }
}

function applyDenoise() {
  const profile = noiseProfile.value
  if (!profile) return
  void run('De-noise', () =>
    denoiseChannels(channels.value, sampleRate.value, profile, {
      reductionDb: reductionDb.value,
      sensitivity: sensitivity.value,
      smoothing: smoothing.value,
    }),
  )
}

function applyRepair() {
  const current = selection.value
  if (!current) return
  void run('Spectral repair', () =>
    spectralRepair(channels.value, sampleRate.value, {
      startSample: current.startSample,
      endSample: current.endSample,
      lowHz: current.lowHz,
      highHz: current.highHz,
      reductionDb: repairDb.value,
    }),
  )
}

function applySilence() {
  const current = selection.value
  if (!current) return
  void run('Тишина в выделении', () =>
    silenceRange(channels.value, current.startSample, current.endSample, Math.round(sampleRate.value * 0.005)),
  )
}

function applyDeclick() {
  let clicks = 0
  void run(
    'De-click',
    () => {
      const result = declickChannels(channels.value, sampleRate.value, { threshold: declickThreshold.value })
      clicks = result.clicks
      return result.channels
    },
    () => {
      notice.value = `De-click: обработано, найдено щелчков: ${clicks}`
    },
  )
}

function applyFilter() {
  const current = selection.value
  void run('Фильтр', () =>
    biquadFilter(channels.value, sampleRate.value, {
      type: filterType.value,
      freq: filterFreq.value,
      q: filterQ.value,
      startSample: current?.startSample,
      endSample: current?.endSample,
    }),
  )
}

function applyNormalize() {
  void run('Нормализация', () => normalizeChannels(channels.value, -1))
}

function applyGain() {
  if (!gainDb.value) return
  void run('Усиление', () => gainChannels(channels.value, gainDb.value))
}

function applyTrim() {
  void run(
    'Обрезка тишины',
    () => trimSilence(channels.value, sampleRate.value, -50, 20).channels,
    () => {
      selection.value = null
      playhead.value = 0
      notice.value = 'Обрезка тишины: готово'
    },
  )
}

// ---- export ----------------------------------------------------------------------

function exportWav() {
  if (!channels.value.length || !sampleRate.value) return
  try {
    const wav = encodeWav(channels.value, sampleRate.value)
    const blob = new Blob([wav], { type: 'audio/wav' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${fileName.value.replace(/\.[^.]+$/, '') || 'audio'}-rx.wav`
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    notice.value = 'WAV сохранён'
  } catch (e: any) {
    error.value = e?.message || 'Не удалось сохранить WAV'
  }
}

// ---- formatting --------------------------------------------------------------------

function formatTime(seconds: number): string {
  const safe = Math.max(0, seconds || 0)
  const minutes = Math.floor(safe / 60)
  const rest = safe - minutes * 60
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`
}

function formatHz(freq: number): string {
  if (freq >= 1000) return `${(freq / 1000).toFixed(2)} кГц`
  return `${Math.round(freq)} Гц`
}

// ---- keyboard -------------------------------------------------------------------

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function onKeydown(event: KeyboardEvent) {
  if (event.code !== 'Space' || event.repeat) return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (isTypingTarget(event.target)) return
  // A focused button would be activated by Space itself — the transport wins.
  event.preventDefault()
  if (loaded.value) togglePlay()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  stopPlayback()
  if (audioCtx) {
    void audioCtx.close()
    audioCtx = null
  }
})

// Reference to keep dbToGain available for template-side math if needed.
void dbToGain
</script>

<template>
  <div class="page">
    <header class="header">
      <h1 class="title">Анализатор частот</h1>
      <p class="subtitle">
        Спектрограмма с линейкой частот: слева — частоты и ноты с номером октавы, снизу — время.
        Протяните мышью по спектрограмме, чтобы выбрать зону, и определите доминирующие частоты,
        ноты и аккорд. Инструменты чистки — De-noise, удаление выделенного, De-click и фильтры —
        остаются под рукой, чтобы сделать нужные ноты слышнее. Всё считается в браузере.
      </p>
    </header>

    <input
      ref="fileInput"
      class="hidden-input"
      type="file"
      accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a,.aac,.opus,.aiff"
      @change="onPick"
    />

    <div
      v-if="!loaded"
      class="drop"
      :class="{ 'drop--over': dragOver }"
      @dragover.prevent="dragOver = true"
      @dragleave.prevent="dragOver = false"
      @drop.prevent="onDrop"
    >
      <p class="drop-title">{{ loading ? 'Читаю аудиофайл…' : 'Перетащите аудиофайл сюда' }}</p>
      <p class="drop-hint">WAV, MP3, OGG, FLAC, M4A, AAC, Opus — до 10 минут</p>
      <div class="drop-actions">
        <button type="button" class="btn btn--primary" :disabled="loading" @click="chooseFile">
          {{ loading ? 'Загрузка…' : 'Выбрать файл' }}
        </button>
      </div>
      <p class="drop-hint">После загрузки появится спектрограмма с линейкой частот и нотами</p>
    </div>

    <template v-else>
      <div class="file-bar">
        <div class="file-meta">
          <span class="file-name" :title="fileName">{{ fileName }}</span>
          <span class="meta-sep">·</span>
          <span>{{ sampleRate }} Гц</span>
          <span class="meta-sep">·</span>
          <span>{{ channelLabel }}</span>
          <span class="meta-sep">·</span>
          <span>{{ formatTime(duration) }}</span>
          <span class="meta-sep">·</span>
          <span>пик {{ peakDb.toFixed(1) }} дБ</span>
        </div>
        <button type="button" class="btn btn--small" :disabled="loading || busy" @click="chooseFile">
          Другой файл
        </button>
      </div>

      <ClientOnly>
        <AnalyzerSpectrogram
          :channels="channels"
          :sample-rate="sampleRate"
          :duration="duration"
          :selection="selection"
          :playhead="playhead"
          :playing="playing"
          @update:selection="selection = $event"
          @seek="onSeek"
        />

        <div class="toolbar">
          <button type="button" class="btn btn--primary" @click="togglePlay">
            {{ playing ? '■ Стоп' : '▶ Слушать' }}
          </button>
          <span class="time">{{ formatTime(playhead) }} / {{ formatTime(duration) }}</span>
          <label class="control control--check">
            <input v-model="compareOriginal" type="checkbox" @change="onCompareChange" />
            Слушать оригинал
          </label>
          <span class="hint">Клик — курсор, протяжка — выделение · Пробел — слушать/стоп · колесо — зум во времени (курсор в центр) · Shift + колесо — по частоте · кнопки «−/+» — зум вокруг курсора · полоса внизу — прокрутка</span>
          <span class="spacer" />
          <button type="button" class="btn" :disabled="!canUndo || busy" @click="undo">↶ Отменить</button>
          <button type="button" class="btn" :disabled="!canRedo || busy" @click="redo">↷ Вернуть</button>
          <button type="button" class="btn" :disabled="busy" @click="exportWav">Скачать WAV</button>
        </div>

        <p v-if="selection" class="selection">
          Выделено: {{ selectionInfo }}
          <button type="button" class="link" @click="selection = null">сбросить</button>
        </p>
        <p v-else class="selection selection--muted">
          Выделение не задано — протяните мышью по спектрограмме (по времени и частоте).
        </p>

        <section class="analysis">
          <div class="analysis-head">
            <h2 class="card-title">Доминирующие частоты и аккорд</h2>
            <button
              type="button"
              class="btn btn--primary"
              :disabled="!selection || busy"
              @click="runAnalysis"
            >
              Определить по выделению
            </button>
            <label class="control control--check">
              <input v-model="hideOvertones" type="checkbox" />
              Скрыть обертоны
            </label>
            <span class="spacer" />
            <button v-if="analysis" type="button" class="btn" @click="playDetectedNotes">
              ▶ Прослушать ноты
            </button>
          </div>

          <p v-if="!analysis" class="card-text">
            Выделите на спектрограмме участок со звуком — по времени и полосе частот — и нажмите
            «Определить по выделению». Инструмент найдёт пики внутри выделения, покажет их частоты,
            ближайшие ноты и отклонение в центах, отличит обертоны от основных тонов и по набору
            нот назовёт аккорд.
          </p>

          <template v-else>
            <div class="chord-line">
              <span class="chord-name">{{ chord?.name || '—' }}</span>
              <span v-if="chord && !chord.unknown && chord.tones.length" class="chord-tones">
                {{ chord.tones.map((tone) => tone.name).join(' · ') }}
              </span>
              <span class="chord-meta">
                найдено нот: {{ analysis.partials.filter((p) => !p.overtone).length }}
              </span>
            </div>

            <table class="partials">
              <thead>
                <tr>
                  <th>Частота</th>
                  <th>Нота</th>
                  <th>Отклонение, центов</th>
                  <th>Уровень</th>
                  <th>Что это</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="partial in visiblePartials" :key="partial.freq" :class="{ 'partials--overtone': partial.overtone }">
                  <td>{{ formatHz(partial.freq) }}</td>
                  <td>{{ partial.note }}</td>
                  <td>{{ formatCents(partial.cents) }}</td>
                  <td>{{ partial.levelDb.toFixed(1) }} дБ</td>
                  <td>
                    {{ partial.overtone
                      ? `обертон${partial.fundamental ? ` от ${formatHz(partial.fundamental)}` : ''}`
                      : 'основной тон' }}
                  </td>
                </tr>
              </tbody>
            </table>

            <p class="card-hint">
              Разрешение анализа {{ analysis.binHz.toFixed(1) }} Гц · окно {{ analysis.frameSize }} ·
              выделено {{ formatTime(analysis.durationMs / 1000) }} · уровень {{ analysis.rmsDb.toFixed(1) }} дБ
            </p>
          </template>
        </section>

        <div class="tools">
          <section class="card">
            <h2 class="card-title">De-noise</h2>
            <p class="card-text">
              Снимите профиль с выделенного фрагмента, где только шум, затем подавите шум по всей записи.
            </p>
            <div class="row">
              <button
                type="button"
                class="btn btn--small"
                :disabled="!selection || busy"
                @click="captureNoise"
              >
                Взять профиль из выделения
              </button>
              <span class="state" :class="{ 'state--ok': !!noiseProfile }">
                {{ noiseProfile ? `профиль готов · ${noiseSeconds.toFixed(2)} с` : 'профиль не снят' }}
              </span>
            </div>
            <label class="slider">
              <span class="slider-label">Подавление</span>
              <input v-model.number="reductionDb" type="range" min="6" max="40" step="1" />
              <span class="slider-value">{{ reductionDb }} дБ</span>
            </label>
            <label class="slider">
              <span class="slider-label">Чувствительность</span>
              <input v-model.number="sensitivity" type="range" min="1" max="3" step="0.1" />
              <span class="slider-value">{{ sensitivity.toFixed(1) }}</span>
            </label>
            <label class="slider">
              <span class="slider-label">Сглаживание</span>
              <input v-model.number="smoothing" type="range" min="0" max="0.9" step="0.05" />
              <span class="slider-value">{{ smoothing.toFixed(2) }}</span>
            </label>
            <button
              type="button"
              class="btn btn--primary"
              :disabled="!noiseProfile || busy"
              @click="applyDenoise"
            >
              Убрать шум
            </button>
          </section>

          <section class="card">
            <h2 class="card-title">Spectral repair</h2>
            <p class="card-text">
              Выделите на спектрограмме прямоугольник (время и частоты) и удалите его — например, свист,
              кашель или отдельный посторонний звук.
            </p>
            <label class="slider">
              <span class="slider-label">Подавление</span>
              <input v-model.number="repairDb" type="range" min="6" max="60" step="2" />
              <span class="slider-value">{{ repairDb }} дБ</span>
            </label>
            <div class="row">
              <button
                type="button"
                class="btn btn--primary"
                :disabled="!selection || busy"
                @click="applyRepair"
              >
                Удалить выделенное
              </button>
              <button
                type="button"
                class="btn"
                :disabled="!selection || busy"
                @click="applySilence"
              >
                Тишина по времени
              </button>
            </div>
          </section>

          <section class="card">
            <h2 class="card-title">De-click</h2>
            <p class="card-text">
              Убирает короткие щелчки и треск: находит выбросы по всей записи и восстанавливает сигнал
              интерполяцией.
            </p>
            <label class="slider">
              <span class="slider-label">Порог</span>
              <input v-model.number="declickThreshold" type="range" min="2" max="12" step="0.5" />
              <span class="slider-value">{{ declickThreshold.toFixed(1) }}×</span>
            </label>
            <p class="card-hint">Меньше порог — чувствительнее (ловит тихие щелчки).</p>
            <button type="button" class="btn btn--primary" :disabled="busy" @click="applyDeclick">
              Убрать щелчки
            </button>
          </section>

          <section class="card">
            <h2 class="card-title">Фильтр</h2>
            <p class="card-text">
              Срез низа или верха. Если есть выделение — фильтр применяется только к нему, иначе ко всей записи.
            </p>
            <div class="segmented">
              <button
                type="button"
                class="segmented-item"
                :class="{ 'segmented-item--active': filterType === 'highpass' }"
                @click="filterType = 'highpass'"
              >
                High-pass
              </button>
              <button
                type="button"
                class="segmented-item"
                :class="{ 'segmented-item--active': filterType === 'lowpass' }"
                @click="filterType = 'lowpass'"
              >
                Low-pass
              </button>
            </div>
            <label class="slider">
              <span class="slider-label">Частота</span>
              <input v-model.number="filterFreq" type="number" min="10" max="20000" step="10" />
              <span class="slider-value">Гц</span>
            </label>
            <label class="slider">
              <span class="slider-label">Добротность Q</span>
              <input v-model.number="filterQ" type="number" min="0.1" max="10" step="0.1" />
              <span class="slider-value" />
            </label>
            <button type="button" class="btn btn--primary" :disabled="busy" @click="applyFilter">
              Применить фильтр
            </button>
          </section>

          <section class="card">
            <h2 class="card-title">Уровень и длина</h2>
            <p class="card-text">Нормализация по пику, усиление и обрезка тишины по краям.</p>
            <div class="row">
              <button type="button" class="btn" :disabled="busy" @click="applyNormalize">
                Нормализовать −1 дБ
              </button>
              <button type="button" class="btn" :disabled="busy" @click="applyTrim">
                Обрезать тишину
              </button>
            </div>
            <label class="slider">
              <span class="slider-label">Усиление</span>
              <input v-model.number="gainDb" type="range" min="-24" max="24" step="1" />
              <span class="slider-value">{{ gainDb > 0 ? '+' : '' }}{{ gainDb }} дБ</span>
            </label>
            <button
              type="button"
              class="btn"
              :disabled="!gainDb || busy"
              @click="applyGain"
            >
              Применить усиление
            </button>
          </section>
        </div>

        <p v-if="busy" class="busy" role="status">Обработка…</p>
        <p v-if="notice && !busy" class="notice" role="status">{{ notice }}</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
      </ClientOnly>
    </template>

    <p v-if="error && !loaded" class="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.page {
  width: 100%;
  max-width: 1280px;
  margin: 0 auto;
  padding: 32px 24px 48px;
}

.header {
  margin-bottom: 20px;
  max-width: 860px;
}

.title {
  margin: 0 0 6px;
  font-size: 26px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.subtitle {
  margin: 0;
  font-size: 14px;
  line-height: 1.5;
  color: var(--muted-foreground);
}

.hidden-input {
  display: none;
}

.drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 320px;
  padding: 40px 24px;
  border: 1.5px dashed var(--border);
  border-radius: 16px;
  background: var(--muted);
  text-align: center;
}

.drop--over {
  border-color: var(--accent);
}

.drop-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}

.drop-hint {
  margin: 0;
  font-size: 13px;
  color: var(--muted-foreground);
}

.drop-actions {
  display: flex;
  gap: 10px;
  margin-top: 8px;
}

.file-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  font-size: 12px;
  color: var(--muted-foreground);
}

.file-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.file-name {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--foreground);
  font-weight: 600;
}

.meta-sep {
  opacity: 0.5;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
}

.time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground);
}

.hint {
  font-size: 12px;
  color: var(--muted-foreground);
}

.spacer {
  flex: 1;
}

.control {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted-foreground);
}

.control--check input {
  accent-color: var(--accent);
}

.btn {
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  color: var(--foreground);
  background: var(--muted);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 8px 12px;
  cursor: pointer;
  touch-action: manipulation;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}

.btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--muted) 70%, var(--foreground) 10%);
  border-color: color-mix(in srgb, var(--border) 60%, var(--foreground) 25%);
}

.btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.btn--primary {
  color: var(--accent-foreground);
  background: var(--accent);
  border-color: var(--accent);
}

.btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--accent) 85%, var(--foreground));
  border-color: transparent;
}

.btn--small {
  padding: 6px 10px;
  font-size: 12px;
}

.selection {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--foreground);
  font-variant-numeric: tabular-nums;
}

.selection--muted {
  color: var(--muted-foreground);
}

.link {
  font: inherit;
  font-size: 12px;
  color: var(--muted-foreground);
  background: none;
  border: 0;
  padding: 0 2px;
  cursor: pointer;
  text-decoration: underline;
}

.tools {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
  gap: 12px;
  margin-top: 16px;
}

.card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--muted);
}

.card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.card-text {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--muted-foreground);
}

.card-hint {
  margin: 0;
  font-size: 11px;
  color: var(--muted-foreground);
}

.row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.state {
  font-size: 11px;
  color: var(--muted-foreground);
}

.state--ok {
  color: #38a169;
}

.slider {
  display: grid;
  grid-template-columns: 96px 1fr auto;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted-foreground);
}

.slider-label {
  white-space: nowrap;
}

.slider input[type='range'] {
  width: 100%;
  accent-color: var(--accent);
}

.slider input[type='number'] {
  width: 100%;
  font: inherit;
  font-size: 12px;
  color: var(--foreground);
  background: var(--background);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 5px 7px;
}

.slider-value {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--foreground);
  min-width: 48px;
  text-align: right;
}

.segmented {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 9px;
  gap: 2px;
  align-self: flex-start;
}

.segmented-item {
  font: inherit;
  font-size: 12px;
  color: var(--muted-foreground);
  background: transparent;
  border: 0;
  border-radius: 7px;
  padding: 6px 10px;
  cursor: pointer;
}

.segmented-item--active {
  background: var(--background);
  color: var(--foreground);
}

.analysis {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 16px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--muted);
}

.analysis-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.chord-line {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
}

.chord-name {
  font-size: 26px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.chord-tones {
  font-size: 13px;
  color: var(--foreground);
}

.chord-meta {
  font-size: 12px;
  color: var(--muted-foreground);
}

.partials {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.partials th {
  text-align: left;
  font-weight: 500;
  color: var(--muted-foreground);
  padding: 4px 8px 6px 0;
  border-bottom: 1px solid var(--border);
}

.partials td {
  padding: 5px 8px 5px 0;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}

.partials--overtone td {
  color: var(--muted-foreground);
}

.busy,
.notice {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--muted-foreground);
}

.error {
  margin: 12px 0 0;
  font-size: 12px;
  color: #d9534f;
}

@media (max-width: 640px) {
  .page {
    padding: 20px 12px 32px;
  }

  .slider {
    grid-template-columns: 84px 1fr auto;
  }
}
</style>
