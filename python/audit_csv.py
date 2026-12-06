#!/usr/bin/env python3
"""Zero-dependency Python integer-cent CSV Bank Statement Auditor."""
from __future__ import annotations

import argparse
import csv
import re
import sys
from decimal import Decimal, InvalidOperation


def parse_cents(raw: str | None) -> int | None:
    if not raw:
        return None
    s = raw.strip()
    if not s or s in ("-", "—") or s.lower() == "n/a":
        return None
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg = True
        s = s[1:-1].strip()
    s = re.sub(r"[$,£€¥\s]", "", s)
    if s.startswith("-"):
        neg = True
        s = s[1:]
    elif s.startswith("+"):
        s = s[1:]
    try:
        cents = int((Decimal(s) * 100).to_integral_value())
        return -cents if neg else cents
    except InvalidOperation:
        return None


def fmt(cents: int | None) -> str:
    if cents is None:
        return "N/A"
    sign = "-" if cents < 0 else ""
    return f"{sign}${abs(cents) / 100:,.2f}"


def main() -> int:
    ap = argparse.ArgumentParser(description="Audit bank statement CSV in integer cents.")
    ap.add_argument("csv_path")
    ap.add_argument("--opening", default=None)
    ap.add_argument("--closing", default=None)
    ap.add_argument("--type", choices=["checking", "credit_card"], default="checking")
    args = ap.parse_args()

    with open(args.csv_path, encoding="utf-8-sig", newline="") as fh:
        rows = list(csv.reader(fh))
    if len(rows) < 2:
        print("CSV needs header + at least 1 row.", file=sys.stderr)
        return 1

    headers = [re.sub(r"[^a-z0-9]+", " ", h.lower()).strip() for h in rows[0]]
    find = lambda pats: next((i for i, h in enumerate(headers) if any(re.search(p, h) for p in pats)), -1)
    date_i = find([r"\bdate\b", r"\bposted\b"])
    desc_i = find([r"\bdesc", r"\bpayee\b", r"\bmemo\b"])
    debit_i = find([r"\bdebit\b", r"\bwithdraw", r"\bcharge"])
    credit_i = find([r"\bcredit\b", r"\bdeposit", r"\bpayment"])
    amt_i = find([r"\bamount\b", r"\bsigned\b"])
    bal_i = find([r"\bbalance\b", r"\brunning\b"])

    delta = lambda d, c: (d - c) if args.type == "credit_card" else (c - d)
    opening = parse_cents(args.opening)
    closing = parse_cents(args.closing)
    cursor = opening
    tot_d = tot_c = verified = 0
    mismatches = []

    for line_no, rec in enumerate(rows[1:], start=2):
        if not rec or re.match(r"^(AUDIT SUMMARY|TOTAL)", rec[0] or "", re.I):
            continue
        d = c = 0
        if debit_i != -1 or credit_i != -1:
            rd = parse_cents(rec[debit_i]) if debit_i != -1 and debit_i < len(rec) else None
            rc = parse_cents(rec[credit_i]) if credit_i != -1 and credit_i < len(rec) else None
            d = abs(rd) if rd is not None else 0
            c = abs(rc) if rc is not None else 0
        elif amt_i != -1 and amt_i < len(rec):
            amt = parse_cents(rec[amt_i])
            if amt is not None:
                if amt < 0:
                    d = abs(amt)
                else:
                    c = amt
        row_bal = parse_cents(rec[bal_i]) if bal_i != -1 and bal_i < len(rec) else None
        tot_d += d
        tot_c += c

        if cursor is not None:
            expected = cursor + delta(d, c)
            if row_bal is not None:
                var = row_bal - expected
                if var == 0:
                    verified += 1
                else:
                    is_flip = (cursor + delta(c, d) == row_bal) and (d > 0 or c > 0)
                    mismatches.append((line_no, rec[date_i] if date_i != -1 else "", rec[desc_i] if desc_i != -1 else "", row_bal, expected, var, is_flip, d or c))
                cursor = row_bal
            else:
                cursor = expected
        elif row_bal is not None:
            cursor = row_bal

    comp_close = opening + delta(tot_d, tot_c) if opening is not None else None
    close_var = (closing - comp_close) if (closing is not None and comp_close is not None) else None
    has_err = bool(mismatches) or (close_var is not None and close_var != 0)
    print(f"Status: {'DISCREPANCY' if has_err else 'RECONCILED'} ({len(mismatches)} broken row(s), {verified} verified row(s))")
    print(f"Totals: Debits {fmt(tot_d)} | Credits {fmt(tot_c)} | Computed Closing {fmt(comp_close)} | Closing Variance {fmt(close_var)}")
    for line_no, dt, desc, printed, expected, var, is_flip, amt in mismatches:
        print(f"- CSV Line #{line_no} ({dt} {desc}): printed {fmt(printed)} vs expected {fmt(expected)} (variance {fmt(var)})")
        if is_flip:
            print(f"  -> SIGN FLIP DETECTED: moving {fmt(amt)} between Debit and Credit eliminates the {fmt(abs(var))} variance.")
    return 2 if has_err else 0


if __name__ == "__main__":
    raise SystemExit(main())
