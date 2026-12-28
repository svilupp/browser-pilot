/**
 * Runs the injected audio scripts in headless Chrome. The harness launches with
 * --mute-audio and the page only sees the fake microphone, so nothing is
 * recorded or played aloud. Each route carries a distinct tone, which proves
 * that the captured samples (and their sample rate) are the ones the page used.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { bufferToBase64, calculateRMS, generateTone, pcmToWav } from '../../src/audio/encoding.ts';
import type { AudioChunk, CaptureResult } from '../../src/audio/types.ts';
import { TestContext } from './setup.ts';

const ctx = new TestContext();

/** Strongest frequency in 20 Hz steps, tolerant of dropped audio blocks. */
function dominantHz(samples: Float32Array, sampleRate: number): number {
  let best = { hz: 0, power: 0 };
  for (let hz = 200; hz <= 1200; hz += 20) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < samples.length; i++) {
      const angle = (2 * Math.PI * hz * i) / sampleRate;
      re += samples[i]! * Math.cos(angle);
      im += samples[i]! * Math.sin(angle);
    }
    const power = re * re + im * im;
    if (power > best.power) best = { hz, power };
  }
  return best.hz;
}

/** Capture while the page plays, until a flushed chunk contains sound. */
async function captureWhile(play: () => Promise<unknown>): Promise<CaptureResult> {
  const { audioOutput } = ctx.get().page;
  await audioOutput.start();
  const heard = new Promise<void>((resolve) => {
    audioOutput.onData((chunk: AudioChunk) => {
      if (calculateRMS(chunk.left) > 0.05) resolve();
    });
  });
  await play();
  await heard;
  return audioOutput.stop();
}

function toneFile(hz: number): ArrayBuffer {
  return pcmToWav({ left: generateTone(hz, 1000), sampleRate: 48000 });
}

function toneUrl(hz: number): string {
  return `data:audio/wav;base64,${bufferToBase64(toneFile(hz))}`;
}

function peak(samples: Float32Array): number {
  return samples.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
}

/** Share of zero samples between the first and the last sound. */
function silentShare(samples: Float32Array): number {
  const isSound = (sample: number) => sample !== 0;
  const sound = samples.slice(samples.findIndex(isSound), samples.findLastIndex(isSound));
  return sound.filter((sample) => sample === 0).length / sound.length;
}

function expectTone(audio: CaptureResult, hz: number, sampleRate: number) {
  expect(audio.sampleRate).toBe(sampleRate);
  expect(calculateRMS(audio.left)).toBeGreaterThan(0.05);
  expect(dominantHz(audio.left, sampleRate)).toBe(hz);
}

describe('Audio injection', () => {
  beforeAll(async () => {
    const { page, baseUrl } = await ctx.setup().then(() => ctx.get());
    // Without the injected script the page must get an error, never a real microphone.
    await page.cdpClient.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error('real mic'));
        navigator.mediaDevices.enumerateDevices = () => Promise.resolve([]);`,
    });
    await page.goto(`${baseUrl}/basic.html`);
    await page.setupAudio();
  });
  afterAll(() => ctx.teardown());
  // A new document per test: the scripts must survive navigation.
  beforeEach(async () => {
    const { page, baseUrl } = ctx.get();
    await page.goto(`${baseUrl}/basic.html`);
  });

  test('plays input audio through the microphone stream the page requested', async () => {
    const { page } = ctx.get();
    const wav = pcmToWav({ left: generateTone(660, 4000), sampleRate: 48000 });
    const audio = await captureWhile(async () => {
      const devices = await page.evaluate(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const agent = new AudioContext({ sampleRate: 16000 });
        agent.createMediaStreamSource(stream).connect(agent.destination);
        return (await navigator.mediaDevices.enumerateDevices()).map(({ kind, deviceId }) => ({
          kind,
          deviceId,
        }));
      });
      expect(devices).toEqual([{ kind: 'audioinput', deviceId: 'bp-fake-mic' }]);
      // Resolves only when the page reports the end of playback.
      await page.audioInput.play(wav);
    });
    expectTone(audio, 660, 16000);
    expect(await page.audioInput.getState()).toMatchObject({
      contextState: 'running',
      isPlaying: false,
    });
  });

  test('captures a context created before capture at its own sample rate', async () => {
    const { page } = ctx.get();
    const diagnostics: string[] = [];
    page.audioOutput.onDiag((message) => diagnostics.push(message));
    await page.evaluate(() => {
      Object.assign(window, { agent: new AudioContext({ sampleRate: 16000 }) });
    });
    const audio = await captureWhile(() =>
      page.evaluate(() => {
        const { agent } = window as unknown as { agent: AudioContext };
        const tone = new OscillatorNode(agent, { frequency: 440 });
        tone.connect(agent.destination);
        tone.start();
      })
    );
    expectTone(audio, 440, 16000);
    expect(diagnostics[0]).toContain('1 AudioContexts, 1 taps');
  });

  /**
   * Give a media element a tone. An element made in an iframe bypasses the
   * page's srcObject hook, so only a DOM scan or the observer can find it.
   */
  function addElement(source: 'assigned' | 'inserted') {
    return ctx.get().page.evaluate((kind: string) => {
      const context = new AudioContext({ sampleRate: 16000 });
      const stream = context.createMediaStreamDestination();
      const tone = new OscillatorNode(context, { frequency: 880 });
      tone.connect(stream);
      tone.start();
      if (kind === 'assigned') {
        new Audio().srcObject = stream.stream;
        return;
      }
      const frame = document.body.appendChild(document.createElement('iframe'));
      const player = frame.contentDocument!.createElement('audio');
      player.srcObject = stream.stream;
      document.body.append(player);
    }, source);
  }

  function stats() {
    return ctx.get().page.evaluate(() => {
      const { __bpAudioOutput } = window as unknown as {
        __bpAudioOutput: { getStats(): Record<string, unknown> };
      };
      return __bpAudioOutput.getStats();
    });
  }

  test.each([
    ['assigned', 'before'],
    ['assigned', 'during'],
    ['inserted', 'before'],
    ['inserted', 'during'],
  ] as const)('captures a media element stream %s %s capture', async (source, when) => {
    if (when === 'before') await addElement(source);
    const audio = await captureWhile(async () => {
      if (when === 'during') await addElement(source);
    });
    expectTone(audio, 880, 48000);
  });

  test('follows an element whose stream is replaced between captures', async () => {
    const play = (hz: number) =>
      ctx.get().page.evaluate((frequency: number) => {
        const page = window as unknown as { player?: HTMLAudioElement };
        page.player ??= new Audio();
        const context = new AudioContext({ sampleRate: 16000 });
        const stream = context.createMediaStreamDestination();
        const tone = new OscillatorNode(context, { frequency });
        tone.connect(new GainNode(context, { gain: 0.5 })).connect(stream);
        tone.start();
        page.player.srcObject = stream.stream;
      }, hz);
    await play(880);
    expectTone(await captureWhile(async () => {}), 880, 48000);
    expectTone(await captureWhile(async () => {}), 880, 48000);
    await play(600);
    const audio = await captureWhile(async () => {});
    expectTone(audio, 600, 48000);
    expect(peak(audio.left)).toBeLessThan(0.6);
  });

  test('keeps a tone whole beside many idle contexts', async () => {
    const audio = await captureWhile(() =>
      ctx.get().page.evaluate(() => {
        const [agent] = [16000, 16000, 48000, 48000, 48000, 48000].map((sampleRate) => {
          const context = new AudioContext({ sampleRate });
          new GainNode(context).connect(context.destination);
          return context;
        });
        const tone = new OscillatorNode(agent!, { frequency: 440 });
        tone.connect(agent!.destination);
        tone.start();
        // Long enough for several flushes; sound time, not wall-clock time.
        return new Promise<void>((resolve) => {
          const end = new OscillatorNode(agent!);
          end.onended = () => resolve();
          end.start();
          end.stop(agent!.currentTime + 4);
        });
      })
    );
    expectTone(audio, 440, 16000);
    expect(silentShare(audio.left)).toBeLessThan(0.05);
  });

  test('captures only what still reaches the speakers of a graph built before capture', async () => {
    const { page } = ctx.get();
    await page.evaluate(() => {
      const agent = new AudioContext({ sampleRate: 16000 });
      const play = (frequency: number) => {
        const tone = new OscillatorNode(agent, { frequency });
        tone.start();
        return tone;
      };
      // Input 0 is never sent to the speakers; input 1 is.
      const pair = new ChannelMergerNode(agent, { numberOfInputs: 2 });
      const split = new ChannelSplitterNode(agent, { numberOfOutputs: 2 });
      play(300).connect(pair, 0, 0);
      play(440)
        .connect(new GainNode(agent, { gain: 0.5 }))
        .connect(pair, 0, 1);
      pair.connect(split).connect(agent.destination, 1);

      const removed = play(1000);
      removed.connect(agent.destination);
      removed.disconnect(agent.destination);
    });
    // Every CLI command injects the script again into the same document.
    await page.audioOutput.teardown();
    const audio = await captureWhile(async () => {});
    expectTone(audio, 440, 16000);
    expect(peak(audio.left)).toBeLessThan(0.6);
    expect(await stats()).toMatchObject({ contextTaps: 0 });
  });

  /** Chrome lets a page play files only after a user gesture; start() counts as one. */
  function allowPlayback() {
    return ctx.get().page.cdpClient.send('Runtime.evaluate', {
      expression: '0',
      userGesture: true,
    });
  }

  /** Listener types on an object the page keeps in a global variable. */
  async function listeners(name: string): Promise<string[]> {
    const { cdpClient } = ctx.get().page;
    const { result } = await cdpClient.send<{ result: { objectId: string } }>('Runtime.evaluate', {
      expression: name,
    });
    const found = await cdpClient.send<{ listeners: { type: string }[] }>(
      'DOMDebugger.getEventListeners',
      result
    );
    return found.listeners.map(({ type }) => type);
  }

  test.each(['before', 'during'])('captures a file played %s capture', async (when) => {
    const { page } = ctx.get();
    // Idle contexts at the same rate must not splice silence into the sound. Three
    // would make it 75% silent, well above any gap a busy machine leaves.
    await page.evaluate(() => {
      Object.assign(window, {
        idle: [48000, 48000, 48000].map((sampleRate) => new AudioContext({ sampleRate })),
      });
    });
    const play = () =>
      page.evaluate((url: string) => {
        const player = Object.assign(new Audio(url), { loop: true });
        Object.assign(window, { player });
        return player.play();
      }, toneUrl(520));
    if (when === 'before') {
      await allowPlayback();
      await play();
    }
    // A second capture of the same element must not record it twice.
    for (let run = 0; run < 2; run++) {
      const audio = await captureWhile(async () => {
        if (when === 'during' && run === 0) await play();
      });
      expectTone(audio, 520, 48000);
      expect(peak(audio.left)).toBeLessThan(0.6);
      expect(silentShare(audio.left)).toBeLessThan(0.5);
    }
    expect(await listeners('player')).toEqual([]);
    expect(await page.evaluate<boolean>('player.paused')).toBe(false);
  });

  test('captures a preloaded sound that is rewound before it plays', async () => {
    const { page } = ctx.get();
    await page.evaluate((url: string) => {
      const beep = Object.assign(new Audio(url), { loop: true, preload: 'auto' });
      Object.assign(window, { beep });
      return new Promise((resolve) => beep.addEventListener('canplaythrough', () => resolve(null)));
    }, toneUrl(520));
    const audio = await captureWhile(() =>
      page.evaluate('beep.currentTime = 0; beep.play()').then(() => undefined)
    );
    expectTone(audio, 520, 48000);
  });

  test.each([
    ['replayed', 520],
    ['given another file', 880],
  ])('keeps capturing an element that is %s', async (_case, hz) => {
    const audio = await captureWhile(() =>
      ctx.get().page.evaluate(
        async (first: string, next: string) => {
          const player = new Audio(first);
          // Too quiet to end the capture, so only the second playback can.
          player.volume = 0.05;
          const ended = new Promise((resolve) => player.addEventListener('ended', resolve));
          await player.play();
          await ended;
          player.volume = 1;
          player.loop = true;
          if (next !== first) player.src = next;
          await player.play();
        },
        toneUrl(520),
        toneUrl(hz)
      )
    );
    expectTone(audio, hz, 48000);
    expect(peak(audio.left)).toBeLessThan(0.6);
  });

  test.each(['before', 'during'])('shares a stream the page captured %s capture', async (when) => {
    const { page } = ctx.get();
    // Chrome feeds only one captured stream per element. The page plays its own
    // copy through a 16kHz graph, so sound at both rates means both are fed.
    const record = () =>
      page.evaluate(() => {
        const { player } = window as unknown as {
          player: HTMLAudioElement & { captureStream(): MediaStream };
        };
        const agent = new AudioContext({ sampleRate: 16000 });
        const stream = player.captureStream();
        agent.createMediaStreamSource(stream).connect(agent.destination);
        Object.assign(window, { stream });
      });
    await allowPlayback();
    await page.evaluate(async (url: string) => {
      const player = Object.assign(new Audio(url), { loop: true });
      Object.assign(window, { player });
      await player.play();
    }, toneUrl(520));
    if (when === 'before') await record();
    /** Resolves when `count` more chunks at each of these rates contain sound. */
    const heard = (count: number, ...rates: number[]) =>
      new Promise<void>((resolve) => {
        const left = new Map(rates.map((rate) => [rate, count]));
        page.audioOutput.onData((chunk) => {
          if (calculateRMS(chunk.left) < 0.05) return;
          left.set(chunk.sampleRate, (left.get(chunk.sampleRate) ?? 0) - 1);
          if (rates.every((rate) => left.get(rate)! <= 0)) resolve();
        });
      });
    // The second capture proves that stopping the first left the page's stream fed.
    for (let run = 0; run < 2; run++) {
      await page.audioOutput.start();
      if (when === 'during' && run === 0) await record();
      await heard(1, 16000, 48000);
      if (run === 0) await page.audioOutput.stop();
    }
    // The element still plays after the page stops its own recording of it. The
    // first chunks may hold sound from before that.
    await page.evaluate('stream.getTracks().forEach((track) => track.stop())');
    await heard(4, 48000);
    await page.audioOutput.stop();
  });

  test('mixes sounds that play at the same time', async () => {
    const { page } = ctx.get();
    await page.audioOutput.start();
    // Each tone peaks at 0.5, so only their sum gets near 1.
    const mixed = new Promise<void>((resolve) => {
      page.audioOutput.onData(({ left }) => {
        if (peak(left) > 0.9) resolve();
      });
    });
    await page.evaluate(async (url: string) => {
      const agent = new AudioContext({ sampleRate: 48000 });
      const tone = new OscillatorNode(agent, { frequency: 880 });
      tone.connect(new GainNode(agent, { gain: 0.5 })).connect(agent.destination);
      tone.start();
      await Object.assign(new Audio(url), { loop: true }).play();
    }, toneUrl(520));
    await mixed;
    await page.audioOutput.stop();
  });

  test('records an element at the level the page plays it', async () => {
    const audio = await captureWhile(() =>
      ctx.get().page.evaluate(
        async (muted: string, routed: string) => {
          await Object.assign(new Audio(muted), { loop: true, muted: true }).play();
          // Sound routed through a graph is recorded there, not at the element too.
          const player = Object.assign(new Audio(routed), { loop: true });
          const agent = new AudioContext({ sampleRate: 48000 });
          new MediaElementAudioSourceNode(agent, { mediaElement: player })
            .connect(new GainNode(agent, { gain: 0.3 }))
            .connect(agent.destination);
          await player.play();
        },
        toneUrl(300),
        toneUrl(520)
      )
    );
    expectTone(audio, 520, 48000);
    expect(peak(audio.left)).toBeLessThan(0.2);
  });

  // captureUntilSilence judges by the louder channel of the latest chunk, so other
  // sound sent last would hide the agent. A file plays on both channels.
  test.each([
    ['a faint file', 0.002, 'speakers'],
    ['a file with more power in total', 0.8, 'discrete'],
  ] as const)('sends an agent after %s at another rate', async (_case, volume, channels) => {
    const { page } = ctx.get();
    await page.audioOutput.start();
    // One flush sends one chunk per rate in the same task.
    const flushed = await page.evaluate(
      async (url: string, volume: number, channels: ChannelInterpretation) => {
        const target = window as unknown as { __bpAudioOutputData(payload: string): void };
        const flush = new Promise<number[]>((resolve) => {
          let rates: number[] = [];
          target.__bpAudioOutputData = (payload) => {
            rates.push((JSON.parse(payload) as { sampleRate: number }).sampleRate);
            if (rates.length === 2) resolve(rates);
            queueMicrotask(() => {
              rates = [];
            });
          };
        });
        await Object.assign(new Audio(url), { loop: true, volume }).play();
        const agent = new AudioContext({ sampleRate: 16000 });
        // 'discrete' leaves the right channel silent.
        const tone = new OscillatorNode(agent, { frequency: 440 });
        const level = new GainNode(agent, {
          gain: 0.5,
          channelCount: 2,
          channelCountMode: 'explicit',
          channelInterpretation: channels,
        });
        tone.start();
        tone.connect(level).connect(agent.destination);
        return flush;
      },
      toneUrl(300),
      volume,
      channels
    );
    expect(flushed).toEqual([48000, 16000]);
    await page.audioOutput.stop();
  });

  test('reports a cross-origin file that the browser does not let it record', async () => {
    const { page } = ctx.get();
    const files = Bun.serve({
      port: 0,
      fetch: () => new Response(toneFile(520), { headers: { 'Content-Type': 'audio/wav' } }),
    });
    try {
      const reported = new Promise<string>((resolve) => {
        page.audioOutput.onDiag((message) => {
          if (message.includes('cannot be captured')) resolve(message);
        });
      });
      await page.audioOutput.start();
      await page.evaluate(
        (url: string) => Object.assign(new Audio(url), { loop: true }).play(),
        files.url.href
      );
      expect(await reported).toContain('cross-origin');
      expect(peak((await page.audioOutput.stop()).left)).toBe(0);

      // A blocked file that never plays is no reason to warn about the next one.
      const diagnostics: string[] = [];
      page.audioOutput.onDiag((message) => diagnostics.push(message));
      const audio = await captureWhile(() =>
        page.evaluate(
          async (blocked: string, allowed: string) => {
            const player = new Audio(blocked);
            document.body.append(player);
            await new Promise((resolve) => player.addEventListener('canplaythrough', resolve));
            Object.assign(player, { src: allowed, loop: true });
            await player.play();
          },
          files.url.href,
          toneUrl(880)
        )
      );
      expect(peak(audio.left)).toBeGreaterThan(0.4);
      // The first player still loops, so it is reported again.
      expect(diagnostics.filter((message) => message.includes('cannot be captured'))).toHaveLength(
        1
      );
    } finally {
      await files.stop(true);
    }
  });

  test('stops watching for media elements when capture stops', async () => {
    const { audioOutput } = ctx.get().page;
    await audioOutput.start();
    await audioOutput.stop();
    await addElement('inserted');
    expect(await stats()).toMatchObject({
      tappedTracks: 0,
      mediaElementDetails: [{ tag: 'audio', hasSrcObject: true, audioTracks: 1, tapped: false }],
    });
  });

  test.each(['before', 'during'])('captures a WebRTC call made %s capture', async (when) => {
    const { page } = ctx.get();
    const call = () =>
      page.evaluate(async () => {
        const source = new AudioContext({ sampleRate: 16000 });
        const stream = source.createMediaStreamDestination();
        const tone = new OscillatorNode(source, { frequency: 740 });
        tone.connect(stream);
        tone.start();

        const sender = new RTCPeerConnection();
        const receiver = new RTCPeerConnection();
        Object.assign(window, { receiver });
        sender.onicecandidate = ({ candidate }) => receiver.addIceCandidate(candidate ?? undefined);
        receiver.onicecandidate = ({ candidate }) => sender.addIceCandidate(candidate ?? undefined);
        // Chrome only decodes a remote track that a media element consumes. Use an
        // iframe's element so only the RTCPeerConnection hook can capture it.
        const frame = document.body.appendChild(document.createElement('iframe'));
        receiver.ontrack = ({ track }) => {
          const player = frame.contentDocument!.createElement('audio');
          player.srcObject = new MediaStream([track]);
          void player.play();
        };
        sender.addTrack(stream.stream.getAudioTracks()[0]!, stream.stream);
        await sender.setLocalDescription();
        await receiver.setRemoteDescription(sender.localDescription!);
        await receiver.setLocalDescription();
        await sender.setRemoteDescription(receiver.localDescription!);
      });
    if (when === 'before') await call();
    const audio = await captureWhile(async () => {
      if (when === 'during') await call();
    });
    expectTone(audio, 740, 48000);
    expectTone(await captureWhile(async () => {}), 740, 48000);
    // The page's own ontrack and one hook, however many captures there were.
    const tracks = (await listeners('receiver')).filter((type) => type === 'track');
    expect(tracks).toHaveLength(2);
    expect((await stats())['rtcDetails']).toMatchObject([
      { state: 'connected', audioSenders: 1 },
      { state: 'connected', audioReceivers: 1, tapped: true },
    ]);
  });
});
