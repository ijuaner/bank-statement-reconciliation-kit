# Bank Statement Reconciliation Kit (Open-Source CLI)

Zero-dependency **Node.js** & **Python** utilities for bookkeepers, accountants, and developers who need to verify exported bank/credit-card CSV files to the exact penny (`$0.00` variance) and generate duplicate-safe **QuickBooks Web Connect (`.QBO` / OFX 1.02)** files locally.

> **Need to extract directly from native or scanned PDF bank statements?**
> Try **[StmtCheck](https://stmtcheck.newideas.cc?utm_source=github)** — math-verified PDF-to-QuickBooks (`.QBO`/CSV), Xero CSV, and Excel conversion with zero file retention and never-expiring page packs (from $9 one-time, no monthly subscriptions).
>
> **Prefer a free browser-only GUI?** Use our zero-upload **[Free CSV Balance Auditor](https://stmtcheck.newideas.cc/tools/csv-balance-auditor?utm_source=github)**.

---

## What's Inside

1. **`bin/audit-csv.mjs` (Node.js ≥ 18, zero deps)** — Audits any bank or credit-card CSV in integer cents (`Opening + Credits - Debits = Closing` for checking; `Opening + Charges - Payments = Closing` for credit cards). Uses cursor re-anchoring so one bad row never cascades, and detects exact `2×` OCR sign flips automatically.
2. **`bin/csv-to-qbo.mjs` (Node.js ≥ 18, zero deps)** — Converts a verified CSV into a QuickBooks Desktop/Online Web Connect `.QBO` (OFX 1.02 SGML) file with deterministic SHA-256 `<FITID>` hashes to prevent duplicate imports.
3. **`python/audit_csv.py` (Python ≥ 3.9, stdlib only)** — Pure Python integer-cent auditor for CPA / bookkeeping pipelines.
4. **`samples/`** — Clean Chase checking sample and a realistic OCR sign-flip broken sample so you can test the tool in 5 seconds.

---

## Quick Start

### 1. Audit a broken bank CSV (catches sign flips & missing rows)

```bash
node bin/audit-csv.mjs samples/chase-sign-flip-broken.csv \
  --opening 14420.50 \
  --closing 18372.55 \
  --type checking
```

Example output:
```text
Status: DISCREPANCY (1 broken row, 4 verified rows)
Closing Variance: -$378.40
- CSV Line #5 (2026-11-11 VERIZON WIRELESS AUTOPAY): printed $15,422.55 vs expected $15,800.95 (variance -$378.40)
  -> SIGN FLIP DETECTED: moving $189.20 between Debit and Credit eliminates the $378.40 variance.
```

### 2. Verify a clean CSV with Python

```bash
python3 python/audit_csv.py samples/chase-clean.csv --opening 14420.50 --closing 18372.55
```

### 3. Convert a verified CSV to QuickBooks `.QBO`

```bash
node bin/csv-to-qbo.mjs samples/chase-clean.csv \
  --acct 4821 \
  --type checking \
  --closing 18372.55 \
  --out chase-2026-11.qbo
```

---

## Supported Bank & Workflow Guides

- [Chase PDF to QuickBooks (.QBO & CSV)](https://stmtcheck.newideas.cc/banks/chase-pdf-to-quickbooks?utm_source=github)
- [Bank of America PDF to Excel & QuickBooks](https://stmtcheck.newideas.cc/banks/bank-of-america-pdf-to-excel?utm_source=github)
- [Wells Fargo PDF to CSV & QuickBooks](https://stmtcheck.newideas.cc/banks/wells-fargo-pdf-to-csv?utm_source=github)
- [American Express (Amex) PDF to QuickBooks](https://stmtcheck.newideas.cc/banks/amex-statement-to-quickbooks?utm_source=github)
- [Capital One PDF to QuickBooks](https://stmtcheck.newideas.cc/banks/capital-one-pdf-to-quickbooks?utm_source=github)
- [Why Bank Statement OCR Fails Reconciliation (Engineering Guide)](https://stmtcheck.newideas.cc/guides/fix-bank-statement-ocr-balance-errors?utm_source=github)
- [How to Import Bank Statements Older Than 90 Days into QuickBooks](https://stmtcheck.newideas.cc/guides/import-old-bank-statements-quickbooks-beyond-90-days?utm_source=github)

## License

MIT — free to use in personal, bookkeeping firm, and commercial workflows.
