#!/usr/bin/env node
/**
 * Converts a reconciled CSV into QuickBooks Web Connect (.QBO / OFX 1.02)
 * with deterministic SHA-256 FITIDs to prevent duplicate imports.
 */
import crypto from "node:crypto";
import fs from "node:fs";

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith("-")) {
  console.error("Usage: node bin/csv-to-qbo.mjs <file.csv> [--acct 4821] [--type checking|credit_card] [--closing 0.00] [--out statement.qbo]");
  process.exit(1);
}
const getFlag = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};

function parseCsv(text) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n").filter(Boolean).map((line) => {
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < line.length; i++) {
      if (q) { if (line[i] === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (line[i] === '"') q = false; else cur += line[i]; }
      else if (line[i] === '"') q = true;
      else if (line[i] === ",") { out.push(cur.trim()); cur = ""; }
      else cur += line[i];
    }
    out.push(cur.trim());
    return out;
  });
}

function ofxEsc(s, max) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s+/g, " ").trim().slice(0, max);
}

function toOfxDate(raw) {
  const iso = String(raw || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}${iso[2]}${iso[3]}120000`;
  const us = String(raw || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) return `${us[3]}${us[1].padStart(2, "0")}${us[2].padStart(2, "0")}120000`;
  return "20260101120000";
}

const rows = parseCsv(fs.readFileSync(file, "utf8"));
const headers = rows[0].map((h) => h.toLowerCase());
const dateIdx = headers.findIndex((h) => /date/.test(h));
const descIdx = headers.findIndex((h) => /desc|payee|memo/.test(h));
const debitIdx = headers.findIndex((h) => /debit|withdraw|charge/.test(h));
const creditIdx = headers.findIndex((h) => /credit|deposit|payment/.test(h));
const amtIdx = headers.findIndex((h) => /amount/.test(h));

const acct = getFlag("--acct", "0000").replace(/[^A-Za-z0-9]/g, "") || "0000";
const isCc = getFlag("--type", "checking") === "credit_card";
const closing = Number(getFlag("--closing", "0")).toFixed(2);
const outFile = getFlag("--out", "");

const trns = [];
const dates = [];
for (let i = 1; i < rows.length; i++) {
  const r = rows[i];
  const dt = toOfxDate(r[dateIdx]);
  dates.push(dt);
  const desc = r[descIdx] || "Bank Transaction";
  let signed = 0;
  if (debitIdx !== -1 || creditIdx !== -1) {
    const d = Number(String(r[debitIdx] || "0").replace(/[$,\s]/g, "")) || 0;
    const c = Number(String(r[creditIdx] || "0").replace(/[$,\s]/g, "")) || 0;
    signed = Math.abs(c) - Math.abs(d);
  } else if (amtIdx !== -1) {
    signed = Number(String(r[amtIdx] || "0").replace(/[$,\s]/g, "")) || 0;
  }
  const fitId = crypto.createHash("sha256").update(`${acct}|${dt}|${signed.toFixed(2)}|${desc}|${i}`).digest("hex").slice(0, 20).toUpperCase();
  trns.push([
    "<STMTTRN>",
    `<TRNTYPE>${signed >= 0 ? "CREDIT" : "DEBIT"}`,
    `<DTPOSTED>${dt}`,
    `<TRNAMT>${signed.toFixed(2)}`,
    `<FITID>${fitId}`,
    `<NAME>${ofxEsc(desc, 32)}`,
    `<MEMO>${ofxEsc(desc, 255)}`,
    "</STMTTRN>",
  ].join("\r\n"));
}

const dtStart = dates[0] || "20260101120000";
const dtEnd = dates[dates.length - 1] || dtStart;
const nowStamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);

const qbo = [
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
  "<OFX>",
  "<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>",
  `<DTSERVER>${nowStamp}<LANGUAGE>ENG<INTU.BID>2430</SONRS></SIGNONMSGSRSV1>`,
  isCc
    ? `<CREDITCARDMSGSRSV1><CCSTMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>${acct}</CCACCTFROM><BANKTRANLIST><DTSTART>${dtStart}<DTEND>${dtEnd}\r\n${trns.join("\r\n")}\r\n</BANKTRANLIST><LEDGERBAL><BALAMT>${closing}<DTASOF>${dtEnd}</LEDGERBAL></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>`
    : `<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>021000021<ACCTID>${acct}<ACCTTYPE>CHECKING</BANKACCTFROM><BANKTRANLIST><DTSTART>${dtStart}<DTEND>${dtEnd}\r\n${trns.join("\r\n")}\r\n</BANKTRANLIST><LEDGERBAL><BALAMT>${closing}<DTASOF>${dtEnd}</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1>`,
  "</OFX>",
  "",
].join("\r\n");

if (outFile) {
  fs.writeFileSync(outFile, qbo, "utf8");
  console.log(`Wrote ${trns.length} transactions to ${outFile}`);
} else {
  process.stdout.write(qbo);
}
