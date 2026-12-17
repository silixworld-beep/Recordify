const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * Normalize phone numbers by stripping spaces, dashes, parentheses, dots,
 * and leading "+91" or "0" so duplicates match accurately across formats.
 */
export function normalizePhoneNumber(raw) {
  if (raw === null || raw === undefined) {
    return "";
  }
  let cleaned = String(raw).trim().replace(/[\s\-().]/g, "");
  if (!cleaned) {
    return "";
  }

  if (cleaned.startsWith("+91")) {
    cleaned = cleaned.slice(3);
  } else if (cleaned.startsWith("0091") && cleaned.length >= 12) {
    cleaned = cleaned.slice(4);
  } else if (cleaned.startsWith("91") && cleaned.length === 12 && /^\d+$/.test(cleaned)) {
    cleaned = cleaned.slice(2);
  }

  cleaned = cleaned.replace(/^0+/, "");

  // If leading "+" for a non-Indian country remains, strip "+" for clean digit comparison
  if (cleaned.startsWith("+")) {
    cleaned = cleaned.slice(1);
  }

  return cleaned;
}

export function isLikelyPhoneNumber(raw) {
  if (raw === null || raw === undefined) {
    return false;
  }
  const str = String(raw).trim();
  if (!str) {
    return false;
  }
  const compact = str.replace(/[\s\-().+]/g, "");
  return /^\d{6,15}$/.test(compact);
}

export function isValidColumnLetter(col) {
  if (typeof col !== "string") {
    return false;
  }
  const trimmed = col.trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(trimmed)) {
    return false;
  }
  const idx = columnLetterToIndex(trimmed);
  return idx >= 0 && idx <= 16383; // Excel max column XFD = 16383
}

export function columnLetterToIndex(col) {
  if (typeof col !== "string") {
    return -1;
  }
  const upper = col.trim().toUpperCase();
  if (!/^[A-Z]+$/.test(upper)) {
    return -1;
  }
  let index = 0;
  for (let i = 0; i < upper.length; i++) {
    index = index * 26 + (upper.charCodeAt(i) - 64);
  }
  return index - 1;
}

export function indexToColumnLetter(index) {
  if (!Number.isInteger(index) || index < 0) {
    return "";
  }
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function formatCallDateBadge(date = new Date()) {
  const day = String(date.getDate()).padStart(2, "0");
  const month = MONTHS_SHORT[date.getMonth()];
  return `[${day} ${month}]`;
}

export function formatSummaryCellText({ summary, actionItem = "", date = new Date() }) {
  const cleanSummary = String(summary || "").trim();
  const cleanAction = String(actionItem || "").trim();
  const dateBadge = formatCallDateBadge(date);

  const hasDatePrefix = /^\[\d{1,2}\s+[A-Za-z]{3}\]/.test(cleanSummary);
  let mainLine = cleanSummary
    ? hasDatePrefix
      ? cleanSummary
      : `${dateBadge} ${cleanSummary}`
    : `${dateBadge} Call connected.`;

  if (cleanAction) {
    mainLine = `${mainLine}\nNext: ${cleanAction}`;
  }
  return mainLine;
}
