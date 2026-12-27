/**
 * Runs the injected audio scripts in headless Chrome. The harness launches with
 * --mute-audio and the page only sees the fake microphone, so nothing is
 * recorded or played aloud. Each route carries a distinct tone, which proves
 * that the captured samples (and their sample rate) are the ones the page used.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { calculateRMS, generateTone, pcmToWav } from '../../src/audio/encoding.ts';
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
    expect((await stats())['rtcDetails']).toMatchObject([
      { state: 'connected', audioSenders: 1 },
      { state: 'connected', audioReceivers: 1, tapped: true },
    ]);
  });
});
