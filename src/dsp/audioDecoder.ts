import { SECURITY_LIMITS } from '../security/fileValidator';
import type { HeaderMetadata } from './types';

export interface SelectedAudioSegments {
  /** Left channel (stereo) or mono/downmix PCM packed segment-by-segment. */
  leftSamples: Float32Array;
  /** Right channel for stereo tracks (null for mono/multichannel), packed identically. */
  rightSamples: Float32Array | null;
  /** Exact sample length of each individual segment so STFT never crosses a splice boundary. */
  segmentLengthSamples: number;
  analyzedSegments: number;
  analyzedDurationSec: number;
  segmentStartsSec: number[];
}

export const OFFLINE_AUDIO_MIN_SAMPLE_RATE = 8_000;
export const OFFLINE_AUDIO_MAX_SAMPLE_RATE = 96_000;
export const DEFAULT_FALLBACK_SAMPLE_RATE = 44_100;

export interface DecodedTrackPayload extends SelectedAudioSegments {
  requestedSampleRate: number;
  decodedSampleRate: number;
  wasSampleRateClamped: boolean;
  browserResampled: boolean;
  updatedMetadata: HeaderMetadata;
}

/**
 * Resolve the optimal OfflineAudioContext sample rate strictly within the W3C
 * Web Audio guaranteed range [8 kHz, 96 kHz] while preventing fractional
 * browser-side resampling from smearing forensic spectral artifacts:
 *
 * - Valid rates in [8 kHz, 96 kHz] (e.g. 22.05, 32, 44.1, 48, 88.2, 96 kHz) are
 *   kept 1:1 so decodeAudioData performs zero resampling.
 * - Ultra-high rates > 96 kHz are reduced by exact power-of-two integer decimation
 *   (176.4/352.8 kHz -> 88.2 kHz, 192/384 kHz -> 96 kHz) rather than blindly
 *   clamping 176.4 kHz to 96 kHz (which would force fractional 147:80 SRC).
 * - Sub-8 kHz positive rates scale up by exact power-of-two doubling into range.
 * - Missing, zero, negative, or non-finite values fall back safely to 44.1 kHz.
 */
export function resolveDecodeSampleRate(nativeSampleRate: number): number {
  if (!Number.isFinite(nativeSampleRate) || nativeSampleRate <= 0) {
    return DEFAULT_FALLBACK_SAMPLE_RATE;
  }

  const rounded = Math.round(nativeSampleRate);
  if (
    rounded >= OFFLINE_AUDIO_MIN_SAMPLE_RATE &&
    rounded <= OFFLINE_AUDIO_MAX_SAMPLE_RATE
  ) {
    return rounded;
  }

  if (rounded > OFFLINE_AUDIO_MAX_SAMPLE_RATE) {
    // Prefer exact power-of-two integer decimation (preserves clock family & harmonic bin grid)
    let reduced = rounded;
    while (reduced > OFFLINE_AUDIO_MAX_SAMPLE_RATE && reduced % 2 === 0) {
      reduced /= 2;
    }
    if (
      reduced >= OFFLINE_AUDIO_MIN_SAMPLE_RATE &&
      reduced <= OFFLINE_AUDIO_MAX_SAMPLE_RATE
    ) {
      return reduced;
    }
    if (rounded % 44_100 === 0) return 88_200;
    if (rounded % 48_000 === 0) return 96_000;
    return OFFLINE_AUDIO_MAX_SAMPLE_RATE;
  }

  // Sub-8 kHz positive rate: prefer exact power-of-two integer upsampling to spec floor
  let upscaled = rounded;
  while (upscaled < OFFLINE_AUDIO_MIN_SAMPLE_RATE) {
    upscaled *= 2;
  }
  return Math.min(OFFLINE_AUDIO_MAX_SAMPLE_RATE, Math.max(OFFLINE_AUDIO_MIN_SAMPLE_RATE, upscaled));
}

/**
 * Build an ordered, deduplicated list of W3C-safe OfflineAudioContext sample rates.
 * Starts with the exact/integer-clamped target rate and steps through clock-family-aligned
 * integer divisors/multiples if a constrained browser rejects high or low rates.
 */
export function buildOfflineSampleRateCandidates(nativeSampleRate: number): number[] {
  const primary = resolveDecodeSampleRate(nativeSampleRate);
  const candidates: number[] = [];
  const pushUnique = (rate: number) => {
    const r = Math.round(rate);
    if (
      r >= OFFLINE_AUDIO_MIN_SAMPLE_RATE &&
      r <= OFFLINE_AUDIO_MAX_SAMPLE_RATE &&
      !candidates.includes(r)
    ) {
      candidates.push(r);
    }
  };

  pushUnique(primary);

  const is44kFamily = primary % 11_025 === 0;
  const is48kFamily = primary % 8_000 === 0 || primary % 12_000 === 0;

  if (primary > 48_000) {
    // Integer-half fallback for platforms capping OfflineAudioContext at 48 kHz
    if (primary % 2 === 0 && primary / 2 >= OFFLINE_AUDIO_MIN_SAMPLE_RATE) {
      pushUnique(primary / 2);
    }
    if (is44kFamily) {
      pushUnique(44_100);
      pushUnique(48_000);
    } else {
      pushUnique(48_000);
      pushUnique(44_100);
    }
  } else if (primary < 44_100) {
    // Integer-multiple fallbacks for platforms rejecting low OfflineAudioContext rates
    let doubled = primary * 2;
    while (doubled <= 48_000) {
      pushUnique(doubled);
      doubled *= 2;
    }
    if (is44kFamily) {
      pushUnique(44_100);
      pushUnique(48_000);
    } else if (is48kFamily) {
      pushUnique(48_000);
      pushUnique(44_100);
    } else {
      pushUnique(44_100);
      pushUnique(48_000);
    }
  } else if (primary === 44_100) {
    pushUnique(48_000);
  } else if (primary === 48_000) {
    pushUnique(44_100);
  } else {
    pushUnique(44_100);
    pushUnique(48_000);
  }

  return candidates;
}

/**
 * Adaptive Transient-Guided Frame Extraction (pure, deterministic).
 *
 * - Preserves separate Left and Right channels for stereo tracks so downstream STFT
 *   can use max(power_L, power_R) without wide-stereo phase cancellation and compute
 *   exact Mid/Side ratios.
 * - For tracks <= 35 s: analyzes the entire track as 1 contiguous segment.
 * - For tracks > 35 s: excludes outer 5% fades, divides into 1-second blocks,
 *   filters out silent or severely hard-clipped bursts (|s| >= 0.999, > 25%),
 *   scores blocks by stereo-aware second-order HF transient energy, and selects
 *   up to 8 highest-scoring non-overlapping 4-second windows (32 s).
 */
export function selectAdaptiveTransientSegments(
  left: Float32Array,
  right: Float32Array | null,
  sampleRate: number,
): SelectedAudioSegments {
  const totalSamples = left.length;
  const totalSec = totalSamples / sampleRate;

  if (totalSec <= 35.0) {
    return {
      leftSamples: left,
      rightSamples: right,
      segmentLengthSamples: totalSamples,
      analyzedSegments: 1,
      analyzedDurationSec: totalSec,
      segmentStartsSec: [0],
    };
  }

  const segDurationSec = 4;
  const segSamples = Math.floor(segDurationSec * sampleRate);
  const oneSecSamples = Math.max(256, Math.floor(sampleRate));

  // Exclude outer 5% fades on tracks > 30 s
  const trimStart = Math.floor(totalSamples * 0.05);
  const trimEnd = Math.min(
    totalSamples,
    Math.max(trimStart + segSamples, Math.floor(totalSamples * 0.95)),
  );

  interface CandidateBlock {
    startSample: number;
    score: number;
  }

  const candidates: CandidateBlock[] = [];
  const hasStereo = right !== null && right.length >= totalSamples;

  for (
    let start = trimStart;
    start + oneSecSamples <= trimEnd;
    start += oneSecSamples
  ) {
    let sumSq = 0;
    let hfDiffSq = 0;
    let clippedCount = 0;
    const end = start + oneSecSamples;

    for (let i = start; i < end; i++) {
      const sL = left[i];
      if (hasStereo && right) {
        const sR = right[i];
        sumSq += 0.5 * (sL * sL + sR * sR);
        if (Math.abs(sL) >= 0.999 || Math.abs(sR) >= 0.999) clippedCount++;
        if (i >= start + 2) {
          const hpL = sL - 2 * left[i - 1] + left[i - 2];
          const hpR = sR - 2 * right[i - 1] + right[i - 2];
          hfDiffSq += 0.5 * (hpL * hpL + hpR * hpR);
        }
      } else {
        sumSq += sL * sL;
        if (Math.abs(sL) >= 0.999) clippedCount++;
        if (i >= start + 2) {
          const hp = sL - 2 * left[i - 1] + left[i - 2];
          hfDiffSq += hp * hp;
        }
      }
    }

    const rms = Math.sqrt(sumSq / oneSecSamples);
    const rmsDb = rms > 1e-7 ? 20 * Math.log10(rms) : -140;
    const clipRatio = clippedCount / oneSecSamples;

    // Only reject silent passages or severely hard-clipped bursts (never clean loud masters)
    if (rmsDb < -55 || clipRatio > 0.25) {
      continue;
    }

    const hfRms = Math.sqrt(hfDiffSq / Math.max(1, oneSecSamples - 2));
    const hfDb = hfRms > 1e-8 ? 20 * Math.log10(hfRms) : -160;
    const score = hfDb * 0.78 + rmsDb * 0.22;
    candidates.push({ startSample: start, score });
  }

  const targetCount = 8;
  const chosenStarts: number[] = [];

  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    if (chosenStarts.length >= targetCount) break;
    const segStart = Math.max(
      trimStart,
      Math.min(trimEnd - segSamples, cand.startSample - Math.floor(sampleRate * 1.5)),
    );
    const overlaps = chosenStarts.some(
      (existing) => Math.abs(existing - segStart) < segSamples,
    );
    if (!overlaps) {
      chosenStarts.push(segStart);
    }
  }

  // Fallback for very quiet tracks: evenly distributed 4-second windows
  if (chosenStarts.length === 0) {
    const maxFits = Math.max(1, Math.floor((trimEnd - trimStart) / segSamples));
    const count = Math.min(targetCount, maxFits);
    const span = Math.max(0, trimEnd - trimStart - segSamples);
    for (let i = 0; i < count; i++) {
      const frac = count === 1 ? 0.5 : i / (count - 1);
      chosenStarts.push(Math.floor(trimStart + span * frac));
    }
  }

  chosenStarts.sort((a, b) => a - b);

  const packedLength = chosenStarts.length * segSamples;
  const leftOut = new Float32Array(packedLength);
  const rightOut = hasStereo && right ? new Float32Array(packedLength) : null;

  for (let i = 0; i < chosenStarts.length; i++) {
    const srcStart = chosenStarts[i];
    const dstStart = i * segSamples;
    leftOut.set(left.subarray(srcStart, srcStart + segSamples), dstStart);
    if (hasStereo && right && rightOut) {
      rightOut.set(right.subarray(srcStart, srcStart + segSamples), dstStart);
    }
  }

  return {
    leftSamples: leftOut,
    rightSamples: rightOut,
    segmentLengthSamples: segSamples,
    analyzedSegments: chosenStarts.length,
    analyzedDurationSec: packedLength / sampleRate,
    segmentStartsSec: chosenStarts.map((s) => Number((s / sampleRate).toFixed(2))),
  };
}

class DecodeTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${Math.round(ms / 1000)} seconds.`);
    this.name = 'DecodeTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new DecodeTimeoutError(label, ms));
    }, ms);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Supports both modern Promise-returning and legacy Safari/WebKit callback-based decodeAudioData.
 */
function decodeBufferWithContext(
  ctx: Pick<BaseAudioContext, 'decodeAudioData'>,
  buffer: ArrayBuffer,
): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const onSuccess = (decoded: AudioBuffer) => {
      if (!settled) {
        settled = true;
        resolve(decoded);
      }
    };
    const onError = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(
          err instanceof Error
            ? err
            : new Error(String(err ?? 'Browser audio decoder rejected this file.')),
        );
      }
    };

    try {
      const maybePromise = ctx.decodeAudioData(buffer, onSuccess, onError);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onSuccess, onError);
      }
    } catch (err) {
      onError(err);
    }
  });
}

interface GlobalAudioConstructors {
  OfflineAudioContext?: typeof OfflineAudioContext;
  webkitOfflineAudioContext?: typeof OfflineAudioContext;
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

function getOfflineAudioContextCtor(): typeof OfflineAudioContext | null {
  const g = globalThis as unknown as GlobalAudioConstructors;
  return g.OfflineAudioContext ?? g.webkitOfflineAudioContext ?? null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  const g = globalThis as unknown as GlobalAudioConstructors;
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/**
 * Instantiate OfflineAudioContext using the highest-fidelity supported candidate rate
 * before touching rawBuffer, preventing unnecessary ArrayBuffer detachment or OS resampling.
 */
function createOfflineContextForCandidates(
  candidates: number[],
): { context: OfflineAudioContext; sampleRate: number } | null {
  const OfflineCtx = getOfflineAudioContextCtor();
  if (!OfflineCtx) return null;

  for (const rate of candidates) {
    try {
      const context = new OfflineCtx(1, 1, rate);
      return { context, sampleRate: rate };
    } catch {
      // Try next integer-aligned fallback rate supported by this browser
    }
  }
  return null;
}

/**
 * Instantiate AudioContext fallback while explicitly requesting the clamped target sample rate
 * so the browser does not silently resample to OS default hardware rate (commonly 48 kHz).
 */
function createFallbackAudioContext(
  candidates: number[],
): { context: AudioContext; sampleRate: number } {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) {
    throw new Error('Web Audio API is unavailable in this browser.');
  }

  for (const rate of candidates) {
    try {
      const context = new AudioCtx({ sampleRate: rate });
      return { context, sampleRate: context.sampleRate || rate };
    } catch {
      // Try next candidate rate
    }
  }

  // Last-resort bare AudioContext (legacy browsers rejecting AudioContextOptions)
  const context = new AudioCtx();
  return { context, sampleRate: context.sampleRate || DEFAULT_FALLBACK_SAMPLE_RATE };
}

/**
 * Decode validated audio file with resampling awareness, zero buffer-duplication RAM spikes,
 * preserved stereo channels, and immediate AudioBuffer release.
 */
export async function decodeAudioAndSelectSegments(
  file: File,
  metadata: HeaderMetadata,
  timeoutMs: number = SECURITY_LIMITS.PER_FILE_TIMEOUT_MS,
): Promise<DecodedTrackPayload> {
  const rawBuffer = await withTimeout(
    file.arrayBuffer(),
    timeoutMs,
    'Reading file buffer',
  );

  const hasValidHeaderSr =
    Number.isFinite(metadata.sampleRate) && metadata.sampleRate > 0;
  const nativeHeaderSr = hasValidHeaderSr ? Math.round(metadata.sampleRate) : 0;
  const candidates = buildOfflineSampleRateCandidates(nativeHeaderSr);

  let audioBuffer: AudioBuffer | null = null;
  let requestedSampleRate = candidates[0] ?? DEFAULT_FALLBACK_SAMPLE_RATE;

  const offlineAttempt = createOfflineContextForCandidates(candidates);
  if (offlineAttempt) {
    requestedSampleRate = offlineAttempt.sampleRate;
    try {
      // Transfer rawBuffer directly without cloning to avoid doubling peak RAM
      audioBuffer = await withTimeout(
        decodeBufferWithContext(offlineAttempt.context, rawBuffer),
        timeoutMs,
        'Audio decoding',
      );
    } catch (err) {
      if (err instanceof DecodeTimeoutError) {
        throw err;
      }
      // Fall through to AudioContext fallback only on non-timeout decode failure
    }
  }

  if (!audioBuffer) {
    // Only re-read from File if OfflineAudioContext actually detached rawBuffer
    const fallbackBuffer =
      rawBuffer.byteLength > 0
        ? rawBuffer
        : await withTimeout(
            file.arrayBuffer(),
            timeoutMs,
            'Reading file buffer',
          );

    const { context: ctx, sampleRate: fallbackSr } =
      createFallbackAudioContext(candidates);
    requestedSampleRate = fallbackSr;
    try {
      audioBuffer = await withTimeout(
        decodeBufferWithContext(ctx, fallbackBuffer),
        timeoutMs,
        'Audio decoding',
      );
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  if (
    !audioBuffer ||
    audioBuffer.length <= 0 ||
    audioBuffer.numberOfChannels <= 0 ||
    !Number.isFinite(audioBuffer.sampleRate) ||
    audioBuffer.sampleRate <= 0
  ) {
    throw new Error('Browser audio decoder returned an empty PCM buffer.');
  }

  const decodedSampleRate = audioBuffer.sampleRate;
  const decodedChannels = audioBuffer.numberOfChannels;
  const decodedLength = audioBuffer.length;
  const decodedDuration = audioBuffer.duration;

  if (decodedDuration < SECURITY_LIMITS.MIN_DURATION_SEC) {
    audioBuffer = null;
    throw new Error(
      `Decoded audio duration (${decodedDuration.toFixed(2)} s) is shorter than the 0.5 s minimum.`,
    );
  }

  // Preserve Left & Right separately for stereo; downmix multichannel (>2 ch) to mono
  let left: Float32Array;
  let right: Float32Array | null = null;

  if (decodedChannels === 1) {
    left = new Float32Array(audioBuffer.getChannelData(0));
  } else if (decodedChannels === 2) {
    left = new Float32Array(audioBuffer.getChannelData(0));
    right = new Float32Array(audioBuffer.getChannelData(1));
  } else {
    left = new Float32Array(decodedLength);
    const inv = 1 / decodedChannels;
    for (let ch = 0; ch < decodedChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < decodedLength; i++) {
        left[i] += data[i] * inv;
      }
    }
  }

  // Release AudioBuffer reference immediately to keep memory lean
  audioBuffer = null;

  const selected = selectAdaptiveTransientSegments(left, right, decodedSampleRate);

  const exactDuration =
    metadata.duration > 0 && metadata.totalSamples !== null
      ? metadata.duration
      : decodedDuration;
  const updatedMetadata: HeaderMetadata = {
    ...metadata,
    sampleRate: hasValidHeaderSr ? nativeHeaderSr : decodedSampleRate,
    channels: metadata.channels || decodedChannels,
    duration: exactDuration,
    bitrate:
      exactDuration > 0
        ? Math.floor((file.size * 8) / exactDuration)
        : metadata.bitrate,
  };

  const wasSampleRateClamped =
    hasValidHeaderSr && Math.abs(requestedSampleRate - nativeHeaderSr) > 10;
  const browserResampled =
    hasValidHeaderSr && Math.abs(decodedSampleRate - nativeHeaderSr) > 10;

  return {
    ...selected,
    requestedSampleRate,
    decodedSampleRate,
    wasSampleRateClamped,
    browserResampled,
    updatedMetadata,
  };
}
