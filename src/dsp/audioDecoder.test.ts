import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FALLBACK_SAMPLE_RATE,
  OFFLINE_AUDIO_MAX_SAMPLE_RATE,
  OFFLINE_AUDIO_MIN_SAMPLE_RATE,
  buildOfflineSampleRateCandidates,
  decodeAudioAndSelectSegments,
  resolveDecodeSampleRate,
} from './audioDecoder';
import type { HeaderMetadata } from './types';

function makeHeaderMeta(sampleRate: number, channels = 2): HeaderMetadata {
  return {
    container: 'FLAC',
    codecHint: 'FLAC Lossless',
    isLossyContainer: false,
    sampleRate,
    bitDepth: 24,
    channels,
    totalSamples: sampleRate > 0 ? Math.floor(sampleRate * 2) : null,
    duration: 2,
    bitrate: 1_800_000,
    md5Hash: null,
  };
}

function makeFakeAudioBuffer(sampleRate: number, channels = 2, durationSec = 1.5): AudioBuffer {
  const length = Math.floor(sampleRate * durationSec);
  const channelData = Array.from({ length: channels }, (_, ch) => {
    const arr = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      arr[i] = Math.sin((2 * Math.PI * (440 + ch * 110) * i) / sampleRate) * 0.25;
    }
    return arr;
  });

  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels,
    getChannelData: (ch: number) => channelData[ch],
    copyFromChannel: () => {},
    copyToChannel: () => {},
  } as unknown as AudioBuffer;
}

function makeFakeFile(byteLength = 4096): { file: File; getReadCount: () => number } {
  let reads = 0;
  const file = {
    size: byteLength,
    name: 'test.flac',
    arrayBuffer: async () => {
      reads++;
      return new ArrayBuffer(byteLength);
    },
  } as unknown as File;
  return { file, getReadCount: () => reads };
}

function withMockedAudioGlobals(
  mocks: {
    OfflineAudioContext?: unknown;
    webkitOfflineAudioContext?: unknown;
    AudioContext?: unknown;
    webkitAudioContext?: unknown;
  },
  fn: () => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'OfflineAudioContext',
    'webkitOfflineAudioContext',
    'AudioContext',
    'webkitAudioContext',
  ] as const;
  const saved = new Map<string, { existed: boolean; value: unknown }>();
  for (const k of keys) {
    saved.set(k, { existed: k in g, value: g[k] });
    if (k in mocks) {
      g[k] = mocks[k];
    } else {
      delete g[k];
    }
  }
  return fn().finally(() => {
    for (const k of keys) {
      const entry = saved.get(k);
      if (entry?.existed) {
        g[k] = entry.value;
      } else {
        delete g[k];
      }
    }
  });
}

test('resolveDecodeSampleRate preserves in-range rates 1:1 with zero resampling', () => {
  for (const sr of [8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000]) {
    assert.equal(resolveDecodeSampleRate(sr), sr);
  }
});

test('resolveDecodeSampleRate uses exact power-of-two integer decimation for Hi-Res > 96 kHz', () => {
  // 44.1 kHz family must decimate to 88.2 kHz (NOT 96 kHz fractional 147:80 SRC!)
  assert.equal(resolveDecodeSampleRate(176_400), 88_200);
  assert.equal(resolveDecodeSampleRate(352_800), 88_200);
  // 48 kHz family decimates to 96 kHz
  assert.equal(resolveDecodeSampleRate(192_000), 96_000);
  assert.equal(resolveDecodeSampleRate(384_000), 96_000);
  // Other even Hi-Res rates decimate cleanly by 2^k
  assert.equal(resolveDecodeSampleRate(128_000), 64_000);
  assert.equal(resolveDecodeSampleRate(144_000), 72_000);
  // Non-divisible odd rate safely clamps to 96 kHz ceiling
  assert.equal(resolveDecodeSampleRate(100_001), OFFLINE_AUDIO_MAX_SAMPLE_RATE);
});

test('resolveDecodeSampleRate handles sub-8 kHz, fractional, and invalid sample rates safely', () => {
  assert.equal(resolveDecodeSampleRate(4_000), 8_000);
  assert.equal(resolveDecodeSampleRate(6_000), 12_000);
  assert.equal(resolveDecodeSampleRate(44_100.4), 44_100);
  assert.equal(resolveDecodeSampleRate(47_999.7), 48_000);

  // Invalid/corrupt rates must default to 44.1 kHz (never clamp negative to 8 kHz or Infinity to 96 kHz)
  assert.equal(resolveDecodeSampleRate(0), DEFAULT_FALLBACK_SAMPLE_RATE);
  assert.equal(resolveDecodeSampleRate(-44_100), DEFAULT_FALLBACK_SAMPLE_RATE);
  assert.equal(resolveDecodeSampleRate(Number.NaN), DEFAULT_FALLBACK_SAMPLE_RATE);
  assert.equal(resolveDecodeSampleRate(Number.POSITIVE_INFINITY), DEFAULT_FALLBACK_SAMPLE_RATE);
});

test('buildOfflineSampleRateCandidates produces clock-family-aligned chains within [8 kHz, 96 kHz]', () => {
  assert.deepEqual(buildOfflineSampleRateCandidates(44_100), [44_100, 48_000]);
  assert.deepEqual(buildOfflineSampleRateCandidates(48_000), [48_000, 44_100]);
  assert.deepEqual(buildOfflineSampleRateCandidates(88_200), [88_200, 44_100, 48_000]);
  assert.deepEqual(buildOfflineSampleRateCandidates(96_000), [96_000, 48_000, 44_100]);
  assert.deepEqual(buildOfflineSampleRateCandidates(176_400), [88_200, 44_100, 48_000]);
  assert.deepEqual(buildOfflineSampleRateCandidates(192_000), [96_000, 48_000, 44_100]);
  assert.deepEqual(buildOfflineSampleRateCandidates(11_025), [11_025, 22_050, 44_100, 48_000]);
  assert.deepEqual(buildOfflineSampleRateCandidates(16_000), [16_000, 32_000, 48_000, 44_100]);

  for (const sr of [0, 4000, 8000, 22050, 44100, 48000, 88200, 96000, 176400, 192000, 384000]) {
    const chain = buildOfflineSampleRateCandidates(sr);
    assert.ok(chain.length >= 2);
    for (const rate of chain) {
      assert.ok(rate >= OFFLINE_AUDIO_MIN_SAMPLE_RATE && rate <= OFFLINE_AUDIO_MAX_SAMPLE_RATE);
    }
  }
});

test('decodeAudioAndSelectSegments uses OfflineAudioContext at exact 44.1 kHz with zero resampling', async () => {
  const constructedRates: number[] = [];
  class MockOfflineAudioContext {
    readonly sampleRate: number;
    constructor(_ch: number, _len: number, sr: number) {
      constructedRates.push(sr);
      this.sampleRate = sr;
    }
    decodeAudioData(_buf: ArrayBuffer): Promise<AudioBuffer> {
      return Promise.resolve(makeFakeAudioBuffer(this.sampleRate, 2, 1.5));
    }
  }

  const { file, getReadCount } = makeFakeFile();
  await withMockedAudioGlobals({ OfflineAudioContext: MockOfflineAudioContext }, async () => {
    const res = await decodeAudioAndSelectSegments(file, makeHeaderMeta(44_100));
    assert.deepEqual(constructedRates, [44_100]);
    assert.equal(res.requestedSampleRate, 44_100);
    assert.equal(res.decodedSampleRate, 44_100);
    assert.equal(res.wasSampleRateClamped, false);
    assert.equal(res.browserResampled, false);
    assert.equal(res.updatedMetadata.sampleRate, 44_100);
    assert.equal(getReadCount(), 1);
  });
});

test('decodeAudioAndSelectSegments clamps 176.4 kHz to 88.2 kHz and steps down to 44.1 kHz if browser caps at 48 kHz', async () => {
  const constructedRates: number[] = [];
  let audioCtxCalls = 0;

  class CappedOfflineAudioContext {
    readonly sampleRate: number;
    constructor(_ch: number, _len: number, sr: number) {
      constructedRates.push(sr);
      if (sr > 48_000) {
        throw new RangeError('Sample rate exceeds 48 kHz browser cap');
      }
      this.sampleRate = sr;
    }
    decodeAudioData(_buf: ArrayBuffer): Promise<AudioBuffer> {
      return Promise.resolve(makeFakeAudioBuffer(this.sampleRate, 2, 1.5));
    }
  }

  class UnusedAudioContext {
    constructor() {
      audioCtxCalls++;
    }
  }

  const { file, getReadCount } = makeFakeFile();
  await withMockedAudioGlobals(
    {
      OfflineAudioContext: CappedOfflineAudioContext,
      AudioContext: UnusedAudioContext,
    },
    async () => {
      const res = await decodeAudioAndSelectSegments(file, makeHeaderMeta(176_400));
      assert.deepEqual(constructedRates, [88_200, 44_100]);
      assert.equal(audioCtxCalls, 0);
      assert.equal(getReadCount(), 1);
      assert.equal(res.requestedSampleRate, 44_100);
      assert.equal(res.decodedSampleRate, 44_100);
      assert.equal(res.wasSampleRateClamped, true);
      assert.equal(res.browserResampled, true);
      assert.equal(res.updatedMetadata.sampleRate, 176_400);
    },
  );
});

test('AudioContext fallback explicitly requests target sampleRate and avoids OS 48 kHz resampling', async () => {
  const audioCtxOptions: Array<AudioContextOptions | undefined> = [];
  let closed = false;

  class MockAudioContext {
    readonly sampleRate: number;
    constructor(opts?: AudioContextOptions) {
      audioCtxOptions.push(opts);
      this.sampleRate = opts?.sampleRate ?? 48_000;
    }
    decodeAudioData(
      _buf: ArrayBuffer,
      onSuccess?: (b: AudioBuffer) => void,
    ): Promise<AudioBuffer> | undefined {
      // Simulate legacy WebKit callback-only decodeAudioData returning undefined
      onSuccess?.(makeFakeAudioBuffer(this.sampleRate, 2, 1.5));
      return undefined;
    }
    close(): Promise<void> {
      closed = true;
      return Promise.resolve();
    }
  }

  const { file, getReadCount } = makeFakeFile();
  await withMockedAudioGlobals({ AudioContext: MockAudioContext }, async () => {
    const res = await decodeAudioAndSelectSegments(file, makeHeaderMeta(44_100));
    assert.deepEqual(audioCtxOptions, [{ sampleRate: 44_100 }]);
    assert.equal(closed, true);
    assert.equal(getReadCount(), 1);
    assert.equal(res.decodedSampleRate, 44_100);
    assert.equal(res.browserResampled, false);
  });
});

test('decodeAudioAndSelectSegments does not double-retry when OfflineAudioContext times out', async () => {
  let audioCtxCalls = 0;

  class HangingOfflineAudioContext {
    decodeAudioData(): Promise<AudioBuffer> {
      return new Promise<AudioBuffer>(() => {});
    }
  }

  class FallbackAudioContext {
    constructor() {
      audioCtxCalls++;
    }
  }

  const { file, getReadCount } = makeFakeFile();
  await withMockedAudioGlobals(
    {
      OfflineAudioContext: HangingOfflineAudioContext,
      AudioContext: FallbackAudioContext,
    },
    async () => {
      await assert.rejects(
        () => decodeAudioAndSelectSegments(file, makeHeaderMeta(44_100), 30),
        /timed out/i,
      );
      assert.equal(audioCtxCalls, 0);
      assert.equal(getReadCount(), 1);
    },
  );
});
