#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditCsv,
  autoFixCsvSignFlips,
  detectCsvDelimiter,
  flipSignedAmountCell,
  normalizeDateIso,
  parseCsv,
  parseMoneyToCents,
} from "../bin/audit-csv.mjs";
import { convertCsvToJournal } from "../bin/csv-to-beancount.mjs";
import { convertCsvToQbo, ofxEscape, toOfxDate, toSafeAscii } from "../bin/csv-to-qbo.mjs";
import { repairQbo, validateQbo } from "../bin/validate-qbo.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runNode = (script, args) =>
  execFileSync(process.execPath, [path.join(root, script), ...args], {
    encoding: "utf8",
  });

// 1. Multi-locale money parsing (incl. -0 guard, regional dollars, NZD/JPY)
assert.equal(parseMoneyToCents("1.234,56 €"), 123456);
assert.equal(parseMoneyToCents("(428.50)"), -42850);
assert.equal(parseMoneyToCents("1,500.00 CR"), 150000);
assert.equal(parseMoneyToCents("89.20 DR"), -8920);
assert.equal(parseMoneyToCents("-$1,234.56"), -123456);
assert.equal(parseMoneyToCents("CA$2,450.00"), 245000);
assert.equal(parseMoneyToCents("CA$-200.00"), -20000);
assert.equal(parseMoneyToCents("£14,501.50"), 1450150);
assert.ok(Object.is(parseMoneyToCents("-0.00"), 0), "parseMoneyToCents('-0.00') must be +0, not -0");

// 2. Entity-safe OFX escaping & ASCII sanitization (never slice &amp; at byte 32)
assert.equal(toSafeAscii("CLIENT WIRE — BÜRO €100"), "CLIENT WIRE - BURO EUR100");
const escaped = ofxEscape("AAAAAAAAAAAAAAAAAAAAAAAAAAAAA&T CORP", 32);
assert.ok(escaped.length <= 32, `Expected <=32 chars, got ${escaped.length}`);
assert.ok(!escaped.endsWith("&") && !escaped.endsWith("&am"), `Truncated entity: ${escaped}`);
assert.equal(escaped, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAA");

// 3. audit-csv.mjs on clean US & EU CSVs
const usOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/chase-clean.csv"),
  "--opening",
  "14420.50",
  "--closing",
  "18372.55",
]);
assert.match(usOut, /Status: RECONCILED \(0 broken row\(s\), 5 verified row\(s\)\)/);

const euOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/eu-checking-clean.csv"),
  "--opening",
  "5.000,00",
  "--closing",
  "6.072,64",
  "--currency",
  "EUR",
]);
assert.match(euOut, /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/);

// 4. audit-csv.mjs catches 2x sign flip and exits 2
let signFlipCaught = false;
try {
  runNode("bin/audit-csv.mjs", [
    path.join(root, "samples/chase-sign-flip-broken.csv"),
    "--opening",
    "14420.50",
    "--closing",
    "18372.55",
  ]);
} catch (err) {
  assert.equal(err.status, 2);
  assert.match(String(err.stdout), /SIGN FLIP DETECTED/);
  signFlipCaught = true;
}
assert.ok(signFlipCaught, "Expected exit code 2 on broken sign-flip sample");

// 5. csv-to-qbo.mjs output passes validate-qbo.mjs cleanly (both US and EU!)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bsrk-test-"));
const usQboPath = path.join(tmpDir, "us.qbo");
runNode("bin/csv-to-qbo.mjs", [
  path.join(root, "samples/chase-clean.csv"),
  "--acct",
  "4821",
  "--closing",
  "18372.55",
  "--out",
  usQboPath,
]);
const usQboRes = validateQbo(fs.readFileSync(usQboPath, "utf8"));
assert.equal(usQboRes.ok, true, JSON.stringify(usQboRes.errors));
assert.equal(usQboRes.warnings.length, 0);

const euQboPath = path.join(tmpDir, "eu.qbo");
runNode("bin/csv-to-qbo.mjs", [
  path.join(root, "samples/eu-checking-clean.csv"),
  "--acct",
  "9910",
  "--currency",
  "EUR",
  "--closing",
  "6.072,64",
  "--out",
  euQboPath,
]);
const euQboText = fs.readFileSync(euQboPath, "utf8");
assert.match(euQboText, /<CURDEF>EUR/);
assert.match(euQboText, /<BANKID>000000000/);
assert.match(euQboText, /AT&amp;T EUROPE - BURO TELEKOM/);
const euQboRes = validateQbo(euQboText);
assert.equal(euQboRes.ok, true, JSON.stringify(euQboRes.errors));

// 6. validate-qbo.mjs catches every defect in samples/broken-ol222.qbo
const brokenRes = validateQbo(
  fs.readFileSync(path.join(root, "samples/broken-ol222.qbo"), "utf8")
);
assert.equal(brokenRes.ok, false);
const codes = new Set(brokenRes.errors.map((e) => e.code));
assert.ok(codes.has("NON_ASCII_BYTES"));
assert.ok(codes.has("NAME_TOO_LONG"));
assert.ok(codes.has("UNESCAPED_SGML_AMP"));
assert.ok(codes.has("DUPLICATE_FITID"));

// 7. csv-to-beancount.mjs produces valid Beancount & Ledger formats
const bcOut = runNode("bin/csv-to-beancount.mjs", [
  path.join(root, "samples/chase-clean.csv"),
  "--account",
  "Assets:Bank:Chase:Checking",
  "--closing",
  "18372.55",
]);
assert.match(bcOut, /2026-11-02 \* "STRIPE PAYOUT ST-9A842100"/);
assert.match(bcOut, /2026-11-16 balance Assets:Bank:Chase:Checking\s+18372\.55 USD/);

const ledgerOut = runNode("bin/csv-to-beancount.mjs", [
  path.join(root, "samples/eu-checking-clean.csv"),
  "--account",
  "Assets:Bank:DE:Checking",
  "--currency",
  "EUR",
  "--format",
  "ledger",
]);
assert.match(ledgerOut, /2026\/11\/14 \* AT&T EUROPE/);
assert.match(ledgerOut, /-1234\.56 EUR/);

// 8. Python auditor works cleanly
const pyOut = execFileSync(
  "python3",
  [
    path.join(root, "python/audit_csv.py"),
    path.join(root, "samples/chase-clean.csv"),
    "--opening",
    "14420.50",
    "--closing",
    "18372.55",
  ],
  { encoding: "utf8" }
);
assert.match(pyOut, /Status: RECONCILED/);

// 9. validate-qbo.mjs --fix repairs broken-ol222.qbo & edge cases cleanly
const fixedQboPath = path.join(tmpDir, "fixed-ol222.qbo");
const fixOut = runNode("bin/validate-qbo.mjs", [
  path.join(root, "samples/broken-ol222.qbo"),
  "--fix",
  "--out",
  fixedQboPath,
]);
assert.match(fixOut, /QBO Auto-Fix: PASS/);
const fixedQboText = fs.readFileSync(fixedQboPath, "utf8");
const fixedCheck = validateQbo(fixedQboText);
assert.equal(fixedCheck.ok, true, JSON.stringify(fixedCheck.errors));
assert.equal(fixedCheck.warnings.length, 0);
assert.equal(fixedQboText.includes("&amp;amp;"), false);
assert.equal(/[^\x09\x0A\x0D\x20-\x7E]/.test(fixedQboText), false);

const uuidFitId = "12345678-1234-1234-1234-1234567890ab";
const edgeQbo = [
  "OFXHEADER:100",
  "DATA:OFXSGML",
  "VERSION:102",
  "ENCODING:UTF-8",
  "",
  "<OFX>",
  "<SIGNONMSGSRSV1><SONRS><INTU.BID>3000</INTU.BID></SONRS></SIGNONMSGSRSV1>",
  "<BANKMSGSRSV1><STMTRS><CURDEF>EUR<BANKACCTFROM><BANKID> 021000021<ACCTID>9988</BANKACCTFROM>",
  `<BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>25/11/2026<TRNAMT>-142,50<FITID>${uuidFitId}<NAME>MCDONALD&#39;S CAFÉ</STMTTRN>`,
  "<STMTTRN><DTPOSTED>2026-11-26<TRNAMT>(-50.00)<PAYEE><NAME>FM&AM<ADDR1>100 MAIN ST</PAYEE></STMTTRN>",
  "</BANKTRANLIST></STMTRS></BANKMSGSRSV1></OFX>",
].join("\r\n");
const edgeRepaired = repairQbo(edgeQbo, { intuBid: "2430" });
assert.equal(edgeRepaired.after.ok, true, JSON.stringify(edgeRepaired.after.errors));
assert.equal(edgeRepaired.after.warnings.length, 0);
assert.ok(edgeRepaired.fixedText.includes("<INTU.BID>3000</INTU.BID>"));
assert.ok(edgeRepaired.fixedText.includes("<TRNAMT>-142.50"));
assert.ok(edgeRepaired.fixedText.includes("<TRNAMT>-50.00"));
assert.ok(edgeRepaired.fixedText.includes("<DTPOSTED>20261125120000"));
assert.ok(edgeRepaired.fixedText.includes(`<FITID>${uuidFitId}`));
assert.ok(edgeRepaired.fixedText.includes("<NAME>MCDONALD'S CAFE"));
assert.ok(edgeRepaired.fixedText.includes("<NAME>FM&amp;AM<ADDR1>100 MAIN ST</PAYEE>"));

// 10. Chase newest-first export (Details vs Description priority + reverse-chronological auto-sort)
const chaseNewestOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/chase-newest-first.csv"),
]);
assert.match(
  chaseNewestOut,
  /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\) \[newest-first auto-sorted\]/
);

const chaseNewestParsed = auditCsv(
  fs.readFileSync(path.join(root, "samples/chase-newest-first.csv"), "utf8")
);
assert.equal(chaseNewestParsed.reversedOrder, true);
assert.equal(chaseNewestParsed.rows[0].description, "STRIPE TRANSFER ST-9A842100");
assert.equal(chaseNewestParsed.rows[2].checkNumber, "1842");

// 11. Bank of America 5-line summary preamble + synthetic Beginning balance row + true line numbers
const bofaOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/bofa-preamble.csv"),
]);
assert.match(bofaOut, /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/);
assert.match(bofaOut, /Computed Closing \$14,614\.50 \| Closing Variance \$0\.00/);
const bofaBroken = fs
  .readFileSync(path.join(root, "samples/bofa-preamble.csv"), "utf8")
  .replace('"-285.50"', '"285.50"');
const bofaBrokenAudit = auditCsv(bofaBroken);
assert.equal(bofaBrokenAudit.mismatches.length, 1);
assert.equal(bofaBrokenAudit.mismatches[0].line, 10, "Original 1-based line number across blank line 6");

// 12. UK Barclays GBP (Money Out / Money In, DD/MM/YYYY) + EU quoted comma delimiter safety
const ukOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/uk-barclays-gbp.csv"),
  "--opening",
  "14650.00",
  "--closing",
  "17461.50",
]);
assert.match(ukOut, /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/);
assert.match(ukOut, /Computed Closing £17,461\.50 \| Closing Variance £0\.00/);

const euQuotedSemi =
  'Date;Description;Amount;Balance\n03.11.2026;"ACME, INC., BERLIN, DE";-125,50 €;874,50 €\n04.11.2026;"WIRE, CLIENT, MUNICH";500,00 €;1.374,50 €\n';
assert.equal(detectCsvDelimiter(euQuotedSemi), ";");
assert.equal(auditCsv(euQuotedSemi, { opening: "1000,00" }).hasIssue, false);

// 13. audit-csv.mjs --fix repairs split Debit/Credit, single Amount, CA$/NZD/-DR, EU preambles & neutralizes formulas
const fixedCsvPath = path.join(tmpDir, "chase-fixed.csv");
const csvFixOut = runNode("bin/audit-csv.mjs", [
  path.join(root, "samples/chase-sign-flip-broken.csv"),
  "--opening",
  "14420.50",
  "--closing",
  "18372.55",
  "--fix",
  "--out",
  fixedCsvPath,
]);
assert.match(csvFixOut, /Auto-Fix: repaired 1 sign-flip row\(s\)/);
assert.match(csvFixOut, /Status: RECONCILED \(0 broken row\(s\), 5 verified row\(s\)\)/);
const reAuditFixed = runNode("bin/audit-csv.mjs", [
  fixedCsvPath,
  "--opening",
  "14420.50",
  "--closing",
  "18372.55",
]);
assert.match(reAuditFixed, /Status: RECONCILED \(0 broken row\(s\), 5 verified row\(s\)\)/);

const hostileSingleAmtCsv = [
  "Date,Description,Amount,Balance",
  "2026-11-02,=CMD|' /C calc'!A0,100.00,1100.00",
  "2026-11-05,AWS SIGN FLIP,200.00,900.00",
].join("\n");
const singleRepair = autoFixCsvSignFlips(hostileSingleAmtCsv, { opening: "1000.00" });
assert.equal(singleRepair.changed, true);
assert.equal(singleRepair.after.hasIssue, false);
assert.ok(singleRepair.fixedCsvText.includes("'=CMD|"), "Expected formula neutralization");
assert.ok(singleRepair.fixedCsvText.includes(",-200.00,900.00"), "Expected flipped negative amount");

const caSignFlipCsv = [
  "Date,Description,Amount,Balance",
  "2026-11-02,INTERAC DEPOSIT,CA$100.00,CA$1100.00",
  "2026-11-05,HYDRO QUEBEC,CA$200.00,CA$900.00",
].join("\n");
const caRepair = autoFixCsvSignFlips(caSignFlipCsv, { opening: "CA$1000.00" });
assert.equal(caRepair.changed, true);
assert.equal(caRepair.after.hasIssue, false);
assert.ok(caRepair.fixedCsvText.includes(",CA$-200.00,"), `Unexpected CA$ fix: ${caRepair.fixedCsvText}`);
assert.equal(caRepair.fixedCsvText.includes("'-CA$"), false, "Must not corrupt CA$ cell with apostrophe");

assert.equal(flipSignedAmountCell("-100.00 DR"), "100.00 CR");
assert.equal(flipSignedAmountCell("NZD -100.00"), "NZD 100.00");
assert.equal(flipSignedAmountCell("JPY 1000"), "JPY -1000");

const euPreambleBroken = [
  "Summary;;Amount",
  "Opening balance;;1.000,00 €",
  "Total debits;;-200,00 €",
  "Date;Description;Amount;Balance",
  "02.11.2026;SIGN FLIP;200,00 €;800,00 €",
].join("\n");
const euPreambleFix = autoFixCsvSignFlips(euPreambleBroken);
assert.equal(euPreambleFix.changed, true);
assert.equal(euPreambleFix.after.hasIssue, false);
assert.equal(euPreambleFix.fixedCsvText.includes("'-200,00"), false, "EU negative preamble money must not get apostrophe");

// 14. csv-to-qbo.mjs real-bank conversions (Chase newest-first, BofA, UK GBP, Chase CC vs Amex CC)
const chaseQboPath = path.join(tmpDir, "chase-newest.qbo");
runNode("bin/csv-to-qbo.mjs", [
  path.join(root, "samples/chase-newest-first.csv"),
  "--acct",
  "4821",
  "--out",
  chaseQboPath,
]);
const chaseQboText = fs.readFileSync(chaseQboPath, "utf8");
assert.match(chaseQboText, /<DTSTART>20261102120000/);
assert.match(chaseQboText, /<DTEND>20261115120000/);
assert.match(chaseQboText, /<CHECKNUM>1842/);
assert.match(chaseQboText, /<BALAMT>15800\.80/);
assert.equal(chaseQboText.includes("<NAME>DEBIT"), false, "Description must beat Details");
assert.equal(validateQbo(chaseQboText).ok, true);

const bofaQboText = convertCsvToQbo(
  fs.readFileSync(path.join(root, "samples/bofa-preamble.csv"), "utf8"),
  { acct: "7310" }
).qbo;
assert.match(bofaQboText, /<BALAMT>14614\.50/);
assert.equal(bofaQboText.includes("Beginning balance"), false);
assert.equal(validateQbo(bofaQboText).ok, true);

const ukQboText = convertCsvToQbo(
  fs.readFileSync(path.join(root, "samples/uk-barclays-gbp.csv"), "utf8"),
  { acct: "5502" }
).qbo;
assert.match(ukQboText, /<CURDEF>GBP/);
assert.match(ukQboText, /<BANKID>000000000/);
assert.match(ukQboText, /<DTSTART>20261114120000/);
assert.match(ukQboText, /<TRNAMT>-148\.50/);
assert.match(ukQboText, /<TRNAMT>3200\.00/);
assert.equal(validateQbo(ukQboText).ok, true);

// P0-1 regression: Chase CC (negative charges + VERIZON WIRELESS AUTOPAY + plain merchant refund) must NOT invert
const chaseCcCsv = [
  "Date,Description,Amount",
  "11/02/2026,AMAZON.COM,-120.00",
  "11/05/2026,VERIZON WIRELESS AUTOPAY,-89.20",
  "11/10/2026,APPLE.COM/BILL,29.99",
].join("\n");
const chaseCcQbo = convertCsvToQbo(chaseCcCsv, { acct: "4412", accountType: "credit_card" }).qbo;
assert.match(chaseCcQbo, /<TRNAMT>-120\.00/);
assert.match(chaseCcQbo, /<TRNAMT>-89\.20/);
assert.match(chaseCcQbo, /<TRNAMT>29\.99/);
assert.equal(validateQbo(chaseCcQbo).ok, true);

// P0-1 regression: Amex CC with payment, charges-only, and with Balance column all map purchases -> negative TRNAMT
const amexCsv = [
  "Date,Description,Amount",
  "11/04/2026,DELTA AIR LINES,249.99",
  "11/10/2026,AUTOPAY PAYMENT - THANK YOU,-500.00",
].join("\n");
const amexQboText = convertCsvToQbo(amexCsv, { acct: "1004", accountType: "credit_card" }).qbo;
assert.match(amexQboText, /<CCSTMTRS>/);
assert.match(amexQboText, /<TRNAMT>-249\.99/);
assert.match(amexQboText, /<TRNAMT>500\.00/);
assert.equal(validateQbo(amexQboText).ok, true);

const amexChargesOnlyCsv = [
  "Date,Description,Amount",
  "11/04/2026,DELTA AIR LINES,249.99",
  "11/08/2026,UBER TRIP,42.50",
].join("\n");
const amexOnlyQbo = convertCsvToQbo(amexChargesOnlyCsv, { acct: "1004", accountType: "credit_card" }).qbo;
assert.match(amexOnlyQbo, /<TRNAMT>-249\.99/);
assert.match(amexOnlyQbo, /<TRNAMT>-42\.50/);

const amexWithBalanceCsv = [
  "Date,Description,Amount,Balance",
  "11/04/2026,DELTA AIR LINES,249.99,749.99",
  "11/10/2026,AUTOPAY PAYMENT - THANK YOU,-500.00,249.99",
].join("\n");
const amexBalAudit = auditCsv(amexWithBalanceCsv, { accountType: "credit_card", opening: "500.00", closing: "249.99" });
assert.equal(amexBalAudit.positiveCharges, true);
assert.equal(amexBalAudit.hasIssue, false);
const amexBalQbo = convertCsvToQbo(amexWithBalanceCsv, { acct: "1004", accountType: "credit_card" }).qbo;
assert.match(amexBalQbo, /<TRNAMT>-249\.99/);
assert.match(amexBalQbo, /<TRNAMT>500\.00/);

// 15. csv-to-beancount.mjs on Chase newest-first, BofA preamble, backslash escaping & CC balance assertion
const bofaBcOut = runNode("bin/csv-to-beancount.mjs", [
  path.join(root, "samples/bofa-preamble.csv"),
  "--account",
  "Assets:Bank:BofA:Checking",
]);
assert.match(bofaBcOut, /2026-11-04 \* "STRIPE PAYOUT, INC\."/);
assert.match(bofaBcOut, /2026-11-25 balance Assets:Bank:BofA:Checking\s+14614\.50 USD/);
assert.equal(bofaBcOut.includes("Beginning balance"), false);

const chaseBcOut = runNode("bin/csv-to-beancount.mjs", [
  path.join(root, "samples/chase-newest-first.csv"),
  "--account",
  "Assets:Bank:Chase:Checking",
  "--closing",
  "15800.80",
]);
assert.ok(
  chaseBcOut.indexOf("2026-11-02") < chaseBcOut.indexOf("2026-11-15"),
  "Expected chronological transaction ordering in Beancount output"
);
assert.match(chaseBcOut, /2026-11-16 balance Assets:Bank:Chase:Checking\s+15800\.80 USD/);

// P1-6 regression: backslash escaping + credit card liability balance assertion sign
const ccPreambleBc = convertCsvToJournal(
  [
    "Summary,,Amount",
    "Opening balance,,500.00",
    "Ending balance,,750.00",
    "Date,Description,Amount",
    "2026-11-04,STORE #42\\TAX,250.00",
  ].join("\n"),
  { account: "Liabilities:CreditCard:Amex", accountType: "credit_card" }
).output;
assert.ok(ccPreambleBc.includes('"STORE #42\\\\TAX"'), `Expected escaped backslash: ${ccPreambleBc}`);
assert.match(ccPreambleBc, /2026-11-05 balance Liabilities:CreditCard:Amex\s+-750\.00 USD/);

// 16. P0-2, P0-3, P1-3, P1-5 regressions (currency isolation, unquoted quote, case-insensitive DMY, Credit Limit)
const usDescCurrencyCsv = [
  "Date,Description,Amount,Balance",
  "11/02/2026,EUR ROAMING FEE & A$AP COURIER,-50.00,950.00",
  "11/05/2026,CAD SOFTWARE SUBSCRIPTION,200.00,1150.00",
].join("\n");
const usDescAudit = auditCsv(usDescCurrencyCsv, { opening: "1000.00" });
assert.equal(usDescAudit.currency, "USD", "Description text must never pollute currency");
assert.equal(usDescAudit.rows[0].isoDate, "2026-11-02", "US MM/DD dates must not be transposed");

const unquotedInchCsv = [
  "Date,Description,Amount,Balance",
  '2026-11-01,HOME DEPOT 24" PIPE,-50.00,950.00',
  "2026-11-02,STRIPE PAYOUT,100.00,1050.00",
].join("\n");
assert.equal(parseCsv(unquotedInchCsv).length, 3, "Mid-field quote must not swallow subsequent rows");
assert.equal(auditCsv(unquotedInchCsv, { opening: "1000.00" }).verified, 2);

assert.equal(normalizeDateIso("25/11/2026", "DMY"), "2026-11-25");
assert.equal(normalizeDateIso("14 Nov 2026"), "2026-11-14");
assert.equal(normalizeDateIso("2026-15-11"), "");
assert.equal(toOfxDate("14 Nov 2026"), "20261114120000");

const creditLimitCsv = [
  "Date,Description,Credit Limit,Amount,Balance",
  "2026-11-01,GROCERY STORE,10000.00,-50.00,950.00",
  "2026-11-02,PAYROLL DEPOSIT,10000.00,200.00,1150.00",
].join("\n");
const clAudit = auditCsv(creditLimitCsv, { opening: "1000.00" });
assert.equal(clAudit.columns.credit, -1, "Credit Limit must not match Credit column");
assert.equal(clAudit.hasIssue, false);

// 17. P1-1 & P1-2 regressions (symlink bin execution, CLI missing-value guard, dotted dir --fix default path)
const symlinkBin = path.join(tmpDir, "audit-csv-symlink");
fs.symlinkSync(path.join(root, "bin/audit-csv.mjs"), symlinkBin);
const symOut = execFileSync(
  process.execPath,
  [symlinkBin, path.join(root, "samples/bofa-preamble.csv")],
  { encoding: "utf8" }
);
assert.match(symOut, /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/);

let badFlagRejected = false;
try {
  runNode("bin/audit-csv.mjs", [path.join(root, "samples/chase-sign-flip-broken.csv"), "--out", "--fix"]);
} catch (err) {
  assert.equal(err.status, 1);
  assert.match(String(err.stderr), /Flag --out requires a value/);
  badFlagRejected = true;
}
assert.ok(badFlagRejected, "Expected --out --fix to fail fast with exit code 1");

const dottedDir = path.join(tmpDir, "v1.3.dir");
fs.mkdirSync(dottedDir, { recursive: true });
const noExtBroken = path.join(dottedDir, "statement");
fs.copyFileSync(path.join(root, "samples/chase-sign-flip-broken.csv"), noExtBroken);
runNode("bin/audit-csv.mjs", [noExtBroken, "--opening", "14420.50", "--closing", "18372.55", "--fix"]);
assert.ok(
  fs.existsSync(path.join(dottedDir, "statement-fixed.csv")),
  "Expected default --fix output inside dotted directory"
);

// 18. Python auditor parity (BofA, Chase newest-first, UK GBP, EU, DMY newest-first without £, DR CC, Outflow/Inflow, EUR in US desc)
const pyFixtures = [
  ["samples/bofa-preamble.csv", [], /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/],
  ["samples/chase-newest-first.csv", [], /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/],
  [
    "samples/uk-barclays-gbp.csv",
    ["--opening", "14650.00", "--closing", "17461.50"],
    /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/,
  ],
  [
    "samples/eu-checking-clean.csv",
    ["--opening", "5.000,00", "--closing", "6.072,64", "--currency", "EUR"],
    /Status: RECONCILED \(0 broken row\(s\), 3 verified row\(s\)\)/,
  ],
];
for (const [sample, extra, pattern] of pyFixtures) {
  const out = execFileSync(
    "python3",
    [path.join(root, "python/audit_csv.py"), path.join(root, sample), ...extra],
    { encoding: "utf8" }
  );
  assert.match(out, pattern, `Python auditor failed on ${sample}: ${out}`);
}

const pyDmyNoSymPath = path.join(tmpDir, "dmy-newest.csv");
fs.writeFileSync(
  pyDmyNoSymPath,
  [
    "Date,Narrative,Outflow,Inflow,Balance",
    "02/12/2026,RENT,500.00,,1000.00",
    "28/11/2026,CLIENT DEPOSIT,,800.00,1500.00",
    "15/11/2026,SUPPLIES,100.00,,700.00",
  ].join("\n")
);
const pyDmyOut = execFileSync("python3", [path.join(root, "python/audit_csv.py"), pyDmyNoSymPath], {
  encoding: "utf8",
});
assert.match(pyDmyOut, /Status: RECONCILED \(0 broken row\(s\), 2 verified row\(s\)\)/);

const pyDrCcPath = path.join(tmpDir, "cc-dr.csv");
fs.writeFileSync(
  pyDrCcPath,
  [
    "Date,Description,Amount,Balance",
    "2026-11-04,AIRLINE,250.00 DR,1250.00 DR",
    "2026-11-10,PAYMENT,500.00 CR,750.00 DR",
  ].join("\n")
);
const pyDrCcOut = execFileSync(
  "python3",
  [
    path.join(root, "python/audit_csv.py"),
    pyDrCcPath,
    "--type",
    "credit_card",
    "--opening",
    "1000.00 DR",
    "--closing",
    "750.00 DR",
  ],
  { encoding: "utf8" }
);
assert.match(pyDrCcOut, /Status: RECONCILED \(0 broken row\(s\), 2 verified row\(s\)\)/);

const pyUsEurDescPath = path.join(tmpDir, "us-eur-desc.csv");
fs.writeFileSync(pyUsEurDescPath, usDescCurrencyCsv);
const pyUsEurOut = execFileSync(
  "python3",
  [path.join(root, "python/audit_csv.py"), pyUsEurDescPath, "--opening", "1000.00"],
  { encoding: "utf8" }
);
assert.match(pyUsEurOut, /Computed Closing \$1,150\.00/);

// Round-2 P1 & P2 regressions: Python credit_card balance-less fallback, Type column & equal purchase/refund tie
const pyAmexNoOpenPath = path.join(tmpDir, "amex-no-open.csv");
fs.writeFileSync(pyAmexNoOpenPath, amexWithBalanceCsv);
const pyAmexNoOpenOut = execFileSync(
  "python3",
  [path.join(root, "python/audit_csv.py"), pyAmexNoOpenPath, "--type", "credit_card"],
  { encoding: "utf8" }
);
assert.match(pyAmexNoOpenOut, /Status: RECONCILED \(0 broken row\(s\), 1 verified row\(s\)\)/);
assert.match(pyAmexNoOpenOut, /Debits \$249\.99 \| Credits \$500\.00/);

const pyAmexTypePath = path.join(tmpDir, "amex-type.csv");
fs.writeFileSync(
  pyAmexTypePath,
  [
    "Date,Description,Type,Amount",
    "11/04/2026,DELTA AIR LINES,Sale,249.99",
    "11/10/2026,CARD REMITTANCE,Payment,-500.00",
  ].join("\n")
);
const pyAmexTypeOut = execFileSync(
  "python3",
  [
    path.join(root, "python/audit_csv.py"),
    pyAmexTypePath,
    "--type",
    "credit_card",
    "--opening",
    "1000.00",
  ],
  { encoding: "utf8" }
);
assert.match(pyAmexTypeOut, /Computed Closing \$749\.99/);

const amexEqualTieCsv = [
  "Date,Description,Amount",
  "11/04/2026,DELTA AIR LINES,249.99",
  "11/06/2026,DELTA AIR LINES,-49.99",
  "11/10/2026,AUTOPAY PAYMENT - THANK YOU,-200.00",
].join("\n");
assert.equal(auditCsv(amexEqualTieCsv, { accountType: "credit_card" }).positiveCharges, true);
const pyAmexTiePath = path.join(tmpDir, "amex-tie.csv");
fs.writeFileSync(pyAmexTiePath, amexEqualTieCsv);
const pyAmexTieOut = execFileSync(
  "python3",
  [
    path.join(root, "python/audit_csv.py"),
    pyAmexTiePath,
    "--type",
    "credit_card",
    "--opening",
    "500.00",
  ],
  { encoding: "utf8" }
);
assert.match(pyAmexTieOut, /Computed Closing \$500\.00/);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("ALL 18 TEST SUITES PASSED");
