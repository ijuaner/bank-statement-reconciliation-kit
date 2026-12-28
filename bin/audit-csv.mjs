#!/usr/bin/env node
/**
 * Zero-dependency integer-cent CSV Bank Statement Auditor & Sign-Flip Auto-Fixer (v1.3.0).
 * Supports real bank portal exports:
 *   - Chase newest-first (reverse-chronological) CSVs with Details vs Description priority
 *   - Bank of America 5-line summary preamble & synthetic "Beginning balance as of ..." rows
 *   - UK Barclays/Lloyds/NatWest Money Out / Money In / Paid Out / Paid In & DD/MM/YYYY dates
 *   - Credit card statements (both negative-charge Chase CC & positive-charge Amex/Citi CSVs)
 *   - EU semicolon & decimal-comma (1.234,56 €) formats, CA$/AU$/US$/NZD/JPY, parens, and DR/CR
 *   - Integer-cent 2x sign-flip detection and deterministic `--fix` CSV auto-repair
 * Part of https://github.com/ijuaner/bank-statement-reconciliation-kit (powered by StmtCheck).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ISO_CURRENCY_RE = /\b(USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY)\b/i;
const CURRENCY_CODE_LIST = "USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY";
const REGIONAL_DOLLAR_RE = /\b(?:CA|US|AU|A|C)\$/i;

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function formatIsoDate(year, month, day) {
  if (!isValidCalendarDate(year, month, day)) return "";
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function detectCurrencyFromToken(raw) {
  const s = String(raw || "");
  if (/\b(?:CA|C)\$/i.test(s)) return "CAD";
  if (/\b(?:AU|A)\$/i.test(s)) return "AUD";
  if (/\bUS\$/i.test(s)) return "USD";
  if (s.includes("€")) return "EUR";
  if (s.includes("£")) return "GBP";
  if (s.includes("¥")) return "JPY";
  const iso = s.match(ISO_CURRENCY_RE);
  if (iso) return iso[1].toUpperCase();
  if (s.includes("$")) return "USD";
  return undefined;
}

export function parseMoneyDetail(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s || s === "-" || s === "—" || /^n\/a$/i.test(s)) return null;

  const currency = detectCurrencyFromToken(s);
  let neg = false;
  let indicator = "NONE";

  if (s.startsWith("(") && s.endsWith(")")) {
    neg = true;
    s = s.slice(1, -1).trim();
  } else if (/^(?:(?:CA|US|AU|A|C)\$|[$£€¥])\s*\(.*\)$/i.test(s)) {
    neg = true;
    s = s.replace(/^(?:(?:CA|US|AU|A|C)\$|[$£€¥])\s*\((.*)\)$/i, "$1").trim();
  }

  // Handle trailing DR/CR markers (common on UK/AU/commercial bank exports)
  const drcr = s.match(/\s+(DR|CR)\.?$/i);
  if (drcr) {
    indicator = drcr[1].toUpperCase();
    if (indicator === "DR") neg = true;
    s = s.slice(0, drcr.index).trim();
  }

  // Strip regional dollar prefixes, currency codes/symbols, and spaces (including NBSP)
  s = s.replace(/\b(?:CA|US|AU|A|C)\$/gi, "");
  s = s.replace(new RegExp(`\\b(?:${CURRENCY_CODE_LIST})\\b`, "gi"), "");
  s = s.replace(/[$£€¥\u00A0\s']/g, "");
  s = s.replace(/[−–—]/g, "-");

  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  } else if (s.endsWith("-")) {
    neg = true;
    s = s.slice(0, -1);
  } else if (s.endsWith("+")) {
    s = s.slice(0, -1);
  }

  // Normalize European vs US/UK decimal and thousand separators:
  // Examples: "1.234,56" -> "1234.56", "1,234.56" -> "1234.56", "428,50" -> "428.50"
  if (/^\d{1,3}(?:\.\d{3})+,\d{1,4}$/.test(s)) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (/^\d+,\d{1,2}$/.test(s)) {
    s = s.replace(",", ".");
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?$/.test(s)) {
    s = s.replace(/,/g, "");
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, "");
  }

  if (!/^\d+(?:\.\d{1,4})?$/.test(s)) return null;
  const val = Number(s);
  if (!Number.isFinite(val)) return null;
  const absCents = Math.round(val * 100);
  const cents = neg && absCents > 0 ? -absCents : absCents;
  return { cents, absCents, indicator, currency };
}

export function parseMoneyToCents(raw) {
  const detail = parseMoneyDetail(raw);
  return detail ? detail.cents : null;
}

function parseBalanceCents(raw, accountType) {
  const detail = parseMoneyDetail(raw);
  if (!detail) return null;
  if (accountType === "credit_card" && detail.indicator === "CR") {
    return detail.absCents > 0 ? -detail.absCents : 0;
  }
  if (accountType === "credit_card" && detail.indicator === "DR") {
    return detail.absCents;
  }
  return detail.cents;
}

function stripQuotedAndDecimalCommas(line) {
  let out = "";
  let inQuotes = false;
  let atFieldStart = true;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          i += 1;
          continue;
        }
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
      continue;
    }
    out += ch;
    if (ch === "," || ch === ";") {
      atFieldStart = true;
    } else if (ch !== " " && ch !== "\t") {
      atFieldStart = false;
    }
  }
  return out.replace(/(\d),(\d{1,2})(?!\d)/g, "$1.$2");
}

export function detectCsvDelimiter(text) {
  const clean = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const nonEmpty = clean
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 12);
  let commaTotal = 0;
  let semiTotal = 0;
  let semiHeaderRows = 0;
  let commaHeaderRows = 0;
  for (const rawLine of nonEmpty) {
    const line = stripQuotedAndDecimalCommas(rawLine);
    const commas = (line.match(/,/g) || []).length;
    const semis = (line.match(/;/g) || []).length;
    commaTotal += commas;
    semiTotal += semis;
    if (semis >= 2 && semis > commas) semiHeaderRows += 1;
    if (commas >= 2 && commas > semis) commaHeaderRows += 1;
  }
  if (semiHeaderRows > commaHeaderRows && semiTotal >= 2) return ";";
  return semiTotal > commaTotal && semiTotal >= 2 ? ";" : ",";
}

export function parseCsvWithLines(text) {
  const clean = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const delim = detectCsvDelimiter(clean);

  const records = [];
  const lineNumbers = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let atFieldStart = true;
  let currentLine = 1;
  let rowStartLine = 1;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        if (ch === "\n") currentLine += 1;
        field += ch;
      }
    } else if (ch === '"' && atFieldStart) {
      inQuotes = true;
      field = "";
      atFieldStart = false;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
      atFieldStart = true;
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) {
        records.push(row);
        lineNumbers.push(rowStartLine);
      }
      currentLine += 1;
      rowStartLine = currentLine;
      row = [];
      field = "";
      atFieldStart = true;
    } else {
      if (ch !== " " && ch !== "\t") {
        atFieldStart = false;
      }
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) {
    records.push(row);
    lineNumbers.push(rowStartLine);
  }
  return { records, lineNumbers, delimiter: delim };
}

export function parseCsv(text) {
  return parseCsvWithLines(text).records;
}

export function normalizeCheckNumber(raw) {
  if (!raw) return undefined;
  const cleaned = String(raw)
    .trim()
    .replace(/^#/, "")
    .replace(/\*+$/g, "")
    .replace(/^\*+/g, "")
    .trim();
  if (!cleaned || !/^[A-Za-z0-9-]{1,12}$/.test(cleaned) || !/\d/.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

export function extractCheckNumberFromDescription(description) {
  const m = String(description || "").match(
    /\b(?:check|cheque|chk)\s*(?:#|no\.?|number)?\s*\*?(\d{2,10})\*?\b/i
  );
  return m ? m[1] : undefined;
}

export function normalizeDateIso(raw, dateFormat = "auto") {
  const s = String(raw || "").trim();
  const fmt = String(dateFormat || "auto").trim().toLowerCase();

  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (iso) {
    return formatIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }
  const slash = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (slash) {
    const year = Number(slash[3].length === 2 ? `20${slash[3]}` : slash[3]);
    const p1 = Number(slash[1]);
    const p2 = Number(slash[2]);
    let useDmy = fmt === "dmy" || (fmt === "auto" && p1 > 12 && p2 <= 12);
    if (useDmy && p2 > 12 && p1 <= 12 && fmt === "auto") useDmy = false;
    const month = useDmy ? p2 : p1;
    const day = useDmy ? p1 : p2;
    return formatIsoDate(year, month, day);
  }
  const dot = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (dot) {
    const year = Number(dot[3].length === 2 ? `20${dot[3]}` : dot[3]);
    return formatIsoDate(year, Number(dot[2]), Number(dot[1]));
  }
  const dmyText = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?[\s,-]+(\d{2,4})$/);
  if (dmyText) {
    const month = MONTH_MAP[dmyText[2].toLowerCase()];
    const year = Number(dmyText[3].length === 2 ? `20${dmyText[3]}` : dmyText[3]);
    if (month) return formatIsoDate(year, month, Number(dmyText[1]));
  }
  const mdyText = s.match(/^([A-Za-z]{3,9})\.?[\s-]+(\d{1,2})(?:,)?[\s-]+(\d{2,4})$/);
  if (mdyText) {
    const month = MONTH_MAP[mdyText[1].toLowerCase()];
    const year = Number(mdyText[3].length === 2 ? `20${mdyText[3]}` : mdyText[3]);
    if (month) return formatIsoDate(year, month, Number(mdyText[2]));
  }
  return "";
}

const DATE_HEADER_PATTERNS = [
  /\bposting\s+date\b/,
  /\bpost\s+date\b/,
  /\btransaction\s+date\b/,
  /\btrans\s+date\b/,
  /\bvalue\s+date\b/,
  /\bdate\b/,
  /\bposted\b/,
  /\bdatum\b/,
];

const DESC_HEADER_PATTERNS = [
  /\bdesc/,
  /\bpayee\b/,
  /\bmerchant\b/,
  /\bmemo\b/,
  /\bnarrative\b/,
  /\bparticulars\b/,
  /\bverwendung/,
  /\bname\b/,
  /\bdetail/,
];

const DEBIT_HEADER_PATTERNS = [
  /\bdebit\b/,
  /\bwithdraw/,
  /\bmoney\s+out\b/,
  /\bpaid\s+out\b/,
  /\boutflow/,
  /\bcharge/,
  /\bspent\b/,
  /\bsoll\b/,
];

const CREDIT_HEADER_PATTERNS = [
  /\bcredit\b/,
  /\bdeposit/,
  /\bmoney\s+in\b/,
  /\bpaid\s+in\b/,
  /\binflow/,
  /\bpayment/,
  /\breceived\b/,
  /\bhaben\b/,
];

const AMOUNT_HEADER_PATTERNS = [/\bamount\b/, /\bsigned\b/, /\bbetrag\b/, /\bvalue\b/];
const BALANCE_HEADER_PATTERNS = [
  /\brunning\s*bal/,
  /\bending\s*bal/,
  /\bbalance\b/,
  /\brunning\b/,
  /\bsaldo\b/,
];
const CHECK_HEADER_PATTERNS = [/\bcheck\b/, /\bcheque\b/, /\bchk\b/, /\bslip\b/];
const TYPE_HEADER_PATTERNS = [/\btype\b/, /\btrans(?:action)?\s+type\b/, /\bcategory\b/];

const NON_MONEY_COLUMN_QUALIFIER_RE =
  /\b(?:type|method|ref|reference|date|id|status|category|mode|code|card|account|flag|indicator|direction|number|num|no|summary|limit|available|minimum|min|max|fee|interest|tax|total|running|ending|opening|closing|service)\b/;
const COMBINED_DEBIT_CREDIT_RE = /\bdebit\b.*\bcredit\b|\bcredit\b.*\bdebit\b/;

const STRONG_CC_PAYMENT_RE =
  /\b(?:payment\s*[-–—:]?\s*thank\s*you|autopay\s+payment|online\s+payment|mobile\s+payment|automatic\s+payment|payment\s+received|thank\s+you\s+for\s+your\s+payment|card\s+payment\s+thank\s+you)\b/i;

function normalizeHeaderCell(cell) {
  return String(cell || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findColumnByPriority(headers, patterns, exclude, rejectRe) {
  for (const re of patterns) {
    const idx = headers.findIndex(
      (h, i) =>
        !exclude.has(i) &&
        re.test(h) &&
        (!rejectRe || !rejectRe.some((bad) => bad.test(h)))
    );
    if (idx !== -1) return idx;
  }
  return -1;
}

function detectColumnsForHeaderRow(rawHeaderRow) {
  const headers = rawHeaderRow.map(normalizeHeaderCell);
  const used = new Set();
  const pick = (patterns, rejectRe) => {
    const idx = findColumnByPriority(headers, patterns, used, rejectRe);
    if (idx !== -1) used.add(idx);
    return idx;
  };
  const moneyReject = [NON_MONEY_COLUMN_QUALIFIER_RE, COMBINED_DEBIT_CREDIT_RE];
  return {
    date: pick(DATE_HEADER_PATTERNS),
    description: pick(DESC_HEADER_PATTERNS),
    debit: pick(DEBIT_HEADER_PATTERNS, moneyReject),
    credit: pick(CREDIT_HEADER_PATTERNS, moneyReject),
    amount: pick(AMOUNT_HEADER_PATTERNS, [/\bsummary\b/]),
    balance: pick(BALANCE_HEADER_PATTERNS, [/\bsummary\b/]),
    checkNumber: pick(CHECK_HEADER_PATTERNS),
    type: pick(TYPE_HEADER_PATTERNS),
  };
}

function looksLikeDataCell(cell) {
  const s = String(cell || "").trim();
  if (!s) return false;
  if (
    /^\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}/.test(s) ||
    /^\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}$/.test(s)
  ) {
    return true;
  }
  if (/^[$€£¥(+-]?\s*\d[\d.,]*[.,]\d{2}\s*[$€£¥)+-]?$/.test(s)) {
    return true;
  }
  return false;
}

function refineSplitColumns(cols, sampleRows) {
  if (cols.amount === -1 || (cols.debit !== -1 && cols.credit !== -1)) {
    return cols;
  }
  const hasMoneyAt = (colIdx) => sampleRows.some((r) => parseMoneyDetail(r[colIdx]) !== null);
  const amountDetails = sampleRows
    .map((r) => parseMoneyDetail(r[cols.amount]))
    .filter((d) => d !== null);
  const amountHasMoney = amountDetails.length > 0;
  const amountHasNegAndPos =
    amountDetails.some((d) => d.cents < 0) && amountDetails.some((d) => d.cents > 0);

  if (cols.debit !== -1 && amountHasMoney && (!hasMoneyAt(cols.debit) || amountHasNegAndPos)) {
    return { ...cols, debit: -1 };
  }
  if (cols.credit !== -1 && amountHasMoney && (!hasMoneyAt(cols.credit) || amountHasNegAndPos)) {
    return { ...cols, credit: -1 };
  }
  return cols;
}

export function findCsvHeaderRow(records) {
  const scanLimit = Math.min(records.length, 16);
  let bestIdx = 0;
  let bestCols = detectColumnsForHeaderRow(records[0] || []);
  let bestScore = -1;

  for (let i = 0; i < scanLimit; i += 1) {
    const rec = records[i];
    const nonEmptyCount = rec.filter((c) => String(c || "").trim().length > 0).length;
    if (nonEmptyCount < 2) continue;
    if (rec.some((c) => looksLikeDataCell(c))) continue;

    const sampleRows = records.slice(i + 1, i + 7);
    const cols = refineSplitColumns(detectColumnsForHeaderRow(rec), sampleRows);
    const hasMoney = cols.debit !== -1 || cols.credit !== -1 || cols.amount !== -1;
    const hasDateOrDesc = cols.date !== -1 || cols.description !== -1;
    if (!hasMoney || !hasDateOrDesc) continue;
    if (nonEmptyCount === 2 && cols.date === -1) continue;

    let score = 0;
    if (cols.date !== -1) score += 4;
    if (cols.debit !== -1 && cols.credit !== -1) score += 4;
    else if (cols.amount !== -1) score += 3;
    else score += 1;
    if (cols.description !== -1) score += 2;
    if (cols.balance !== -1) score += 2;
    if (nonEmptyCount >= 3) score += 1;

    const moneyCols = [cols.debit, cols.credit, cols.amount].filter((idx) => idx !== -1);
    const dataMoneyHits = sampleRows.filter((r) =>
      moneyCols.some((cIdx) => parseMoneyDetail(r[cIdx]) !== null)
    ).length;
    if (dataMoneyHits > 0) score += 4;

    if (cols.date !== -1) {
      const dateHits = sampleRows.filter((r) =>
        /\d{1,4}[\/\-.]\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2}|\d{1,2}[\s-]+[A-Za-z]{3,9}/.test(
          String(r[cols.date] || "").trim()
        )
      ).length;
      if (dateHits > 0) score += 3;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
      bestCols = cols;
    }
  }

  return { headerRowIndex: bestIdx, columns: bestCols };
}

function extractPreambleBalances(records, headerRowIndex, accountType) {
  let openingCents = null;
  let closingCents = null;
  let currency;

  const parseBalCell = (cell) => {
    const detail = parseMoneyDetail(cell);
    if (!detail) return null;
    if (detail.currency && !currency) currency = detail.currency;
    return parseBalanceCents(cell, accountType);
  };

  const openRe = /\b(?:opening|beginning|previous|starting|start|initial)\s+balance\b/i;
  const closeRe = /\b(?:closing|ending|end|new|final)\s+balance\b/i;

  for (let i = 0; i < headerRowIndex; i += 1) {
    const rec = records[i];
    // Detect explicit preamble currency label like "Currency,EUR"
    if (!currency && /\bcurrency\b/i.test(rec.join(" "))) {
      for (const cell of rec) {
        const cur = detectCurrencyFromToken(cell);
        if (cur) {
          currency = cur;
          break;
        }
      }
    }

    // Handle combined single-row Opening + Closing preamble as well as separate rows
    const openCellIdx = rec.findIndex((c) => openRe.test(String(c || "")));
    const closeCellIdx = rec.findIndex((c) => closeRe.test(String(c || "")));

    if (openCellIdx !== -1 && closeCellIdx !== -1) {
      if (openingCents === null) {
        const endBound = closeCellIdx > openCellIdx ? closeCellIdx : rec.length;
        for (let c = openCellIdx + 1; c < endBound; c += 1) {
          const parsed = parseBalCell(rec[c] || "");
          if (parsed !== null) {
            openingCents = parsed;
            break;
          }
        }
      }
      if (closingCents === null) {
        const endBound = openCellIdx > closeCellIdx ? openCellIdx : rec.length;
        for (let c = closeCellIdx + 1; c < endBound; c += 1) {
          const parsed = parseBalCell(rec[c] || "");
          if (parsed !== null) {
            closingCents = parsed;
            break;
          }
        }
      }
      continue;
    }

    if (openCellIdx !== -1 && openingCents === null) {
      for (let c = rec.length - 1; c >= 0; c -= 1) {
        const parsed = parseBalCell(rec[c] || "");
        if (parsed !== null) {
          openingCents = parsed;
          break;
        }
      }
    }
    if (closeCellIdx !== -1 && closingCents === null) {
      for (let c = rec.length - 1; c >= 0; c -= 1) {
        const parsed = parseBalCell(rec[c] || "");
        if (parsed !== null) {
          closingCents = parsed;
          break;
        }
      }
    }
  }

  return { openingCents, closingCents, currency };
}

function detectCurrencyFromMoneyColumns(records, headerRowIndex, columns, preambleCurrency) {
  const moneyColIndices = [columns.debit, columns.credit, columns.amount, columns.balance].filter(
    (idx) => idx !== -1
  );
  // 1. Check money/balance column headers first (e.g. "Amount (GBP)", "Betrag (EUR)")
  const headerRow = records[headerRowIndex] || [];
  for (const idx of moneyColIndices) {
    const cur = detectCurrencyFromToken(headerRow[idx] || "");
    if (cur) return cur;
  }
  // 2. Check money/balance data cells (never Description/Memo/Payee)
  for (let i = headerRowIndex + 1; i < records.length; i += 1) {
    const rec = records[i];
    for (const idx of moneyColIndices) {
      const detail = parseMoneyDetail(rec[idx]);
      if (detail?.currency) return detail.currency;
    }
  }
  // 3. Fallback to preamble currency, then USD
  return preambleCurrency || "USD";
}

function deltaCents(d, c, accountType) {
  return accountType === "credit_card" ? d - c : c - d;
}

function countRunningBalanceMatches(rows, openingCents, accountType) {
  let cursor = openingCents;
  let matches = 0;
  for (const row of rows) {
    const delta = deltaCents(row.debitCents, row.creditCents, accountType);
    if (cursor !== null) {
      const expected = cursor + delta;
      if (row.rowBal !== null) {
        if (row.rowBal === expected) matches += 1;
        cursor = row.rowBal;
      } else {
        cursor = expected;
      }
    } else if (row.rowBal !== null) {
      cursor = row.rowBal;
    }
  }
  return matches;
}

function isDebitDetail(detail) {
  if (detail.indicator === "DR") return true;
  if (detail.indicator === "CR") return false;
  return detail.cents < 0;
}

export function flipSignedAmountCell(raw) {
  const original = String(raw || "").trim();
  if (!original) return null;
  const before = parseMoneyDetail(original);
  if (!before || before.absCents === 0) return null;

  let candidate = null;
  const codePrefixRe = new RegExp(`^(${CURRENCY_CODE_LIST})\\s*([-−–—+])\\s*`, "i");
  const codeBareRe = new RegExp(`^(${CURRENCY_CODE_LIST})\\s+`, "i");
  const trailingMinusRe = new RegExp(`[-−–—](\\s*(?:(?:${CURRENCY_CODE_LIST})|[$€£¥]))?$`, "i");
  const trailingPlusRe = new RegExp(`\\+(\\s*(?:(?:${CURRENCY_CODE_LIST})|[$€£¥]))?$`, "i");

  if (/(?:^|\s)(DR|CR)\.?$/i.test(original)) {
    const m = original.match(/(^|\s)(DR|CR)(\.?)$/i);
    const nextTag = m[2].toUpperCase() === "DR" ? "CR" : "DR";
    const casedTag = m[2] === m[2].toLowerCase() ? nextTag.toLowerCase() : nextTag;
    const unsignedBase = toUnsignedSplitCell(original.slice(0, m.index));
    candidate = `${unsignedBase}${m[1]}${casedTag}${m[3]}`.trim();
  } else if (/^((?:CA|US|AU|A|C)\$|[$€£¥])\s*\(.*\)$/i.test(original)) {
    candidate = original.replace(
      /^((?:CA|US|AU|A|C)\$|[$€£¥])\s*\((.*)\)$/i,
      (_m, sym, inner) => `${sym}${inner.trim().replace(/^[-−–—]\s*/, "")}`
    );
  } else if (/^\(.*\)$/.test(original)) {
    candidate = original.slice(1, -1).trim().replace(/^[-−–—]\s*/, "");
  } else if (trailingMinusRe.test(original)) {
    candidate = original.replace(trailingMinusRe, "$1").trim();
  } else if (trailingPlusRe.test(original)) {
    candidate = `-${original.replace(trailingPlusRe, "$1").trim()}`;
  } else if (/^[-−–—]\s*((?:CA|US|AU|A|C)\$)/i.test(original)) {
    candidate = original.replace(/^[-−–—]\s*/, "");
  } else if (/^[-−–—]/.test(original)) {
    candidate = original.replace(/^[-−–—]\s*/, "");
  } else if (/^\+\s*((?:CA|US|AU|A|C)\$)/i.test(original)) {
    candidate = original.replace(/^\+\s*((?:CA|US|AU|A|C)\$)\s*/i, "$1-");
  } else if (/^\+/.test(original)) {
    candidate = `-${original.slice(1).trim()}`;
  } else if (codePrefixRe.test(original)) {
    candidate = original.replace(codePrefixRe, (_m, code, sign) =>
      sign === "+" ? `${code} -` : `${code} `
    );
  } else if (codeBareRe.test(original)) {
    candidate = original.replace(codeBareRe, "$1 -");
  } else if (/^((?:CA|US|AU|A|C)\$)\s*[-−–—]/i.test(original)) {
    candidate = original.replace(/^((?:CA|US|AU|A|C)\$)\s*[-−–—]\s*/i, "$1");
  } else if (/^((?:CA|US|AU|A|C)\$)\s*\+/i.test(original)) {
    candidate = original.replace(/^((?:CA|US|AU|A|C)\$)\s*\+\s*/i, "$1-");
  } else if (REGIONAL_DOLLAR_RE.test(original) && /^((?:CA|US|AU|A|C)\$)/i.test(original)) {
    // Place minus AFTER letter-prefixed regional symbol (e.g. CA$-200.00) so spreadsheets never treat -CA$ as a formula
    candidate = original.replace(/^((?:CA|US|AU|A|C)\$)\s*/i, "$1-");
  } else if (/^([$€£¥])\s*[-−–—]/i.test(original)) {
    candidate = original.replace(/^([$€£¥])\s*[-−–—]\s*/i, "$1");
  } else if (/^([$€£¥])\s*\+/i.test(original)) {
    candidate = original.replace(/^([$€£¥])\s*\+\s*/i, "-$1");
  } else {
    candidate = `-${original}`;
  }

  if (!candidate) return null;
  const after = parseMoneyDetail(candidate);
  if (!after || after.absCents !== before.absCents) return null;
  if (isDebitDetail(after) === isDebitDetail(before)) return null;
  return candidate;
}

function toUnsignedSplitCell(raw) {
  const original = String(raw || "").trim();
  if (!original) return "";
  const detail = parseMoneyDetail(original);
  if (!detail) return original;
  if (detail.cents >= 0 && detail.indicator === "NONE") return original;

  let cleaned = original.replace(/(?:^|\s)(?:DR|CR)\.?$/i, "").trim();
  if (/^((?:CA|US|AU|A|C)\$|[$€£¥])\s*\(.*\)$/i.test(cleaned)) {
    cleaned = cleaned.replace(
      /^((?:CA|US|AU|A|C)\$|[$€£¥])\s*\((.*)\)$/i,
      (_m, sym, inner) => `${sym}${inner.trim()}`
    );
  } else if (/^\(.*\)$/.test(cleaned)) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned
    .replace(/^[-−–—+]\s*/, "")
    .replace(new RegExp(`^(${CURRENCY_CODE_LIST})\\s*[-−–—+]\\s*`, "i"), "$1 ")
    .replace(/^((?:CA|US|AU|A|C)\$|[$€£¥])\s*[-−–—+]\s*/i, "$1")
    .replace(new RegExp(`[-−–—+](\\s*(?:(?:${CURRENCY_CODE_LIST})|[$€£¥]))?$`, "i"), "$1")
    .trim();

  const verified = parseMoneyDetail(cleaned);
  if (verified && verified.absCents === detail.absCents && verified.cents >= 0) {
    return cleaned;
  }
  return (detail.absCents / 100).toFixed(2);
}

function escapeCsvCell(raw, delimiter, options = {}) {
  let value = raw ?? "";
  if (options.neutralizeFormulas) {
    const trimmed = value.replace(/^[\s\u0000-\u001F\u007F\u200B-\u200D\uFEFF]+/, "");
    const isSafeMoneyLiteral =
      Boolean(options.isNumericCol) &&
      !/[\r\n\t]/.test(trimmed) &&
      !/^[=@]/.test(trimmed) &&
      !/^[+-]\s*[A-Za-z]/.test(trimmed) &&
      parseMoneyDetail(trimmed) !== null;
    if (isSafeMoneyLiteral) {
      value = trimmed;
    } else if (/^[=+\-@]/.test(trimmed)) {
      value = `'${trimmed}`;
    } else if (/^[\t\r\n]/.test(value)) {
      value = `'${value.replace(/^[\t\r\n]+/, "")}`;
    }
  }
  const needsQuote =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r");
  if (!needsQuote) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function serializeCsvRecords(records, delimiter, options = {}) {
  const lineEnding = options.lineEnding ?? "\n";
  const neutralizeFormulas = Boolean(options.neutralizeFormulas);
  const numericColumns = options.numericColumns;
  const headerRowIndex = options.headerRowIndex ?? 0;
  const lines = records.map((rec, rowIdx) =>
    rec
      .map((cell, colIdx) => {
        const isDataNumeric = rowIdx > headerRowIndex && Boolean(numericColumns?.has(colIdx));
        const trimmed = String(cell || "").trim();
        const isPreambleMoney =
          rowIdx < headerRowIndex &&
          colIdx > 0 &&
          !/^[=@]/.test(trimmed) &&
          !/^[+-]\s*[A-Za-z]/.test(trimmed) &&
          parseMoneyDetail(trimmed) !== null;
        return escapeCsvCell(cell, delimiter, {
          neutralizeFormulas,
          isNumericCol: isDataNumeric || isPreambleMoney,
        });
      })
      .join(delimiter)
  );
  return lines.join(lineEnding) + lineEnding;
}

function inferDateFormat(records, headerRowIndex, dateIdx, currency, explicitFormat) {
  const fmt = String(explicitFormat || "auto").trim().toLowerCase();
  if (fmt === "mdy" || fmt === "dmy") return fmt;
  if (dateIdx !== -1) {
    let dmyVotes = 0;
    let mdyVotes = 0;
    for (let i = headerRowIndex + 1; i < records.length; i += 1) {
      const m = String(records[i][dateIdx] || "")
        .trim()
        .match(/^(\d{1,2})[/-](\d{1,2})[/-]\d{2,4}$/);
      if (m) {
        const p1 = Number(m[1]);
        const p2 = Number(m[2]);
        if (p1 > 12 && p2 <= 12) dmyVotes += 1;
        else if (p2 > 12 && p1 <= 12) mdyVotes += 1;
      }
    }
    if (dmyVotes > 0 && mdyVotes === 0) return "dmy";
    if (mdyVotes > 0 && dmyVotes === 0) return "mdy";
    if (dmyVotes > mdyVotes) return "dmy";
    if (mdyVotes > dmyVotes) return "mdy";
  }
  return currency === "GBP" || currency === "EUR" ? "dmy" : "auto";
}

function resolvePositiveChargesCreditCard(rawStaged, columns, openingCents, reportedClosingCents, option) {
  if (option === true) return true;
  if (option === false) return false;
  const isSingleAmount = columns.debit === -1 && columns.credit === -1 && columns.amount !== -1;
  if (!isSingleAmount) return false;
  const nonZero = rawStaged.filter((r) => r.amountDetail && r.amountDetail.absCents > 0);
  if (nonZero.length === 0) return false;
  // Never invert when explicit DR/CR indicators are present
  if (nonZero.some((r) => r.amountDetail.indicator !== "NONE")) return false;

  const toRows = (invert) =>
    rawStaged.map((r) => {
      const amt = r.amountDetail;
      let d = 0;
      let c = 0;
      if (amt && amt.absCents > 0) {
        if (invert) {
          if (amt.cents > 0) d = amt.absCents;
          else c = amt.absCents;
        } else {
          if (amt.cents < 0) d = amt.absCents;
          else c = amt.absCents;
        }
      }
      return { debitCents: d, creditCents: c, rowBal: r.rowBal };
    });

  const hasBalances = rawStaged.some((r) => r.rowBal !== null);
  const hasSummaryBounds = openingCents !== null && reportedClosingCents !== null;

  if (hasBalances || hasSummaryBounds) {
    const normFwd = toRows(false);
    const invFwd = toRows(true);
    const normMatches = Math.max(
      countRunningBalanceMatches(normFwd, openingCents, "credit_card"),
      countRunningBalanceMatches([...normFwd].reverse(), openingCents, "credit_card")
    );
    const invMatches = Math.max(
      countRunningBalanceMatches(invFwd, openingCents, "credit_card"),
      countRunningBalanceMatches([...invFwd].reverse(), openingCents, "credit_card")
    );
    const normClosingOk =
      hasSummaryBounds &&
      openingCents +
        deltaCents(
          normFwd.reduce((s, r) => s + r.debitCents, 0),
          normFwd.reduce((s, r) => s + r.creditCents, 0),
          "credit_card"
        ) ===
        reportedClosingCents;
    const invClosingOk =
      hasSummaryBounds &&
      openingCents +
        deltaCents(
          invFwd.reduce((s, r) => s + r.debitCents, 0),
          invFwd.reduce((s, r) => s + r.creditCents, 0),
          "credit_card"
        ) ===
        reportedClosingCents;

    if (
      invMatches > normMatches &&
      (invMatches >= 2 || (openingCents !== null && invMatches >= 1))
    ) {
      return true;
    }
    if (invClosingOk && !normClosingOk && invMatches >= normMatches) {
      return true;
    }
    if (normMatches > 0 || normClosingOk) {
      return false;
    }
  }

  // Balance-less credit card CSV: check explicit Type column first if present
  if (columns.type !== -1) {
    let posSale = 0;
    let negSale = 0;
    for (const r of nonZero) {
      const t = (r.typeCell || "").toLowerCase();
      if (/\b(?:sale|purchase|charge|debit)\b/.test(t)) {
        if (r.amountDetail.cents > 0) posSale += 1;
        else negSale += 1;
      } else if (/\b(?:payment|return|refund|credit)\b/.test(t)) {
        if (r.amountDetail.cents < 0) posSale += 1;
        else negSale += 1;
      }
    }
    if (posSale > negSale) return true;
    if (negSale > posSale) return false;
  }

  // Fallback: strict unambiguous card-payment wording (never bare "autopay"/"credit"/"payment")
  let negStrongPayments = 0;
  let posStrongPayments = 0;
  let posNonPayments = 0;
  let negNonPayments = 0;
  for (const r of nonZero) {
    const isStrongPay = STRONG_CC_PAYMENT_RE.test(r.description);
    if (r.amountDetail.cents < 0) {
      if (isStrongPay) negStrongPayments += 1;
      else negNonPayments += 1;
    } else {
      if (isStrongPay) posStrongPayments += 1;
      else posNonPayments += 1;
    }
  }

  if (
    negStrongPayments > posStrongPayments &&
    posNonPayments >= negNonPayments &&
    posNonPayments >= 1
  ) {
    return true;
  }
  // Charges-only credit card CSV (e.g. Amex month with zero payment rows): all amounts positive, zero strong payment rows
  if (posStrongPayments === 0 && negNonPayments === 0 && negStrongPayments === 0 && posNonPayments >= 1) {
    return true;
  }
  return false;
}

export function auditCsv(csvText, options = {}) {
  const accountType = options.accountType === "credit_card" ? "credit_card" : "checking";
  const { records, lineNumbers, delimiter } = parseCsvWithLines(csvText);
  if (records.length < 2) {
    throw new Error("CSV must contain a header row and at least one transaction row.");
  }

  const { headerRowIndex, columns } = findCsvHeaderRow(records);
  const {
    date: dateIdx,
    description: descIdx,
    debit: debitIdx,
    credit: creditIdx,
    amount: amountIdx,
    balance: balIdx,
    checkNumber: checkIdx,
    type: typeIdx,
  } = columns;

  const preamble = extractPreambleBalances(records, headerRowIndex, accountType);
  const explicitOpening =
    options.opening !== undefined && options.opening !== ""
      ? parseBalanceCents(options.opening, accountType)
      : null;
  const explicitClosing =
    options.closing !== undefined && options.closing !== ""
      ? parseBalanceCents(options.closing, accountType)
      : null;

  let detectedCurrency = options.currency
    ? String(options.currency).toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3)
    : detectCurrencyFromMoneyColumns(records, headerRowIndex, columns, preamble.currency);
  if (detectedCurrency.length !== 3) detectedCurrency = "USD";

  const dateFormat = inferDateFormat(
    records,
    headerRowIndex,
    dateIdx,
    detectedCurrency,
    options.dateFormat || "auto"
  );

  let openingCents = explicitOpening !== null ? explicitOpening : preamble.openingCents;
  const reportedClosingCents = explicitClosing !== null ? explicitClosing : preamble.closingCents;

  const rawStaged = [];
  for (let i = headerRowIndex + 1; i < records.length; i += 1) {
    const rec = records[i];
    const origLine = lineNumbers[i] ?? i + 1;
    const firstCell = String(rec[0] || "").trim().toUpperCase();
    const dateCell = dateIdx !== -1 ? String(rec[dateIdx] || "").trim() : "";
    const descCell =
      descIdx !== -1 ? String(rec[descIdx] || "").trim() : rec.slice(0, 2).join(" ").trim();
    const looksLikeDate =
      /\d{1,4}[\/\-.]\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2}|\d{1,2}[\s-]+[A-Za-z]{3,9}/.test(dateCell);
    if (
      firstCell.startsWith("AUDIT SUMMARY") ||
      (!looksLikeDate && /^(?:TOTALS?|GRAND TOTAL|SUMMARY)(?:\s*:|\s*$)/.test(firstCell))
    ) {
      continue;
    }

    const rawDebitDetail = debitIdx !== -1 ? parseMoneyDetail(rec[debitIdx]) : null;
    const rawCreditDetail = creditIdx !== -1 ? parseMoneyDetail(rec[creditIdx]) : null;
    const amountDetail =
      debitIdx === -1 && creditIdx === -1 && amountIdx !== -1
        ? parseMoneyDetail(rec[amountIdx])
        : null;

    const hasAnyAmount =
      (rawDebitDetail && rawDebitDetail.absCents > 0) ||
      (rawCreditDetail && rawCreditDetail.absCents > 0) ||
      (amountDetail && amountDetail.absCents > 0);

    const rowBal = balIdx !== -1 ? parseBalanceCents(rec[balIdx], accountType) : null;

    // Skip Bank of America's synthetic "Beginning balance as of ..." row while capturing its balance
    if (
      !hasAnyAmount &&
      rowBal !== null &&
      /^(?:beginning|opening|starting|previous)\s+balance\b/i.test(descCell)
    ) {
      if (openingCents === null) openingCents = rowBal;
      continue;
    }

    if (!hasAnyAmount && rowBal === null) continue;

    const isoDate = dateCell ? normalizeDateIso(dateCell, dateFormat) : "";
    const checkNumber =
      (checkIdx !== -1 ? normalizeCheckNumber(rec[checkIdx]) : undefined) ??
      extractCheckNumberFromDescription(descCell);

    rawStaged.push({
      recordIndex: i,
      line: origLine,
      rawDate: dateCell,
      isoDate,
      description: descCell || "Bank Transaction",
      rawDebitDetail,
      rawCreditDetail,
      amountDetail,
      rowBal,
      rawAmountCell: amountIdx !== -1 ? String(rec[amountIdx] || "") : "",
      typeCell: typeIdx !== -1 ? String(rec[typeIdx] || "") : "",
      checkNumber,
    });
  }

  const positiveCharges =
    accountType === "credit_card"
      ? resolvePositiveChargesCreditCard(
          rawStaged,
          columns,
          openingCents,
          reportedClosingCents,
          options.positiveCharges
        )
      : false;

  const staged = rawStaged.map((item) => {
    let d = 0;
    let c = 0;
    if (debitIdx !== -1 || creditIdx !== -1) {
      d = item.rawDebitDetail ? item.rawDebitDetail.absCents : 0;
      c = item.rawCreditDetail ? item.rawCreditDetail.absCents : 0;
    } else if (item.amountDetail && item.amountDetail.absCents > 0) {
      const amt = item.amountDetail;
      if (amt.indicator === "DR") d = amt.absCents;
      else if (amt.indicator === "CR") c = amt.absCents;
      else if (positiveCharges) {
        if (amt.cents > 0) d = amt.absCents;
        else c = amt.absCents;
      } else {
        if (amt.cents < 0) d = amt.absCents;
        else c = amt.absCents;
      }
    }
    return {
      recordIndex: item.recordIndex,
      line: item.line,
      rawDate: item.rawDate,
      isoDate: item.isoDate,
      description: item.description,
      debitCents: d,
      creditCents: c,
      rowBal: item.rowBal,
      rawAmountCell: item.rawAmountCell,
      checkNumber: item.checkNumber,
    };
  });

  // Auto-detect reverse-chronological (newest-first) bank CSV exports (Chase, BofA, Capital One)
  let incDates = 0;
  let decDates = 0;
  for (let i = 1; i < staged.length; i += 1) {
    const prev = staged[i - 1].isoDate;
    const cur = staged[i].isoDate;
    if (/^\d{4}-\d{2}-\d{2}$/.test(prev) && /^\d{4}-\d{2}-\d{2}$/.test(cur)) {
      if (cur > prev) incDates += 1;
      else if (cur < prev) decDates += 1;
    }
  }

  let reversedOrder = false;
  if (staged.length >= 2) {
    const fwdMatches = countRunningBalanceMatches(staged, openingCents, accountType);
    const revRows = [...staged].reverse();
    const revMatches = countRunningBalanceMatches(revRows, openingCents, accountType);
    if (incDates === 0 && decDates >= 1) {
      if (revMatches >= fwdMatches) reversedOrder = true;
    } else if (decDates > incDates * 2 && revMatches > fwdMatches) {
      // Tolerates an occasional backdated posting inside a predominantly newest-first export
      reversedOrder = true;
    } else if (
      incDates === 0 &&
      decDates === 0 &&
      revMatches > fwdMatches &&
      (revMatches >= 2 || (openingCents !== null && revMatches >= 1))
    ) {
      reversedOrder = true;
    }
  }

  const ordered = reversedOrder ? [...staged].reverse() : staged;

  let cursor = openingCents;
  let totalDebits = 0;
  let totalCredits = 0;
  let verified = 0;
  const mismatches = [];
  const rows = [];

  for (const item of ordered) {
    const d = item.debitCents;
    const c = item.creditCents;
    totalDebits += d;
    totalCredits += c;

    let expected = null;
    let variance = null;
    let isSignFlip = false;
    let canAutoFixSignFlip = false;

    if (cursor !== null) {
      expected = cursor + deltaCents(d, c, accountType);
      if (item.rowBal !== null) {
        variance = item.rowBal - expected;
        if (variance === 0) {
          verified += 1;
        } else {
          const flipped = cursor + deltaCents(c, d, accountType);
          isSignFlip = flipped === item.rowBal && (d > 0 || c > 0);
          if (isSignFlip) {
            const supportsSwap = debitIdx !== -1 && creditIdx !== -1;
            const supportsSignedFlip =
              debitIdx === -1 &&
              creditIdx === -1 &&
              amountIdx !== -1 &&
              flipSignedAmountCell(item.rawAmountCell) !== null;
            canAutoFixSignFlip = supportsSwap || supportsSignedFlip;
          }
          mismatches.push({
            recordIndex: item.recordIndex,
            line: item.line,
            date: item.rawDate,
            desc: item.description,
            printed: item.rowBal,
            expected,
            variance,
            isSignFlip,
            canAutoFixSignFlip,
            amount: d || c,
          });
        }
        cursor = item.rowBal;
      } else {
        cursor = expected;
      }
    } else if (item.rowBal !== null) {
      cursor = item.rowBal;
    }

    rows.push({
      ...item,
      expected,
      variance,
      isSignFlip,
      canAutoFixSignFlip,
    });
  }

  const computedClosing =
    openingCents !== null ? openingCents + deltaCents(totalDebits, totalCredits, accountType) : null;
  const closingVar =
    reportedClosingCents !== null && computedClosing !== null
      ? reportedClosingCents - computedClosing
      : null;
  const hasIssue = mismatches.length > 0 || (closingVar !== null && closingVar !== 0);

  return {
    delimiter,
    headerRowIndex,
    columns,
    currency: detectedCurrency,
    dateFormat,
    accountType,
    positiveCharges,
    reversedOrder,
    openingCents,
    reportedClosingCents,
    computedClosing,
    closingVar,
    totalDebits,
    totalCredits,
    verified,
    mismatches,
    rows,
    hasIssue,
    records,
  };
}

export function autoFixCsvSignFlips(csvText, options = {}) {
  const before = auditCsv(csvText, options);
  const fixable = before.mismatches.filter((m) => m.canAutoFixSignFlip);
  if (fixable.length === 0) {
    return {
      changed: false,
      fixedLines: [],
      fixedCsvText: csvText,
      before,
      after: before,
    };
  }

  const records = before.records.map((r) => [...r]);
  const { debit: debitIdx, credit: creditIdx, amount: amountIdx, balance: balIdx } = before.columns;
  const minCols = Math.max(
    records[before.headerRowIndex]?.length ?? 0,
    debitIdx + 1,
    creditIdx + 1,
    amountIdx + 1
  );
  const fixedLines = [];

  for (const m of fixable) {
    const rec = records[m.recordIndex];
    if (!rec) continue;
    while (rec.length < minCols) rec.push("");

    if (debitIdx !== -1 && creditIdx !== -1) {
      const prevD = rec[debitIdx] ?? "";
      const prevC = rec[creditIdx] ?? "";
      rec[debitIdx] = toUnsignedSplitCell(prevC);
      rec[creditIdx] = toUnsignedSplitCell(prevD);
      if (amountIdx !== -1 && rec[amountIdx]) {
        const amtDetail = parseMoneyDetail(rec[amountIdx]);
        if (amtDetail && amtDetail.absCents === m.amount && m.amount > 0) {
          const flippedAmt = flipSignedAmountCell(rec[amountIdx]);
          if (flippedAmt !== null) rec[amountIdx] = flippedAmt;
        }
      }
      fixedLines.push(m.line);
    } else if (debitIdx === -1 && creditIdx === -1 && amountIdx !== -1) {
      const flipped = flipSignedAmountCell(rec[amountIdx] ?? "");
      if (flipped !== null) {
        rec[amountIdx] = flipped;
        fixedLines.push(m.line);
      }
    }
  }

  if (fixedLines.length === 0) {
    return {
      changed: false,
      fixedLines: [],
      fixedCsvText: csvText,
      before,
      after: before,
    };
  }

  const numericColumns = new Set(
    [debitIdx, creditIdx, amountIdx, balIdx].filter((idx) => idx >= 0)
  );
  const fixedCsvText = serializeCsvRecords(records, before.delimiter, {
    lineEnding: "\r\n",
    neutralizeFormulas: true,
    numericColumns,
    headerRowIndex: before.headerRowIndex,
  });
  const after = auditCsv(fixedCsvText, {
    ...options,
    positiveCharges: before.positiveCharges,
  });
  return {
    changed: true,
    fixedLines,
    fixedCsvText,
    before,
    after,
  };
}

export function readCliFlag(args, name, { allowNegative = false } = {}) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const val = args[i + 1];
  if (val === undefined || val === "") {
    throw new Error(`Missing value for flag ${name}`);
  }
  if (val.startsWith("--") || (!allowNegative && val.startsWith("-"))) {
    throw new Error(`Flag ${name} requires a value (got '${val}')`);
  }
  return val;
}

export function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

function fmt(cents, currency = "USD") {
  if (cents === null || cents === undefined) return "N/A";
  const sign = cents < 0 ? "-" : "";
  const sym =
    currency === "EUR"
      ? "€"
      : currency === "GBP"
        ? "£"
        : currency === "CAD"
          ? "CA$"
          : currency === "AUD"
            ? "AU$"
            : currency === "CHF"
              ? "CHF "
              : currency === "NZD"
                ? "NZ$"
                : currency === "JPY"
                  ? "¥"
                  : "$";
  return `${sign}${sym}${(Math.abs(cents) / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  if (!file || file.startsWith("-")) {
    console.error(
      "Usage: node bin/audit-csv.mjs <file.csv> [--opening 1000.00] [--closing 1200.00] [--type checking|credit_card] [--positive-charges] [--currency USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY] [--date-format auto|mdy|dmy] [--fix] [--out fixed.csv]"
    );
    process.exit(1);
  }

  let options;
  let doFix;
  let outFile;
  try {
    options = {
      accountType: readCliFlag(args, "--type") === "credit_card" ? "credit_card" : "checking",
      currency: readCliFlag(args, "--currency"),
      opening: readCliFlag(args, "--opening", { allowNegative: true }),
      closing: readCliFlag(args, "--closing", { allowNegative: true }),
      dateFormat: readCliFlag(args, "--date-format") || "auto",
      positiveCharges: args.includes("--positive-charges") ? true : undefined,
    };
    doFix = args.includes("--fix");
    outFile = readCliFlag(args, "--out");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const rawText = fs.readFileSync(file, "utf8");

  if (doFix) {
    const repair = autoFixCsvSignFlips(rawText, options);
    const parsedFile = path.parse(file);
    const targetPath = outFile || path.join(parsedFile.dir, `${parsedFile.name}-fixed.csv`);
    if (repair.changed) {
      fs.writeFileSync(targetPath, repair.fixedCsvText, "utf8");
    }
    const res = repair.after;
    console.log(
      `Auto-Fix: ${repair.changed ? `repaired ${repair.fixedLines.length} sign-flip row(s) -> ${targetPath}` : "no auto-fixable sign flips found"}`
    );
    console.log(
      `Status: ${res.hasIssue ? "DISCREPANCY" : "RECONCILED"} (${res.mismatches.length} broken row(s), ${res.verified} verified row(s))`
    );
    console.log(
      `Totals: Debits ${fmt(res.totalDebits, res.currency)} | Credits ${fmt(res.totalCredits, res.currency)} | Computed Closing ${fmt(res.computedClosing, res.currency)} | Closing Variance ${fmt(res.closingVar, res.currency)}`
    );
    for (const m of res.mismatches) {
      console.log(
        `- CSV Line #${m.line} (${m.date} ${m.desc}): printed ${fmt(m.printed, res.currency)} vs expected ${fmt(m.expected, res.currency)} (variance ${fmt(m.variance, res.currency)})`
      );
    }
    process.exit(res.hasIssue ? 2 : 0);
  }

  const res = auditCsv(rawText, options);
  const orderNote = res.reversedOrder ? " [newest-first auto-sorted]" : "";
  console.log(
    `Status: ${res.hasIssue ? "DISCREPANCY" : "RECONCILED"} (${res.mismatches.length} broken row(s), ${res.verified} verified row(s))${orderNote}`
  );
  console.log(
    `Totals: Debits ${fmt(res.totalDebits, res.currency)} | Credits ${fmt(res.totalCredits, res.currency)} | Computed Closing ${fmt(res.computedClosing, res.currency)} | Closing Variance ${fmt(res.closingVar, res.currency)}`
  );
  for (const m of res.mismatches) {
    console.log(
      `- CSV Line #${m.line} (${m.date} ${m.desc}): printed ${fmt(m.printed, res.currency)} vs expected ${fmt(m.expected, res.currency)} (variance ${fmt(m.variance, res.currency)})`
    );
    if (m.isSignFlip) {
      console.log(
        `  -> SIGN FLIP DETECTED: moving ${fmt(m.amount, res.currency)} between Debit and Credit eliminates the ${fmt(Math.abs(m.variance), res.currency)} variance.`
      );
    }
  }
  process.exit(res.hasIssue ? 2 : 0);
}

if (isDirectEntrypoint(import.meta.url)) {
  main();
}
