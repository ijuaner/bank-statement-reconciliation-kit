#!/usr/bin/env node
/**
 * Converts a reconciled bank/credit-card CSV into an Error OL-222-safe
 * QuickBooks Web Connect (.QBO / OFX 1.02 SGML) file (v1.3.0) with:
 *   - Real bank CSV support: Chase newest-first chronological ordering, Bank of America
 *     summary preambles, UK Barclays/Lloyds Money Out/In, EU semicolon/decimal-comma CSVs
 *   - Unified credit-card polarity handling (Chase negative-charge & Amex/Citi positive-charge)
 *   - U.S. Bank check-number asterisk sanitization (1842* -> <CHECKNUM>1842)
 *   - Strict USASCII transliteration & entity-safe truncation (<NAME> <= 32 chars)
 *   - CRLF OFX 1.02 header framing + blank line separator
 *   - Currency-aware <CURDEF> and neutral non-US <BANKID>000000000
 *   - Deterministic SHA-256 <FITID> hashes to prevent duplicate imports
 */
import crypto from "node:crypto";
import fs from "node:fs";
import {
  auditCsv,
  isDirectEntrypoint,
  normalizeDateIso,
  parseMoneyToCents,
  readCliFlag,
} from "./audit-csv.mjs";

export function toSafeAscii(raw) {
  return String(raw || "")
    .replace(/[\u2014\u2013\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/\u20AC/g, "EUR")
    .replace(/\u00A3/g, "GBP")
    .replace(/\u00A5/g, "JPY")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Escapes SGML special characters (&, <, >) while ensuring truncation NEVER
 * slices through the middle of an entity (e.g. "&am" at byte 32 -> OL-222).
 */
export function ofxEscape(raw, maxLen) {
  const cleaned = toSafeAscii(raw);
  let out = "";
  for (const ch of cleaned) {
    const piece = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    if (out.length + piece.length > maxLen) break;
    out += piece;
  }
  return out.trimEnd();
}

export function toOfxDate(raw, dateFormat = "auto") {
  const iso = normalizeDateIso(raw, dateFormat);
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return `${iso.replace(/-/g, "")}120000`;
  }
  return "20260101120000";
}

export function convertCsvToQbo(csvText, options = {}) {
  const accountType = options.accountType === "credit_card" ? "credit_card" : "checking";
  const dateFormat = String(options.dateFormat || "auto").trim().toLowerCase();
  const hasExplicitClosing =
    options.closing !== undefined && options.closing !== null && options.closing !== "";
  const audit = auditCsv(csvText, {
    accountType,
    currency: options.currency,
    closing: hasExplicitClosing ? String(options.closing) : undefined,
    dateFormat,
    positiveCharges: options.positiveCharges,
  });

  const acct =
    (String(options.acct || "0000").replace(/[^A-Za-z0-9]/g, "") || "0000").slice(0, 22);
  const isCc = accountType === "credit_card";
  const currency = audit.currency || "USD";
  const bankId = currency === "USD" ? "021000021" : "000000000";
  const intuBid =
    (String(options.bid || "2430").replace(/[^0-9]/g, "") || "2430").slice(0, 10);

  const validRows = audit.rows.filter((r) => r.debitCents > 0 || r.creditCents > 0);
  const explicitClosingCents = hasExplicitClosing
    ? parseMoneyToCents(String(options.closing))
    : null;
  const inferredLastBal = validRows.length > 0 ? validRows[validRows.length - 1].rowBal : null;
  const closingCents =
    explicitClosingCents ?? audit.reportedClosingCents ?? inferredLastBal ?? audit.computedClosing ?? 0;
  const closing = (closingCents / 100).toFixed(2);

  const trns = [];
  const dates = [];
  for (let i = 0; i < validRows.length; i += 1) {
    const r = validRows[i];
    const dt = toOfxDate(r.isoDate || r.rawDate, audit.dateFormat);
    dates.push(dt);
    const desc = r.description || "Bank Transaction";
    // Both checking & credit_card use QuickBooks cashflow convention: charges/outflows negative, payments/inflows positive
    const signedCents = r.creditCents - r.debitCents;
    const signedStr = (signedCents / 100).toFixed(2);
    const fitId = crypto
      .createHash("sha256")
      .update(`${acct}|${dt}|${signedStr}|${desc}|${i}`)
      .digest("hex")
      .slice(0, 20)
      .toUpperCase();
    const checkNum = r.checkNumber ? ofxEscape(r.checkNumber, 12) : "";
    const block = [
      "<STMTTRN>",
      `<TRNTYPE>${signedCents >= 0 ? "CREDIT" : "DEBIT"}`,
      `<DTPOSTED>${dt}`,
      `<TRNAMT>${signedStr}`,
      `<FITID>${fitId}`,
    ];
    if (checkNum) block.push(`<CHECKNUM>${checkNum}`);
    block.push(
      `<NAME>${ofxEscape(desc, 32) || "Bank Transaction"}`,
      `<MEMO>${ofxEscape(desc, 255) || "Bank Transaction"}`,
      "</STMTTRN>"
    );
    trns.push(block.join("\r\n"));
  }

  const sortedDates = [...dates].sort();
  const dtStart = sortedDates[0] || "20260101120000";
  const dtEnd = sortedDates[sortedDates.length - 1] || dtStart;
  const nowStamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);

  const header = [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "SECURITY:NONE",
    "ENCODING:USASCII",
    "CHARSET:1252",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
  ].join("\r\n");

  const bodyLines = isCc
    ? [
        "<OFX>",
        "<SIGNONMSGSRSV1>",
        "<SONRS>",
        "<STATUS>",
        "<CODE>0",
        "<SEVERITY>INFO",
        "</STATUS>",
        `<DTSERVER>${nowStamp}`,
        "<LANGUAGE>ENG",
        `<INTU.BID>${intuBid}`,
        "</SONRS>",
        "</SIGNONMSGSRSV1>",
        "<CREDITCARDMSGSRSV1>",
        "<CCSTMTTRNRS>",
        "<TRNUID>1",
        "<STATUS>",
        "<CODE>0",
        "<SEVERITY>INFO",
        "</STATUS>",
        "<CCSTMTRS>",
        `<CURDEF>${currency}`,
        "<CCACCTFROM>",
        `<ACCTID>${acct}`,
        "</CCACCTFROM>",
        "<BANKTRANLIST>",
        `<DTSTART>${dtStart}`,
        `<DTEND>${dtEnd}`,
        ...trns,
        "</BANKTRANLIST>",
        "<LEDGERBAL>",
        `<BALAMT>${closing}`,
        `<DTASOF>${dtEnd}`,
        "</LEDGERBAL>",
        "</CCSTMTRS>",
        "</CCSTMTTRNRS>",
        "</CREDITCARDMSGSRSV1>",
        "</OFX>",
      ]
    : [
        "<OFX>",
        "<SIGNONMSGSRSV1>",
        "<SONRS>",
        "<STATUS>",
        "<CODE>0",
        "<SEVERITY>INFO",
        "</STATUS>",
        `<DTSERVER>${nowStamp}`,
        "<LANGUAGE>ENG",
        `<INTU.BID>${intuBid}`,
        "</SONRS>",
        "</SIGNONMSGSRSV1>",
        "<BANKMSGSRSV1>",
        "<STMTTRNRS>",
        "<TRNUID>1",
        "<STATUS>",
        "<CODE>0",
        "<SEVERITY>INFO",
        "</STATUS>",
        "<STMTRS>",
        `<CURDEF>${currency}`,
        "<BANKACCTFROM>",
        `<BANKID>${bankId}`,
        `<ACCTID>${acct}`,
        "<ACCTTYPE>CHECKING",
        "</BANKACCTFROM>",
        "<BANKTRANLIST>",
        `<DTSTART>${dtStart}`,
        `<DTEND>${dtEnd}`,
        ...trns,
        "</BANKTRANLIST>",
        "<LEDGERBAL>",
        `<BALAMT>${closing}`,
        `<DTASOF>${dtEnd}`,
        "</LEDGERBAL>",
        "</STMTRS>",
        "</STMTTRNRS>",
        "</BANKMSGSRSV1>",
        "</OFX>",
      ];

  return {
    qbo: `${header}\r\n${bodyLines.join("\r\n")}\r\n`,
    transactionCount: trns.length,
    currency,
    reversedOrder: audit.reversedOrder,
    positiveCharges: audit.positiveCharges,
  };
}

function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  if (!file || file.startsWith("-")) {
    console.error(
      "Usage: node bin/csv-to-qbo.mjs <file.csv> [--acct 4821] [--type checking|credit_card] [--positive-charges] [--currency USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY] [--bid 2430] [--date-format auto|mdy|dmy] [--closing 0.00] [--out statement.qbo]"
    );
    process.exit(1);
  }

  let outFile;
  let opts;
  try {
    outFile = readCliFlag(args, "--out");
    opts = {
      acct: readCliFlag(args, "--acct") || "0000",
      accountType: readCliFlag(args, "--type") || "checking",
      currency: readCliFlag(args, "--currency"),
      bid: readCliFlag(args, "--bid") || "2430",
      dateFormat: readCliFlag(args, "--date-format") || "auto",
      closing: readCliFlag(args, "--closing", { allowNegative: true }),
      positiveCharges: args.includes("--positive-charges") ? true : undefined,
    };
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const res = convertCsvToQbo(fs.readFileSync(file, "utf8"), opts);
  if (outFile) {
    fs.writeFileSync(outFile, res.qbo, "utf8");
    console.log(`Wrote ${res.transactionCount} transactions (${res.currency}) to ${outFile}`);
  } else {
    process.stdout.write(res.qbo);
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  main();
}
