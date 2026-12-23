#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMoneyToCents } from "../bin/audit-csv.mjs";
import { ofxEscape, toSafeAscii } from "../bin/csv-to-qbo.mjs";
import { repairQbo, validateQbo } from "../bin/validate-qbo.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runNode = (script, args) =>
  execFileSync(process.execPath, [path.join(root, script), ...args], {
    encoding: "utf8",
  });

// 1. Multi-locale money parsing
assert.equal(parseMoneyToCents("1.234,56 €"), 123456);
assert.equal(parseMoneyToCents("(428.50)"), -42850);
assert.equal(parseMoneyToCents("1,500.00 CR"), 150000);
assert.equal(parseMoneyToCents("89.20 DR"), -8920);
assert.equal(parseMoneyToCents("-$1,234.56"), -123456);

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

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("ALL 9 TEST SUITES PASSED");
