import { now as clockNow } from '../runtime/clock.ts';
import { decodeObject, isRecord, jsonNumber, jsonString, parseJson } from '../utils/json.ts';
/**
 * AudioOutput — capture audio that a page plays
 *
 * Intercepts audio at multiple levels:
 * 1. AudioContext constructor tracking + per-context ScriptProcessorNode taps
 * 2. AudioNode.connect/disconnect overrides mirror every connection to an
 *    AudioDestinationNode onto a per-context bus that capture can tap at any time
 * 3. HTMLMediaElement.play interception, files via captureStream
 * 3b. HTMLMediaElement.srcObject setter override for WebRTC MediaStreams
 * 4. RTCPeerConnection override to capture WebRTC audio tracks
 * 5. MutationObserver for dynamically created media elements
 *
 * Uses ScriptProcessorNode to tap PCM data, transfers to Node.js
 * via Runtime.addBinding.
 */

import type { CDPClient } from '../cdp/client.ts';
import { base64ToBuffer, calculateRMS } from './encoding.ts';
import type { AudioChunk, CaptureOptions, CaptureResult } from './types.ts';

/** Binding name for audio data transfer */
const OUTPUT_BINDING = '__bpAudioOutputData';

/**
 * JS script injected into the page to capture audio output.
 *
 * Key design: creates a ScriptProcessorNode tap **inside each AudioContext**
 * that the page creates, so cross-context connections never occur.
 * This handles voice agents that create their own AudioContext (e.g. at 16kHz)
 * and play audio via AudioBufferSourceNode → ctx.destination.
 */
const AUDIO_OUTPUT_SCRIPT = `
(function() {
  // If already installed, stop any active capture but allow re-initialization
  // so that updated scripts (e.g. with new capture strategies) take effect.
  if (window.__bpAudioOutput) {
    if (window.__bpAudioOutput.isCapturing()) window.__bpAudioOutput.stop();
    // Keep existing allAudioContexts if available (preserves pre-override tracking)
  }

  var BUFFER_SIZE = 4096;
  var capturing = false;
  var blockQueues = {}; // sample rate -> Map(tap -> blocks waiting to be mixed)
  var totalSamples = 0;
  var flushCount = 0;
  var pendingTracks = [];
  var tappedTrackIds = {};

  // --- Per-context tap infrastructure ---
  // Preserve any AudioContexts tracked by a previous script version
  var allAudioContexts = window.__bpTrackedAudioContexts || [];
  // ScriptProcessorNode taps by AudioContext
  var contextTaps = new Map();

  var OrigAudioContext = window.__bpOrigAudioContext || window.AudioContext || window.webkitAudioContext;
  // Save the native connect function once; on re-injection, reuse it to avoid double-wrapping
  var origConnect = window.__bpOrigConnect || AudioNode.prototype.connect;
  window.__bpOrigConnect = origConnect;
  var origDisconnect = window.__bpOrigDisconnect || AudioNode.prototype.disconnect;
  window.__bpOrigDisconnect = origDisconnect;

  // Page state seen before capture starts. Kept on window because every
  // re-injection (one per CLI command) replaces this closure.
  var destinationBuses = window.__bpDestinationBuses || (window.__bpDestinationBuses = new WeakMap());
  var routedElements = window.__bpRoutedElements || (window.__bpRoutedElements = new WeakSet());
  var pageStreams = window.__bpPageStreams || (window.__bpPageStreams = new WeakMap());
  window.__bpKnownElements = window.__bpKnownElements || []; // WeakRefs

  // Our own capture context (48kHz) for WebRTC tracks and media elements
  var captureCtx = null;
  var captureProcessor = null;

  // Per-capture state, undone by releaseCapture()
  var captureAbort = null; // removes listeners from page elements
  var elementTaps = new Map(); // element -> { gain, stream, owned, track, clone, source } or null

  // Save original AudioContext constructor once
  if (!window.__bpOrigAudioContext) {
    window.__bpOrigAudioContext = OrigAudioContext;
  }

  // Override AudioContext constructor to track all instances (skip if already overridden)
  if (OrigAudioContext && !window.__bpAudioContextOverridden) {
    window.__bpAudioContextOverridden = true;
    window.AudioContext = function() {
      var ctx = new (Function.prototype.bind.apply(OrigAudioContext, [null].concat(Array.prototype.slice.call(arguments))))();
      allAudioContexts.push(ctx);
      // Auto-resume suspended contexts — CDP automation has no user gesture,
      // so Chrome suspends new AudioContexts by default. Without this, voice
      // agents' ScriptProcessorNodes never fire and no audio flows.
      if (ctx.state === 'suspended') {
        console.log('[bp:output] AudioContext created suspended (' + ctx.sampleRate + 'Hz), auto-resuming...');
        ctx.resume().then(function() {
          console.log('[bp:output] AudioContext resumed successfully (' + ctx.sampleRate + 'Hz, state: ' + ctx.state + ')');
        }).catch(function(e) {
          console.warn('[bp:output] AudioContext resume failed (' + ctx.sampleRate + 'Hz):', e);
        });
      } else {
        console.log('[bp:output] AudioContext created (' + ctx.sampleRate + 'Hz, state: ' + ctx.state + ')');
      }
      return ctx;
    };
    window.AudioContext.prototype = OrigAudioContext.prototype;
    Object.keys(OrigAudioContext).forEach(function(k) {
      try { window.AudioContext[k] = OrigAudioContext[k]; } catch(e) {}
    });
    if (window.webkitAudioContext) {
      window.webkitAudioContext = window.AudioContext;
    }
  }

  // Expose tracked contexts on window so re-injections preserve them
  window.__bpTrackedAudioContexts = allAudioContexts;

  // Create or retrieve a ScriptProcessorNode tap for a specific AudioContext.
  // The tap lives in the SAME context as the source, avoiding cross-context errors.
  function getOrCreateTap(ctx) {
    var existing = contextTaps.get(ctx);
    if (existing) return existing;

    try {
      if (ctx.state === 'closed') return null;
      var channels = Math.min(ctx.destination.channelCount || 2, 2);
      if (channels < 1) channels = 1;
      var proc = ctx.createScriptProcessor(BUFFER_SIZE, channels, channels);
      proc.onaudioprocess = function(e) {
        if (!capturing) return;
        var left = new Float32Array(e.inputBuffer.getChannelData(0));
        var right = e.inputBuffer.numberOfChannels > 1
          ? new Float32Array(e.inputBuffer.getChannelData(1))
          : new Float32Array(left.length);
        queueBlock(proc, left, right, ctx.sampleRate);
      };
      // Must connect to destination to keep ScriptProcessorNode alive
      origConnect.call(proc, ctx.destination);
      origConnect.call(destinationBus(ctx.destination), proc);
      contextTaps.set(ctx, proc);
      return proc;
    } catch(e) {
      return null;
    }
  }

  // A GainNode that receives everything the page connects to this destination.
  // It has no output until capture taps it, so it costs and changes nothing.
  function destinationBus(destination) {
    var bus = destinationBuses.get(destination);
    if (!bus) {
      bus = destination.context.createGain();
      destinationBuses.set(destination, bus);
    }
    return bus;
  }

  // Offline contexts render to a buffer, not to the speakers.
  function isSpeaker(destination) {
    return destination instanceof AudioDestinationNode &&
      !(destination.context instanceof OfflineAudioContext);
  }

  AudioNode.prototype.connect = function(destination, output) {
    var result = origConnect.apply(this, arguments);
    try {
      if (this instanceof MediaElementAudioSourceNode) {
        routedElements.add(this.mediaElement);
        updateElementGain(this.mediaElement);
      }
      if (isSpeaker(destination)) {
        var ctx = destination.context;
        if (allAudioContexts.indexOf(ctx) === -1) allAudioContexts.push(ctx);
        origConnect.call(this, destinationBus(destination), output || 0);
        if (capturing) getOrCreateTap(ctx);
      }
    } catch(e) {}
    return result;
  };

  // disconnect() and disconnect(output) already drop the bus connection too.
  AudioNode.prototype.disconnect = function(destination, output) {
    var result = origDisconnect.apply(this, arguments);
    try {
      if (isSpeaker(destination)) {
        var bus = destinationBus(destination);
        if (output === undefined) origDisconnect.call(this, bus);
        else origDisconnect.call(this, bus, output);
      }
    } catch(e) {}
    return result;
  };

  var origPlay = window.__bpOrigPlay || HTMLMediaElement.prototype.play;
  window.__bpOrigPlay = origPlay;
  HTMLMediaElement.prototype.play = function() {
    rememberElement(this);
    if (capturing) tapElement(this);
    return origPlay.apply(this, arguments);
  };

  // An element outside the document can only be found again through this list.
  function rememberElement(el) {
    window.__bpKnownElements = window.__bpKnownElements.filter(function(ref) {
      var known = ref.deref();
      return known && known !== el;
    });
    window.__bpKnownElements.push(new WeakRef(el));
  }

  // --- Media elements ---

  // Record what is audible: nothing from a muted element, and nothing from one
  // routed through an AudioContext, whose own tap records it.
  function updateElementGain(el) {
    var tap = elementTaps.get(el);
    if (tap) tap.gain.gain.value = el.muted || routedElements.has(el) ? 0 : el.volume;
  }

  function tapElement(el) {
    if (elementTaps.has(el)) return;
    elementTaps.set(el, null);
    var options = { signal: captureAbort.signal };
    // A file has no audio track until its metadata has loaded. This event comes
    // after Chrome has updated the tracks and before playback starts.
    el.addEventListener('loadeddata', function() { captureElement(el); }, options);
    el.addEventListener('volumechange', function() { updateElementGain(el); }, options);
    // Rewinding a loaded file lowers readyState and does not fire this event again.
    if (el.srcObject || el.readyState > 1 || el.seeking) captureElement(el);
  }

  function isLive(track) { return track.readyState === 'live'; }

  function captureElement(el) {
    if (el.srcObject) {
      releaseElement(el);
      if (el.srcObject.getAudioTracks) el.srcObject.getAudioTracks().forEach(tapAudioTrack);
      return;
    }
    // One stream follows the element through replays and new files. Chrome ends
    // its tracks when the element loads a file that must not be captured.
    var current = elementTaps.get(el);
    updateElementGain(el); // loading a new file cancels a pending volumechange
    if (current && current.stream.getTracks().some(isLive)) return;
    releaseElement(el);
    try {
      var stream = pageStreams.get(el);
      var tracks = stream ? stream.getTracks() : [];
      var owned = !stream || (tracks.length > 0 && !tracks.some(isLive));
      if (owned) stream = origCaptureStream.call(el);
      if (!captureCtx) initCaptureCtx();
      var tap = { gain: captureCtx.createGain(), stream: stream, owned: owned, track: null, clone: null, source: null };
      origConnect.call(tap.gain, captureProcessor);
      elementTaps.set(el, tap);
      updateElementGain(el);
      stream.getTracks().forEach(function(track) { useTrack(tap, track); });
      // Chrome adds a track for every replay and new file; only the last one plays.
      stream.addEventListener('addtrack', function(e) {
        if (elementTaps.get(el) === tap) useTrack(tap, e.track);
      }, { signal: captureAbort.signal });
    } catch(e) {
      var src = el.currentSrc;
      var report = function() { if (el.currentSrc === src) reportUncapturable(el, e); };
      if (el.paused) el.addEventListener('playing', report, { once: true, signal: captureAbort.signal });
      else report();
    }
  }

  function useTrack(tap, track) {
    if (track.kind !== 'audio') {
      if (tap.owned) track.stop();
      return;
    }
    if (track === tap.track) return;
    releaseTrack(tap);
    tap.track = track;
    // A clone keeps running when the page stops its own track.
    tap.clone = track.clone();
    tap.source = captureCtx.createMediaStreamSource(new MediaStream([tap.clone]));
    origConnect.call(tap.source, tap.gain);
  }

  function releaseTrack(tap) {
    if (!tap.source) return;
    origDisconnect.call(tap.source);
    tap.clone.stop();
  }

  function releaseElement(el) {
    var tap = elementTaps.get(el);
    if (!tap) return;
    origDisconnect.call(tap.gain);
    releaseTrack(tap);
    if (tap.owned) tap.stream.getTracks().forEach(function(track) { track.stop(); });
    elementTaps.set(el, null);
  }

  // Chrome feeds only the newest captured stream of an element, and stopping an
  // older one silences it. Hand over to the page's stream and share it.
  var origCaptureStream = window.__bpOrigCaptureStream || HTMLMediaElement.prototype.captureStream;
  window.__bpOrigCaptureStream = origCaptureStream;
  HTMLMediaElement.prototype.captureStream = function() {
    releaseElement(this);
    try {
      var stream = origCaptureStream.apply(this, arguments);
      pageStreams.set(this, stream);
      return stream;
    } finally {
      if (elementTaps.has(this) && (this.readyState > 1 || this.seeking)) captureElement(this);
    }
  };

  // Browser security rules (cross-origin media without CORS, DRM) cannot be
  // worked around; say so instead of returning unexplained silence.
  function reportUncapturable(el, error) {
    var message = 'a playing <' + el.tagName.toLowerCase() + '> cannot be captured: ' + error.message;
    console.warn('[bp:output] ' + message);
    try { window.__bpAudioOutputData(JSON.stringify({ diag: message })); } catch(e) {}
  }

  // Intercept srcObject assignment to catch WebRTC streams attached to media elements
  var origSrcObjectDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  if (origSrcObjectDesc && origSrcObjectDesc.set) {
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      set: function(stream) {
        origSrcObjectDesc.set.call(this, stream);
        rememberElement(this);
        if (stream && stream.getAudioTracks) {
          var tracks = stream.getAudioTracks();
          for (var i = 0; i < tracks.length; i++) {
            if (capturing) {
              tapAudioTrack(tracks[i]);
            } else {
              pendingTracks.push(tracks[i]);
            }
          }
        }
      },
      get: origSrcObjectDesc.get,
      configurable: true
    });
  }

  // Initialize our own 48kHz capture context for WebRTC and media element tapping
  function initCaptureCtx() {
    captureCtx = new OrigAudioContext({ sampleRate: 48000 });
    captureProcessor = captureCtx.createScriptProcessor(BUFFER_SIZE, 2, 2);
    captureProcessor.onaudioprocess = function(e) {
      if (!capturing) return;
      var left = new Float32Array(e.inputBuffer.getChannelData(0));
      var right = new Float32Array(e.inputBuffer.getChannelData(1));
      queueBlock(captureProcessor, left, right, 48000);
    };
    origConnect.call(captureProcessor, captureCtx.destination);
  }

  function longestQueue(taps) {
    return Math.max.apply(null, Array.from(taps.values(), function(queue) { return queue.length; }));
  }

  function queueBlock(tap, left, right, rate) {
    var taps = blockQueues[rate] || (blockQueues[rate] = new Map());
    if (!taps.has(tap)) taps.set(tap, []);
    var queue = taps.get(tap);
    // A tap that starts late joins now, not at the oldest waiting block. One that
    // is a block or two behind is only jitter; padding it would leave a gap.
    var missed = queue.length === 0 ? longestQueue(taps) - 1 : 0;
    if (missed > 2) while (missed--) queue.push(null);
    queue.push({ left: left, right: right });
    totalSamples += left.length;
    // Every second of one tap, however many there are, so that all have delivered.
    if (queue.length * BUFFER_SIZE >= rate) flushToNodeJs(false);
  }

  function power(samples) {
    return samples.reduce(function(sum, sample) { return sum + sample * sample; }, 0) / samples.length;
  }

  // Sum the taps of one rate block by block. Taps deliver at slightly different
  // moments, so a block waits until every active tap has its counterpart.
  function mixBlocks(taps, rate, final) {
    var queues = Array.from(taps.values()).filter(function(queue) { return queue.length > 0; });
    var lengths = queues.map(function(queue) { return queue.length; });
    var count = queues.length === 0 ? 0 : (final ? Math.max : Math.min).apply(null, lengths);
    var mix = {
      left: new Float32Array(count * BUFFER_SIZE),
      right: new Float32Array(count * BUFFER_SIZE),
      sampleRate: rate,
      level: 0
    };
    queues.forEach(function(queue) {
      queue.splice(0, count).forEach(function(block, index) {
        if (!block) return;
        for (var i = 0; i < BUFFER_SIZE; i++) {
          mix.left[index * BUFFER_SIZE + i] += block.left[i];
          mix.right[index * BUFFER_SIZE + i] += block.right[i];
        }
      });
    });
    mix.level = Math.max(power(mix.left), power(mix.right));
    return mix;
  }

  function uint8ToBase64(bytes) {
    var CHUNK = 8192;
    var parts = [];
    for (var i = 0; i < bytes.length; i += CHUNK) {
      var slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
      var binary = '';
      for (var j = 0; j < slice.length; j++) {
        binary += String.fromCharCode(slice[j]);
      }
      parts.push(binary);
    }
    return btoa(parts.join(''));
  }

  function sendMix(mix) {
    flushCount++;

    try {
      if (typeof window.__bpAudioOutputData === 'function') {
        window.__bpAudioOutputData(JSON.stringify({
          left: uint8ToBase64(new Uint8Array(mix.left.buffer)),
          right: uint8ToBase64(new Uint8Array(mix.right.buffer)),
          sampleRate: mix.sampleRate,
          samples: mix.left.length
        }));
      }
    } catch(e) {}
  }

  function flushToNodeJs(final) {
    // Each sample rate is sent separately, the loudest last: captureUntilSilence
    // judges by the latest chunk, which must not be the silence of an idle tap.
    Object.keys(blockQueues)
      .map(function(rate) { return mixBlocks(blockQueues[rate], Number(rate), final); })
      .filter(function(mix) { return mix.left.length > 0; })
      .sort(function(a, b) { return a.level - b.level; })
      .forEach(sendMix);
    totalSamples = 0;
  }

  // --- WebRTC interception (for apps that use RTCPeerConnection) ---
  var rtcPeerConnections = [];

  function tapAudioTrack(track) {
    try {
      if (tappedTrackIds[track.id]) return;
      tappedTrackIds[track.id] = true;
      if (!captureCtx) initCaptureCtx();
      var stream = new MediaStream([track]);
      var source = captureCtx.createMediaStreamSource(stream);
      origConnect.call(source, captureProcessor);
    } catch(e) {}
  }

  function tapExistingPeerConnection(pc) {
    try {
      var receivers = pc.getReceivers ? pc.getReceivers() : [];
      for (var i = 0; i < receivers.length; i++) {
        if (receivers[i].track && receivers[i].track.kind === 'audio') {
          tapAudioTrack(receivers[i].track);
        }
      }
    } catch(e) {}
  }

  if (typeof RTCPeerConnection !== 'undefined') {
    var OrigRTC = window.__bpOrigRTC || (window.__bpOrigRTC = RTCPeerConnection);

    window.RTCPeerConnection = function() {
      var pc = new (Function.prototype.bind.apply(OrigRTC, [null].concat(Array.prototype.slice.call(arguments))))();
      rtcPeerConnections.push(pc);

      pc.addEventListener('track', function(event) {
        if (event.track && event.track.kind === 'audio') {
          if (capturing) {
            tapAudioTrack(event.track);
          } else {
            pendingTracks.push(event.track);
          }
        }
      });

      return pc;
    };
    window.RTCPeerConnection.prototype = OrigRTC.prototype;
    Object.keys(OrigRTC).forEach(function(k) {
      try { window.RTCPeerConnection[k] = OrigRTC[k]; } catch(e) {}
    });

    window.__bpTrackedPCs = rtcPeerConnections;
  }

  // Remove everything capture added to the page's graphs and elements.
  function releaseCapture() {
    if (captureAbort) captureAbort.abort();
    elementTaps.forEach(function(tap, el) { releaseElement(el); });
    elementTaps.clear();
    contextTaps.forEach(function(proc, ctx) {
      proc.onaudioprocess = null;
      origDisconnect.call(destinationBus(ctx.destination));
      origDisconnect.call(proc);
    });
    contextTaps.clear();
    if (captureCtx) {
      captureProcessor.onaudioprocess = null;
      captureCtx.close();
      captureCtx = captureProcessor = null;
    }
  }

  window.__bpAudioOutput = {
    start: function() {
      releaseCapture();
      captureAbort = new AbortController();
      capturing = true;
      blockQueues = {};
      totalSamples = 0;
      flushCount = 0;
      tappedTrackIds = {};

      // Create taps for all tracked AudioContexts (catches contexts created before capture)
      for (var i = 0; i < allAudioContexts.length; i++) {
        var ctx = allAudioContexts[i];
        if (ctx.state !== 'closed') {
          getOrCreateTap(ctx);
        }
      }

      // Drain pending WebRTC tracks
      for (var j = 0; j < pendingTracks.length; j++) {
        tapAudioTrack(pendingTracks[j]);
      }
      pendingTracks = [];

      // Tap existing peer connections
      for (var k = 0; k < rtcPeerConnections.length; k++) {
        tapExistingPeerConnection(rtcPeerConnections[k]);
      }

      // Tap media elements in the document, and known ones outside it
      document.querySelectorAll('audio, video').forEach(tapElement);
      window.__bpKnownElements.forEach(function(ref) {
        var el = ref.deref();
        if (el) tapElement(el);
      });

      // Watch for dynamically added media elements
      if (typeof MutationObserver !== 'undefined') {
        if (window.__bpMediaObserver) {
          window.__bpMediaObserver.disconnect();
        }
        window.__bpMediaObserver = new MutationObserver(function(mutations) {
          for (var i = 0; i < mutations.length; i++) {
            var added = mutations[i].addedNodes;
            for (var j = 0; j < added.length; j++) {
              var node = added[j];
              if (node.nodeType !== 1) continue;
              var els = [];
              if (node.tagName === 'AUDIO' || node.tagName === 'VIDEO') els.push(node);
              else if (node.querySelectorAll) {
                var nested = node.querySelectorAll('audio, video');
                for (var k = 0; k < nested.length; k++) els.push(nested[k]);
              }
              for (var m = 0; m < els.length; m++) {
                tapElement(els[m]);
              }
            }
          }
        });
        window.__bpMediaObserver.observe(document, { childList: true, subtree: true });
      }
    },
    stop: function() {
      capturing = false;
      flushToNodeJs(true);
      // Disconnect MutationObserver
      if (window.__bpMediaObserver) {
        window.__bpMediaObserver.disconnect();
        window.__bpMediaObserver = null;
      }
      releaseCapture();
    },
    isCapturing: function() { return capturing; },
    getBufferedSamples: function() { return totalSamples; },
    tapPC: function(pc) {
      if (!pc || typeof pc.getReceivers !== 'function') return false;
      if (rtcPeerConnections.indexOf(pc) === -1) {
        rtcPeerConnections.push(pc);
      }
      if (capturing) {
        tapExistingPeerConnection(pc);
        // Every capture discovers the connection again, so listen for this one only.
        pc.addEventListener('track', function(event) {
          if (event.track.kind === 'audio') tapAudioTrack(event.track);
        }, { signal: captureAbort.signal });
      }
      return true;
    },
    getStats: function() {
      return {
        audioContexts: allAudioContexts.filter(function(c) { return c.state !== 'closed'; }).length,
        contextTaps: contextTaps.size,
        audioNodes: captureCtx ? captureCtx.destination.numberOfInputs : 0,
        rtcConnections: rtcPeerConnections.length,
        mediaElements: document.querySelectorAll('audio, video').length,
        pendingTracks: pendingTracks.length,
        tappedTracks: Object.keys(tappedTrackIds).length,
        capturing: capturing,
        bufferedSamples: totalSamples,
        rtcDetails: rtcPeerConnections.map(function(pc) {
          try {
            var receivers = pc.getReceivers ? pc.getReceivers() : [];
            var senders = pc.getSenders ? pc.getSenders() : [];
            var audioReceivers = receivers.filter(function(r) { return r.track && r.track.kind === 'audio'; }).length;
            var audioSenders = senders.filter(function(s) { return s.track && s.track.kind === 'audio'; }).length;
            return {
              state: pc.connectionState || pc.iceConnectionState || 'unknown',
              audioReceivers: audioReceivers,
              audioSenders: audioSenders,
              tapped: receivers.some(function(r) { return r.track && tappedTrackIds[r.track.id]; })
            };
          } catch(e) { return { state: 'error', audioReceivers: 0, audioSenders: 0, tapped: false }; }
        }),
        mediaElementDetails: (function() {
          try {
            var els = document.querySelectorAll('audio, video');
            var details = [];
            for (var i = 0; i < els.length; i++) {
              var el = els[i];
              var hasSrcObject = !!(el.srcObject);
              var audioTracks = 0;
              if (el.srcObject && el.srcObject.getAudioTracks) {
                audioTracks = el.srcObject.getAudioTracks().length;
              }
              details.push({
                tag: el.tagName.toLowerCase(),
                hasSrcObject: hasSrcObject,
                hasSrc: !!(el.src || el.currentSrc),
                audioTracks: audioTracks,
                tapped: hasSrcObject
                  ? audioTracks > 0 && el.srcObject.getAudioTracks().some(function(t) { return tappedTrackIds[t.id]; })
                  : !!elementTaps.get(el)
              });
            }
            return details;
          } catch(e) { return []; }
        })()
      };
    }
  };
})();
`;

export class AudioOutput {
  private cdp: CDPClient;
  private chunks: AudioChunk[] = [];
  private injected = false;
  private capturing = false;
  private bindingHandler: ((params: Record<string, unknown>) => void) | null = null;
  private onChunkHandler?: (chunk: AudioChunk) => void;
  private onDiagHandler?: (msg: string) => void;
  /** Timestamp of the first non-silent chunk received */
  firstChunkTime: number | null = null;

  constructor(cdp: CDPClient) {
    this.cdp = cdp;
  }

  /** Whether the audio output system has been set up */
  get isSetup(): boolean {
    return this.injected;
  }

  /** Whether audio is currently being captured */
  get isCapturing(): boolean {
    return this.capturing;
  }

  /**
   * Set up audio output capture.
   * Registers bindings and injects the capture script.
   */
  async setup(): Promise<void> {
    if (this.injected) return;

    await this.cdp.send('Runtime.addBinding', { name: OUTPUT_BINDING });

    this.bindingHandler = (params: Record<string, unknown>) => {
      if (params['name'] === OUTPUT_BINDING) {
        this.handleAudioData(params['payload'] as string);
      }
    };
    this.cdp.on('Runtime.bindingCalled', this.bindingHandler);

    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: AUDIO_OUTPUT_SCRIPT,
    });

    await this.cdp.send('Runtime.evaluate', {
      expression: AUDIO_OUTPUT_SCRIPT,
      awaitPromise: false,
      userGesture: true,
    });

    this.injected = true;
  }

  /**
   * Start capturing audio output.
   */
  async start(): Promise<void> {
    if (!this.injected) {
      await this.setup();
    }
    this.chunks = [];
    this.firstChunkTime = null;
    this.capturing = true;

    // Resume any suspended AudioContexts before starting capture.
    // Uses userGesture:true so Chrome treats this as a user activation.
    await this.cdp.send('Runtime.evaluate', {
      expression: `(function() {
        var resumed = [];
        (window.__bpTrackedAudioContexts || []).forEach(function(ctx) {
          if (ctx.state === 'suspended') {
            ctx.resume().then(function() {
              console.log('[bp:output] Resumed AudioContext (' + ctx.sampleRate + 'Hz) before capture');
            });
            resumed.push(ctx.sampleRate);
          }
        });
        if (window.__bpAudioInput && window.__bpAudioInput.getContext) {
          var inputCtx = window.__bpAudioInput.getContext();
          if (inputCtx && inputCtx.state === 'suspended') {
            inputCtx.resume();
            resumed.push('input-' + inputCtx.sampleRate);
          }
        }
        if (resumed.length) console.log('[bp:output] Resumed ' + resumed.length + ' contexts: ' + resumed.join(', '));
      })()`,
      awaitPromise: false,
      userGesture: true,
    });

    await this.cdp.send('Runtime.evaluate', {
      expression: 'window.__bpAudioOutput && window.__bpAudioOutput.start()',
      awaitPromise: false,
    });

    // Retroactively discover existing RTCPeerConnection instances via CDP heap query
    await this.discoverExistingPeerConnections();

    // Emit diagnostics if handler is attached
    if (this.onDiagHandler) {
      try {
        const statsResult = await this.cdp.send<{ result: { value: Record<string, unknown> } }>(
          'Runtime.evaluate',
          {
            expression: 'window.__bpAudioOutput && window.__bpAudioOutput.getStats()',
            returnByValue: true,
          }
        );
        const stats = statsResult.result.value;
        if (stats) {
          this.onDiagHandler(
            `started — ${stats['audioContexts']} AudioContexts, ${stats['contextTaps']} taps, ${stats['rtcConnections']} RTCPeerConnections, ${stats['mediaElements']} MediaElements, ${stats['tappedTracks']} tapped tracks`
          );
        }
      } catch {}
    }
  }

  /**
   * Stop capturing and return all collected audio.
   */
  async stop(): Promise<CaptureResult> {
    if (!this.injected) {
      return emptyCaptureResult();
    }

    try {
      await this.cdp.send('Runtime.evaluate', {
        expression: 'window.__bpAudioOutput && window.__bpAudioOutput.stop()',
        awaitPromise: false,
      });
    } finally {
      this.capturing = false;
    }

    // Small delay to ensure the final flush arrives via binding
    await sleep(250);

    return this.mergeChunks();
  }

  /**
   * Capture audio until silence is detected.
   *
   * Two-phase approach:
   * 1. **Wait phase**: Wait up to `maxDuration` for the first non-silent chunk.
   *    The silence countdown does NOT tick during this phase, so slow voice agents
   *    (STT → LLM → TTS can take 5-15s) don't cause premature timeout.
   * 2. **Capture phase**: Once audio is detected, capture until `silenceTimeout` ms
   *    of consecutive silence pass, then stop.
   */
  async captureUntilSilence(options?: CaptureOptions): Promise<CaptureResult> {
    const silenceTimeout = options?.silenceTimeout ?? 1500;
    const silenceThreshold = options?.silenceThreshold ?? 0.01;
    const maxDuration = options?.maxDuration ?? 300000;
    const noAudioTimeout = options?.noAudioTimeout ?? 15000;

    if (!this.capturing) {
      await this.start();
    }

    return new Promise<CaptureResult>((resolve) => {
      let heardAudio = false;
      let lastSoundTime = 0;
      const startTime = clockNow();

      const checkInterval = setInterval(() => {
        const elapsed = clockNow() - startTime;

        // Check max duration (applies to both phases)
        if (elapsed > maxDuration) {
          clearInterval(checkInterval);
          this.onDiagHandler?.(`max duration reached (${maxDuration}ms), stopping`);
          resolve(this.stop());
          return;
        }

        // Check latest chunk for sound
        const latest = this.chunks[this.chunks.length - 1];
        if (latest) {
          if (chunkLevel(latest) > silenceThreshold) {
            if (!heardAudio) {
              heardAudio = true;
              this.onDiagHandler?.('first audio detected — silence countdown begins');
            }
            lastSoundTime = clockNow();
          }
        }

        // Early exit if no audio arrives within noAudioTimeout
        if (!heardAudio && elapsed > noAudioTimeout) {
          clearInterval(checkInterval);
          this.onDiagHandler?.(`no audio detected after ${noAudioTimeout}ms, stopping early`);
          resolve(this.stop());
          return;
        }

        // Only apply silence timeout AFTER first audio detected
        if (heardAudio && clockNow() - lastSoundTime > silenceTimeout) {
          clearInterval(checkInterval);
          resolve(this.stop());
        }
      }, 200);
    });
  }

  /**
   * Subscribe to real-time audio chunks as they arrive.
   */
  onData(handler: (chunk: AudioChunk) => void): void {
    this.onChunkHandler = handler;
  }

  /**
   * Subscribe to diagnostic messages (for --verbose).
   */
  onDiag(handler: (msg: string) => void): void {
    this.onDiagHandler = handler;
  }

  /**
   * Clean up: remove binding handler.
   */
  async teardown(): Promise<void> {
    if (this.capturing) {
      await this.stop();
    }
    if (this.bindingHandler) {
      this.cdp.off('Runtime.bindingCalled', this.bindingHandler);
      this.bindingHandler = null;
    }
    this.onChunkHandler = undefined;
    this.onDiagHandler = undefined;
    this.injected = false;
  }

  /**
   * Use CDP Runtime.queryObjects to find RTCPeerConnection instances
   * that were created before our override was injected, and tap their audio tracks.
   */
  private async discoverExistingPeerConnections(): Promise<void> {
    try {
      const protoResult = await this.cdp.send<{
        result: { objectId?: string };
      }>('Runtime.evaluate', {
        expression: 'typeof RTCPeerConnection !== "undefined" ? RTCPeerConnection.prototype : null',
        returnByValue: false,
      });

      const protoId = protoResult.result.objectId;
      if (!protoId) return;

      const queryResult = await this.cdp.send<{
        objects: { objectId: string };
      }>('Runtime.queryObjects', {
        prototypeObjectId: protoId,
      });

      const arrayId = queryResult.objects.objectId;
      if (!arrayId) return;

      const propsResult = await this.cdp.send<{
        result: Array<{ name: string; value?: { objectId?: string } }>;
      }>('Runtime.getProperties', {
        objectId: arrayId,
        ownProperties: true,
      });

      let tapped = 0;
      for (const prop of propsResult.result) {
        if (prop.name === 'length' || prop.name === '__proto__') continue;
        const pcObjectId = prop.value?.objectId;
        if (!pcObjectId) continue;

        await this.cdp.send('Runtime.callFunctionOn', {
          objectId: pcObjectId,
          functionDeclaration:
            'function() { if (window.__bpAudioOutput && window.__bpAudioOutput.tapPC) { return window.__bpAudioOutput.tapPC(this); } return false; }',
          returnByValue: true,
        });
        tapped++;
      }

      if (tapped > 0) {
        this.onDiagHandler?.(`retroactively discovered ${tapped} existing RTCPeerConnection(s)`);
      }

      await this.cdp.send('Runtime.releaseObject', { objectId: arrayId });
      await this.cdp.send('Runtime.releaseObject', { objectId: protoId });
    } catch {
      // Non-critical — if queryObjects isn't supported or fails, continue without it
    }
  }

  private handleAudioData(payload: string): void {
    try {
      const message = parseJson(payload);
      if (isRecord(message) && typeof message['diag'] === 'string') {
        this.onDiagHandler?.(message['diag']);
        return;
      }
      const data = decodeObject(message, {
        left: jsonString,
        right: jsonString,
        sampleRate: jsonNumber,
        samples: jsonNumber,
      });

      const leftBytes = base64ToBuffer(data.left);
      const rightBytes = base64ToBuffer(data.right);
      const chunk: AudioChunk = {
        left: new Float32Array(leftBytes.buffer),
        right: new Float32Array(rightBytes.buffer),
        sampleRate: data.sampleRate,
        samples: data.samples,
        timestamp: clockNow(),
      };

      this.chunks.push(chunk);

      // Emit chunk diagnostic
      if (this.onDiagHandler) {
        const rms = chunkLevel(chunk);
        const label = rms > 0.01 ? 'audio' : 'silence';
        this.onDiagHandler(`chunk: ${chunk.samples} samples, RMS=${rms.toFixed(4)} (${label})`);
      }

      // Track first non-silent chunk
      if (this.firstChunkTime === null) {
        if (chunkLevel(chunk) > 0.001) {
          this.firstChunkTime = clockNow();
        }
      }

      this.onChunkHandler?.(chunk);
    } catch {
      // Ignore malformed payloads
    }
  }

  private mergeChunks(): CaptureResult {
    if (this.chunks.length === 0) {
      return emptyCaptureResult();
    }

    // Group chunks by sample rate
    const byRate = new Map<number, AudioChunk[]>();
    for (const chunk of this.chunks) {
      const rate = chunk.sampleRate;
      if (!byRate.has(rate)) byRate.set(rate, []);
      byRate.get(rate)!.push(chunk);
    }

    // Pick the best sample rate group:
    // Prefer the group with the most non-silent audio content, then the loudest
    let bestRate = this.chunks[0]!.sampleRate;
    let bestNonSilentSamples = 0;
    let bestLevel = 0;

    for (const [rate, chunks] of byRate) {
      let nonSilentSamples = 0;
      let level = 0;
      for (const chunk of chunks) {
        level = Math.max(level, chunkLevel(chunk));
        if (chunkLevel(chunk) > 0.01) {
          nonSilentSamples += chunk.left.length;
        }
      }
      if (
        nonSilentSamples > bestNonSilentSamples ||
        (nonSilentSamples === bestNonSilentSamples && level > bestLevel)
      ) {
        bestNonSilentSamples = nonSilentSamples;
        bestLevel = level;
        bestRate = rate;
      }
    }

    // Merge only chunks from the best rate group
    const bestChunks = byRate.get(bestRate)!;
    let totalLen = 0;
    for (const chunk of bestChunks) {
      totalLen += chunk.left.length;
    }

    const left = new Float32Array(totalLen);
    const right = new Float32Array(totalLen);
    let offset = 0;
    for (const chunk of bestChunks) {
      left.set(chunk.left, offset);
      right.set(chunk.right, offset);
      offset += chunk.left.length;
    }

    if (byRate.size > 1) {
      this.onDiagHandler?.(
        `mergeChunks: ${byRate.size} sample rates detected, using ${bestRate}Hz (${bestNonSilentSamples} non-silent samples)`
      );
    }

    return {
      left,
      right,
      sampleRate: bestRate,
      durationMs: (totalLen / bestRate) * 1000,
      chunkCount: bestChunks.length,
    };
  }
}

/** RMS of the louder channel, so sound on one side only still counts. */
function chunkLevel(chunk: AudioChunk): number {
  return Math.max(calculateRMS(chunk.left), calculateRMS(chunk.right));
}

function emptyCaptureResult(): CaptureResult {
  return {
    left: new Float32Array(0),
    right: new Float32Array(0),
    sampleRate: 48000,
    durationMs: 0,
    chunkCount: 0,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
