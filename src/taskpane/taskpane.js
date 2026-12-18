/* global Office */
import "./taskpane.css";
import { createWavRecorder } from "./audio/wavEncoder.js";
import {
  isExcelHostAvailable,
  readSelectedRowContext,
  registerWorksheetSelectionHandler,
  writeCallResultToExcel,
} from "./excel/excelService.js";
import { prepareCellWritePayload } from "./excel/excelPlanner.js";
import {
  isLikelyPhoneNumber,
  isValidColumnLetter,
  normalizePhoneNumber,
} from "./utils/phone.js";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  SELECTED_COL_MODE,
  SELECTED_ROW_MODE,
} from "./utils/settings.js";

const state = {
  settings: { ...DEFAULT_SETTINGS },
  recorder: null,
  timerInterval: null,
  keepAliveInterval: null,
  recordingStartedAt: 0,
  lastAnalysis: null,
  pendingRecording: null,
  whisperAvailable: false,
  lastAutoPopulatedPhone: "",
  phoneEditedManually: false,
  isAnalyzing: false,
  isWriting: false,
};

const els = {};

function cacheElements() {
  const ids = [
    "backendStatusPill",
    "toggleSettingsBtn",
    "settingsBody",
    "phoneColPreset",
    "phoneColCustom",
    "summaryColPreset",
    "summaryColCustom",
    "languageToggle",
    "pipelineSelect",
    "modelSelect",
    "reviewModeToggle",
    "reviewModeLabel",
    "excelContextBadge",
    "syncPhoneBtn",
    "phoneNumberInput",
    "clearPhoneBtn",
    "normalizedPhoneHint",
    "recordBtn",
    "recordBtnText",
    "timerDisplay",
    "micLevelPct",
    "micLevelBar",
    "cancelRecordBtn",
    "statusBanner",
    "retryAnalyzeBtn",
    "previewCard",
    "conversationBadge",
    "statusSelect",
    "summaryEditorGroup",
    "summaryTextarea",
    "actionItemGroup",
    "actionItemInput",
    "excelOutputPreview",
    "writeExcelBtn",
    "recentLogCard",
    "recentLogText",
  ];
  for (const id of ids) {
    els[id] = document.getElementById(id);
  }
}

function showBanner(type, message) {
  if (!message) {
    els.statusBanner.classList.add("hidden");
    els.statusBanner.textContent = "";
    return;
  }
  els.statusBanner.className = `status-banner ${type}`;
  els.statusBanner.textContent = message;
  els.statusBanner.classList.remove("hidden");
}

function formatDurationMMSS(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function renderSettingsToUI() {
  const {
    phoneColumn,
    summaryStartColumn,
    language,
    reviewBeforeWriting,
    model,
    pipeline,
  } = state.settings;

  const phonePresets = ["A", "B", "C", "D", SELECTED_ROW_MODE];
  if (phonePresets.includes(phoneColumn)) {
    els.phoneColPreset.value = phoneColumn;
    els.phoneColCustom.classList.add("hidden");
  } else {
    els.phoneColPreset.value = "__CUSTOM__";
    els.phoneColCustom.value = phoneColumn;
    els.phoneColCustom.classList.remove("hidden");
  }

  const summaryPresets = ["B", "C", "D", "E", SELECTED_COL_MODE];
  if (summaryPresets.includes(summaryStartColumn)) {
    els.summaryColPreset.value = summaryStartColumn;
    els.summaryColCustom.classList.add("hidden");
  } else {
    els.summaryColPreset.value = "__CUSTOM__";
    els.summaryColCustom.value = summaryStartColumn;
    els.summaryColCustom.classList.remove("hidden");
  }

  const langButtons = els.languageToggle.querySelectorAll(".seg-btn");
  langButtons.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.lang === language);
  });

  els.pipelineSelect.value = pipeline;
  els.modelSelect.value = model;
  els.reviewModeToggle.checked = reviewBeforeWriting;
  els.reviewModeLabel.textContent = reviewBeforeWriting
    ? "Review Before Writing"
    : "Instant Auto-Write";
}

function persistAndRenderSettings(partial) {
  state.settings = saveSettings({ ...state.settings, ...partial });
  renderSettingsToUI();
}

function updatePhoneHint() {
  const val = els.phoneNumberInput.value.trim();
  els.clearPhoneBtn.classList.toggle("hidden", !val);
  if (!val) {
    els.normalizedPhoneHint.textContent =
      "Duplicates matched automatically (ignores spaces, dashes, +91, leading 0).";
    return;
  }
  const normalized = normalizePhoneNumber(val);
  els.normalizedPhoneHint.textContent = normalized
    ? `Normalized match key: ${normalized}`
    : "Enter digits to enable duplicate row matching.";
}

async function syncPhoneFromExcelSelection({ force = false } = {}) {
  if (!isExcelHostAvailable()) {
    els.excelContextBadge.textContent = "Preview Mode (Outside Excel)";
    return;
  }

  try {
    const ctx = await readSelectedRowContext(state.settings);
    if (!ctx) {
      return;
    }

    els.excelContextBadge.textContent = `Row ${ctx.rowNumber} • Col ${ctx.colLetter}`;

    // Don't overwrite user's active recording or manually typed unsaved number unless forced
    if (!force && (state.recorder?.recording || state.phoneEditedManually)) {
      return;
    }

    if (state.settings.phoneColumn === SELECTED_ROW_MODE) {
      if (ctx.phoneValue && (force || isLikelyPhoneNumber(ctx.phoneValue))) {
        els.phoneNumberInput.value = ctx.phoneValue;
        state.lastAutoPopulatedPhone = ctx.phoneValue;
        state.phoneEditedManually = false;
      }
    } else if (isLikelyPhoneNumber(ctx.phoneValue) || ctx.phoneValue === "") {
      if (
        force ||
        els.phoneNumberInput.value.trim() === "" ||
        els.phoneNumberInput.value.trim() === state.lastAutoPopulatedPhone
      ) {
        els.phoneNumberInput.value = ctx.phoneValue;
        state.lastAutoPopulatedPhone = ctx.phoneValue;
        state.phoneEditedManually = false;
      }
    }

    updatePhoneHint();
  } catch (err) {
    els.excelContextBadge.textContent = "Excel Sync Error";
    console.warn("Selection read error:", err);
  }
}

function getPreviewAnalysisFromInputs() {
  const selectedStatus = els.statusSelect.value;
  const conversationOccurred = selectedStatus === "Connected";

  return {
    conversation_occurred: conversationOccurred,
    detected_status: selectedStatus || "",
    summary: els.summaryTextarea.value.trim(),
    action_item: els.actionItemInput.value.trim(),
  };
}

function updatePreviewCardVisuals() {
  const current = getPreviewAnalysisFromInputs();
  const isConnected = current.conversation_occurred;

  els.conversationBadge.textContent = isConnected
    ? "Conversation Connected"
    : "No Conversation";
  els.conversationBadge.className = isConnected
    ? "pill pill-success"
    : "pill pill-warning";

  els.summaryEditorGroup.classList.toggle("hidden", !isConnected);
  els.actionItemGroup.classList.toggle("hidden", !isConnected);

  const payload = prepareCellWritePayload(current, new Date());
  if (payload.conversationOccurred) {
    els.excelOutputPreview.textContent = `Excel Cell Output:\n${payload.cellValue}`;
  } else {
    const statusText = payload.cellValue ? `"${payload.cellValue}"` : "(blank)";
    els.excelOutputPreview.textContent =
      `Excel Cell Output: ${statusText}\n` +
      "In-cell dropdown attached: No Answer, Busy, Switched Off, Not Reachable, Call Back Later, Voicemail, Wrong Number";
  }
}

function populatePreviewCard(analysis) {
  state.lastAnalysis = analysis;
  const isConnected = Boolean(analysis.conversation_occurred);

  els.statusSelect.value = isConnected
    ? "Connected"
    : analysis.detected_status || "No Answer";
  els.summaryTextarea.value = analysis.summary || "";
  els.actionItemInput.value = analysis.action_item || "";

  updatePreviewCardVisuals();
  els.previewCard.classList.remove("hidden");
}

function setRecorderUIState(mode) {
  // mode: "idle" | "recording" | "analyzing"
  els.recordBtn.classList.remove("state-idle", "state-recording", "state-busy");
  if (mode === "recording") {
    els.recordBtn.classList.add("state-recording");
    els.recordBtnText.textContent = "Stop & Summarize";
    els.recordBtn.disabled = false;
    els.cancelRecordBtn.classList.remove("hidden");
  } else if (mode === "analyzing") {
    els.recordBtn.classList.add("state-busy");
    els.recordBtnText.textContent = "Analyzing with Gemini...";
    els.recordBtn.disabled = true;
    els.cancelRecordBtn.classList.add("hidden");
  } else {
    els.recordBtn.classList.add("state-idle");
    els.recordBtnText.textContent = "Start Recording";
    els.recordBtn.disabled = false;
    els.cancelRecordBtn.classList.add("hidden");
  }
}

function updateMicMeter(level) {
  const safeLevel = Math.max(0, Math.min(100, Number(level) || 0));
  els.micLevelBar.style.width = `${safeLevel}%`;
  els.micLevelPct.textContent = `${safeLevel}%`;
}

async function checkBackendHealth({ retriesLeft = 8, isInitial = false } = {}) {
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 12000);
    let res;
    try {
      res = await fetch("/api/health", { signal: controller.signal });
    } finally {
      clearTimeout(tid);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    state.whisperAvailable = Boolean(data.whisperAvailable);

    const autoOption = els.pipelineSelect.querySelector('option[value="auto"]');
    const hybridOption = els.pipelineSelect.querySelector('option[value="hybrid"]');
    if (autoOption) {
      autoOption.textContent = data.whisperAvailable
        ? "Free Hybrid (Local Whisper)"
        : "Cloud Auto (Gemini)";
    }
    if (hybridOption) {
      hybridOption.disabled = !data.whisperAvailable;
      hybridOption.textContent = data.whisperAvailable
        ? "Local Whisper + Free Text"
        : "Local Whisper (PC Only)";
    }

    if (data.whisperAvailable && data.apiKeyConfigured) {
      els.backendStatusPill.textContent = "Free Hybrid Ready";
      els.backendStatusPill.className = "pill pill-success";
    } else if (data.whisperAvailable) {
      els.backendStatusPill.textContent = "Offline Whisper Ready";
      els.backendStatusPill.className = "pill pill-success";
    } else if (data.apiKeyConfigured || data.groqConfigured) {
      els.backendStatusPill.textContent = "Cloud AI Ready";
      els.backendStatusPill.className = "pill pill-success";
    } else {
      els.backendStatusPill.textContent = "API Key Missing";
      els.backendStatusPill.className = "pill pill-warning";
      showBanner(
        "error",
        "GEMINI_API_KEY is not set in server environment."
      );
    }
  } catch {
    if (retriesLeft > 0) {
      if (isInitial || els.backendStatusPill.textContent === "Checking API...") {
        els.backendStatusPill.textContent = "Waking Server...";
        els.backendStatusPill.className = "pill pill-warning";
      }
      setTimeout(() => checkBackendHealth({ retriesLeft: retriesLeft - 1 }), 3500);
    } else {
      els.backendStatusPill.textContent = "Backend Offline";
      els.backendStatusPill.className = "pill pill-danger";
    }
  }
}

function startKeepAliveHeartbeat() {
  if (state.keepAliveInterval) {
    clearInterval(state.keepAliveInterval);
  }
  state.keepAliveInterval = setInterval(() => {
    fetch("/api/health").catch(() => {});
  }, 240000);
}

async function handleWriteToExcel(analysisOverride = null) {
  if (state.isWriting) {
    return;
  }
  const analysis = analysisOverride || getPreviewAnalysisFromInputs();

  if (!isExcelHostAvailable()) {
    showBanner(
      "error",
      "Excel host API is unavailable in standalone browser preview. Open this add-in inside Excel to write cells."
    );
    return;
  }

  state.isWriting = true;
  els.writeExcelBtn.disabled = true;
  els.writeExcelBtn.textContent = "Writing...";

  try {
    const result = await writeCallResultToExcel({
      settings: state.settings,
      phoneNumber: els.phoneNumberInput.value.trim(),
      analysis,
    });

    const matchNote =
      result.matchType === "matched_existing"
        ? `Matched phone on Row ${result.rowNumber}`
        : result.matchType === "appended_new_row"
          ? `Appended new Row ${result.rowNumber}`
          : `Row ${result.rowNumber}`;

    const summaryMsg = `${matchNote} → wrote to ${result.address}`;
    showBanner("success", summaryMsg);

    els.recentLogCard.classList.remove("hidden");
    els.recentLogText.textContent = `${summaryMsg}\nValue: ${
      result.wroteValue || "(Blank with status dropdown)"
    }`;

    state.phoneEditedManually = false;
    await syncPhoneFromExcelSelection({ force: false });
  } catch (err) {
    showBanner("error", `Excel write failed: ${err?.message || err}`);
  } finally {
    state.isWriting = false;
    els.writeExcelBtn.disabled = false;
    els.writeExcelBtn.textContent = "Write to Excel";
  }
}

async function analyzeRecordedAudio(audioBlob) {
  const phone = els.phoneNumberInput.value.trim();

  async function postOnce() {
    const formData = new FormData();
    formData.append("audio", audioBlob, "speakerphone-call.wav");
    formData.append("language", state.settings.language);
    formData.append("model", state.settings.model);
    formData.append("pipeline", state.settings.pipeline);
    formData.append("mimeType", "audio/wav");
    if (phone) {
      formData.append("phoneNumber", phone);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120000);
    try {
      return await fetch("/api/analyze-call", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  let response;
  try {
    response = await postOnce();
    if ([502, 503, 504].includes(response.status)) {
      await new Promise((r) => setTimeout(r, 2000));
      response = await postOnce();
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(
        "Analysis timed out. Your recording is saved — click Retry below."
      );
    }
    throw err;
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Server error (${response.status})`);
  }

  const modelUsed = response.headers.get("x-gemini-model");
  const fallbackUsed = response.headers.get("x-gemini-fallback") === "true";
  return { payload, modelUsed, fallbackUsed };
}

async function processSavedRecording(recording) {
  setRecorderUIState("analyzing");
  state.isAnalyzing = true;
  els.retryAnalyzeBtn.classList.add("hidden");
  const useLocalWhisper =
    state.whisperAvailable && state.settings.pipeline !== "gemini-audio";
  showBanner(
    "info",
    useLocalWhisper
      ? "Transcribing locally with Whisper & summarizing..."
      : "Encoding WAV audio and summarizing call with AI..."
  );

  try {
    const { payload: analysis, modelUsed, fallbackUsed } =
      await analyzeRecordedAudio(recording.blob);
    state.pendingRecording = null;
    populatePreviewCard(analysis);

    const modelNote =
      modelUsed === "local-whisper-vad"
        ? " (local VAD: 0 API tokens)"
        : modelUsed === "whisper+offline-fallback"
          ? " (offline fallback)"
          : fallbackUsed && modelUsed
            ? ` (${modelUsed})`
            : "";

    if (!state.settings.reviewBeforeWriting) {
      await handleWriteToExcel(analysis);
    } else {
      showBanner(
        "info",
        analysis.conversation_occurred
          ? `Summary ready${modelNote}. Review or edit below, then click Write to Excel.`
          : `Detected "${analysis.detected_status}"${modelNote}. Review below and click Write to Excel.`
      );
    }
  } catch (err) {
    if (state.pendingRecording) {
      els.retryAnalyzeBtn.classList.remove("hidden");
    }
    showBanner("error", err?.message || "Call analysis failed.");
  } finally {
    state.isAnalyzing = false;
    setRecorderUIState("idle");
  }
}

async function startRecordingFlow() {
  showBanner("", "");
  state.pendingRecording = null;
  els.retryAnalyzeBtn.classList.add("hidden");
  if (!state.recorder) {
    state.recorder = createWavRecorder({
      onLevel: updateMicMeter,
      onError: (err) => {
        showBanner("error", `Microphone error: ${err?.message || err}`);
      },
    });
  }

  try {
    await state.recorder.start();
    state.recordingStartedAt = Date.now();
    els.timerDisplay.textContent = "00:00";
    setRecorderUIState("recording");

    clearInterval(state.timerInterval);
    state.timerInterval = setInterval(() => {
      els.timerDisplay.textContent = formatDurationMMSS(
        Date.now() - state.recordingStartedAt
      );
    }, 250);
  } catch (err) {
    clearInterval(state.timerInterval);
    setRecorderUIState("idle");
    showBanner(
      "error",
      `Could not start recording: ${err?.message || "Check microphone permissions."}`
    );
  }
}

async function stopAndSummarizeFlow() {
  if (!state.recorder || !state.recorder.recording) {
    return;
  }

  clearInterval(state.timerInterval);

  let recording;
  try {
    recording = await state.recorder.stop();
    updateMicMeter(0);
  } catch (err) {
    setRecorderUIState("idle");
    showBanner("error", err?.message || "Failed to stop microphone recording.");
    return;
  }

  if (!recording || !recording.blob || recording.durationMs < 350) {
    setRecorderUIState("idle");
    showBanner("error", "Recording was too short. Please capture at least 1 second of audio.");
    return;
  }

  if (recording.peak === 0) {
    setRecorderUIState("idle");
    showBanner(
      "error",
      "Microphone captured 0% sound (hardware muted or wrong mic device). Check Windows mic permissions/input."
    );
    return;
  }

  state.pendingRecording = recording;
  await processSavedRecording(recording);
}

function cancelRecordingFlow() {
  clearInterval(state.timerInterval);
  if (state.recorder) {
    state.recorder.cancel();
  }
  updateMicMeter(0);
  els.timerDisplay.textContent = "00:00";
  setRecorderUIState("idle");
  showBanner("info", "Recording cancelled.");
}

function bindEvents() {
  els.toggleSettingsBtn.addEventListener("click", () => {
    const isHidden = els.settingsBody.classList.toggle("hidden");
    els.toggleSettingsBtn.textContent = isHidden ? "Show" : "Hide";
    els.toggleSettingsBtn.setAttribute("aria-expanded", String(!isHidden));
  });

  els.phoneColPreset.addEventListener("change", () => {
    const val = els.phoneColPreset.value;
    if (val === "__CUSTOM__") {
      els.phoneColCustom.classList.remove("hidden");
      els.phoneColCustom.focus();
      return;
    }
    persistAndRenderSettings({ phoneColumn: val });
    syncPhoneFromExcelSelection({ force: false });
  });

  els.phoneColCustom.addEventListener("input", () => {
    const raw = els.phoneColCustom.value.trim().toUpperCase();
    els.phoneColCustom.value = raw;
    if (isValidColumnLetter(raw)) {
      persistAndRenderSettings({ phoneColumn: raw });
      syncPhoneFromExcelSelection({ force: false });
    }
  });

  els.summaryColPreset.addEventListener("change", () => {
    const val = els.summaryColPreset.value;
    if (val === "__CUSTOM__") {
      els.summaryColCustom.classList.remove("hidden");
      els.summaryColCustom.focus();
      return;
    }
    persistAndRenderSettings({ summaryStartColumn: val });
  });

  els.summaryColCustom.addEventListener("input", () => {
    const raw = els.summaryColCustom.value.trim().toUpperCase();
    els.summaryColCustom.value = raw;
    if (isValidColumnLetter(raw)) {
      persistAndRenderSettings({ summaryStartColumn: raw });
    }
  });

  els.languageToggle.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-lang]");
    if (!btn) {
      return;
    }
    persistAndRenderSettings({ language: btn.dataset.lang });
  });

  els.pipelineSelect.addEventListener("change", () => {
    persistAndRenderSettings({ pipeline: els.pipelineSelect.value });
  });

  els.modelSelect.addEventListener("change", () => {
    persistAndRenderSettings({ model: els.modelSelect.value });
  });

  els.reviewModeToggle.addEventListener("change", () => {
    persistAndRenderSettings({
      reviewBeforeWriting: els.reviewModeToggle.checked,
    });
  });

  els.phoneNumberInput.addEventListener("input", () => {
    state.phoneEditedManually = Boolean(els.phoneNumberInput.value.trim());
    updatePhoneHint();
  });

  els.clearPhoneBtn.addEventListener("click", () => {
    els.phoneNumberInput.value = "";
    state.phoneEditedManually = false;
    state.lastAutoPopulatedPhone = "";
    updatePhoneHint();
    els.phoneNumberInput.focus();
  });

  els.syncPhoneBtn.addEventListener("click", () => {
    state.phoneEditedManually = false;
    syncPhoneFromExcelSelection({ force: true });
  });

  els.recordBtn.addEventListener("click", () => {
    if (state.isAnalyzing) {
      return;
    }
    if (state.recorder && state.recorder.recording) {
      stopAndSummarizeFlow();
    } else {
      startRecordingFlow();
    }
  });

  els.cancelRecordBtn.addEventListener("click", cancelRecordingFlow);
  els.retryAnalyzeBtn.addEventListener("click", () => {
    if (state.pendingRecording && !state.isAnalyzing) {
      processSavedRecording(state.pendingRecording);
    }
  });

  els.statusSelect.addEventListener("change", updatePreviewCardVisuals);
  els.summaryTextarea.addEventListener("input", updatePreviewCardVisuals);
  els.actionItemInput.addEventListener("input", updatePreviewCardVisuals);

  els.writeExcelBtn.addEventListener("click", () => handleWriteToExcel(null));
}

async function initApp() {
  cacheElements();
  state.settings = loadSettings();
  renderSettingsToUI();
  bindEvents();
  updatePhoneHint();
  checkBackendHealth({ retriesLeft: 8, isInitial: true });
  startKeepAliveHeartbeat();

  if (isExcelHostAvailable()) {
    await syncPhoneFromExcelSelection({ force: true });
    try {
      await registerWorksheetSelectionHandler(() =>
        syncPhoneFromExcelSelection({ force: false })
      );
    } catch (err) {
      console.warn("Could not register selection handler:", err);
    }
  } else {
    els.excelContextBadge.textContent = "Preview Mode (Outside Excel)";
  }
}

if (typeof Office !== "undefined" && typeof Office.onReady === "function") {
  Office.onReady(() => {
    initApp();
  });
} else {
  document.addEventListener("DOMContentLoaded", initApp);
}
