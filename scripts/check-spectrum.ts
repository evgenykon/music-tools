/**
 * Regression checks for the frequency analyzer page: FFT, note ruler,
 * de-noise, de-click, filters, spectral repair, spectrogram, dominant
 * frequencies / chord detection.
 *
 *   make run cmd="node scripts/check-spectrum.ts"
 */
import { detectChordFromPitchClasses } from '../app/composables/useChordDetector.ts'
import {
  analyzeSelection,
  biquadFilter,
  computeNoiseProfile,
  computeSpectrogram,
  dbToGain,
  declickChannels,
  denoiseChannels,
  fadeRange,
  fft,
  freqToUnit,
  gainChannels,
  gainToDb,
  ifft,
  midiToFreq,
  mixToMono,
  noteNameFromFreq,
  noteTicks,
  normalizeChannels,
  peakOf,
  rmsOf,
  silenceRange,
  spectralRepair,
  spectrumColor,
  trimSilence,
  unitToFreq,
} from '../app/composables/useSpectrum.ts'

let failures = 0

function check(name: string, condition: boolean, detail = '') {
  if (condition) {
    console.log(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures += 1
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function makeSine(freq: number, seconds: number, sampleRate: number, amplitude = 1): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < out.length; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate)
  }
  return out
}

// ---- FFT --------------------------------------------------------------------

{
  const n = 1024
  const re = new Float32Array(n)
  const im = new Float32Array(n)
  const original = new Float32Array(n)
  let seed = 12345
  for (let i = 0; i < n; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    const value = (seed / 0x7fffffff) * 2 - 1
    original[i] = value
    re[i] = value
  }
  fft(re, im)
  ifft(re, im)
  let maxError = 0
  for (let i = 0; i < n; i += 1) maxError = Math.max(maxError, Math.abs(re[i]! - original[i]!))
  check('fft/ifft: круговой проход', maxError < 1e-5, `max error ${maxError.toExponential(2)}`)
}

// ---- notes and log frequency axis -------------------------------------------

{
  check('noteNameFromFreq: 440 → A4', noteNameFromFreq(440) === 'A4')
  check('noteNameFromFreq: 261.63 → C4', noteNameFromFreq(261.63) === 'C4')
  check('noteNameFromFreq: 880 → A5', noteNameFromFreq(880) === 'A5')
  check('noteNameFromFreq: 123.47 → B2', noteNameFromFreq(123.47) === 'B2')
  check('midiToFreq: 69 → 440', Math.abs(midiToFreq(69) - 440) < 1e-9)
  const ticks = noteTicks(30, 16000)
  const a4 = ticks.find((tick) => tick.label === 'A4')
  check('noteTicks: A4 440 Гц в диапазоне', !!a4 && Math.abs(a4.freq - 440) < 1e-6)
  check('noteTicks: C4 261.6 Гц', ticks.some((tick) => tick.label === 'C4' && Math.abs(tick.freq - 261.6256) < 0.01))
  check('noteTicks: C-ноты помечены как октавные', ticks.filter((tick) => tick.octave).every((tick) => tick.label.startsWith('C')))
  const unit = freqToUnit(1000, 40, 16000)
  check('freqToUnit/unitToFreq: обратимость', Math.abs(unitToFreq(unit, 40, 16000) - 1000) < 1e-6)
}

// ---- noise profile + denoise -------------------------------------------------

{
  const sr = 16000
  const frames = sr * 2
  const signal = new Float32Array(frames)
  let seed = 987654321
  for (let i = 0; i < frames; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    const noise = ((seed / 0x7fffffff) * 2 - 1) * 0.05
    const tone = i >= sr ? 0.4 * Math.sin((2 * Math.PI * 440 * i) / sr) : 0
    signal[i] = tone + noise
  }
  const profile = computeNoiseProfile([signal], sr, 0, sr / 2, 1024)
  check('computeNoiseProfile: форма', profile.bins === 513 && profile.mags.length === 1)

  const denoised = denoiseChannels([signal], sr, profile, {
    reductionDb: 24,
    sensitivity: 1.5,
    smoothing: 0.5,
    frameSize: 1024,
  })
  const out = denoised[0]!
  const noiseBefore = rmsOf([signal.subarray(2000, sr * 0.45)])
  const noiseAfter = rmsOf([out.subarray(2000, sr * 0.45)])
  const toneBefore = rmsOf([signal.subarray(sr * 0.6, sr * 1.4)])
  const toneAfter = rmsOf([out.subarray(sr * 0.6, sr * 1.4)])
  const noiseDb = gainToDb(noiseAfter / noiseBefore)
  const toneDb = gainToDb(toneAfter / toneBefore)
  check('denoise: шум подавлен', noiseDb < -8, `${noiseDb.toFixed(1)} дБ`)
  check('denoise: тон сохранён', toneDb > -2.5, `${toneDb.toFixed(1)} дБ`)
  check('denoise: конечная длина', out.length === signal.length)
}

// ---- de-click -----------------------------------------------------------------

{
  const sr = 8000
  const clean = makeSine(220, 1, sr, 0.3)
  const dirty = new Float32Array(clean)
  const spots = [1000, 3000, 5000, 6500]
  for (const spot of spots) dirty[spot] = dirty[spot]! + 0.7
  const result = declickChannels([dirty], sr, { threshold: 6 })
  let maxErrorBefore = 0
  let maxErrorAfter = 0
  for (let i = 500; i < 7500; i += 1) {
    maxErrorBefore = Math.max(maxErrorBefore, Math.abs(dirty[i]! - clean[i]!))
    maxErrorAfter = Math.max(maxErrorAfter, Math.abs(result.channels[0]![i]! - clean[i]!))
  }
  check('declick: найдены все щелчки', result.clicks === spots.length, `${result.clicks}`)
  check('declick: ошибка уменьшилась', maxErrorAfter < 0.05 && maxErrorAfter < maxErrorBefore / 10, `${maxErrorBefore.toFixed(2)} → ${maxErrorAfter.toFixed(3)}`)
  check('declick: чистый сигнал не повреждён', Math.max(...Array.from(clean.subarray(200, 450)).map((v, i) => Math.abs(v - result.channels[0]![200 + i]!))) < 0.01)
}

// ---- biquad filter ------------------------------------------------------------

{
  const sr = 44100
  const seconds = 0.5
  const low = makeSine(100, seconds, sr, 0.5)
  const high = makeSine(5000, seconds, sr, 0.5)
  const filteredLow = biquadFilter([low], sr, { type: 'highpass', freq: 1000, q: Math.SQRT1_2 })[0]!
  const filteredHigh = biquadFilter([high], sr, { type: 'highpass', freq: 1000, q: Math.SQRT1_2 })[0]!
  const lowLevel = rmsOf([filteredLow.subarray(4000, 16000)])
  const highLevel = rmsOf([filteredHigh.subarray(4000, 16000)])
  check('biquad highpass: длина сохранена', filteredLow.length === low.length)
  check('biquad highpass: 100 Гц подавлен', lowLevel < 0.01, `rms ${lowLevel.toFixed(4)}`)
  check('biquad highpass: 5 кГц сохранён', Math.abs(highLevel - 0.3535) < 0.02, `rms ${highLevel.toFixed(3)}`)
}

// ---- spectral repair -----------------------------------------------------------

{
  const sr = 16000
  const seconds = 2
  const keep = makeSine(440, seconds, sr, 0.4)
  const whistle = makeSine(6000, seconds, sr, 0.3)
  const mixed = new Float32Array(keep.length)
  for (let i = 0; i < mixed.length; i += 1) mixed[i] = keep[i]! + whistle[i]!
  const repaired = spectralRepair([mixed], sr, {
    startSample: sr * 0.5,
    endSample: sr * 1.5,
    lowHz: 5000,
    highHz: 7000,
    reductionDb: 60,
  })[0]!
  let whistleBefore = 0
  let whistleAfter = 0
  let keepBefore = 0
  let keepAfter = 0
  for (let i = sr * 0.7; i < sr * 1.3; i += 1) {
    whistleBefore += Math.abs(mixed[i]! - keep[i]!)
    whistleAfter += Math.abs(repaired[i]! - keep[i]!)
    keepBefore += Math.abs(keep[i]!)
    keepAfter += Math.abs(repaired[i]!)
  }
  check('spectralRepair: свист 6 кГц убран', whistleAfter < whistleBefore * 0.15, `${(whistleAfter / whistleBefore).toFixed(2)} от исходного`)
  check('spectralRepair: тон 440 Гц сохранён', keepAfter > keepBefore * 0.85, `${(keepAfter / keepBefore).toFixed(2)}`)
  // The region outside the selection must stay untouched.
  let diff = 0
  for (let i = 0; i < sr * 0.3; i += 1) diff = Math.max(diff, Math.abs(repaired[i]! - mixed[i]!))
  check('spectralRepair: вне области не тронуто', diff < 1e-4, `max ${diff.toExponential(2)}`)
}

// ---- level / fade / trim / silence ----------------------------------------------

{
  const sr = 1000
  const signal = new Float32Array(1000)
  for (let i = 200; i < 800; i += 1) signal[i] = 0.25
  const normalized = normalizeChannels([signal], -6)
  check('normalize: пик на -6 дБ', Math.abs(gainToDb(peakOf(normalized)) + 6) < 0.01, `${gainToDb(peakOf(normalized)).toFixed(2)} дБ`)
  const louder = gainChannels([signal], 6)
  check('gain: +6 дБ', Math.abs(louder[0]![400]! - 0.25 * dbToGain(6)) < 1e-6)
  const trimmed = trimSilence([signal], sr, -50, 0)
  check('trimSilence: границы', trimmed.startSample === 200 && trimmed.endSample === 800 && trimmed.channels[0]!.length === 600, `${trimmed.startSample}..${trimmed.endSample}`)
  const silenced = silenceRange([signal], 400, 600)[0]!
  check('silenceRange: тишина в середине', silenced[500] === 0 && Math.abs(silenced[300]! - 0.25) < 1e-6)
  const faded = fadeRange([signal], 0, 1000, 200, 200)[0]!
  check('fadeRange: края в нуле, середина цела', faded[0] === 0 && Math.abs(faded[500]! - 0.25) < 1e-6 && faded[999]! < 1e-6)
  const mono = mixToMono([new Float32Array([1, 1]), new Float32Array([0, 0])])
  check('mixToMono: среднее каналов', mono[0] === 0.5 && mono[1] === 0.5)
}

// ---- spectrogram ----------------------------------------------------------------

{
  const sr = 8000
  const signal = makeSine(440, 0.5, sr, 0.8)
  const spec = computeSpectrogram(signal, sr, { frameSize: 512, maxFrames: 200 })
  check('spectrogram: размеры', spec.frames > 0 && spec.bins === 257 && spec.data.length === spec.frames * spec.bins)
  let bestFrame = 0
  let bestBin = 0
  let best = -1
  for (let f = 0; f < spec.frames; f += 1) {
    for (let b = 0; b < spec.bins; b += 1) {
      const value = spec.data[f * spec.bins + b]!
      if (value > best) {
        best = value
        bestFrame = f
        bestBin = b
      }
    }
  }
  const peakHz = (bestBin / (spec.bins - 1)) * (sr / 2)
  check('spectrogram: пик на 440 Гц', Math.abs(peakHz - 440) < 44100 / 512 + 20, `${peakHz.toFixed(1)} Гц (кадр ${bestFrame}, значение ${best.toFixed(2)})`)
  const [r, g, b] = spectrumColor(0.5)
  check('spectrumColor: середина палитры зелёно-бирюзовая', g > r && g > 0 && b > 0, `${r},${g},${b}`)
}

// ---- dominant frequencies and chord ----------------------------------------------

function makeChord(freqs: number[], seconds: number, sampleRate: number): Float32Array {
  const length = Math.round(seconds * sampleRate)
  const out = new Float32Array(length)
  for (const freq of freqs) {
    for (let h = 1; h <= 3; h += 1) {
      const amp = 0.28 / h
      for (let i = 0; i < length; i += 1) {
        out[i] = out[i]! + amp * Math.sin((2 * Math.PI * freq * h * i) / sampleRate)
      }
    }
  }
  return out
}

{
  const sr = 44100
  const signal = makeChord([220, 277.1826, 329.6276], 0.4, sr)
  const region = { startSample: 0, endSample: signal.length, lowHz: 80, highHz: 1500 }
  const result = analyzeSelection([signal], sr, region)
  const fundamentals = result.partials.filter((partial) => !partial.overtone).map((partial) => partial.note)
  check(
    'analyze: найдены три основные ноты',
    ['A3', 'C#4', 'E4'].every((note) => fundamentals.includes(note)),
    fundamentals.join(', '),
  )
  check('analyze: обертоны помечены', result.partials.some((partial) => partial.overtone))
  const a3 = result.partials.find((partial) => partial.note === 'A3')
  check('analyze: частота A3 точная', !!a3 && Math.abs(a3.freq - 220) < 1.5, a3 ? `${a3.freq.toFixed(2)} Гц` : 'нет')
  check('analyze: отклонение A3 в центах мало', !!a3 && Math.abs(a3.cents) < 5, a3 ? `${a3.cents.toFixed(1)}` : 'нет')
  const solo = makeChord([110], 0.4, sr)
  const soloResult = analyzeSelection([solo], sr, { startSample: 0, endSample: solo.length, lowHz: 60, highHz: 1500 })
  check(
    'analyze: одна нота с обертонами даёт один основной тон',
    soloResult.partials.filter((partial) => !partial.overtone).map((partial) => partial.note).join(',') === 'A2',
    soloResult.partials.filter((partial) => !partial.overtone).map((partial) => partial.note).join(', '),
  )

  // Короткое выделение (0.2 с) — окно FFT должно ужаться под него, иначе появляются лишние ноты.
  const short = analyzeSelection([signal], sr, { startSample: Math.round(0.2 * sr), endSample: Math.round(0.4 * sr), lowHz: 80, highHz: 1500 })
  const shortFundamentals = short.partials.filter((partial) => !partial.overtone).map((partial) => partial.note)
  check(
    'analyze: короткое выделение даёт те же три ноты',
    shortFundamentals.length === 3 && ['A3', 'C#4', 'E4'].every((note) => shortFundamentals.includes(note)),
    shortFundamentals.join(', '),
  )

  const chord = detectChordFromPitchClasses(result.pitchClasses, result.bassPitchClass)
  check('chord: по спектру определяется A', chord?.name === 'A', `${chord?.name ?? '—'} (${chord?.tones.map((tone) => tone.name).join(' ') ?? ''})`)

  const am = detectChordFromPitchClasses([9, 0, 4, 7], 9)
  check('chord: Am7 по классам высот', am?.name === 'Am7', am?.name ?? '—')
  const inversion = detectChordFromPitchClasses([4, 8, 11], 8)
  check('chord: обращение E/G#', inversion?.name === 'E/G#', inversion?.name ?? '—')
}

// ---- report --------------------------------------------------------------------

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exit(1)
} else {
  console.log('\nAll spectrum checks passed')
}
