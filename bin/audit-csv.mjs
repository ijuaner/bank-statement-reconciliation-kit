#!/usr/bin/env node
/**
 * Zero-dependency integer-cent CSV Bank Statement Auditor.
 * Supports US ($1,234.56) and EU/UK (1.234,56 €, DR/CR, parenthesized negatives) formats.
 * Detects OCR sign flips (2x error), dropped rows, and closing balance variance.
 * Part of https://github.com/ijuaner/bank-statement-reconciliation-kit (powered by StmtCheck).
 */
import fs from "node:fs";

export function parseMoneyToCents(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s || s === "-" || s === "—" || /^n\/a$/i.test(s)) return null;

  let neg = false;
  if (s.startsWith("(") && s.endsWith(")")) {
    neg = true;
    s = s.slice(1, -1).trim();
  }

  // Handle trailing DR/CR markers (common on UK/AU/commercial bank exports)
  const drcr = s.match(/\s+(DR|CR)$/i);
  if (drcr) {
    if (drcr[1].toUpperCase() === "DR") neg = true;
    s = s.slice(0, drcr.index).trim();
  }

  // Strip currency codes/symbols and spaces (including NBSP)
  s = s.replace(/\b(?:USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY)\b/gi, "");
  s = s.replace(/[$£€¥\u00A0\s]/g, "");

  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  } else if (s.endsWith("-")) {
    neg = true;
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
  const cents = Math.round(val * 100);
  return neg ? -cents : cents;
}

export function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  // Auto-detect delimiter (semicolon vs comma) from header line
  const firstLine = clean.split("\n").find((l) => l.trim().length > 0) || "";
  const delim =
    (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";

  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function fmt(cents, currency = "USD") {
  if (cents === null) return "N/A";
  const sign = cents < 0 ? "-" : "";
  const sym = currency === "EUR" ? "€" : currency === "GBP" ? "£" : "$";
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
      "Usage: node bin/audit-csv.mjs <file.csv> [--opening 1000.00] [--closing 1200.00] [--type checking|credit_card] [--currency USD|EUR|GBP]"
    );
    process.exit(1);
  }
  const getFlag = (name) => {
    const i = args.indexOf(name);
    return i !== -1 ? args[i + 1] : undefined;
  };

  const accountType = getFlag("--type") === "credit_card" ? "credit_card" : "checking";
  const currency = (getFlag("--currency") || "USD").toUpperCase();
  const openingCents = parseMoneyToCents(getFlag("--opening"));
  const reportedClosingCents = parseMoneyToCents(getFlag("--closing"));

  const records = parseCsv(fs.readFileSync(file, "utf8"));
  if (records.length < 2) {
    console.error("CSV must contain a header row and at least one transaction row.");
    process.exit(1);
  }

  const headers = records[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  const findCol = (res) => headers.findIndex((h) => res.some((re) => re.test(h)));
  const dateIdx = findCol([/\bdate\b/, /\bposted\b/, /\bdatum\b/]);
  const descIdx = findCol([/\bdesc/, /\bpayee\b/, /\bmemo\b/, /\bverwendung/]);
  const debitIdx = findCol([/\bdebit\b/, /\bwithdraw/, /\bcharge/, /\bsoll\b/]);
  const creditIdx = findCol([/\bcredit\b/, /\bdeposit/, /\bpayment/, /\bhaben\b/]);
  const amountIdx = findCol([/\bamount\b/, /\bsigned\b/, /\bbetrag\b/]);
  const balIdx = findCol([/\bbalance\b/, /\brunning\b/, /\bsaldo\b/]);

  const delta = (d, c) => (accountType === "credit_card" ? d - c : c - d);

  let cursor = openingCents;
  let totalDebits = 0;
  let totalCredits = 0;
  let verified = 0;
  const mismatches = [];

  for (let i = 1; i < records.length; i++) {
    const rec = records[i];
    const firstCell = (rec[0] || "").trim();
    if (/^(AUDIT SUMMARY|TOTALS?:?$)/i.test(firstCell)) continue;
    let d = 0;
    let c = 0;
    if (debitIdx !== -1 || creditIdx !== -1) {
      const rd = debitIdx !== -1 ? parseMoneyToCents(rec[debitIdx]) : null;
      const rc = creditIdx !== -1 ? parseMoneyToCents(rec[creditIdx]) : null;
      d = rd !== null ? Math.abs(rd) : 0;
      c = rc !== null ? Math.abs(rc) : 0;
    } else if (amountIdx !== -1) {
      const amt = parseMoneyToCents(rec[amountIdx]);
      if (amt !== null) {
        if (amt < 0) d = Math.abs(amt);
        else c = amt;
      }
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

  const computedClosing =
    openingCents !== null ? openingCents + delta(totalDebits, totalCredits) : null;
  const closingVar =
    reportedClosingCents !== null && computedClosing !== null
      ? reportedClosingCents - computedClosing
      : null;
  const hasIssue = mismatches.length > 0 || (closingVar !== null && closingVar !== 0);

  console.log(
    `Status: ${hasIssue ? "DISCREPANCY" : "RECONCILED"} (${mismatches.length} broken row(s), ${verified} verified row(s))`
  );
  console.log(
    `Totals: Debits ${fmt(totalDebits, currency)} | Credits ${fmt(totalCredits, currency)} | Computed Closing ${fmt(computedClosing, currency)} | Closing Variance ${fmt(closingVar, currency)}`
  );
  for (const m of mismatches) {
    console.log(
      `- CSV Line #${m.line} (${m.date} ${m.desc}): printed ${fmt(m.printed, currency)} vs expected ${fmt(m.expected, currency)} (variance ${fmt(m.variance, currency)})`
    );
    if (m.isSignFlip) {
      console.log(
        `  -> SIGN FLIP DETECTED: moving ${fmt(m.amount, currency)} between Debit and Credit eliminates the ${fmt(Math.abs(m.variance), currency)} variance.`
      );
    }
  }
  process.exit(hasIssue ? 2 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
