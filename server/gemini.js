const { GoogleGenAI, Type } = require("@google/genai");
const {
  CALL_STATUSES,
  DEFAULT_GEMINI_TIMEOUT_MS,
  FALLBACK_MODELS,
  NON_CONNECTED_STATUSES,
  TEXT_MODEL_PRIORITY,
  resolveLanguage,
} = require("./config");
const { classifyOfflineFromTranscript } = require("./offlineClassifier");

const CALL_ANALYSIS_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    conversation_occurred: {
      type: Type.BOOLEAN,
      description:
        "True only if a real two-way human conversation occurred. False for ringing tones, silence, carrier/IVR messages, voicemail greetings, busy tones, switched off, not reachable, or instant disconnect without discussion.",
    },
    detected_status: {
      type: Type.STRING,
      enum: CALL_STATUSES,
      description: "Exact detected call status from the allowed list.",
    },
    summary: {
      type: Type.STRING,
      description:
        "Concise 1-2 line summary of the Hindi/Hinglish call in the selected output language. Empty or brief status note if no conversation occurred.",
    },
    action_item: {
      type: Type.STRING,
      description:
        "Optional next step or follow-up action if mentioned in the call, otherwise empty string.",
    },
  },
  required: [
    "conversation_occurred",
    "detected_status",
    "summary",
    "action_item",
  ],
};

function getLanguageInstruction(language) {
  switch (language) {
    case "Hindi":
      return 'Write "summary" and "action_item" in clear, concise Hindi using Devanagari script (1-2 lines max).';
    case "Hinglish":
      return 'Write "summary" and "action_item" in clear, natural Roman-script Hinglish (1-2 lines max, e.g., "Client ne bola kal payment transfer karenge.").';
    case "English":
    default:
      return 'Write "summary" and "action_item" in clear, concise English (1-2 lines max), accurately translating Hindi/Hinglish speech and preserving key names, dates, and amounts.';
  }
}

function buildAnalysisPrompt({ language = "English", phoneNumber = "" } = {}) {
  const safeLanguage = resolveLanguage(language) || "English";
  const phoneHint = phoneNumber
    ? `Context: Call placed to phone number "${String(phoneNumber).trim()}".`
    : "";

  return [
    "You are an expert Indian business call analyst listening to audio recorded from a PC microphone while a phone call is played on speakerphone.",
    "Speakers commonly speak Hindi, Hinglish (Hindi + English mix), or Indian English, and audio may also contain Indian telecom ringtones, busy signals, silence, or IVR/carrier announcements.",
    phoneHint,
    "",
    "Classification rules (CRITICAL):",
    "1. Set conversation_occurred = false whenever there is NO real two-way human conversation. Specifically:",
    '   - Ringing tones only, silence, background noise, or carrier message like "Aap jis vyakti ko call kar rahe hain woh uttar nahi de rahe hain" / "not answering" -> detected_status = "No Answer"',
    '   - Rapid busy beeps or carrier message like "number vyast hai" / "aapke dwara dial kiya gaya number abhi vyast hai" / "busy on another call" -> detected_status = "Busy"',
    '   - Carrier message like "number abhi switched off hai" / "mobile band hai" / "power off" -> detected_status = "Switched Off"',
    '   - Carrier message like "sampark kshetra se bahar" / "out of coverage area" / "not reachable" / "network kshetra se bahar" -> detected_status = "Not Reachable"',
    '   - Automated voicemail greeting or beep to leave a message -> detected_status = "Voicemail"',
    '   - Automated wrong/invalid number announcement OR recipient only says "wrong number" and hangs up -> detected_status = "Wrong Number"',
    '   - Recipient only says they cannot talk right now (e.g., "abhi meeting mein hoon, baad mein call karo") with no substantive topic discussed -> detected_status = "Call Back Later"',
    '2. Set conversation_occurred = true ONLY when an actual two-way conversation occurred (e.g., discussing payment, order, delivery, pricing, appointment, inquiry, or status update). Set detected_status = "Connected".',
    "",
    "Summary rules:",
    `- ${getLanguageInstruction(safeLanguage)}`,
    '- Keep "summary" crisp and factual (1-2 lines). If conversation_occurred is false, keep "summary" as "" (or a brief 3-5 word cue like "Carrier busy announcement") and "action_item" as "" unless an explicit callback time was requested.',
    '- Populate "action_item" only if a clear next step/follow-up was mentioned; otherwise set "action_item" to "".',
    "",
    "Return strictly valid JSON matching the configured schema.",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildTranscriptAnalysisPrompt({
  transcript,
  segments = [],
  detectedLanguage = "",
  durationSec = 0,
  speechDurationSec = 0,
  language = "English",
  phoneNumber = "",
}) {
  const safeLanguage = resolveLanguage(language) || "English";
  const phoneHint = phoneNumber
    ? `Context: Call placed to phone number "${String(phoneNumber).trim()}".`
    : "";

  const segmentLines = Array.isArray(segments) && segments.length > 0
    ? segments.map((s) => `[${s.start}s - ${s.end}s] ${s.text}`).join("\n")
    : transcript;

  return [
    "You are an expert Indian business call analyst.",
    "Below is the local speech-to-text transcript (from Hindi/Hinglish/Indian English speakerphone audio) with timestamps.",
    phoneHint,
    `Audio duration: ${durationSec}s | Detected speech: ${speechDurationSec}s | Whisper detected language: ${detectedLanguage || "unknown"}`,
    "",
    "Transcript:",
    segmentLines,
    "",
    "Classification rules (CRITICAL):",
    "1. Set conversation_occurred = false whenever there is NO real two-way human conversation. Specifically:",
    '   - Carrier/IVR messages like "number vyast hai" / "busy" -> "Busy"',
    '   - "switched off" / "mobile band hai" -> "Switched Off"',
    '   - "sampark kshetra se bahar" / "out of coverage" / "not reachable" -> "Not Reachable"',
    '   - "uttar nahi de rahe" / "not answering" / garbled noise -> "No Answer"',
    '   - "voicemail" / "leave a message after the beep" -> "Voicemail"',
    '   - "wrong number" / "galat number" -> "Wrong Number"',
    '   - Recipient only says "busy hoon baad mein call karo" / "call back later" with no real topic discussed -> "Call Back Later"',
    '2. Set conversation_occurred = true ONLY when an actual two-way conversation or clear customer message/update happened. Set detected_status = "Connected".',
    "",
    "Summary rules:",
    `- ${getLanguageInstruction(safeLanguage)}`,
    '- Keep "summary" crisp and factual (1-2 lines). If conversation_occurred is false, provide a brief 3-6 word reason or "".',
    '- Populate "action_item" only if a clear follow-up step was mentioned; otherwise "".',
    '- Return strict JSON with keys: "conversation_occurred" (boolean), "detected_status" (one of Connected, No Answer, Busy, Switched Off, Not Reachable, Voicemail, Call Back Later, Wrong Number), "summary" (string), "action_item" (string).',
  ]
    .filter(Boolean)
    .join("\n");
}

function normalizeAnalysisResult(rawResult) {
  const obj = rawResult && typeof rawResult === "object" ? rawResult : {};
  const conversationOccurred = Boolean(obj.conversation_occurred);

  let detectedStatus =
    typeof obj.detected_status === "string" ? obj.detected_status.trim() : "";

  const matchedStatus = CALL_STATUSES.find(
    (status) => status.toLowerCase() === detectedStatus.toLowerCase()
  );
  detectedStatus = matchedStatus || "";

  if (conversationOccurred) {
    detectedStatus = "Connected";
  } else if (!detectedStatus || !NON_CONNECTED_STATUSES.includes(detectedStatus)) {
    detectedStatus = "No Answer";
  }

  const summary =
    typeof obj.summary === "string" ? obj.summary.trim().replace(/\s+/g, " ") : "";
  const actionItem =
    typeof obj.action_item === "string"
      ? obj.action_item.trim().replace(/\s+/g, " ")
      : "";

  return {
    conversation_occurred: conversationOccurred,
    detected_status: detectedStatus,
    summary,
    action_item: actionItem,
  };
}

function getModelRequestConfig(model, timeoutMs) {
  const config = {
    responseMimeType: "application/json",
    responseSchema: CALL_ANALYSIS_SCHEMA,
    temperature: 0.1,
  };

  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    config.abortSignal = AbortSignal.timeout(timeoutMs);
  }

  if (model === "gemini-3.8-flash" || model === "gemini-4-hydrogen") {
    config.thinkingConfig = { thinkingLevel: "LOW" };
  } else if (model === "gemini-3-flash-preview") {
    config.thinkingConfig = { thinkingLevel: "MINIMAL" };
  }

  return config;
}

function extractErrorStatus(err) {
  const numeric = Number(err?.status || err?.statusCode || 0);
  if (numeric >= 400 && numeric < 600) {
    return numeric;
  }
  const name = String(err?.name || "");
  const message = String(err?.message || "");
  if (/too many requests|\b429\b|resource_exhausted|quota/i.test(message)) {
    return 429;
  }
  if (/service unavailable|\b503\b|high demand|overloaded/i.test(message)) {
    return 503;
  }
  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /gateway timeout|\b504\b|timed out|aborted/i.test(message)
  ) {
    return 504;
  }
  if (/bad gateway|\b502\b/i.test(message)) {
    return 502;
  }
  if (/request timeout|\b408\b/i.test(message)) {
    return 408;
  }
  if (/not found|\b404\b/i.test(message)) {
    return 404;
  }
  if (/internal server error|\b500\b/i.test(message)) {
    return 500;
  }
  return 0;
}

function isRetryableModelFailure(err) {
  const status = extractErrorStatus(err);
  if ([404, 408, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  const name = String(err?.name || "");
  const message = String(err?.message || "");
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    /retryable http error|too many requests|gateway timeout|service unavailable|bad gateway|request timeout|timeout|aborted|high demand|temporarily|unavailable|overloaded|quota|rate limit|resource_exhausted|econnreset|etimedout|fetch failed/i.test(
      message
    )
  );
}

const modelCooldowns = new Map();

function clearModelCooldowns() {
  modelCooldowns.clear();
}

function isModelInCooldown(cacheKey) {
  const until = modelCooldowns.get(cacheKey);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldowns.delete(cacheKey);
    return false;
  }
  return true;
}

function markModelCooldown(cacheKey, err) {
  const status = extractErrorStatus(err);
  const durationMs = status === 429 ? 60000 : 90000;
  modelCooldowns.set(cacheKey, Date.now() + durationMs);
}

function orderCandidatesWithCooldown(candidates, keyTag, useCooldowns) {
  if (!useCooldowns) {
    return candidates;
  }
  const ready = [];
  const cooled = [];
  for (const model of candidates) {
    if (isModelInCooldown(`${keyTag}:${model}`)) {
      cooled.push(model);
    } else {
      ready.push(model);
    }
  }
  // Prefer non-cooled models first; only fall back to cooled models if all are cooled
  return ready.length > 0 ? [...ready, ...cooled] : candidates;
}

function createGeminiClient(apiKey, timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: timeoutMs,
      retryOptions: { attempts: 1 },
    },
  });
}

async function generateWithSingleModel({
  client,
  model,
  contents,
  timeoutMs,
}) {
  const response = await client.models.generateContent({
    model,
    contents,
    config: getModelRequestConfig(model, timeoutMs),
  });

  const rawText = typeof response?.text === "string" ? response.text : "";
  if (!rawText.trim()) {
    throw new Error("Gemini returned an empty response.");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse Gemini JSON output: ${err.message}`);
  }

  return normalizeAnalysisResult(parsed);
}

async function callGroqTextSummarizer({ prompt, groqApiKey, timeoutMs = 15000 }) {
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${groqApiKey}`,
    },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "Return ONLY valid JSON with keys: conversation_occurred (boolean), detected_status (string), summary (string), action_item (string).",
        },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error?.message || `Groq API HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content || "";
  return normalizeAnalysisResult(JSON.parse(content));
}

async function callGroqAudioTranscription({
  audioBuffer,
  mimeType = "audio/wav",
  groqApiKey,
  timeoutMs = 20000,
}) {
  const ext = mimeType === "audio/ogg" ? "ogg" : "wav";
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: mimeType }), `call.${ext}`);
  form.append("model", "whisper-large-v3-turbo");
  form.append("response_format", "verbose_json");

  const response = await fetch(
    "https://api.groq.com/openai/v1/audio/transcriptions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error?.message || `Groq Whisper HTTP ${response.status}`
    );
    err.status = response.status;
    throw err;
  }

  const rawSegments = Array.isArray(data.segments) ? data.segments : [];
  let speechDurationSec = 0;
  const segments = rawSegments
    .filter((s) => (s.text || "").trim())
    .map((s) => {
      const start = Number(s.start || 0);
      const end = Number(s.end || 0);
      speechDurationSec += Math.max(0, end - start);
      return {
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        text: String(s.text).trim(),
        noSpeechProb: Number(s.no_speech_prob || 0),
      };
    });

  return {
    transcript: String(data.text || "").trim(),
    detectedLanguage: data.language || "unknown",
    durationSec: Number(Number(data.duration || 0).toFixed(2)),
    speechDurationSec: Number(speechDurationSec.toFixed(2)),
    rms: null,
    segmentCount: segments.length,
    segments,
  };
}

async function summarizeTranscriptWithCloudOrOffline({
  transcription,
  language = "English",
  phoneNumber = "",
  requestedModel = "gemini-3.8-flash",
  apiKeys = [],
  groqApiKey = "",
  aiClient,
  timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS,
  enableFallback = true,
}) {
  // 1. Short-circuit completely free if no speech was detected by local Whisper VAD
  const offlinePrecheck = classifyOfflineFromTranscript(transcription);
  if (offlinePrecheck.localOnly) {
    return {
      analysis: {
        conversation_occurred: offlinePrecheck.conversation_occurred,
        detected_status: offlinePrecheck.detected_status,
        summary: offlinePrecheck.summary,
        action_item: offlinePrecheck.action_item,
      },
      modelUsed: "local-whisper-vad",
      fallbackUsed: false,
      transcript: transcription.transcript || "",
    };
  }

  const prompt = buildTranscriptAnalysisPrompt({
    transcript: transcription.transcript,
    segments: transcription.segments,
    detectedLanguage: transcription.detectedLanguage,
    durationSec: transcription.durationSec,
    speechDurationSec: transcription.speechDurationSec,
    language,
    phoneNumber,
  });

  // Prefer fast Lite text models first in hybrid mode to protect free quotas, or user-picked model if not 3.8-flash
  const baseModels =
    requestedModel && requestedModel !== "gemini-3.8-flash"
      ? [requestedModel, ...TEXT_MODEL_PRIORITY.filter((m) => m !== requestedModel)]
      : TEXT_MODEL_PRIORITY;
  const candidateModels = enableFallback ? baseModels : [baseModels[0]];

  const clientsToTry = aiClient
    ? [{ client: aiClient, keyLabel: "injected" }]
    : apiKeys.map((k, idx) => ({
        client: createGeminiClient(k, timeoutMs),
        keyLabel: `key#${idx + 1}`,
      }));

  const useCooldowns = !aiClient;

  // 2. Try free text-only Gemini across keys & models (~100 tokens/call)
  for (let kIdx = 0; kIdx < clientsToTry.length; kIdx++) {
    const { client, keyLabel } = clientsToTry[kIdx];
    const orderedModels = orderCandidatesWithCooldown(
      candidateModels,
      `text:${kIdx}`,
      useCooldowns
    );
    for (const candidateModel of orderedModels) {
      const attemptTimeout =
        enableFallback &&
        (candidateModel === "gemini-3.8-flash" ||
          candidateModel === "gemini-4-hydrogen")
          ? Math.min(timeoutMs, 12000)
          : timeoutMs;
      try {
        const analysis = await generateWithSingleModel({
          client,
          model: candidateModel,
          contents: [prompt],
          timeoutMs: attemptTimeout,
        });
        return {
          analysis,
          modelUsed: `whisper+${candidateModel}`,
          fallbackUsed: candidateModel !== requestedModel,
          transcript: transcription.transcript,
        };
      } catch (err) {
        if (!isRetryableModelFailure(err)) {
          throw err;
        }
        if (useCooldowns) {
          markModelCooldown(`text:${kIdx}:${candidateModel}`, err);
        }
        console.warn(
          `[Hybrid Text Gemini] ${keyLabel}/${candidateModel} failed (${extractErrorStatus(err) || err?.name}): ${err?.message?.slice(0, 100)}`
        );
      }
    }
  }

  // 3. Optional free Groq text backup if configured
  if (groqApiKey) {
    try {
      const analysis = await callGroqTextSummarizer({
        prompt,
        groqApiKey,
        timeoutMs,
      });
      return {
        analysis,
        modelUsed: "whisper+groq-llama-3.3-70b",
        fallbackUsed: true,
        transcript: transcription.transcript,
      };
    } catch (err) {
      console.warn(`[Hybrid Groq Fallback] Failed: ${err?.message}`);
    }
  }

  // 4. Zero-fail offline classifier + transcript fallback when all free cloud quotas are exhausted
  return {
    analysis: {
      conversation_occurred: offlinePrecheck.conversation_occurred,
      detected_status: offlinePrecheck.detected_status,
      summary: offlinePrecheck.summary,
      action_item: offlinePrecheck.action_item,
    },
    modelUsed: "whisper+offline-fallback",
    fallbackUsed: true,
    transcript: transcription.transcript,
  };
}

async function analyzeCallAudioWithMeta({
  audioBuffer,
  mimeType,
  language = "English",
  model = "gemini-3.8-flash",
  phoneNumber = "",
  apiKey,
  apiKeys,
  aiClient,
  timeoutMs = DEFAULT_GEMINI_TIMEOUT_MS,
  enableFallback = true,
}) {
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new Error("Audio buffer is empty.");
  }

  const prompt = buildAnalysisPrompt({ language, phoneNumber });
  const base64Audio = audioBuffer.toString("base64");

  const candidates = enableFallback
    ? [model, ...FALLBACK_MODELS.filter((m) => m !== model)]
    : [model];

  const keyList = Array.isArray(apiKeys) && apiKeys.length > 0 ? apiKeys : apiKey ? [apiKey] : [];
  const clientsToTry = aiClient
    ? [{ client: aiClient }]
    : keyList.map((k) => ({ client: createGeminiClient(k, timeoutMs) }));
  const useCooldowns = !aiClient;

  let lastError = null;
  for (let kIdx = 0; kIdx < clientsToTry.length; kIdx++) {
    const { client } = clientsToTry[kIdx];
    const orderedModels = orderCandidatesWithCooldown(
      candidates,
      `audio:${kIdx}`,
      useCooldowns
    );
    for (let i = 0; i < orderedModels.length; i++) {
      const candidateModel = orderedModels[i];
      const attemptTimeout =
        enableFallback &&
        (candidateModel === "gemini-3.8-flash" ||
          candidateModel === "gemini-4-hydrogen")
          ? Math.min(timeoutMs, 12000)
          : timeoutMs;
      try {
        const analysis = await generateWithSingleModel({
          client,
          model: candidateModel,
          contents: [
            {
              inlineData: {
                mimeType,
                data: base64Audio,
              },
            },
            prompt,
          ],
          timeoutMs: attemptTimeout,
        });
        return {
          analysis,
          requestedModel: model,
          modelUsed: candidateModel,
          fallbackUsed: candidateModel !== model,
        };
      } catch (err) {
        lastError = err;
        if (useCooldowns && isRetryableModelFailure(err)) {
          markModelCooldown(`audio:${kIdx}:${candidateModel}`, err);
        }
        const hasMore =
          i < orderedModels.length - 1 || kIdx < clientsToTry.length - 1;
        if (!hasMore || !isRetryableModelFailure(err)) {
          throw err;
        }
        console.warn(
          `[Gemini Fallback] Model "${candidateModel}" failed (${extractErrorStatus(err) || err?.name}: ${err?.message?.slice(0, 120)}). Trying next fallback...`
        );
      }
    }
  }

  throw lastError || new Error("No Gemini API key configured.");
}

async function analyzeCallAudio(params) {
  const { analysis } = await analyzeCallAudioWithMeta(params);
  return analysis;
}

module.exports = {
  CALL_ANALYSIS_SCHEMA,
  buildAnalysisPrompt,
  buildTranscriptAnalysisPrompt,
  normalizeAnalysisResult,
  analyzeCallAudio,
  analyzeCallAudioWithMeta,
  summarizeTranscriptWithCloudOrOffline,
  callGroqAudioTranscription,
  extractErrorStatus,
  isRetryableModelFailure,
  clearModelCooldowns,
};
