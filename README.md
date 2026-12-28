# Bank Statement Reconciliation Kit (Open-Source CLI)

Zero-dependency **Node.js** & **Python** utilities for bookkeepers, accountants, and developers who need to:

1. Audit & auto-repair exported bank/credit-card CSV files to the exact penny (`$0.00` variance) — including **Chase newest-first (reverse-chronological) CSVs**, **Bank of America 5-line summary preambles**, **UK Barclays/Lloyds `Money Out / Money In` (`£`, `DD/MM/YYYY`)**, and **EU semicolon/decimal-comma (`1.234,56 €`, `DR`/`CR`)** formats.
2. Generate **Error OL-222-safe QuickBooks Web Connect (`.QBO` / OFX 1.02 SGML)** files locally with automatic chronological ordering, credit-card positive-charge sign inversion, check-number `*` sanitization (`1842*` → `1842`), and deterministic `<FITID>` deduplication.
3. Lint and 1-click auto-repair existing `.QBO` files offline before QuickBooks Desktop rejects them with **Error OL-222 / OL-221**.
4. Export verified bank CSVs directly to **Beancount** and **Ledger / hledger** plain-text accounting journals with chronological ordering and next-day closing balance assertions.

> **Need to extract directly from native or scanned PDF bank statements?**
> Try **[StmtCheck](https://stmtcheck.newideas.cc?utm_source=github)** — math-verified PDF-to-QuickBooks (`.QBO`/CSV), Xero CSV, and Excel conversion with zero file retention, local on-device account-number masking, and never-expiring page packs (from $9 one-time, no monthly subscriptions).
>
> **Prefer a free browser-only GUI (zero upload)?**
> - **[Free CSV Balance Auditor & Sign-Flip Auto-Fixer](https://stmtcheck.newideas.cc/tools/csv-balance-auditor?utm_source=github)** — audit Chase, Bank of America, UK & EU CSVs to `$0.00` variance, auto-fix `2×` OCR sign flips, and hand off directly to QuickBooks `.QBO` locally.
> - **[Free QuickBooks .QBO Error OL-222 Validator & Auto-Fixer](https://stmtcheck.newideas.cc/tools/qbo-ol-222-validator?utm_source=github)** — diagnose and 1-click auto-fix broken `.QBO` Web Connect files right in your browser.

---

## What's Inside (`v1.3.0`)

1. **`bin/audit-csv.mjs` (Node.js ≥ 18, zero deps)** — Audits real-world US, UK, Canadian, Australian, and EU bank/credit-card CSVs in integer cents (`Opening + Credits - Debits = Closing` for checking; `Opening + Charges - Payments = Closing` for credit cards). Auto-skips Bank of America 5-line summary preambles & synthetic `Beginning balance as of ...` rows, auto-sorts Chase newest-first exports, recognizes UK `Money Out / Money In` & `Paid Out / Paid In` columns, detects exact `2×` OCR sign flips, and repairs them deterministically with `--fix --out fixed.csv` (formula-injection safe).
2. **`bin/validate-qbo.mjs` (Node.js ≥ 18, zero deps)** — Offline **QuickBooks Error OL-222 Linter & Auto-Fixer (`--fix`)** that detects and repairs missing OFX 1.02 blank-line separators, non-USASCII bytes (em-dashes, curly quotes, `€`), unescaped `&`/`<`/`>` or truncated `&am` entities, `>32`-char `<NAME>` tags, missing/invalid `<INTU.BID>`, EU comma-decimal amounts, `DD/MM/YYYY` dates, and duplicate `<FITID>` values (preserving valid bank IDs up to 255 chars).
3. **`bin/csv-to-qbo.mjs` (Node.js ≥ 18, zero deps)** — Converts verified real-bank CSVs (Chase newest-first, BofA preamble, UK Barclays, EU semicolon, Amex credit card) into OL-222-safe QuickBooks `.QBO` (OFX 1.02 SGML) files with chronological `<DTSTART>`/`<DTEND>`, credit-card cashflow sign inversion, strict US-ASCII transliteration, entity-safe 32-char `<NAME>` truncation, currency-aware `<CURDEF>`/`<BANKID>`, and deterministic `<FITID>` deduplication.
4. **`bin/csv-to-beancount.mjs` (Node.js ≥ 18, zero deps)** — Plain Text Accounting exporter supporting **Beancount** (with automatic chronological sorting and next-day `balance` assertion) and **Ledger / hledger** double-entry format.
5. **`python/audit_csv.py` (Python ≥ 3.9, stdlib only)** — Pure Python integer-cent auditor supporting BofA preambles, Chase newest-first exports, UK `Money Out / Money In`, and EU semicolon/decimal-comma CSVs.
6. **`samples/`** — Clean US Chase, OCR sign-flip broken Chase, Chase newest-first (`Details,Posting Date,Description,...`), Bank of America 5-line preamble, UK Barclays `£` `Money Out/In`, EU semicolon/decimal-comma (`1.234,56 €`), and `broken-ol222.qbo` fixtures.

---

## Quick Start

### 1. Audit & auto-repair a broken bank CSV (`--fix`)

```bash
# Audit and pinpoint 2x OCR sign flips (exits 2 on discrepancy)
node bin/audit-csv.mjs samples/chase-sign-flip-broken.csv \
  --opening 14420.50 \
  --closing 18372.55 \
  --type checking

# Auto-fix detected sign flips and verify $0.00 variance (formula-safe RFC-4180 output)
node bin/audit-csv.mjs samples/chase-sign-flip-broken.csv \
  --opening 14420.50 \
  --closing 18372.55 \
  --fix \
  --out chase-repaired.csv
```

Works directly on real bank portal exports without manual header cleanup:
```bash
# Chase newest-first export (auto-sorts reverse-chronological rows)
node bin/audit-csv.mjs samples/chase-newest-first.csv

# Bank of America export (auto-skips 5-line summary preamble & Beginning balance row)
node bin/audit-csv.mjs samples/bofa-preamble.csv

# UK Barclays/Lloyds export (Money Out / Money In, GBP, DD/MM/YYYY)
node bin/audit-csv.mjs samples/uk-barclays-gbp.csv --opening 14650.00 --closing 17461.50

# Credit card CSV (auto-detects negative-charge Chase CC vs positive-charge Amex/Citi; force with --positive-charges)
node bin/csv-to-qbo.mjs statement.csv --type credit_card --acct 1004 --out card.qbo

# European semicolon CSV with decimal commas (supports --date-format auto|mdy|dmy)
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

### 3. Convert any real-bank CSV to an OL-222-safe QuickBooks `.QBO`

```bash
# Chase newest-first -> chronologically ordered .QBO with sanitized check numbers
node bin/csv-to-qbo.mjs samples/chase-newest-first.csv \
  --acct 4821 \
  --out chase-2026-11.qbo

# Bank of America preamble CSV -> auto-extracts closing balance
node bin/csv-to-qbo.mjs samples/bofa-preamble.csv \
  --acct 7310 \
  --out bofa-2026-11.qbo

# UK Barclays GBP CSV -> <CURDEF>GBP & neutral non-US <BANKID>000000000
node bin/csv-to-qbo.mjs samples/uk-barclays-gbp.csv \
  --acct 5502 \
  --out barclays-2026-11.qbo

node bin/validate-qbo.mjs chase-2026-11.qbo
```

### 4. Export a reconciled CSV to Beancount or Ledger / hledger

```bash
# Beancount (auto-sorts Chase newest-first & places balance assertion on next day)
node bin/csv-to-beancount.mjs samples/bofa-preamble.csv \
  --account Assets:Bank:BofA:Checking \
  --out bofa-2026-11.beancount

# Ledger / hledger (supports EU & UK CSVs too)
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
