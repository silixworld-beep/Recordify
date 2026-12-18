import test from "node:test";
import assert from "node:assert/strict";
import {
  columnLetterToIndex,
  formatCallDateBadge,
  formatSummaryCellText,
  indexToColumnLetter,
  isLikelyPhoneNumber,
  isValidColumnLetter,
  normalizePhoneNumber,
} from "../src/taskpane/utils/phone.js";
import {
  DEFAULT_SETTINGS,
  SELECTED_COL_MODE,
  SELECTED_ROW_MODE,
  loadSettings,
  saveSettings,
} from "../src/taskpane/utils/settings.js";
import {
  DROPDOWN_SOURCE,
  findFirstEmptyColInSlice,
  prepareCellWritePayload,
  resolveSummaryStartColIndex,
  resolveTargetRowPlan,
} from "../src/taskpane/excel/excelPlanner.js";
import {
  computeAudioStats,
  downsampleFloat32Buffer,
  encodeWavBytesFromFloat32,
  trimSilenceFromFloat32,
} from "../src/taskpane/audio/wavEncoder.js";

test("phone normalization strips spaces, dashes, parentheses, +91, and leading zeros", () => {
  const expected = "9876543210";
  const variants = [
    "9876543210",
    "+91 98765 43210",
    "+91-98765-43210",
    "(+91) 98765-43210",
    "09876543210",
    "0091 9876543210",
    "919876543210",
    "+91-098765 43210",
    9876543210,
  ];
  for (const variant of variants) {
    assert.equal(normalizePhoneNumber(variant), expected, `Failed for ${variant}`);
  }

  assert.equal(isLikelyPhoneNumber("+91 98765-43210"), true);
  assert.equal(isLikelyPhoneNumber("Phone Number"), false);
  assert.equal(isLikelyPhoneNumber(""), false);
});

test("column letter conversions and summary date formatting work accurately", () => {
  assert.equal(columnLetterToIndex("A"), 0);
  assert.equal(columnLetterToIndex("C"), 2);
  assert.equal(columnLetterToIndex("AA"), 26);
  assert.equal(indexToColumnLetter(0), "A");
  assert.equal(indexToColumnLetter(2), "C");
  assert.equal(indexToColumnLetter(26), "AA");
  assert.equal(isValidColumnLetter("XFD"), true);
  assert.equal(isValidColumnLetter("XFE"), false);

  const dec17 = new Date(2026, 11, 17);
  assert.equal(formatCallDateBadge(dec17), "[17 Dec]");
  assert.equal(
    formatSummaryCellText({
      summary: "Client confirmed payment for tomorrow.",
      actionItem: "",
      date: dec17,
    }),
    "[17 Dec] Client confirmed payment for tomorrow."
  );
  assert.equal(
    formatSummaryCellText({
      summary: "[17 Dec] Edited summary",
      actionItem: "Send receipt",
      date: dec17,
    }),
    "[17 Dec] Edited summary\nNext: Send receipt"
  );
});

test("settings persistence saves and loads from storage safely", () => {
  const map = new Map();
  const mockStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
  };

  assert.deepEqual(loadSettings(mockStorage), DEFAULT_SETTINGS);

  const saved = saveSettings(
    {
      phoneColumn: "b",
      summaryStartColumn: SELECTED_COL_MODE,
      language: "Hinglish",
      reviewBeforeWriting: false,
      model: "gemini-4-hydrogen",
      pipeline: "hybrid",
    },
    mockStorage
  );

  assert.deepEqual(saved, {
    phoneColumn: "B",
    summaryStartColumn: SELECTED_COL_MODE,
    language: "Hinglish",
    reviewBeforeWriting: false,
    model: "gemini-4-hydrogen",
    pipeline: "hybrid",
  });
  assert.deepEqual(loadSettings(mockStorage), saved);
});

test("resolveTargetRowPlan handles duplicate matching, empty selected row, and appending", () => {
  const sheetValues = [
    ["Phone", "Name", "Call 1", "Call 2"],
    ["+91 98765-43210", "Rahul", "[10 Dec] Initial quote", ""],
    ["09123456789", "Priya", "No Answer", ""],
  ];

  // 1. Duplicate match regardless of formatting or currently selected row
  const duplicatePlan = resolveTargetRowPlan({
    usedValues: sheetValues,
    usedStartRowIndex: 0,
    usedStartColIndex: 0,
    selectedRowIndex: 2,
    phoneColumnMode: "A",
    phoneNumber: "098765 43210",
  });
  assert.equal(duplicatePlan.matchType, "matched_existing");
  assert.equal(duplicatePlan.targetRowIndex, 1);
  assert.equal(duplicatePlan.shouldWritePhoneNumber, false);

  // 2. New phone number when selected row has empty phone cell
  const emptyRowPlan = resolveTargetRowPlan({
    usedValues: sheetValues,
    usedStartRowIndex: 0,
    usedStartColIndex: 0,
    selectedRowIndex: 3,
    phoneColumnMode: "A",
    phoneNumber: "9988776655",
  });
  assert.equal(emptyRowPlan.matchType, "used_selected_empty");
  assert.equal(emptyRowPlan.targetRowIndex, 3);
  assert.equal(emptyRowPlan.shouldWritePhoneNumber, true);

  // 3. New phone number when selected row already has a different phone number -> append row
  const appendPlan = resolveTargetRowPlan({
    usedValues: sheetValues,
    usedStartRowIndex: 0,
    usedStartColIndex: 0,
    selectedRowIndex: 1,
    phoneColumnMode: "A",
    phoneNumber: "9988776655",
  });
  assert.equal(appendPlan.matchType, "appended_new_row");
  assert.equal(appendPlan.targetRowIndex, 3);
  assert.equal(appendPlan.shouldWritePhoneNumber, true);

  // 4. Use Currently Selected Row mode writes straight to selected row
  const selectedModePlan = resolveTargetRowPlan({
    usedValues: sheetValues,
    usedStartRowIndex: 0,
    usedStartColIndex: 0,
    selectedRowIndex: 1,
    phoneColumnMode: SELECTED_ROW_MODE,
    phoneNumber: "9988776655",
  });
  assert.equal(selectedModePlan.matchType, "selected_row");
  assert.equal(selectedModePlan.targetRowIndex, 1);
});

test("findFirstEmptyColInSlice scans right from configured or selected start column", () => {
  assert.equal(resolveSummaryStartColIndex("C", 0), 2);
  assert.equal(resolveSummaryStartColIndex(SELECTED_COL_MODE, 4), 4);

  // Row has Call 1 (C) filled, D empty -> writes to D (index 3)
  const rowSlice = ["[10 Dec] Initial quote", "", ""];
  assert.equal(findFirstEmptyColInSlice(rowSlice, 2, 2), 3);

  // Row has C, D, E filled -> returns index 5 (Col F)
  const fullSlice = ["Call 1", "No Answer", "Call 3"];
  assert.equal(findFirstEmptyColInSlice(fullSlice, 2, 2), 5);
});

test("prepareCellWritePayload builds connected summary vs non-connected dropdown payload", () => {
  const dec17 = new Date(2026, 11, 17);

  const connected = prepareCellWritePayload(
    {
      conversation_occurred: true,
      detected_status: "Connected",
      summary: "Confirmed order for 50 units.",
      action_item: "",
    },
    dec17
  );
  assert.equal(connected.conversationOccurred, true);
  assert.equal(connected.cellValue, "[17 Dec] Confirmed order for 50 units.");
  assert.equal(connected.wrapText, true);
  assert.equal(connected.autofitRow, true);
  assert.equal(connected.applyStatusDropdown, false);

  const notReachable = prepareCellWritePayload(
    {
      conversation_occurred: false,
      detected_status: "Not Reachable",
      summary: "Carrier message",
      action_item: "",
    },
    dec17
  );
  assert.equal(notReachable.conversationOccurred, false);
  assert.equal(notReachable.cellValue, "Not Reachable");
  assert.equal(notReachable.applyStatusDropdown, true);
  assert.equal(
    notReachable.dropdownSource,
    "No Answer,Busy,Switched Off,Not Reachable,Call Back Later,Voicemail,Wrong Number"
  );
  assert.equal(notReachable.dropdownSource, DROPDOWN_SOURCE);

  const uncertain = prepareCellWritePayload({
    conversation_occurred: false,
    detected_status: "Connected",
    summary: "",
    action_item: "",
  });
  assert.equal(uncertain.cellValue, "");
  assert.equal(uncertain.applyStatusDropdown, true);
});

test("WAV encoder downsamples and emits valid 16kHz mono PCM RIFF/WAVE bytes", () => {
  const input = new Float32Array(4800);
  for (let i = 0; i < input.length; i++) {
    input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
  }

  const downsampled = downsampleFloat32Buffer(input, 48000, 16000);
  assert.equal(downsampled.length, 1600);

  const wavBytes = encodeWavBytesFromFloat32(downsampled, 16000);
  assert.equal(wavBytes.length, 44 + 1600 * 2);

  const view = new DataView(wavBytes.buffer);
  const riff = String.fromCharCode(...wavBytes.slice(0, 4));
  const wave = String.fromCharCode(...wavBytes.slice(8, 12));
  const fmt = String.fromCharCode(...wavBytes.slice(12, 16));
  const data = String.fromCharCode(...wavBytes.slice(36, 40));

  assert.equal(riff, "RIFF");
  assert.equal(wave, "WAVE");
  assert.equal(fmt, "fmt ");
  assert.equal(data, "data");
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // Mono
  assert.equal(view.getUint32(24, true), 16000); // Sample rate
  assert.equal(view.getUint16(34, true), 16); // Bits per sample
  assert.equal(view.getUint32(40, true), 3200); // Data byte size

  // Silence trimming removes excess leading/trailing silence while keeping padding
  const padded = new Float32Array(16000 * 4);
  padded.fill(0.4, 16000 * 2, 16000 * 2 + 8000); // 0.5s active audio at t=2.0s..2.5s
  const trimmed = trimSilenceFromFloat32(padded, 16000, 0.25, 0.01);
  assert.ok(trimmed.length < padded.length);
  assert.ok(trimmed.length >= 8000);
  const stats = computeAudioStats(trimmed);
  assert.ok(stats.peak >= 0.39);
});
