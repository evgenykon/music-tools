/**
 * Frequency analyzer DSP: spectrogram, note ruler, dominant-frequency and
 * overtone analysis, plus the cleanup tools (de-noise, spectral repair,
 * de-click, filters, level).
 *
 * Pure DSP only (no Vue, no DOM) so the container can run it directly from
 * `scripts/check-spectrum.ts`. Channels are Float32Array PCM at `sampleRate` Hz.
 */

// ---- FFT --------------------------------------------------------------------

const twiddleCache = new Map<number, { cos: Float64Array; sin: Float64Array }>()

function twiddles(n: number) {
  let entry = twiddleCache.get(n)
  if (!entry) {
    const cos = new Float64Array(n / 2)
    const sin = new Float64Array(n / 2)
    for (let k = 0; k < n / 2; k += 1) {
      const angle = (-2 * Math.PI * k) / n
      cos[k] = Math.cos(angle)
      sin[k] = Math.sin(angle)
    }
    entry = { cos, sin }
    twiddleCache.set(n, entry)
  }
  return entry
}

/** In-place radix-2 FFT. `re.length` must be a power of two. */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length
  if (n <= 1 || (n & (n - 1)) !== 0) throw new Error('FFT size must be a power of two')

  let j = 0
  for (let i = 1; i < n; i += 1) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]!
      re[i] = re[j]!
      re[j] = tr
      const ti = im[i]!
      im[i] = im[j]!
      im[j] = ti
    }
  }

  const { cos, sin } = twiddles(n)
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1
    const step = n / len
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k += 1) {
        const wr = cos[k * step]!
        const wi = sin[k * step]!
        const a = i + k
        const b = a + half
        const xr = re[b]!
        const xi = im[b]!
        const vr = xr * wr - xi * wi
        const vi = xr * wi + xi * wr
        re[b] = re[a]! - vr
        im[b] = im[a]! - vi
        re[a] = re[a]! + vr
        im[a] = im[a]! + vi
      }
    }
  }
}

/** In-place inverse FFT (conjugate trick). */
export function ifft(re: Float32Array, im: Float32Array): void {
  const n = re.length
  for (let i = 0; i < n; i += 1) im[i] = -im[i]!
  fft(re, im)
  const scale = 1 / n
  for (let i = 0; i < n; i += 1) {
    re[i] = re[i]! * scale
    im[i] = -im[i]! * scale
  }
}

// ---- general helpers --------------------------------------------------------

export function cloneChannels(channels: Float32Array[]): Float32Array[] {
  return channels.map((channel) => new Float32Array(channel))
}

export function mixToMono(channels: Float32Array[], frames?: number): Float32Array {
  const length = frames ?? channels[0]?.length ?? 0
  if (channels.length === 1) return channels[0]!.subarray(0, length)
  const out = new Float32Array(length)
  for (const channel of channels) {
    const take = Math.min(length, channel.length)
    for (let i = 0; i < take; i += 1) out[i] = out[i]! + channel[i]!
  }
  const scale = 1 / channels.length
  for (let i = 0; i < length; i += 1) out[i] = out[i]! * scale
  return out
}

export function peakOf(channels: Float32Array[]): number {
  let peak = 0
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = Math.abs(channel[i]!)
      if (value > peak) peak = value
    }
  }
  return peak
}

export function rmsOf(channels: Float32Array[]): number {
  let sum = 0
  let count = 0
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      const value = channel[i]!
      sum += value * value
      count += 1
    }
  }
  return count ? Math.sqrt(sum / count) : 0
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20)
}

export function gainToDb(gain: number): number {
  return 20 * Math.log10(Math.max(1e-12, gain))
}

/** Scale every sample by a linear factor. Returns new arrays. */
export function gainChannels(channels: Float32Array[], db: number): Float32Array[] {
  const factor = dbToGain(db)
  return channels.map((channel) => {
    const out = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i += 1) out[i] = channel[i]! * factor
    return out
  })
}

/** Normalize the loudest peak to `targetDb` dBFS. */
export function normalizeChannels(channels: Float32Array[], targetDb = -1): Float32Array[] {
  const peak = peakOf(channels)
  if (peak < 1e-9) return cloneChannels(channels)
  return gainChannels(channels, gainToDb(dbToGain(targetDb) / peak))
}

/** Silence out a time range (in samples), with short linear edges to avoid clicks. */
export function silenceRange(
  channels: Float32Array[],
  startSample: number,
  endSample: number,
  fadeSamples = 0,
): Float32Array[] {
  return channels.map((channel) => {
    const out = new Float32Array(channel)
    const from = Math.max(0, Math.min(out.length, Math.floor(startSample)))
    const to = Math.max(from, Math.min(out.length, Math.ceil(endSample)))
    const edge = Math.max(0, Math.min(fadeSamples, Math.floor((to - from) / 2)))
    for (let i = from; i < to; i += 1) {
      let factor = 0
      if (edge > 0) {
        if (i - from < edge) factor = 1 - (i - from) / edge
        else if (to - 1 - i < edge) factor = 1 - (to - 1 - i) / edge
      }
      out[i] = out[i]! * factor
    }
    return out
  })
}

/** Fade in / out between `start` and `end` (samples), equal-power curve. */
export function fadeRange(
  channels: Float32Array[],
  startSample: number,
  endSample: number,
  fadeInSamples: number,
  fadeOutSamples: number,
): Float32Array[] {
  const fadeIn = Math.max(0, Math.round(fadeInSamples))
  const fadeOut = Math.max(0, Math.round(fadeOutSamples))
  return channels.map((channel) => {
    const out = new Float32Array(channel)
    const from = Math.max(0, Math.min(out.length, Math.round(startSample)))
    const to = Math.max(from, Math.min(out.length, Math.round(endSample)))
    const span = to - from
    const inLen = Math.min(fadeIn, span)
    const outLen = Math.min(fadeOut, span)
    for (let i = 0; i < inLen; i += 1) {
      const t = inLen > 0 ? i / inLen : 1
      out[from + i] = out[from + i]! * Math.sin((t * Math.PI) / 2)
    }
    for (let i = 0; i < outLen; i += 1) {
      const t = outLen > 0 ? i / outLen : 1
      out[to - 1 - i] = out[to - 1 - i]! * Math.cos((t * Math.PI) / 2)
    }
    return out
  })
}

/** Trim leading/trailing silence below `thresholdDb`, keeping `padMs` of air. */
export function trimSilence(
  channels: Float32Array[],
  sampleRate: number,
  thresholdDb = -50,
  padMs = 20,
): { channels: Float32Array[]; startSample: number; endSample: number } {
  const mono = mixToMono(channels)
  const threshold = dbToGain(thresholdDb)
  let first = -1
  let last = -1
  for (let i = 0; i < mono.length; i += 1) {
    if (Math.abs(mono[i]!) > threshold) {
      if (first < 0) first = i
      last = i
    }
  }
  if (first < 0) return { channels: cloneChannels(channels), startSample: 0, endSample: mono.length }
  const pad = Math.round((padMs / 1000) * sampleRate)
  const start = Math.max(0, first - pad)
  const end = Math.min(mono.length, last + 1 + pad)
  return {
    channels: channels.map((channel) => channel.slice(start, end)),
    startSample: start,
    endSample: end,
  }
}

// ---- STFT -------------------------------------------------------------------

const WINDOW_SIZE = 2048

function hann(size: number): Float32Array {
  const window = new Float32Array(size)
  for (let i = 0; i < size; i += 1) {
    window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / size))
  }
  return window
}

interface StftFrame {
  positions: Int32Array
  count: number
}

function frameLayout(length: number, frameSize: number, hop: number): StftFrame {
  const count = Math.max(1, Math.ceil(length / hop))
  const positions = new Int32Array(count)
  for (let f = 0; f < count; f += 1) positions[f] = f * hop - frameSize / 2
  return { positions, count }
}

/** Magnitude spectrum of one windowed frame starting at `start` (zero padded). */
function frameMagnitude(
  samples: Float32Array,
  start: number,
  window: Float32Array,
  re: Float32Array,
  im: Float32Array,
  mags: Float32Array,
): void {
  const size = re.length
  const bins = size / 2 + 1
  for (let j = 0; j < size; j += 1) {
    const index = start + j
    re[j] = index >= 0 && index < samples.length ? samples[index]! * window[j]! : 0
    im[j] = 0
  }
  fft(re, im)
  for (let k = 0; k < bins; k += 1) {
    mags[k] = Math.hypot(re[k]!, im[k]!)
  }
}

// ---- noise profile + spectral denoise --------------------------------------

export interface NoiseProfile {
  frameSize: number
  hop: number
  bins: number
  sampleRate: number
  /** Averaged magnitude spectrum per channel. */
  mags: Float32Array[]
}

/**
 * Capture a noise profile from a region known to contain only noise
 * (between `startSample` and `endSample`).
 */
export function computeNoiseProfile(
  channels: Float32Array[],
  sampleRate: number,
  startSample: number,
  endSample: number,
  frameSize = WINDOW_SIZE,
): NoiseProfile {
  const size = frameSize
  const hop = Math.max(1, Math.floor(size / 2))
  const bins = size / 2 + 1
  const window = hann(size)
  const re = new Float32Array(size)
  const im = new Float32Array(size)
  const frameMags = new Float32Array(bins)
  const mags: Float32Array[] = []

  for (const channel of channels) {
    const from = Math.max(0, Math.min(channel.length, Math.round(startSample)))
    const to = Math.max(from, Math.min(channel.length, Math.round(endSample)))
    const width = Math.max(1, to - from)
    const frames = Math.max(1, Math.ceil(width / hop))
    const sum = new Float64Array(bins)
    for (let f = 0; f < frames; f += 1) {
      frameMagnitude(channel, from + f * hop, window, re, im, frameMags)
      for (let k = 0; k < bins; k += 1) sum[k] = sum[k]! + frameMags[k]!
    }
    const avg = new Float32Array(bins)
    for (let k = 0; k < bins; k += 1) avg[k] = sum[k]! / frames
    mags.push(avg)
  }

  return { frameSize: size, hop, bins, sampleRate, mags }
}

export interface DenoiseOptions {
  /** Maximum attenuation in dB (6…40). */
  reductionDb?: number
  /** Over-subtraction factor (1…3). Higher = more aggressive. */
  sensitivity?: number
  /** Temporal gain smoothing 0…0.95. Higher = steadier, fewer "musical" artifacts. */
  smoothing?: number
  frameSize?: number
  /** When set, only the given time range is processed. */
  startSample?: number
  endSample?: number
}

export function denoiseChannels(
  channels: Float32Array[],
  sampleRate: number,
  profile: NoiseProfile,
  options: DenoiseOptions = {},
): Float32Array[] {
  const reductionDb = Math.min(60, Math.max(0, options.reductionDb ?? 18))
  const sensitivity = Math.max(0.5, options.sensitivity ?? 1.5)
  const smoothing = Math.min(0.95, Math.max(0, options.smoothing ?? 0.5))
  const floor = dbToGain(-reductionDb)
  const frameSize = profile.frameSize || options.frameSize || WINDOW_SIZE
  const hop = Math.max(1, Math.floor(frameSize / 4))
  const bins = frameSize / 2 + 1
  const window = hann(frameSize)
  const windowSq = new Float32Array(frameSize)
  for (let j = 0; j < frameSize; j += 1) windowSq[j] = window[j]! * window[j]!

  return channels.map((channel, chIndex) => {
    const noise = profile.mags[Math.min(chIndex, profile.mags.length - 1)] ?? new Float32Array(bins)
    const from = Math.max(0, Math.min(channel.length, Math.round(options.startSample ?? 0)))
    const to = Math.max(from, Math.min(channel.length, Math.round(options.endSample ?? channel.length)))
    if (to <= from) return new Float32Array(channel)

    const work = channel.subarray(from, to)
    const re = new Float32Array(frameSize)
    const im = new Float32Array(frameSize)
    const out = new Float32Array(work.length + frameSize)
    const norm = new Float32Array(work.length + frameSize)
    const frameMags = new Float32Array(bins)
    const rawGain = new Float32Array(bins)
    const smoothGain = new Float32Array(bins)
    const prevGain = new Float32Array(bins).fill(1)
    const layout = frameLayout(work.length, frameSize, hop)

    for (let f = 0; f < layout.count; f += 1) {
      const center = f * hop
      const start = center - frameSize / 2
      for (let j = 0; j < frameSize; j += 1) {
        const index = start + j
        re[j] = index >= 0 && index < work.length ? work[index]! * window[j]! : 0
        im[j] = 0
      }
      fft(re, im)
      for (let k = 0; k < bins; k += 1) {
        frameMags[k] = Math.hypot(re[k]!, im[k]!)
        const noiseLevel = Math.max(noise[k] ?? 0, 1e-12)
        const mag = Math.max(frameMags[k]!, 1e-12)
        let gain = 1 - (sensitivity * noiseLevel) / mag
        if (gain < floor) gain = floor
        if (gain > 1) gain = 1
        rawGain[k] = gain
      }
      // Frequency smoothing: 3-tap [0.25, 0.5, 0.25].
      for (let k = 0; k < bins; k += 1) {
        const left = rawGain[Math.max(0, k - 1)]!
        const centerGain = rawGain[k]!
        const right = rawGain[Math.min(bins - 1, k + 1)]!
        smoothGain[k] = 0.25 * left + 0.5 * centerGain + 0.25 * right
      }
      // Time smoothing per bin.
      for (let k = 0; k < bins; k += 1) {
        const target = smoothGain[k]!
        const previous = prevGain[k]!
        const gain = previous + (target - previous) * (1 - smoothing)
        prevGain[k] = gain
        re[k] = re[k]! * gain
        im[k] = im[k]! * gain
        if (k > 0 && k < frameSize / 2) {
          const mirror = frameSize - k
          re[mirror] = re[mirror]! * gain
          im[mirror] = im[mirror]! * gain
        }
      }
      ifft(re, im)
      for (let j = 0; j < frameSize; j += 1) {
        const index = center + j - frameSize / 2
        if (index < 0 || index >= work.length) continue
        out[index + frameSize / 2] = out[index + frameSize / 2]! + re[j]! * window[j]!
        norm[index + frameSize / 2] = norm[index + frameSize / 2]! + windowSq[j]!
      }
    }

    const result = new Float32Array(channel)
    const offset = frameSize / 2
    for (let i = 0; i < work.length; i += 1) {
      const weight = norm[i + offset]!
      result[from + i] = weight > 1e-6 ? out[i + offset]! / weight : 0
    }
    return result
  })
}

// ---- spectral repair --------------------------------------------------------

export interface SpectralRegion {
  startSample: number
  endSample: number
  lowHz: number
  highHz: number
  reductionDb?: number
  featherMs?: number
}

/** Rectangle selected on the spectrogram: time range × frequency range. */
export interface RxSelection {
  startSample: number
  endSample: number
  lowHz: number
  highHz: number
}

/**
 * Attenuate (or remove) a time × frequency rectangle, with soft edges in both
 * directions so the repair blends into the surroundings.
 */
export function spectralRepair(
  channels: Float32Array[],
  sampleRate: number,
  region: SpectralRegion,
): Float32Array[] {
  const reductionDb = Math.min(60, Math.max(0, region.reductionDb ?? 40))
  const floor = dbToGain(-reductionDb)
  const frameSize = WINDOW_SIZE
  const hop = frameSize / 4
  const bins = frameSize / 2 + 1
  const window = hann(frameSize)
  const nyquist = sampleRate / 2
  const featherMs = Math.max(1, region.featherMs ?? 25)
  const featherSamples = (featherMs / 1000) * sampleRate
  const lowBin = Math.max(0, Math.floor((region.lowHz / nyquist) * (bins - 1)))
  const highBin = Math.min(bins - 1, Math.ceil((region.highHz / nyquist) * (bins - 1)))
  const featherBins = Math.max(1, Math.round((highBin - lowBin) * 0.12))
  const lowExpanded = Math.max(0, lowBin - featherBins)
  const highExpanded = Math.min(bins - 1, highBin + featherBins)

  return channels.map((channel) => {
    const from = Math.max(0, Math.min(channel.length, Math.round(region.startSample)))
    const to = Math.max(from, Math.min(channel.length, Math.round(region.endSample)))
    if (to <= from || highBin < lowBin) return new Float32Array(channel)

    // Process a window around the region so STFT frames can overlap the edges.
    const margin = frameSize * 2
    const workFrom = Math.max(0, from - margin)
    const workTo = Math.min(channel.length, to + margin)
    const work = channel.subarray(workFrom, workTo)
    const re = new Float32Array(frameSize)
    const im = new Float32Array(frameSize)
    const out = new Float32Array(work.length + frameSize)
    const norm = new Float32Array(work.length + frameSize)
    const windowSq = new Float32Array(frameSize)
    for (let j = 0; j < frameSize; j += 1) windowSq[j] = window[j]! * window[j]!
    const layout = frameLayout(work.length, frameSize, hop)

    for (let f = 0; f < layout.count; f += 1) {
      const center = f * hop
      const start = center - frameSize / 2
      const globalCenter = workFrom + center
      // Time-domain weight of this frame relative to the region edges.
      const timeWeight = edgeWeight(globalCenter, from, to, featherSamples)
      for (let j = 0; j < frameSize; j += 1) {
        const index = start + j
        re[j] = index >= 0 && index < work.length ? work[index]! * window[j]! : 0
        im[j] = 0
      }
      // Outside the repaired region the windowed time frame passes through
      // untouched — no transform needed.
      if (timeWeight > 0) {
        fft(re, im)
        for (let k = 0; k <= frameSize / 2; k += 1) {
          const freqWeight = timeWeight * bandWeight(k, lowBin, highBin, lowExpanded, highExpanded)
          if (freqWeight <= 0) continue
          const gain = 1 + (floor - 1) * freqWeight
          re[k] = re[k]! * gain
          im[k] = im[k]! * gain
          if (k > 0 && k < frameSize / 2) {
            const mirror = frameSize - k
            re[mirror] = re[mirror]! * gain
            im[mirror] = im[mirror]! * gain
          }
        }
        ifft(re, im)
      }
      for (let j = 0; j < frameSize; j += 1) {
        const index = center + j - frameSize / 2
        if (index < 0 || index >= work.length) continue
        out[index + frameSize / 2] = out[index + frameSize / 2]! + re[j]! * window[j]!
        norm[index + frameSize / 2] = norm[index + frameSize / 2]! + windowSq[j]!
      }
    }

    const result = new Float32Array(channel)
    result.set(channel.subarray(0, workFrom), 0)
    if (workTo < channel.length) result.set(channel.subarray(workTo), workTo)
    const offset = frameSize / 2
    for (let i = 0; i < work.length; i += 1) {
      const weight = norm[i + offset]!
      result[workFrom + i] = weight > 1e-6 ? out[i + offset]! / weight : 0
    }
    return result
  })
}

function edgeWeight(position: number, from: number, to: number, feather: number): number {
  if (position >= from && position <= to) return 1
  if (position < from) {
    const distance = from - position
    return distance >= feather ? 0 : 1 - distance / feather
  }
  const distance = position - to
  return distance >= feather ? 0 : 1 - distance / feather
}

function bandWeight(
  bin: number,
  lowBin: number,
  highBin: number,
  lowExpanded: number,
  highExpanded: number,
): number {
  if (bin >= lowBin && bin <= highBin) return 1
  if (bin < lowBin) {
    if (bin < lowExpanded) return 0
    return (bin - lowExpanded + 1) / (lowBin - lowExpanded + 1)
  }
  if (bin > highExpanded) return 0
  return (highExpanded - bin + 1) / (highExpanded - highBin + 1)
}

// ---- de-click ---------------------------------------------------------------

export interface DeclickOptions {
  /** Detection multiplier over local residual RMS. Lower = more sensitive. */
  threshold?: number
  /** Absolute floor for the residual, so silence stays untouched. */
  minAmplitude?: number
  /** How many samples around a detected peak to rebuild. */
  padding?: number
}

export interface DeclickResult {
  channels: Float32Array[]
  clicks: number
}

/**
 * Remove short impulsive clicks: find samples where the second difference
 * stands far above the local RMS, then interpolate across the damaged run.
 */
export function declickChannels(
  channels: Float32Array[],
  sampleRate: number,
  options: DeclickOptions = {},
): DeclickResult {
  const threshold = Math.max(1, options.threshold ?? 6)
  const minAmplitude = Math.max(0, options.minAmplitude ?? 0.01)
  const padding = Math.max(0, Math.round(options.padding ?? 2))
  const windowRadius = Math.max(8, Math.round(sampleRate * 0.008))
  let clicks = 0

  const out = channels.map((channel) => {
    const n = channel.length
    const result = new Float32Array(channel)
    if (n < 5) return result

    const diff = new Float32Array(n)
    for (let i = 1; i < n - 1; i += 1) {
      diff[i] = channel[i]! - 0.5 * (channel[i - 1]! + channel[i + 1]!)
    }
    // Prefix sums of diff² for the local RMS.
    const prefix = new Float64Array(n + 1)
    for (let i = 0; i < n; i += 1) prefix[i + 1] = prefix[i]! + diff[i]! * diff[i]!

    const marked = new Uint8Array(n)
    for (let i = 1; i < n - 1; i += 1) {
      const a = Math.max(0, i - windowRadius)
      const b = Math.min(n, i + windowRadius + 1)
      const rms = Math.sqrt((prefix[b]! - prefix[a]!) / (b - a))
      const limit = Math.max(minAmplitude, threshold * rms)
      if (Math.abs(diff[i]!) > limit) {
        const from = Math.max(0, i - padding)
        const to = Math.min(n - 1, i + padding)
        for (let j = from; j <= to; j += 1) marked[j] = 1
      }
    }

    let i = 0
    while (i < n) {
      if (!marked[i]) {
        i += 1
        continue
      }
      let start = i
      while (i < n && marked[i]) i += 1
      const end = i - 1
      clicks += 1
      // Hermite interpolation across the damaged run using two clean samples
      // on each side, so smooth tones survive the repair without a notch.
      const p0 = channel[Math.max(0, start - 2)]!
      const p1 = channel[Math.max(0, start - 1)]!
      const p2 = channel[Math.min(n - 1, end + 1)]!
      const p3 = channel[Math.min(n - 1, end + 2)]!
      const span = end - start + 2
      const m0 = (p1 - p0) * span
      const m1 = (p3 - p2) * span
      for (let j = start; j <= end; j += 1) {
        const t = (j - start + 1) / span
        const t2 = t * t
        const t3 = t2 * t
        const h00 = 2 * t3 - 3 * t2 + 1
        const h10 = t3 - 2 * t2 + t
        const h01 = -2 * t3 + 3 * t2
        const h11 = t3 - t2
        result[j] = h00 * p1 + h10 * m0 + h01 * p2 + h11 * m1
      }
    }
    return result
  })

  return { channels: out, clicks }
}

// ---- biquad filters ---------------------------------------------------------

export type FilterType = 'highpass' | 'lowpass'

export interface BiquadOptions {
  type: FilterType
  freq: number
  q?: number
  startSample?: number
  endSample?: number
}

/** RBJ-cookbook high-pass / low-pass biquad, applied over a time range. */
export function biquadFilter(
  channels: Float32Array[],
  sampleRate: number,
  options: BiquadOptions,
): Float32Array[] {
  const freq = Math.max(10, Math.min(sampleRate / 2 - 10, options.freq))
  const q = Math.max(0.1, options.q ?? Math.SQRT1_2)
  const w0 = (2 * Math.PI * freq) / sampleRate
  const cosW0 = Math.cos(w0)
  const sinW0 = Math.sin(w0)
  const alpha = sinW0 / (2 * q)
  let b0: number
  let b1: number
  let b2: number
  if (options.type === 'highpass') {
    b0 = (1 + cosW0) / 2
    b1 = -(1 + cosW0)
    b2 = (1 + cosW0) / 2
  } else {
    b0 = (1 - cosW0) / 2
    b1 = 1 - cosW0
    b2 = (1 - cosW0) / 2
  }
  const a0 = 1 + alpha
  const a1 = -2 * cosW0
  const a2 = 1 - alpha
  b0 /= a0
  b1 /= a0
  b2 /= a0
  const c1 = a1 / a0
  const c2 = a2 / a0

  const from = Math.max(0, Math.round(options.startSample ?? 0))
  return channels.map((channel) => {
    const to = Math.max(from, Math.min(channel.length, Math.round(options.endSample ?? channel.length)))
    const out = new Float32Array(channel)
    // Warm up the state from preceding samples so the range start doesn't click.
    let x1 = 0
    let x2 = 0
    let y1 = 0
    let y2 = 0
    for (let i = 0; i < to; i += 1) {
      const x0 = channel[i]!
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - c1 * y1 - c2 * y2
      x2 = x1
      x1 = x0
      y2 = y1
      y1 = y0
      if (i >= from) out[i] = y0
    }
    return out
  })
}

// ---- spectrogram ------------------------------------------------------------

export interface Spectrogram {
  frameSize: number
  hop: number
  frames: number
  bins: number
  sampleRate: number
  /** Normalized 0…1 magnitudes (dB mapped over `dynamicRange` dB), frame-major. */
  data: Float32Array
  dynamicRange: number
}

export function computeSpectrogram(
  samples: Float32Array,
  sampleRate: number,
  options: { frameSize?: number; maxFrames?: number; dynamicRange?: number } = {},
): Spectrogram {
  const frameSize = options.frameSize ?? 2048
  const maxFrames = options.maxFrames ?? 1200
  const dynamicRange = options.dynamicRange ?? 80
  const hop = Math.max(Math.floor(frameSize / 4), Math.ceil(samples.length / maxFrames))
  const bins = frameSize / 2 + 1
  const frames = Math.max(1, Math.ceil(samples.length / hop) + 1)
  const window = hann(frameSize)
  const re = new Float32Array(frameSize)
  const im = new Float32Array(frameSize)
  const raw = new Float32Array(frames * bins)
  let maxDb = -Infinity

  for (let f = 0; f < frames; f += 1) {
    const start = f * hop - frameSize / 2
    for (let j = 0; j < frameSize; j += 1) {
      const index = start + j
      re[j] = index >= 0 && index < samples.length ? samples[index]! * window[j]! : 0
      im[j] = 0
    }
    fft(re, im)
    for (let k = 0; k < bins; k += 1) {
      const db = 20 * Math.log10(Math.hypot(re[k]!, im[k]!) + 1e-9)
      raw[f * bins + k] = db
      if (db > maxDb) maxDb = db
    }
  }

  const floorDb = maxDb - dynamicRange
  const data = new Float32Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) {
    data[i] = Math.max(0, Math.min(1, (raw[i]! - floorDb) / dynamicRange))
  }
  return { frameSize, hop, frames, bins, sampleRate, data, dynamicRange }
}

// ---- frequencies and notes --------------------------------------------------

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const

/** MIDI note number for a frequency (69 = A4 = 440 Hz). */
export function freqToMidi(freq: number): number {
  return 69 + 12 * Math.log2(freq / 440)
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

/** Nearest note name with octave number, e.g. "A4" for 440 Hz. */
export function noteNameFromFreq(freq: number): string {
  const midi = Math.round(freqToMidi(freq))
  const name = NOTE_NAMES[((midi % 12) + 12) % 12]!
  const octave = Math.floor(midi / 12) - 1
  return `${name}${octave}`
}

export interface NoteTick {
  midi: number
  freq: number
  label: string
  octave: boolean
}

/** Every semitone inside [minHz, maxHz], with its name and octave. */
export function noteTicks(minHz: number, maxHz: number): NoteTick[] {
  const ticks: NoteTick[] = []
  const fromMidi = Math.max(0, Math.ceil(freqToMidi(minHz)))
  const toMidi = Math.min(127, Math.floor(freqToMidi(maxHz)))
  for (let midi = fromMidi; midi <= toMidi; midi += 1) {
    const freq = midiToFreq(midi)
    ticks.push({
      midi,
      freq,
      label: `${NOTE_NAMES[((midi % 12) + 12) % 12]!}${Math.floor(midi / 12) - 1}`,
      octave: midi % 12 === 0,
    })
  }
  return ticks
}

/** Log-frequency mapping helpers: position 0..1 from low to high. */
export function freqToUnit(freq: number, minHz: number, maxHz: number): number {
  return Math.log(freq / minHz) / Math.log(maxHz / minHz)
}

export function unitToFreq(unit: number, minHz: number, maxHz: number): number {
  return minHz * Math.pow(maxHz / minHz, unit)
}

// ---- colormap (blue → teal → green → yellow) ---------------------------------

const SPECTRUM_STOPS: Array<[number, [number, number, number]]> = [
  [0, [8, 10, 38]],
  [0.15, [24, 60, 130]],
  [0.35, [26, 130, 152]],
  [0.55, [46, 178, 138]],
  [0.75, [124, 208, 92]],
  [0.9, [212, 226, 60]],
  [1, [252, 244, 140]],
]

export function spectrumColor(value: number): [number, number, number] {
  const v = Math.max(0, Math.min(1, value))
  for (let i = 1; i < SPECTRUM_STOPS.length; i += 1) {
    const [t1, c1] = SPECTRUM_STOPS[i]!
    if (v <= t1) {
      const [t0, c0] = SPECTRUM_STOPS[i - 1]!
      const span = t1 - t0 || 1
      const k = (v - t0) / span
      return [
        Math.round(c0[0] + (c1[0] - c0[0]) * k),
        Math.round(c0[1] + (c1[1] - c0[1]) * k),
        Math.round(c0[2] + (c1[2] - c0[2]) * k),
      ]
    }
  }
  return [252, 244, 140]
}
// ---- dominant frequencies, notes and overtones -------------------------------

export interface DominantPartial {
  /** Interpolated frequency, Hz. */
  freq: number
  /** Nearest note with octave, e.g. `A3`. */
  note: string
  /** Fractional MIDI number (69 = A4 = 440 Hz). */
  midi: number
  /** Distance to the nearest note, -50…50 cents. */
  cents: number
  /** Level relative to the loudest partial, dB (≤ 0). */
  levelDb: number
  /** True when the peak is an overtone of a lower partial. */
  overtone: boolean
  /** Frequency of the fundamental this peak belongs to (overtones only). */
  fundamental: number | null
}

export interface SelectionAnalysis {
  /** Peaks inside the selected band, loudest first. */
  partials: DominantPartial[]
  /** Pitch classes of the fundamentals (overtones excluded unless asked), strongest first. */
  pitchClasses: number[]
  /** Pitch class of the lowest loud partial — the bass of the chord. */
  bassPitchClass: number | null
  /** Level of the selection, dBFS. */
  rmsDb: number
  durationMs: number
  frameSize: number
  /** Frequency resolution of the analysis, Hz. */
  binHz: number
}

export interface AnalyzeOptions {
  /** Peaks weaker than the loudest by more than this are dropped (dB). */
  floorDb?: number
  /** How far an overtone may sit from the exact integer multiple, cents. */
  overtoneCents?: number
  /** Highest harmonic number that still counts as an overtone. */
  maxHarmonic?: number
  /** Upper bound of listed peaks. */
  maxPartials?: number
  /** Count overtones as notes too (default false). */
  includeOvertones?: boolean
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/**
 * Finds the dominant frequencies inside a time × frequency selection and turns
 * them into notes: median spectrum over the selection, parabolic peak
 * interpolation, then an overtone test against the lower fundamentals.
 */
export function analyzeSelection(
  channels: Float32Array[],
  sampleRate: number,
  region: RxSelection,
  options: AnalyzeOptions = {},
): SelectionAnalysis {
  if (!channels.length || !sampleRate) throw new Error('Нет аудиоданных для анализа')
  const floorDb = Math.max(6, Math.min(80, options.floorDb ?? 35))
  const maxPartials = Math.max(1, Math.min(64, options.maxPartials ?? 20))
  const maxHarmonic = Math.max(2, Math.min(16, options.maxHarmonic ?? 10))
  const overtoneCents = Math.max(2, Math.min(40, options.overtoneCents ?? 12))

  const total = channels[0]!.length
  const from = Math.max(0, Math.min(total, Math.round(region.startSample)))
  const to = Math.max(from, Math.min(total, Math.round(region.endSample)))
  const width = to - from
  if (width < 128) throw new Error('Выделение слишком короткое для анализа')

  const mono = new Float32Array(width)
  for (const channel of channels) {
    for (let i = 0; i < width; i += 1) mono[i] = mono[i]! + channel[from + i]! / channels.length
  }
  const rmsDb = gainToDb(rmsOf([mono]))

  const nyquist = sampleRate / 2
  const lowHz = Math.max(1, Math.min(nyquist, region.lowHz))
  const highHz = Math.max(lowHz, Math.min(nyquist, region.highHz))

  // The FFT window must fit inside the selection: zero-padding a short zone up to
  // 16384 points smears the spectrum and invents notes around every peak.
  const frameSize = [16384, 8192, 4096, 2048, 1024].find((size) => size <= width) ?? 1024
  const binHz = sampleRate / frameSize
  const bins = frameSize / 2 + 1
  const window = hann(frameSize)
  const re = new Float32Array(frameSize)
  const im = new Float32Array(frameSize)

  const lowBin = Math.max(1, Math.min(bins - 2, Math.floor(lowHz / binHz)))
  const highBin = Math.max(lowBin, Math.min(bins - 2, Math.ceil(highHz / binHz)))
  const bFrom = Math.max(0, lowBin - 1)
  const bTo = Math.min(bins - 1, highBin + 1)
  const bandBins = bTo - bFrom + 1

  // Median magnitude per bin over up to 48 frames spread across the selection.
  const step = Math.max(Math.floor(frameSize / 4), Math.ceil(width / 48))
  const rows: Float32Array[] = []
  for (let offset = 0; offset < width; offset += step) {
    for (let j = 0; j < frameSize; j += 1) {
      const index = offset + j
      re[j] = index < width ? mono[index]! * window[j]! : 0
      im[j] = 0
    }
    fft(re, im)
    const row = new Float32Array(bandBins)
    for (let i = 0; i < bandBins; i += 1) {
      const k = bFrom + i
      row[i] = Math.hypot(re[k]!, im[k]!)
    }
    rows.push(row)
    if (rows.length >= 48) break
  }

  const band = new Float32Array(bandBins)
  const column: number[] = []
  for (let i = 0; i < bandBins; i += 1) {
    column.length = 0
    for (const row of rows) column.push(row[i]!)
    band[i] = rows.length === 1 ? column[0]! : median(column)
  }

  const raw: Array<{ freq: number; mag: number }> = []
  let loudest = 0
  for (let i = 1; i < bandBins - 1; i += 1) {
    const k = bFrom + i
    if (k < lowBin || k > highBin) continue
    const left = band[i - 1]!
    const cur = band[i]!
    const right = band[i + 1]!
    if (cur <= left || cur < right) continue
    if (cur > loudest) loudest = cur
    const ll = Math.log(left + 1e-12)
    const lc = Math.log(cur + 1e-12)
    const lr = Math.log(right + 1e-12)
    const denom = ll - 2 * lc + lr
    const delta = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (ll - lr)) / denom)) : 0
    const freq = (k + delta) * binHz
    if (freq < lowHz - binHz || freq > highHz + binHz) continue
    raw.push({ freq, mag: cur })
  }
  if (!raw.length || loudest <= 0) throw new Error('В выделенной полосе нет выраженных пиков')

  const minMag = loudest * dbToGain(-floorDb)
  const peaks = raw.filter((peak) => peak.mag >= minMag).sort((a, b) => a.freq - b.freq)

  const partials: DominantPartial[] = []
  const fundamentals: Array<{ freq: number; mag: number }> = []
  const loudestMag = Math.max(...peaks.map((peak) => peak.mag))
  for (const peak of peaks) {
    let parent: { freq: number; mag: number } | null = null
    for (const f0 of fundamentals) {
      if (f0.freq * 1.8 > peak.freq) continue
      const ratio = peak.freq / f0.freq
      const harmonic = Math.round(ratio)
      if (harmonic < 2 || harmonic > maxHarmonic) continue
      const cents = 1200 * Math.log2(ratio / harmonic)
      if (Math.abs(cents) <= overtoneCents) {
        parent = f0
        break
      }
    }
    if (!parent) fundamentals.push(peak)
    const midi = freqToMidi(peak.freq)
    const nearest = Math.round(midi)
    partials.push({
      freq: peak.freq,
      note: noteNameFromFreq(peak.freq),
      midi,
      cents: (midi - nearest) * 100,
      levelDb: gainToDb(peak.mag / loudestMag),
      overtone: !!parent,
      fundamental: parent ? parent.freq : null,
    })
  }

  partials.sort((a, b) => b.levelDb - a.levelDb)
  const listed = partials.slice(0, maxPartials)

  const counted = options.includeOvertones ? listed : listed.filter((p) => !p.overtone)
  const weightByPc = new Map<number, number>()
  for (const partial of counted) {
    const pc = ((Math.round(partial.midi) % 12) + 12) % 12
    weightByPc.set(pc, (weightByPc.get(pc) ?? 0) + dbToGain(partial.levelDb))
  }
  const pitchClasses = [...weightByPc.entries()].sort((a, b) => b[1] - a[1]).map(([pc]) => pc)

  // Bass: the lowest partial that is still within 20 dB of the loudest one.
  let bassPitchClass: number | null = null
  const loud = counted.filter((p) => p.levelDb >= -20).sort((a, b) => a.freq - b.freq)
  const bass = loud[0] ?? counted.slice().sort((a, b) => a.freq - b.freq)[0]
  if (bass) bassPitchClass = ((Math.round(bass.midi) % 12) + 12) % 12

  return {
    partials: listed,
    pitchClasses,
    bassPitchClass,
    rmsDb,
    durationMs: (width / sampleRate) * 1000,
    frameSize,
    binHz,
  }
}
