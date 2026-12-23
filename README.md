# Bank Statement Reconciliation Kit (Open-Source CLI)

Zero-dependency **Node.js** & **Python** utilities for bookkeepers, accountants, and developers who need to:

1. Verify exported bank/credit-card CSV files to the exact penny (`$0.00` variance) — supporting both US (`$1,234.56`) and EU/UK (`1.234,56 €`, `DR`/`CR`, semicolons) formats.
2. Generate **Error OL-222-safe QuickBooks Web Connect (`.QBO` / OFX 1.02 SGML)** files locally with deterministic SHA-256 `<FITID>` deduplication.
3. Lint existing `.QBO` files offline before QuickBooks Desktop rejects them with **Error OL-222 / OL-221**.
4. Export verified bank CSVs directly to **Beancount** and **Ledger / hledger** plain-text accounting journals with closing balance assertions.

> **Need to extract directly from native or scanned PDF bank statements?**
> Try **[StmtCheck](https://stmtcheck.newideas.cc?utm_source=github)** — math-verified PDF-to-QuickBooks (`.QBO`/CSV), Xero CSV, and Excel conversion with zero file retention and never-expiring page packs (from $9 one-time, no monthly subscriptions).
>
> **Prefer a free browser-only GUI (zero upload)?**
> - **[Free CSV Balance Auditor](https://stmtcheck.newideas.cc/tools/csv-balance-auditor?utm_source=github)** — audit bank/credit-card CSVs to `$0.00` variance & catch `2×` OCR sign flips locally.
> - **[Free QuickBooks .QBO Error OL-222 Validator & Auto-Fixer](https://stmtcheck.newideas.cc/tools/qbo-ol-222-validator?utm_source=github)** — diagnose and 1-click auto-fix broken `.QBO` Web Connect files right in your browser.

---

## What's Inside (`v1.2.0`)

1. **`bin/audit-csv.mjs` (Node.js ≥ 18, zero deps)** — Audits any US or EU/UK bank/credit-card CSV in integer cents (`Opening + Credits - Debits = Closing` for checking; `Opening + Charges - Payments = Closing` for credit cards). Re-anchors on every printed balance line so one bad row never cascades, and detects exact `2×` OCR sign flips automatically.
2. **`bin/validate-qbo.mjs` (Node.js ≥ 18, zero deps)** — Offline **QuickBooks Error OL-222 Linter & Auto-Fixer (`--fix`)** that detects and repairs missing OFX 1.02 blank-line separators, non-USASCII bytes (em-dashes, curly quotes, `€`), unescaped `&`/`<`/`>` or truncated `&am` entities, `>32`-char `<NAME>` tags, missing/invalid `<INTU.BID>`, EU comma-decimal amounts, `DD/MM/YYYY` dates, and duplicate `<FITID>` values (preserving valid bank IDs up to 255 chars).
3. **`bin/csv-to-qbo.mjs` (Node.js ≥ 18, zero deps)** — Converts a verified CSV into an OL-222-safe QuickBooks `.QBO` (OFX 1.02 SGML) file with strict US-ASCII transliteration, entity-safe 32-char `<NAME>` truncation, currency-aware `<CURDEF>`/`<BANKID>`, and deterministic SHA-256 `<FITID>` hashes.
4. **`bin/csv-to-beancount.mjs` (Node.js ≥ 18, zero deps)** — Plain Text Accounting exporter supporting **Beancount** (with next-day `balance` assertion) and **Ledger / hledger** double-entry format.
5. **`python/audit_csv.py` (Python ≥ 3.9, stdlib only)** — Pure Python integer-cent auditor for CPA / bookkeeping pipelines.
6. **`samples/`** — Clean US Chase sample, OCR sign-flip broken sample, EU semicolon/decimal-comma (`1.234,56 €`) sample, and an intentionally broken `broken-ol222.qbo` fixture.

---

## Quick Start

### 1. Audit a broken bank CSV (catches `2×` sign flips & missing rows)

```bash
node bin/audit-csv.mjs samples/chase-sign-flip-broken.csv \
  --opening 14420.50 \
  --closing 18372.55 \
  --type checking
```

Example output:
```text
Status: DISCREPANCY (1 broken row(s), 4 verified row(s))
Totals: Debits $3,847.95 | Credits $7,800.00 | Computed Closing $18,372.55 | Closing Variance $0.00
- CSV Line #5 (2026-11-11 VERIZON WIRELESS AUTOPAY): printed $15,422.55 vs expected $15,800.95 (variance -$378.40)
  -> SIGN FLIP DETECTED: moving $189.20 between Debit and Credit eliminates the $378.40 variance.
```

Supports European semicolon CSVs and decimal commas out of the box:
```bash
node bin/audit-csv.mjs samples/eu-checking-clean.csv \
  --opening 5.000,00 \
  --closing 6.072,64 \
  --currency EUR
```

### 2. Lint & auto-fix a `.QBO` file offline for QuickBooks Error OL-222 traps

```bash
# Audit only
node bin/validate-qbo.mjs samples/broken-ol222.qbo

# Auto-repair and write a QuickBooks-ready .QBO file
node bin/validate-qbo.mjs samples/broken-ol222.qbo --fix --out fixed-ol222.qbo
```

Example output:
```text
QBO Validation: FAIL (OL-222 Risk) — 2 transaction(s), 6 error(s), 0 warning(s)
  [ERROR NON_ASCII_BYTES] File declares ENCODING:USASCII but contains non-ASCII characters: '—' (U+2014), '—' (U+2014).
  [ERROR NAME_TOO_LONG] Transaction #1 <NAME> is 44 chars (max 32): 'AT&T WIRELESS AUTOPAY — NOV BILLING EXTENDED'.
  [ERROR UNESCAPED_SGML_AMP] Transaction #1 <NAME> contains unescaped or truncated '&' entity: 'AT&T WIRELESS AUTOPAY — NOV BILLING EXTENDED'.
  [ERROR UNESCAPED_SGML_AMP] Transaction #1 <MEMO> contains unescaped or truncated '&' entity: 'AT&T WIRELESS AUTOPAY — NOV'.
  [ERROR DUPLICATE_FITID] Duplicate <FITID> 'DUP0001' on transaction #2 (first seen on #1). QuickBooks will skip it silently.
  [ERROR UNESCAPED_SGML_AMP] Transaction #2 <NAME> contains unescaped or truncated '&' entity: 'SMITH &amp; SONS HARDWARE STO&am'.
```

### 3. Convert a verified CSV to an OL-222-safe QuickBooks `.QBO`

```bash
node bin/csv-to-qbo.mjs samples/chase-clean.csv \
  --acct 4821 \
  --type checking \
  --closing 18372.55 \
  --out chase-2026-11.qbo

node bin/validate-qbo.mjs chase-2026-11.qbo
```

### 4. Export a reconciled CSV to Beancount or Ledger / hledger

```bash
# Beancount (includes closing balance assertion)
node bin/csv-to-beancount.mjs samples/chase-clean.csv \
  --account Assets:Bank:Chase:Checking \
  --currency USD \
  --closing 18372.55 \
  --out chase-2026-11.beancount

# Ledger / hledger (supports EU CSVs too)
node bin/csv-to-beancount.mjs samples/eu-checking-clean.csv \
  --account Assets:Bank:DE:Checking \
  --currency EUR \
  --format ledger
```

### 5. Run the test suite

```bash
npm test
```

---

## Supported Bank & Troubleshooting Guides

- [How to Fix QuickBooks Error OL-222 When Importing .QBO Files](https://stmtcheck.newideas.cc/guides/fix-quickbooks-error-ol-222-qbo-web-connect-import?utm_source=github)
- [Why Bank Statement OCR Fails Reconciliation (Running-Balance Math)](https://stmtcheck.newideas.cc/guides/fix-bank-statement-ocr-balance-errors?utm_source=github)
- [How to Import Bank Statements Older Than 90 Days into QuickBooks](https://stmtcheck.newideas.cc/guides/import-old-bank-statements-quickbooks-beyond-90-days?utm_source=github)
- [Credit Card PDF Sign Conventions in QuickBooks & Xero](https://stmtcheck.newideas.cc/guides/reconcile-credit-card-pdf-statements-xero-quickbooks?utm_source=github)
- [Chase PDF to QuickBooks (.QBO & CSV)](https://stmtcheck.newideas.cc/banks/chase-pdf-to-quickbooks?utm_source=github)
- [Bank of America PDF to Excel & QuickBooks](https://stmtcheck.newideas.cc/banks/bank-of-america-pdf-to-excel?utm_source=github)
- [Wells Fargo PDF to CSV & QuickBooks](https://stmtcheck.newideas.cc/banks/wells-fargo-pdf-to-csv?utm_source=github)
- [American Express (Amex) PDF to QuickBooks](https://stmtcheck.newideas.cc/banks/amex-statement-to-quickbooks?utm_source=github)
- [Capital One PDF to QuickBooks](https://stmtcheck.newideas.cc/banks/capital-one-pdf-to-quickbooks?utm_source=github)
- [Citibank PDF to Excel & QuickBooks](https://stmtcheck.newideas.cc/banks/citibank-pdf-to-excel?utm_source=github)
- [TD Bank PDF to QuickBooks & Xero](https://stmtcheck.newideas.cc/banks/td-bank-pdf-to-quickbooks?utm_source=github)
- [PNC Bank PDF to QuickBooks & Excel](https://stmtcheck.newideas.cc/banks/pnc-bank-pdf-to-quickbooks?utm_source=github)
- [US Bank PDF to QuickBooks & Excel](https://stmtcheck.newideas.cc/banks/us-bank-pdf-to-quickbooks?utm_source=github)
- [Barclays UK PDF Statement to Xero & QuickBooks](https://stmtcheck.newideas.cc/banks/barclays-pdf-statement-to-xero-quickbooks?utm_source=github)
- [RBC Royal Bank PDF to QuickBooks & Xero Canada](https://stmtcheck.newideas.cc/banks/rbc-pdf-to-quickbooks?utm_source=github)

### Pay-As-You-Go Comparisons (No Monthly Subscriptions)

- [DocuClipper Alternative ($9 One-Time vs Monthly Sub)](https://stmtcheck.newideas.cc/compare/docuclipper-alternative?utm_source=github)
- [Dext Prepare Alternative for Bank Statement PDFs](https://stmtcheck.newideas.cc/compare/dext-alternative?utm_source=github)
- [MoneyThumb (2qboConvert) Alternative](https://stmtcheck.newideas.cc/compare/moneythumb-alternative?utm_source=github)
- [ProperSoft (Bank2QBO) Alternative](https://stmtcheck.newideas.cc/compare/propersoft-alternative?utm_source=github)

## License

MIT — free to use in personal, bookkeeping firm, plain-text accounting, and commercial workflows.
