export const TARGET_SAMPLE_RATE = 16000;

export function mergeFloat32Chunks(chunks) {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export function computeAudioStats(samples) {
  if (!samples || samples.length === 0) {
    return { peak: 0, rms: 0 };
  }
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSquares += samples[i] * samples[i];
  }
  return {
    peak,
    rms: Math.sqrt(sumSquares / samples.length),
  };
}

export function trimSilenceFromFloat32(
  samples,
  sampleRate = TARGET_SAMPLE_RATE,
  paddingSec = 0.35,
  threshold = 0.008
) {
  if (!samples || samples.length === 0) {
    return samples;
  }
  let firstActive = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= threshold) {
      firstActive = i;
      break;
    }
  }
  if (firstActive === -1) {
    // Entire recording is below threshold (quiet/silent): cap at 3s so it stays tiny
    const cap = Math.min(samples.length, Math.round(sampleRate * 3));
    return samples.subarray(0, cap);
  }

  let lastActive = firstActive;
  for (let i = samples.length - 1; i >= firstActive; i--) {
    if (Math.abs(samples[i]) >= threshold) {
      lastActive = i;
      break;
    }
  }

  const padSamples = Math.round(sampleRate * paddingSec);
  const start = Math.max(0, firstActive - padSamples);
  const end = Math.min(samples.length, lastActive + padSamples + 1);
  return samples.subarray(start, end);
}

export function downsampleFloat32Buffer(
  buffer,
  inputSampleRate,
  targetSampleRate = TARGET_SAMPLE_RATE
) {
  if (!buffer || buffer.length === 0) {
    return new Float32Array(0);
  }
  if (!inputSampleRate || inputSampleRate <= targetSampleRate) {
    return buffer instanceof Float32Array ? buffer : new Float32Array(buffer);
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(outputLength);

  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outputLength) {
    const nextOffsetBuffer = Math.min(
      buffer.length,
      Math.round((offsetResult + 1) * ratio)
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += buffer[i];
      count++;
    }
    result[offsetResult] =
      count > 0
        ? accum / count
        : buffer[Math.min(offsetBuffer, buffer.length - 1)];
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }

  return result;
}

export function encodeWavBytesFromFloat32(
  samples,
  sampleRate = TARGET_SAMPLE_RATE
) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const dataByteLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  function writeAscii(offset, text) {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  }

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, "WAVE");

  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitsPerSample, true);

  writeAscii(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 =
      clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export function encodeWavBlobFromChunks(
  chunks,
  inputSampleRate,
  targetSampleRate = TARGET_SAMPLE_RATE
) {
  const merged = mergeFloat32Chunks(chunks);
  const rawStats = computeAudioStats(merged);
  const effectiveRate =
    inputSampleRate && inputSampleRate > targetSampleRate
      ? targetSampleRate
      : inputSampleRate || targetSampleRate;
  const resampled = downsampleFloat32Buffer(merged, inputSampleRate, effectiveRate);
  const trimmed = trimSilenceFromFloat32(resampled, effectiveRate);
  const wavBytes = encodeWavBytesFromFloat32(trimmed, effectiveRate);

  return {
    blob: new Blob([wavBytes], { type: "audio/wav" }),
    sampleRate: effectiveRate,
    sampleCount: trimmed.length,
    durationMs: Math.round((trimmed.length / effectiveRate) * 1000),
    peak: rawStats.peak,
    rms: rawStats.rms,
  };
}

export function createWavRecorder({ onLevel, onError } = {}) {
  let mediaStream = null;
  let audioContext = null;
  let sourceNode = null;
  let workletNode = null;
  let legacyProcessorNode = null;
  let analyserNode = null;
  let muteGainNode = null;
  let rafId = null;
  let chunks = [];
  let startedAt = 0;
  let isRecording = false;
  let inputSampleRate = 48000;

  function disconnectSafe(node) {
    if (!node) return;
    try {
      node.disconnect();
    } catch {
      // Ignore already disconnected
    }
  }

  function cleanup() {
    isRecording = false;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (workletNode) {
      workletNode.port.onmessage = null;
      disconnectSafe(workletNode);
      workletNode = null;
    }
    if (legacyProcessorNode) {
      legacyProcessorNode.onaudioprocess = null;
      disconnectSafe(legacyProcessorNode);
      legacyProcessorNode = null;
    }
    disconnectSafe(analyserNode);
    analyserNode = null;
    disconnectSafe(muteGainNode);
    muteGainNode = null;
    disconnectSafe(sourceNode);
    sourceNode = null;

    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    if (audioContext) {
      const ctx = audioContext;
      audioContext = null;
      ctx.close().catch(() => {});
    }
    if (typeof onLevel === "function") {
      onLevel(0);
    }
  }

  function pumpMeter() {
    if (!isRecording || !analyserNode) {
      return;
    }
    const data = new Uint8Array(analyserNode.fftSize);
    analyserNode.getByteTimeDomainData(data);
    let sumSquares = 0;
    for (let i = 0; i < data.length; i++) {
      const normalized = (data[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / data.length);
    const level = Math.min(100, Math.round(rms * 320));
    if (typeof onLevel === "function") {
      onLevel(level);
    }
    rafId = requestAnimationFrame(pumpMeter);
  }

  async function start() {
    if (isRecording) {
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        "Microphone capture is unavailable in this host. Ensure HTTPS and microphone permissions are enabled."
      );
    }

    chunks = [];
    try {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: true,
          },
        });
      } catch {
        mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      audioContext = new AudioCtx();
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      inputSampleRate = audioContext.sampleRate || 48000;

      sourceNode = audioContext.createMediaStreamSource(mediaStream);
      analyserNode = audioContext.createAnalyser();
      analyserNode.fftSize = 1024;
      analyserNode.smoothingTimeConstant = 0.65;

      muteGainNode = audioContext.createGain();
      muteGainNode.gain.value = 0;

      let attachedWorklet = false;
      if (audioContext.audioWorklet && typeof AudioWorkletNode === "function") {
        try {
          await audioContext.audioWorklet.addModule("pcm-processor.js");
          workletNode = new AudioWorkletNode(audioContext, "pcm-capture-processor");
          workletNode.port.onmessage = (event) => {
            if (isRecording && event.data) {
              chunks.push(event.data);
            }
          };
          sourceNode.connect(analyserNode);
          analyserNode.connect(workletNode);
          workletNode.connect(muteGainNode);
          muteGainNode.connect(audioContext.destination);
          attachedWorklet = true;
        } catch {
          workletNode = null;
        }
      }

      if (!attachedWorklet && typeof audioContext.createScriptProcessor === "function") {
        legacyProcessorNode = audioContext.createScriptProcessor(4096, 1, 1);
        legacyProcessorNode.onaudioprocess = (event) => {
          if (!isRecording) {
            return;
          }
          const channelData = event.inputBuffer.getChannelData(0);
          chunks.push(new Float32Array(channelData));
        };
        sourceNode.connect(analyserNode);
        analyserNode.connect(legacyProcessorNode);
        legacyProcessorNode.connect(muteGainNode);
        muteGainNode.connect(audioContext.destination);
      }

      startedAt = Date.now();
      isRecording = true;
      pumpMeter();
    } catch (err) {
      cleanup();
      if (typeof onError === "function") {
        onError(err);
      }
      throw err;
    }
  }

  async function stop() {
    if (!isRecording) {
      return null;
    }
    const elapsedMs = Date.now() - startedAt;
    const capturedChunks = chunks.slice();
    const rate = inputSampleRate;
    chunks = [];
    cleanup();

    const encoded = encodeWavBlobFromChunks(capturedChunks, rate, TARGET_SAMPLE_RATE);
    return {
      blob: encoded.blob,
      mimeType: "audio/wav",
      sampleRate: encoded.sampleRate,
      durationMs: Math.max(elapsedMs, encoded.durationMs),
      peak: encoded.peak,
      rms: encoded.rms,
    };
  }

  function cancel() {
    chunks = [];
    cleanup();
  }

  return {
    start,
    stop,
    cancel,
    get recording() {
      return isRecording;
    },
  };
}
