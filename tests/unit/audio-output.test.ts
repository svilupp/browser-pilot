import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { bufferToBase64, calculateRMS } from '../../src/audio/encoding.ts';
import { AudioOutput } from '../../src/audio/output.ts';
import type { CDPClient } from '../../src/cdp/client.ts';

type CDPCall = { method: string; params?: Record<string, unknown> };

function createMockCDPClient() {
  const eventHandlers = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  return {
    sent: [] as CDPCall[],

    async send(method: string, params?: Record<string, unknown>) {
      this.sent.push({ method, params });
      return {};
    },

    on(event: string, handler: (params: Record<string, unknown>) => void) {
      if (!eventHandlers.has(event)) {
        eventHandlers.set(event, new Set());
      }
      eventHandlers.get(event)!.add(handler);
    },

    off(event: string, handler: (params: Record<string, unknown>) => void) {
      eventHandlers.get(event)?.delete(handler);
    },

    emit(event: string, params: Record<string, unknown>) {
      for (const h of eventHandlers.get(event) ?? []) h(params);
    },

    findCall(method: string): CDPCall | undefined {
      return this.sent.find((c) => c.method === method);
    },

    findAllCalls(method: string): CDPCall[] {
      return this.sent.filter((c) => c.method === method);
    },
  };
}

function createFakeAudioPayload(
  samples: number,
  amplitude: number,
  sampleRate = 48000,
  rightAmplitude = amplitude
): string {
  const left = new Float32Array(samples);
  const right = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    left[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    right[i] = rightAmplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  const leftB64 = bufferToBase64(new Uint8Array(left.buffer));
  const rightB64 = bufferToBase64(new Uint8Array(right.buffer));

  return JSON.stringify({
    left: leftB64,
    right: rightB64,
    sampleRate,
    samples,
  });
}

describe('AudioOutput', () => {
  test('initial state is not set up and not capturing', () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    expect(output.isSetup).toBe(false);
    expect(output.isCapturing).toBe(false);
  });

  test('setup registers binding, injects script, and evaluates in current page', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();

    expect(output.isSetup).toBe(true);

    // Binding
    const bindingCall = cdp
      .findAllCalls('Runtime.addBinding')
      .find((c) => c.params!['name'] === '__bpAudioOutputData');
    expect(bindingCall).toBeDefined();

    // Script injection
    const scriptCall = cdp
      .findAllCalls('Page.addScriptToEvaluateOnNewDocument')
      .find((c) => (c.params!['source'] as string).includes('__bpAudioOutput'));
    expect(scriptCall).toBeDefined();

    // Immediate evaluation
    const evalCalls = cdp.findAllCalls('Runtime.evaluate');
    const captureEval = evalCalls.find((c) =>
      (c.params!['expression'] as string).includes('__bpAudioOutput')
    );
    expect(captureEval).toBeDefined();
  });

  test('setup is idempotent', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    const count = cdp.sent.length;

    await output.setup();
    expect(cdp.sent.length).toBe(count);
  });

  test('start auto-sets up if not already set up', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    expect(output.isSetup).toBe(false);

    await output.start();

    expect(output.isSetup).toBe(true);
  });

  test('start calls __bpAudioOutput.start()', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    const evalCalls = cdp.findAllCalls('Runtime.evaluate');
    const startCall = evalCalls.find(
      (c) =>
        (c.params!['expression'] as string).includes('__bpAudioOutput') &&
        (c.params!['expression'] as string).includes('start()')
    );
    expect(startCall).toBeDefined();
  });

  test('stop returns empty result when no audio captured', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    const result = await output.stop();
    expect(result.chunkCount).toBe(0);
    expect(result.durationMs).toBe(0);
    expect(result.left.length).toBe(0);
    expect(result.right.length).toBe(0);
    expect(result.sampleRate).toBe(48000);
  });

  test('handles incoming audio data via binding', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    const payload = createFakeAudioPayload(4800, 0.5);
    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload,
    });

    const result = await output.stop();
    expect(result.chunkCount).toBe(1);
    expect(result.left.length).toBe(4800);
    expect(result.right.length).toBe(4800);
    expect(result.sampleRate).toBe(48000);
    expect(result.durationMs).toBe(100);
  });

  test('merges multiple chunks correctly', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    for (let i = 0; i < 3; i++) {
      cdp.emit('Runtime.bindingCalled', {
        name: '__bpAudioOutputData',
        payload: createFakeAudioPayload(4800, 0.5),
      });
    }

    const result = await output.stop();
    expect(result.chunkCount).toBe(3);
    expect(result.left.length).toBe(4800 * 3);
    expect(result.right.length).toBe(4800 * 3);
    expect(result.durationMs).toBe(300);
  });

  test('filters binding calls by name', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    // Send real data + unrelated binding
    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload: createFakeAudioPayload(4800, 0.5),
    });
    cdp.emit('Runtime.bindingCalled', {
      name: 'someOtherBinding',
      payload: createFakeAudioPayload(4800, 0.5),
    });

    const result = await output.stop();
    expect(result.chunkCount).toBe(1);
  });

  test('tracks firstChunkTime for non-silent audio', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    expect(output.firstChunkTime).toBeNull();

    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload: createFakeAudioPayload(4800, 0.5),
    });

    expect(output.firstChunkTime).not.toBeNull();
    expect(output.firstChunkTime).toBeGreaterThan(0);
  });

  test('onData callback fires for each chunk', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();

    const receivedChunks: number[] = [];
    output.onData((chunk) => {
      receivedChunks.push(chunk.samples);
    });

    await output.start();

    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload: createFakeAudioPayload(1000, 0.3),
    });

    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload: createFakeAudioPayload(2000, 0.4),
    });

    expect(receivedChunks).toEqual([1000, 2000]);
    await output.stop();
  });

  test('teardown stops handling audio data', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    const emitChunk = () =>
      cdp.emit('Runtime.bindingCalled', {
        name: '__bpAudioOutputData',
        payload: createFakeAudioPayload(4800, 0.5),
      });

    await output.teardown();
    expect(output.isSetup).toBe(false);
    emitChunk();
    expect(output.firstChunkTime).toBeNull();
  });

  test('ignores malformed payloads gracefully', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    cdp.emit('Runtime.bindingCalled', {
      name: '__bpAudioOutputData',
      payload: 'not valid json {{{',
    });

    const result = await output.stop();
    expect(result.chunkCount).toBe(0);
  });

  test('keeps the sample rate with the most sound when a page mixes rates', async () => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();
    await output.start();

    // A mostly silent 48kHz context with a short blip alongside a 16kHz voice agent.
    for (const [samples, amplitude, sampleRate] of [
      [800, 0.5, 48000],
      [1600, 0.5, 16000],
      [4800, 0, 48000],
    ] as const) {
      cdp.emit('Runtime.bindingCalled', {
        name: '__bpAudioOutputData',
        payload: createFakeAudioPayload(samples, amplitude, sampleRate),
      });
    }

    const result = await output.stop();
    expect(result).toMatchObject({ chunkCount: 1, sampleRate: 16000, durationMs: 100 });
    expect(result.left.length).toBe(1600);
    expect(result.right.length).toBe(1600);
    expect(calculateRMS(result.left)).toBeGreaterThan(0.3);
  });

  test.each([
    ['right-only', 0, 0.5],
    ['quiet', 0.005, 0.005],
  ])('prefers %s sound to silence at another rate', async (_case, left, right) => {
    const cdp = createMockCDPClient();
    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.start();
    for (const payload of [
      createFakeAudioPayload(4800, 0),
      createFakeAudioPayload(1600, left, 16000, right),
    ]) {
      cdp.emit('Runtime.bindingCalled', { name: '__bpAudioOutputData', payload });
    }

    expect(await output.stop()).toMatchObject({ sampleRate: 16000, durationMs: 100 });
  });

  test('diagnostics include AudioContext and tap counts', async () => {
    const cdp = createMockCDPClient();
    cdp.send = async (method: string, params?: Record<string, unknown>) => {
      cdp.sent.push({ method, params });
      if (
        method === 'Runtime.evaluate' &&
        params?.['expression']?.toString().includes('getStats()')
      ) {
        return {
          result: {
            value: {
              audioContexts: 2,
              contextTaps: 1,
              rtcConnections: 0,
              mediaElements: 0,
              tappedTracks: 0,
            },
          },
        };
      }
      return {};
    };

    const output = new AudioOutput(cdp as unknown as CDPClient);
    await output.setup();

    const diagMessages: string[] = [];
    output.onDiag((msg) => diagMessages.push(msg));
    await output.start();

    const startMsg = diagMessages.find((m) => m.includes('started'));
    expect(startMsg).toBeDefined();
    expect(startMsg).toContain('2 AudioContexts');
    expect(startMsg).toContain('1 taps');
  });

  describe('captureUntilSilence', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    async function capturing() {
      const cdp = createMockCDPClient();
      const output = new AudioOutput(cdp as unknown as CDPClient);
      await output.start();
      const emit = (amplitude: number) =>
        cdp.emit('Runtime.bindingCalled', {
          name: '__bpAudioOutputData',
          payload: createFakeAudioPayload(4800, amplitude),
        });
      return { cdp, output, emit };
    }

    async function advance(ms: number) {
      jest.advanceTimersByTime(ms);
      // Let stop() pass its CDP call and arm the final flush delay.
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }

    test('waits through a slow response, then stops after the silence timeout', async () => {
      const { output, emit } = await capturing();
      const capture = output.captureUntilSilence({ silenceTimeout: 1000, noAudioTimeout: 10_000 });

      emit(0);
      await advance(8000);
      expect(output.isCapturing).toBe(true);

      emit(0.5);
      await advance(200);
      emit(0);
      await advance(800);
      // A pause shorter than the timeout restarts the countdown.
      emit(0.5);
      await advance(200);
      emit(0);
      await advance(1000);
      expect(output.isCapturing).toBe(true);
      await advance(200);
      expect(output.isCapturing).toBe(false);

      await advance(250);
      expect((await capture).chunkCount).toBe(5);
    });

    test('rejects when the connection fails before the capture ends', async () => {
      const { cdp, output } = await capturing();
      const capture = output.captureUntilSilence({ noAudioTimeout: 1000 });
      const failed = capture.catch((error: Error) => error.message);
      cdp.send = async () => {
        throw new Error('connection lost');
      };
      await advance(1200);
      expect(await failed).toBe('connection lost');
      expect(output.isCapturing).toBe(false);
    });

    test.each([
      ['no chunk arrives', [], { noAudioTimeout: 1000 }],
      ['only silence arrives', [0], { noAudioTimeout: 1000 }],
      ['sound never stops', [0.5], { maxDuration: 1000 }],
    ])('stops at the limit when %s', async (_case, amplitudes, options) => {
      const { output, emit } = await capturing();
      const capture = output.captureUntilSilence(options);

      amplitudes.forEach(emit);
      await advance(1000);
      expect(output.isCapturing).toBe(true);
      await advance(200);
      expect(output.isCapturing).toBe(false);

      await advance(250);
      expect((await capture).chunkCount).toBe(amplitudes.length);
    });
  });
});
