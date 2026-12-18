import { isValidColumnLetter } from "./phone.js";

export const SETTINGS_STORAGE_KEY = "callSummarizer.settings.v1";
export const SELECTED_ROW_MODE = "__SELECTED_ROW__";
export const SELECTED_COL_MODE = "__SELECTED_COL__";

export const DEFAULT_SETTINGS = {
  phoneColumn: "A",
  summaryStartColumn: "C",
  language: "English",
  reviewBeforeWriting: true,
  model: "gemini-3.8-flash",
  pipeline: "auto",
};

const VALID_LANGUAGES = ["English", "Hindi", "Hinglish"];
const VALID_MODELS = [
  "gemini-3.8-flash",
  "gemini-4-hydrogen",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
];
const VALID_PIPELINES = ["auto", "hybrid", "gemini-audio"];

export function sanitizeSettings(raw = {}) {
  const phoneColRaw = typeof raw.phoneColumn === "string" ? raw.phoneColumn.trim() : "";
  const phoneColumn =
    phoneColRaw === SELECTED_ROW_MODE
      ? SELECTED_ROW_MODE
      : isValidColumnLetter(phoneColRaw)
        ? phoneColRaw.toUpperCase()
        : DEFAULT_SETTINGS.phoneColumn;

  const summaryColRaw =
    typeof raw.summaryStartColumn === "string" ? raw.summaryStartColumn.trim() : "";
  const summaryStartColumn =
    summaryColRaw === SELECTED_COL_MODE
      ? SELECTED_COL_MODE
      : isValidColumnLetter(summaryColRaw)
        ? summaryColRaw.toUpperCase()
        : DEFAULT_SETTINGS.summaryStartColumn;

  const language = VALID_LANGUAGES.includes(raw.language)
    ? raw.language
    : DEFAULT_SETTINGS.language;

  const reviewBeforeWriting =
    typeof raw.reviewBeforeWriting === "boolean"
      ? raw.reviewBeforeWriting
      : DEFAULT_SETTINGS.reviewBeforeWriting;

  const model = VALID_MODELS.includes(raw.model)
    ? raw.model
    : DEFAULT_SETTINGS.model;

  const pipeline = VALID_PIPELINES.includes(raw.pipeline)
    ? raw.pipeline
    : DEFAULT_SETTINGS.pipeline;

  return {
    phoneColumn,
    summaryStartColumn,
    language,
    reviewBeforeWriting,
    model,
    pipeline,
  };
}

let memoryFallback = { ...DEFAULT_SETTINGS };

export function loadSettings(storage = typeof localStorage !== "undefined" ? localStorage : null) {
  if (!storage) {
    return { ...memoryFallback };
  }
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return { ...memoryFallback };
    }
    const parsed = sanitizeSettings(JSON.parse(raw));
    memoryFallback = parsed;
    return parsed;
  } catch {
    return { ...memoryFallback };
  }
}

export function saveSettings(
  settings,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  const clean = sanitizeSettings(settings);
  memoryFallback = clean;
  if (storage) {
    try {
      storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // Ignore storage quota / tracking-prevention errors in restricted WebViews
    }
  }
  return clean;
}
