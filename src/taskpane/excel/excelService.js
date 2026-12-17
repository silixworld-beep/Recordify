/* global Excel, Office */
import {
  columnLetterToIndex,
  indexToColumnLetter,
  isValidColumnLetter,
} from "../utils/phone.js";
import { SELECTED_ROW_MODE } from "../utils/settings.js";
import {
  findFirstEmptyColInSlice,
  prepareCellWritePayload,
  resolveSummaryStartColIndex,
  resolveTargetRowPlan,
} from "./excelPlanner.js";

export function isExcelHostAvailable() {
  return (
    typeof Office !== "undefined" &&
    typeof Excel !== "undefined" &&
    typeof Excel.run === "function"
  );
}

export async function readSelectedRowContext(settings) {
  if (!isExcelHostAvailable()) {
    return null;
  }

  return Excel.run(async (context) => {
    const sheet = context.workbook.worksheets.getActiveWorksheet();
    const selected = context.workbook.getSelectedRange();
    selected.load(["rowIndex", "columnIndex", "address", "values"]);
    await context.sync();

    let phoneCell = null;
    if (
      settings.phoneColumn !== SELECTED_ROW_MODE &&
      isValidColumnLetter(settings.phoneColumn)
    ) {
      const phoneColIdx = columnLetterToIndex(settings.phoneColumn);
      phoneCell = sheet.getCell(selected.rowIndex, phoneColIdx);
      phoneCell.load(["values"]);
      await context.sync();
    }

    const rawPhone = phoneCell
      ? phoneCell.values?.[0]?.[0]
      : selected.values?.[0]?.[0];

    return {
      rowIndex: selected.rowIndex,
      rowNumber: selected.rowIndex + 1,
      columnIndex: selected.columnIndex,
      colLetter: indexToColumnLetter(selected.columnIndex),
      address: selected.address,
      phoneValue: rawPhone === null || rawPhone === undefined ? "" : String(rawPhone).trim(),
    };
  });
}

export async function registerWorksheetSelectionHandler(callback) {
  if (!isExcelHostAvailable()) {
    return null;
  }

  return Excel.run(async (context) => {
    const worksheets = context.workbook.worksheets;
    const handler = worksheets.onSelectionChanged.add(async () => {
      await callback();
    });
    await context.sync();
    return handler;
  });
}

async function findFirstEmptyColumnOnRow(
  context,
  sheet,
  targetRowIndex,
  summaryStartColIndex
) {
  const chunkWidth = 50;
  let scanStartCol = summaryStartColIndex;

  // Scan right in chunks until finding the first completely empty cell
  for (let pass = 0; pass < 20; pass++) {
    const probeRange = sheet.getRangeByIndexes(
      targetRowIndex,
      scanStartCol,
      1,
      chunkWidth
    );
    probeRange.load(["values"]);
    await context.sync();

    const rowSlice = probeRange.values?.[0] || [];
    const emptyCol = findFirstEmptyColInSlice(
      rowSlice,
      scanStartCol,
      scanStartCol
    );

    if (emptyCol < scanStartCol + chunkWidth) {
      return emptyCol;
    }
    scanStartCol += chunkWidth;
  }

  return scanStartCol;
}

export async function writeCallResultToExcel({
  settings,
  phoneNumber = "",
  analysis,
}) {
  if (!isExcelHostAvailable()) {
    throw new Error("Excel host API is not available outside Microsoft Excel.");
  }

  const supportsDataValidation =
    typeof Office !== "undefined" &&
    Office.context &&
    Office.context.requirements &&
    Office.context.requirements.isSetSupported("ExcelApi", "1.8");

  return Excel.run(async (context) => {
    const sheet = context.workbook.worksheets.getActiveWorksheet();
    const selected = context.workbook.getSelectedRange();
    const usedRange = sheet.getUsedRangeOrNullObject(true);

    selected.load(["rowIndex", "columnIndex"]);
    usedRange.load(["isNullObject", "rowIndex", "columnIndex", "rowCount", "columnCount", "values"]);
    await context.sync();

    const hasUsed = !usedRange.isNullObject;
    const usedValues = hasUsed ? usedRange.values : [];
    const usedStartRowIndex = hasUsed ? usedRange.rowIndex : 0;
    const usedStartColIndex = hasUsed ? usedRange.columnIndex : 0;

    const rowPlan = resolveTargetRowPlan({
      usedValues,
      usedStartRowIndex,
      usedStartColIndex,
      selectedRowIndex: selected.rowIndex,
      phoneColumnMode: settings.phoneColumn,
      phoneNumber,
    });

    // If a duplicate phone match was found on another row, select that matched row first
    if (rowPlan.matchType === "matched_existing" && rowPlan.phoneColIndex !== null) {
      sheet.getCell(rowPlan.targetRowIndex, rowPlan.phoneColIndex).select();
    }

    // Write phone number into Phone Number column if targeting a new/empty row
    if (rowPlan.shouldWritePhoneNumber && rowPlan.phoneColIndex !== null) {
      const phoneTargetCell = sheet.getCell(
        rowPlan.targetRowIndex,
        rowPlan.phoneColIndex
      );
      phoneTargetCell.numberFormat = [["@"]];
      phoneTargetCell.values = [[String(phoneNumber).trim()]];
    }

    const summaryStartColIndex = resolveSummaryStartColIndex(
      settings.summaryStartColumn,
      selected.columnIndex
    );

    const targetColIndex = await findFirstEmptyColumnOnRow(
      context,
      sheet,
      rowPlan.targetRowIndex,
      summaryStartColIndex
    );

    const targetCell = sheet.getCell(rowPlan.targetRowIndex, targetColIndex);
    const payload = prepareCellWritePayload(analysis, new Date());

    if (payload.conversationOccurred) {
      if (supportsDataValidation) {
        targetCell.dataValidation.clear();
      }
      targetCell.values = [[payload.cellValue]];
      targetCell.format.wrapText = true;
      targetCell.getEntireRow().format.autofitRows();
    } else {
      if (supportsDataValidation) {
        targetCell.dataValidation.rule = {
          list: {
            inCellDropDown: true,
            source: payload.dropdownSource,
          },
        };
      }
      targetCell.values = [[payload.cellValue]];
    }

    targetCell.select();
    targetCell.load(["address"]);
    await context.sync();

    return {
      address: targetCell.address,
      rowNumber: rowPlan.targetRowIndex + 1,
      colLetter: indexToColumnLetter(targetColIndex),
      matchType: rowPlan.matchType,
      wroteValue: payload.cellValue,
      conversationOccurred: payload.conversationOccurred,
    };
  });
}
