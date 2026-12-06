#!/usr/bin/env node
/**
 * Zero-dependency integer-cent CSV Bank Statement Auditor.
 * Detects OCR sign flips (2x error), dropped rows, and closing balance variance.
 * Part of https://github.com/ijuaner/bank-statement-reconciliation-kit (powered by StmtCheck).
 */
import fs from "node:fs";

function parseMoneyToCents(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s || s === "-" || s === "—" || /^n\/a$/i.test(s)) return null;
  let neg = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[$,£€¥\s]/g, "");
  if (s.startsWith("-")) { neg = true; s = s.slice(1); }
  else if (s.startsWith("+")) { s = s.slice(1); }
  if (!/^\d+(\.\d{1,4})?$/.test(s)) return null;
  const val = Number(s);
  return Number.isFinite(val) ? (neg ? -Math.round(val * 100) : Math.round(val * 100)) : null;
}

function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { row.push(field.trim()); field = ""; }
    else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = []; field = "";
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function fmt(cents) {
  if (cents === null) return "N/A";
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const args = process.argv.slice(2);
const file = args[0];
if (!file || file.startsWith("-")) {
  console.error("Usage: node bin/audit-csv.mjs <file.csv> [--opening 1000.00] [--closing 1200.00] [--type checking|credit_card]");
  process.exit(1);
}
const getFlag = (name) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
};

const accountType = getFlag("--type") === "credit_card" ? "credit_card" : "checking";
const openingCents = parseMoneyToCents(getFlag("--opening"));
const reportedClosingCents = parseMoneyToCents(getFlag("--closing"));

const records = parseCsv(fs.readFileSync(file, "utf8"));
if (records.length < 2) {
  console.error("CSV must contain a header row and at least one transaction row.");
  process.exit(1);
}

const headers = records[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
const findCol = (res) => headers.findIndex((h) => res.some((re) => re.test(h)));
const dateIdx = findCol([/\bdate\b/, /\bposted\b/]);
const descIdx = findCol([/\bdesc/, /\bpayee\b/, /\bmemo\b/]);
const debitIdx = findCol([/\bdebit\b/, /\bwithdraw/, /\bcharge/]);
const creditIdx = findCol([/\bcredit\b/, /\bdeposit/, /\bpayment/]);
const amountIdx = findCol([/\bamount\b/, /\bsigned\b/]);
const balIdx = findCol([/\bbalance\b/, /\brunning\b/]);

const delta = (d, c) => (accountType === "credit_card" ? d - c : c - d);

let cursor = openingCents;
let totalDebits = 0;
let totalCredits = 0;
let verified = 0;
let mismatches = [];

for (let i = 1; i < records.length; i++) {
  const rec = records[i];
  if (/^(AUDIT SUMMARY|TOTAL)/i.test(rec[0] || "")) continue;
  let d = 0, c = 0;
  if (debitIdx !== -1 || creditIdx !== -1) {
    const rd = debitIdx !== -1 ? parseMoneyToCents(rec[debitIdx]) : null;
    const rc = creditIdx !== -1 ? parseMoneyToCents(rec[creditIdx]) : null;
    d = rd !== null ? Math.abs(rd) : 0;
    c = rc !== null ? Math.abs(rc) : 0;
  } else if (amountIdx !== -1) {
    const amt = parseMoneyToCents(rec[amountIdx]);
    if (amt !== null) { if (amt < 0) d = Math.abs(amt); else c = amt; }
  }
  const rowBal = balIdx !== -1 ? parseMoneyToCents(rec[balIdx]) : null;
  totalDebits += d;
  totalCredits += c;

  if (cursor !== null) {
    const expected = cursor + delta(d, c);
    if (rowBal !== null) {
      const variance = rowBal - expected;
      if (variance === 0) verified++;
      else {
        const flipped = cursor + delta(c, d);
        const isSignFlip = flipped === rowBal && (d > 0 || c > 0);
        mismatches.push({
          line: i + 1,
          date: dateIdx !== -1 ? rec[dateIdx] : "",
          desc: descIdx !== -1 ? rec[descIdx] : "",
          printed: rowBal,
          expected,
          variance,
          isSignFlip,
          amount: d || c,
        });
      }
      cursor = rowBal;
    } else {
      cursor = expected;
    }
  } else if (rowBal !== null) {
    cursor = rowBal;
  }
}

const computedClosing = openingCents !== null ? openingCents + delta(totalDebits, totalCredits) : null;
const closingVar = reportedClosingCents !== null && computedClosing !== null ? reportedClosingCents - computedClosing : null;
const hasIssue = mismatches.length > 0 || (closingVar !== null && closingVar !== 0);

console.log(`Status: ${hasIssue ? "DISCREPANCY" : "RECONCILED"} (${mismatches.length} broken row(s), ${verified} verified row(s))`);
console.log(`Totals: Debits ${fmt(totalDebits)} | Credits ${fmt(totalCredits)} | Computed Closing ${fmt(computedClosing)} | Closing Variance ${fmt(closingVar)}`);
for (const m of mismatches) {
  console.log(`- CSV Line #${m.line} (${m.date} ${m.desc}): printed ${fmt(m.printed)} vs expected ${fmt(m.expected)} (variance ${fmt(m.variance)})`);
  if (m.isSignFlip) {
    console.log(`  -> SIGN FLIP DETECTED: moving ${fmt(m.amount)} between Debit and Credit eliminates the ${fmt(Math.abs(m.variance))} variance.`);
  }
}
process.exit(hasIssue ? 2 : 0);
