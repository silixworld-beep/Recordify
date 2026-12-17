import {
  columnLetterToIndex,
  formatSummaryCellText,
  normalizePhoneNumber,
} from "../utils/phone.js";
import { SELECTED_COL_MODE, SELECTED_ROW_MODE } from "../utils/settings.js";

export const NON_CONNECTED_STATUSES = [
  "No Answer",
  "Busy",
  "Switched Off",
  "Not Reachable",
  "Call Back Later",
  "Voicemail",
  "Wrong Number",
];

export const DROPDOWN_SOURCE = NON_CONNECTED_STATUSES.join(",");

export function isCellBlank(value) {
  return value === null || value === undefined || String(value).trim() === "";
}

export function findLastNonEmptyRowIndex(usedValues = [], usedStartRowIndex = 0) {
  if (!Array.isArray(usedValues) || usedValues.length === 0) {
    return -1;
  }
  for (let r = usedValues.length - 1; r >= 0; r--) {
    const row = usedValues[r];
    if (Array.isArray(row) && row.some((cell) => !isCellBlank(cell))) {
      return usedStartRowIndex + r;
    }
  }
  return -1;
}

export function getUsedValueAt(
  usedValues,
  usedStartRowIndex,
  usedStartColIndex,
  rowIndex,
  colIndex
) {
  if (!Array.isArray(usedValues) || usedValues.length === 0) {
    return "";
  }
  const relRow = rowIndex - usedStartRowIndex;
  const relCol = colIndex - usedStartColIndex;
  if (relRow < 0 || relRow >= usedValues.length) {
    return "";
  }
  const row = usedValues[relRow];
  if (!Array.isArray(row) || relCol < 0 || relCol >= row.length) {
    return "";
  }
  return row[relCol];
}

export function resolveTargetRowPlan({
  usedValues = [],
  usedStartRowIndex = 0,
  usedStartColIndex = 0,
  selectedRowIndex = 0,
  phoneColumnMode = "A",
  phoneNumber = "",
}) {
  if (phoneColumnMode === SELECTED_ROW_MODE) {
    return {
      targetRowIndex: selectedRowIndex,
      matchType: "selected_row",
      phoneColIndex: null,
      shouldWritePhoneNumber: false,
    };
  }

  const phoneColIndex = columnLetterToIndex(phoneColumnMode);
  if (phoneColIndex < 0) {
    return {
      targetRowIndex: selectedRowIndex,
      matchType: "selected_row",
      phoneColIndex: null,
      shouldWritePhoneNumber: false,
    };
  }

  const normalizedTarget = normalizePhoneNumber(phoneNumber);
  const rawPhoneTrimmed = String(phoneNumber || "").trim();

  // 1. Search configured Phone Number column for a normalized duplicate match
  if (normalizedTarget && Array.isArray(usedValues) && usedValues.length > 0) {
    for (let i = 0; i < usedValues.length; i++) {
      const candidateRowIndex = usedStartRowIndex + i;
      const cellVal = getUsedValueAt(
        usedValues,
        usedStartRowIndex,
        usedStartColIndex,
        candidateRowIndex,
        phoneColIndex
      );
      if (!isCellBlank(cellVal) && normalizePhoneNumber(cellVal) === normalizedTarget) {
        return {
          targetRowIndex: candidateRowIndex,
          matchType: "matched_existing",
          phoneColIndex,
          shouldWritePhoneNumber: false,
        };
      }
    }
  }

  // 2. No match found: check whether the currently selected row is free in Phone Number column
  const selectedRowPhone = getUsedValueAt(
    usedValues,
    usedStartRowIndex,
    usedStartColIndex,
    selectedRowIndex,
    phoneColIndex
  );

  if (isCellBlank(selectedRowPhone)) {
    return {
      targetRowIndex: selectedRowIndex,
      matchType: "used_selected_empty",
      phoneColIndex,
      shouldWritePhoneNumber: Boolean(rawPhoneTrimmed),
    };
  }

  // 3. Current row already has a different phone number (or header) -> append a new row
  const lastNonEmptyRow = findLastNonEmptyRowIndex(usedValues, usedStartRowIndex);
  const appendRowIndex = lastNonEmptyRow >= 0 ? lastNonEmptyRow + 1 : 0;

  return {
    targetRowIndex: appendRowIndex,
    matchType: "appended_new_row",
    phoneColIndex,
    shouldWritePhoneNumber: Boolean(rawPhoneTrimmed),
  };
}

export function resolveSummaryStartColIndex(summaryStartColumnMode, selectedColIndex) {
  if (summaryStartColumnMode === SELECTED_COL_MODE) {
    return selectedColIndex;
  }
  const idx = columnLetterToIndex(summaryStartColumnMode);
  return idx >= 0 ? idx : 2; // Fallback to Column C (index 2)
}

export function findFirstEmptyColInSlice(rowSlice = [], sliceStartColIndex = 0, startColIndex = 0) {
  let col = startColIndex;
  while (true) {
    const rel = col - sliceStartColIndex;
    if (rel < 0 || rel >= rowSlice.length) {
      return col;
    }
    if (isCellBlank(rowSlice[rel])) {
      return col;
    }
    col++;
  }
}

export function prepareCellWritePayload(analysis, now = new Date()) {
  const conversationOccurred = Boolean(analysis?.conversation_occurred);

  if (conversationOccurred) {
    const text = formatSummaryCellText({
      summary: analysis?.summary || "",
      actionItem: analysis?.action_item || "",
      date: now,
    });
    return {
      conversationOccurred: true,
      cellValue: text,
      wrapText: true,
      autofitRow: true,
      applyStatusDropdown: false,
      dropdownSource: "",
    };
  }

  const candidateStatus = String(analysis?.detected_status || "").trim();
  const validStatus = NON_CONNECTED_STATUSES.find(
    (s) => s.toLowerCase() === candidateStatus.toLowerCase()
  );

  return {
    conversationOccurred: false,
    cellValue: validStatus || "",
    wrapText: false,
    autofitRow: false,
    applyStatusDropdown: true,
    dropdownSource: DROPDOWN_SOURCE,
  };
}
