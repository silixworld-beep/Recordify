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
    result[offsetResult] = count > 0 ? accum / count : buffer[Math.min(offsetBuffer, buffer.length - 1)];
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

  // RIFF chunk descriptor
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, "WAVE");

  // fmt sub-chunk
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true); // ByteRate
  view.setUint16(32, numChannels * bytesPerSample, true); // BlockAlign
  view.setUint16(34, bitsPerSample, true);

  // data sub-chunk
  writeAscii(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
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
  const effectiveRate =
    inputSampleRate && inputSampleRate > targetSampleRate
      ? targetSampleRate
      : inputSampleRate || targetSampleRate;
  const resampled = downsampleFloat32Buffer(merged, inputSampleRate, effectiveRate);
  const wavBytes = encodeWavBytesFromFloat32(resampled, effectiveRate);
  return {
    blob: new Blob([wavBytes], { type: "audio/wav" }),
    sampleRate: effectiveRate,
    sampleCount: resampled.length,
    durationMs: Math.round((resampled.length / effectiveRate) * 1000),
  };
}

export function createWavRecorder({ onLevel, onError } = {}) {
  let mediaStream = null;
  let audioContext = null;
  let sourceNode = null;
  let processorNode = null;
  let analyserNode = null;
  let muteGainNode = null;
  let rafId = null;
  let chunks = [];
  let startedAt = 0;
  let isRecording = false;
  let inputSampleRate = 48000;

  function cleanup() {
    isRecording = false;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (processorNode) {
      processorNode.onaudioprocess = null;
      try {
        processorNode.disconnect();
      } catch {
        // Ignore already disconnected
      }
      processorNode = null;
    }
    if (analyserNode) {
      try {
        analyserNode.disconnect();
      } catch {
        // Ignore
      }
      analyserNode = null;
    }
    if (muteGainNode) {
      try {
        muteGainNode.disconnect();
      } catch {
        // Ignore
      }
      muteGainNode = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Ignore
      }
      sourceNode = null;
    }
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
    // Boost gentle mic RMS into a clear 0..100 UI scale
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
        // Disable noiseSuppression so ringtones and carrier IVR voices stay intact; keep autoGainControl for speakerphone clarity.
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

      processorNode = audioContext.createScriptProcessor(4096, 1, 1);
      muteGainNode = audioContext.createGain();
      muteGainNode.gain.value = 0;

      processorNode.onaudioprocess = (event) => {
        if (!isRecording) {
          return;
        }
        const channelData = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(channelData));
      };

      sourceNode.connect(analyserNode);
      analyserNode.connect(processorNode);
      processorNode.connect(muteGainNode);
      muteGainNode.connect(audioContext.destination);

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
