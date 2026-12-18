const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

dotenv.config({ path: path.resolve(__dirname, "..", ".env") });

const ALLOWED_MODELS = [
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
];
const FALLBACK_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-4-hydrogen",
];
// Text-only summaries work fast and stay well within free-tier RPM/RPD on Lite models first
const TEXT_MODEL_PRIORITY = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
];

const DEFAULT_MODEL = "gemini-3.8-flash";
const DEFAULT_GEMINI_TIMEOUT_MS = 15000;
const ALLOWED_PIPELINES = ["auto", "hybrid", "gemini-audio"];

const CALL_STATUSES = [
  "Connected",
  "No Answer",
  "Busy",
  "Switched Off",
  "Not Reachable",
  "Voicemail",
  "Call Back Later",
  "Wrong Number",
];

const NON_CONNECTED_STATUSES = CALL_STATUSES.filter((s) => s !== "Connected");

const SUPPORTED_LANGUAGES = ["English", "Hindi", "Hinglish"];

const MIME_ALIASES = {
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/ogg": "audio/ogg",
  "application/ogg": "audio/ogg",
};

function normalizeAudioMimeType(rawMimeType) {
  if (!rawMimeType || typeof rawMimeType !== "string") {
    return null;
  }
  const base = rawMimeType.split(";")[0].trim().toLowerCase();
  return MIME_ALIASES[base] || null;
}

function resolveModel(requestedModel, envDefaultModel = process.env.GEMINI_MODEL) {
  const candidate =
    typeof requestedModel === "string" && requestedModel.trim()
      ? requestedModel.trim()
      : typeof envDefaultModel === "string" && envDefaultModel.trim()
        ? envDefaultModel.trim()
        : DEFAULT_MODEL;

  if (ALLOWED_MODELS.includes(candidate)) {
    return candidate;
  }
  return null;
}

function resolveLanguage(requestedLanguage) {
  if (typeof requestedLanguage !== "string" || !requestedLanguage.trim()) {
    return "English";
  }
  const found = SUPPORTED_LANGUAGES.find(
    (lang) => lang.toLowerCase() === requestedLanguage.trim().toLowerCase()
  );
  return found || null;
}

function resolvePipeline(requestedPipeline, envPipeline = process.env.ANALYSIS_MODE) {
  const candidate =
    typeof requestedPipeline === "string" && requestedPipeline.trim()
      ? requestedPipeline.trim().toLowerCase()
      : typeof envPipeline === "string" && envPipeline.trim()
        ? envPipeline.trim().toLowerCase()
        : "auto";

  if (ALLOWED_PIPELINES.includes(candidate)) {
    return candidate;
  }
  return null;
}

function parseGeminiApiKeys() {
  const list = [];
  const multi = process.env.GEMINI_API_KEYS || "";
  for (const part of multi.split(",")) {
    const k = part.trim();
    if (k && k !== "your_gemini_api_key_here" && !list.includes(k)) {
      list.push(k);
    }
  }
  const single = (process.env.GEMINI_API_KEY || "").trim();
  if (single && single !== "your_gemini_api_key_here" && !list.includes(single)) {
    list.unshift(single);
  }
  return list;
}

function resolvePythonBin() {
  if (process.env.PYTHON_BIN && fs.existsSync(process.env.PYTHON_BIN)) {
    return process.env.PYTHON_BIN;
  }
  const winVenv = path.resolve(__dirname, "..", ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winVenv)) {
    return winVenv;
  }
  const unixVenv = path.resolve(__dirname, "..", ".venv", "bin", "python");
  if (fs.existsSync(unixVenv)) {
    return unixVenv;
  }
  return null;
}

function getConfig() {
  const geminiApiKeys = parseGeminiApiKeys();
  const geminiApiKey = geminiApiKeys[0] || "";
  const groqApiKey = (process.env.GROQ_API_KEY || "").trim();

  const defaultModel = resolveModel(null, process.env.GEMINI_MODEL) || DEFAULT_MODEL;
  const defaultPipeline = resolvePipeline(null, process.env.ANALYSIS_MODE) || "auto";
  const port = Number(process.env.PORT || process.env.BACKEND_PORT || 3001);
  const host =
    process.env.HOST ||
    (process.env.RENDER || process.env.PORT || process.env.NODE_ENV === "production"
      ? "0.0.0.0"
      : "127.0.0.1");
  const maxAudioMb = Number(process.env.MAX_AUDIO_MB || 25);
  const geminiTimeoutMs = Number(
    process.env.GEMINI_TIMEOUT_MS || DEFAULT_GEMINI_TIMEOUT_MS
  );
  const enableModelFallback =
    String(process.env.GEMINI_ENABLE_FALLBACK || "true").toLowerCase() !== "false";

  return {
    geminiApiKey,
    geminiApiKeys,
    groqApiKey,
    defaultModel,
    defaultPipeline,
    allowedModels: ALLOWED_MODELS,
    fallbackModels: FALLBACK_MODELS,
    textModelPriority: TEXT_MODEL_PRIORITY,
    allowedPipelines: ALLOWED_PIPELINES,
    pythonBin: resolvePythonBin(),
    whisperModel: (process.env.WHISPER_MODEL || "small").trim() || "small",
    whisperLanguage: (process.env.WHISPER_LANGUAGE || "auto").trim() || "auto",
    host,
    port: Number.isFinite(port) && port > 0 ? port : 3001,
    maxAudioBytes:
      (Number.isFinite(maxAudioMb) && maxAudioMb > 0 ? maxAudioMb : 25) * 1024 * 1024,
    geminiTimeoutMs:
      Number.isFinite(geminiTimeoutMs) && geminiTimeoutMs >= 3000
        ? geminiTimeoutMs
        : DEFAULT_GEMINI_TIMEOUT_MS,
    enableModelFallback,
  };
}

module.exports = {
  ALLOWED_MODELS,
  ALLOWED_PIPELINES,
  FALLBACK_MODELS,
  TEXT_MODEL_PRIORITY,
  DEFAULT_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  CALL_STATUSES,
  NON_CONNECTED_STATUSES,
  SUPPORTED_LANGUAGES,
  normalizeAudioMimeType,
  resolveModel,
  resolveLanguage,
  resolvePipeline,
  getConfig,
};
