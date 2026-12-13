#!/usr/bin/env node
/**
 * Converts a reconciled bank/credit-card CSV into an Error OL-222-safe
 * QuickBooks Web Connect (.QBO / OFX 1.02 SGML) file with:
 *   - Strict USASCII transliteration (no em-dashes, smart quotes, or UTF-8 bytes)
 *   - Entity-safe truncation (<NAME> <= 32 chars, <MEMO> <= 255 chars; never slices &amp;)
 *   - CRLF OFX 1.02 header framing + blank line separator
 *   - Currency-aware <CURDEF> and neutral non-US <BANKID>000000000
 *   - Deterministic SHA-256 <FITID> hashes to prevent duplicate imports
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { parseCsv, parseMoneyToCents } from "./audit-csv.mjs";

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
  const s = String(raw || "").trim();
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    return `${iso[1]}${iso[2].padStart(2, "0")}${iso[3].padStart(2, "0")}120000`;
  }
  const slash = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (slash) {
    const p1 = Number(slash[1]);
    const p2 = Number(slash[2]);
    const useDmy = dateFormat === "dmy" || (dateFormat === "auto" && p1 > 12 && p2 <= 12);
    const month = useDmy ? slash[2] : slash[1];
    const day = useDmy ? slash[1] : slash[2];
    return `${slash[3]}${month.padStart(2, "0")}${day.padStart(2, "0")}120000`;
  }
  const dot = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dot) {
    return `${dot[3]}${dot[2].padStart(2, "0")}${dot[1].padStart(2, "0")}120000`;
  }
  return "20260101120000";
}

function main() {
  const args = process.argv.slice(2);
  const file = args[0];
  if (!file || file.startsWith("-")) {
    console.error(
      "Usage: node bin/csv-to-qbo.mjs <file.csv> [--acct 4821] [--type checking|credit_card] [--currency USD|EUR|GBP|CAD] [--bid 2430] [--date-format auto|mdy|dmy] [--closing 0.00] [--out statement.qbo]"
    );
    process.exit(1);
  }
  const getFlag = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
  };

  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  if (rows.length < 2) {
    console.error("CSV must contain a header row and at least one transaction row.");
    process.exit(1);
  }
  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  const findCol = (res) => headers.findIndex((h) => res.some((re) => re.test(h)));
  const dateIdx = findCol([/\bdate\b/, /\bposted\b/, /\bdatum\b/]);
  const descIdx = findCol([/\bdesc/, /\bpayee\b/, /\bmemo\b/, /\bverwendung/]);
  const debitIdx = findCol([/\bdebit\b/, /\bwithdraw/, /\bcharge/, /\bsoll\b/]);
  const creditIdx = findCol([/\bcredit\b/, /\bdeposit/, /\bpayment/, /\bhaben\b/]);
  const amtIdx = findCol([/\bamount\b/, /\bsigned\b/, /\bbetrag\b/]);
  const checkIdx = findCol([/\bcheck/, /\bcheque/]);

  const acct = getFlag("--acct", "0000").replace(/[^A-Za-z0-9]/g, "") || "0000";
  const isCc = getFlag("--type", "checking") === "credit_card";
  const rawCur = getFlag("--currency", "USD").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3);
  const currency = rawCur.length === 3 ? rawCur : "USD";
  const bankId = currency === "USD" ? "021000021" : "000000000";
  const intuBid = getFlag("--bid", "2430").replace(/[^0-9]/g, "") || "2430";
  const dateFormat = getFlag("--date-format", "auto").toLowerCase();
  const closingCents = parseMoneyToCents(getFlag("--closing", "0")) ?? 0;
  const closing = (closingCents / 100).toFixed(2);
  const outFile = getFlag("--out", "");

  const trns = [];
  const dates = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (/^(AUDIT SUMMARY|TOTALS?:?$)/i.test((r[0] || "").trim())) continue;
    const dt = toOfxDate(dateIdx !== -1 ? r[dateIdx] : "", dateFormat);
    dates.push(dt);
    const desc = (descIdx !== -1 ? r[descIdx] : "") || "Bank Transaction";
    let signedCents = 0;
    if (debitIdx !== -1 || creditIdx !== -1) {
      const d = Math.abs(parseMoneyToCents(debitIdx !== -1 ? r[debitIdx] : null) ?? 0);
      const c = Math.abs(parseMoneyToCents(creditIdx !== -1 ? r[creditIdx] : null) ?? 0);
      signedCents = c - d;
    } else if (amtIdx !== -1) {
      signedCents = parseMoneyToCents(r[amtIdx]) ?? 0;
    }
    const signedStr = (signedCents / 100).toFixed(2);
    const fitId = crypto
      .createHash("sha256")
      .update(`${acct}|${dt}|${signedStr}|${desc}|${i}`)
      .digest("hex")
      .slice(0, 20)
      .toUpperCase();
    const checkNum = checkIdx !== -1 && r[checkIdx] ? ofxEscape(r[checkIdx], 12) : "";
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

  const dtStart = dates[0] || "20260101120000";
  const dtEnd = dates[dates.length - 1] || dtStart;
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

  const qbo = `${header}\r\n${bodyLines.join("\r\n")}\r\n`;

  if (outFile) {
    fs.writeFileSync(outFile, qbo, "utf8");
    console.log(`Wrote ${trns.length} transactions (${currency}) to ${outFile}`);
  } else {
    process.stdout.write(qbo);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
