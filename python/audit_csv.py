#!/usr/bin/env python3
"""Zero-dependency Python integer-cent CSV Bank Statement Auditor (v1.3.0).

Supports Chase newest-first exports, Bank of America 5-line summary preambles,
UK Barclays/Lloyds Money Out/In columns, credit card positive/negative charge polarity,
and EU semicolon/decimal-comma CSVs.
"""
from __future__ import annotations

import argparse
import csv
import datetime
import io
import re
import sys
from decimal import Decimal, InvalidOperation


NON_MONEY_RE = re.compile(
    r"\b(?:type|method|ref|reference|date|id|status|category|mode|code|card|account|flag|indicator|direction|number|num|no|summary|limit|available|minimum|min|max|fee|interest|tax|total|running|ending|opening|closing|service)\b"
)
COMBINED_DC_RE = re.compile(r"\bdebit\b.*\bcredit\b|\bcredit\b.*\bdebit\b")
STRONG_CC_PAYMENT_RE = re.compile(
    r"\b(?:payment\s*[-–—:]?\s*thank\s*you|autopay\s+payment|online\s+payment|mobile\s+payment|automatic\s+payment|payment\s+received|thank\s+you\s+for\s+your\s+payment|card\s+payment\s+thank\s+you)\b",
    re.I,
)
MONTH_MAP = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}


def detect_currency(raw: str) -> str | None:
    if re.search(r"\b(?:CA|C)\$", raw, re.I):
        return "CAD"
    if re.search(r"\b(?:AU|A)\$", raw, re.I):
        return "AUD"
    if re.search(r"\bUS\$", raw, re.I):
        return "USD"
    if "€" in raw:
        return "EUR"
    if "£" in raw:
        return "GBP"
    if "¥" in raw:
        return "JPY"
    m = re.search(r"\b(USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY)\b", raw, re.I)
    if m:
        return m.group(1).upper()
    if "$" in raw:
        return "USD"
    return None


def parse_money_detail(raw: str | None) -> tuple[int, int, str, str | None] | None:
    """Return (cents, abs_cents, indicator, currency) or None."""
    if not raw:
        return None
    s = raw.strip()
    if not s or s in ("-", "—") or s.lower() == "n/a":
        return None
    currency = detect_currency(s)
    neg = False
    indicator = "NONE"

    if s.startswith("(") and s.endswith(")"):
        neg = True
        s = s[1:-1].strip()
    elif re.match(r"^(?:(?:CA|US|AU|A|C)\$|[$£€¥])\s*\(.*\)$", s, re.I):
        neg = True
        s = re.sub(r"^(?:(?:CA|US|AU|A|C)\$|[$£€¥])\s*\((.*)\)$", r"\1", s, flags=re.I).strip()

    drcr = re.search(r"\s+(DR|CR)\.?$", s, re.I)
    if drcr:
        indicator = drcr.group(1).upper()
        if indicator == "DR":
            neg = True
        s = s[: drcr.start()].strip()

    s = re.sub(r"\b(?:CA|US|AU|A|C)\$", "", s, flags=re.I)
    s = re.sub(r"\b(?:USD|EUR|GBP|CAD|AUD|CHF|NZD|JPY)\b", "", s, flags=re.I)
    s = re.sub(r"[$£€¥\u00A0\s']", "", s)
    s = re.sub(r"[−–—]", "-", s)

    if s.startswith("-"):
        neg = True
        s = s[1:]
    elif s.startswith("+"):
        s = s[1:]
    elif s.endswith("-"):
        neg = True
        s = s[:-1]
    elif s.endswith("+"):
        s = s[:-1]

    if re.match(r"^\d{1,3}(?:\.\d{3})+,\d{1,4}$", s):
        s = s.replace(".", "").replace(",", ".")
    elif re.match(r"^\d+,\d{1,2}$", s):
        s = s.replace(",", ".")
    elif re.match(r"^\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?$", s):
        s = s.replace(",", "")
    elif re.match(r"^\d{1,3}(?:\.\d{3})+$", s):
        s = s.replace(".", "")

    if not re.match(r"^\d+(?:\.\d{1,4})?$", s):
        return None
    try:
        abs_cents = int((Decimal(s) * 100).to_integral_value())
        cents = -abs_cents if (neg and abs_cents > 0) else abs_cents
        return (cents, abs_cents, indicator, currency)
    except InvalidOperation:
        return None


def parse_balance_cents(raw: str | None, account_type: str) -> int | None:
    d = parse_money_detail(raw)
    if d is None:
        return None
    cents, abs_cents, indicator, _ = d
    if account_type == "credit_card" and indicator == "CR":
        return -abs_cents if abs_cents > 0 else 0
    if account_type == "credit_card" and indicator == "DR":
        return abs_cents
    return cents


def strip_quoted_and_decimal_commas(line: str) -> str:
    out: list[str] = []
    in_quotes = False
    at_start = True
    i = 0
    while i < len(line):
        ch = line[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < len(line) and line[i + 1] == '"':
                    i += 2
                    continue
                in_quotes = False
            i += 1
            continue
        if ch == '"' and at_start:
            in_quotes = True
            at_start = False
            i += 1
            continue
        out.append(ch)
        if ch in (",", ";"):
            at_start = True
        elif ch not in (" ", "\t"):
            at_start = False
        i += 1
    return re.sub(r"(\d),(\d{1,2})(?!\d)", r"\1.\2", "".join(out))


def detect_delimiter(text: str) -> str:
    lines = [l.strip() for l in text.splitlines() if l.strip()][:12]
    comma_tot = semi_tot = 0
    semi_hdr = comma_hdr = 0
    for line in lines:
        stripped = strip_quoted_and_decimal_commas(line)
        c = stripped.count(",")
        s = stripped.count(";")
        comma_tot += c
        semi_tot += s
        if s >= 2 and s > c:
            semi_hdr += 1
        if c >= 2 and c > s:
            comma_hdr += 1
    if semi_hdr > comma_hdr and semi_tot >= 2:
        return ";"
    return ";" if semi_tot > comma_tot and semi_tot >= 2 else ","


def looks_like_data(cell: str) -> bool:
    s = cell.strip()
    if not s:
        return False
    if re.match(r"^\d{4}[/-]\d{1,2}[/-]\d{1,2}|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$", s):
        return True
    if re.match(r"^[$€£¥(+-]?\s*\d[\d.,]*[.,]\d{2}\s*[$€£¥)+-]?$", s):
        return True
    return False


def detect_cols(raw_header: list[str]) -> dict[str, int]:
    headers = [re.sub(r"[^a-z0-9]+", " ", h.lower()).strip() for h in raw_header]
    used: set[int] = set()

    def pick(pats: list[str], reject_money: bool = False, reject_summary: bool = False) -> int:
        for pat in pats:
            for idx, h in enumerate(headers):
                if idx in used:
                    continue
                if reject_money and (NON_MONEY_RE.search(h) or COMBINED_DC_RE.search(h)):
                    continue
                if reject_summary and re.search(r"\bsummary\b", h):
                    continue
                if re.search(pat, h):
                    used.add(idx)
                    return idx
        return -1

    return {
        "date": pick([r"\bposting\s+date\b", r"\bpost\s+date\b", r"\btransaction\s+date\b", r"\btrans\s+date\b", r"\bvalue\s+date\b", r"\bdate\b", r"\bposted\b", r"\bdatum\b"]),
        "desc": pick([r"\bdesc", r"\bpayee\b", r"\bmerchant\b", r"\bmemo\b", r"\bnarrative\b", r"\bparticulars\b", r"\bverwendung", r"\bname\b", r"\bdetail"]),
        "debit": pick([r"\bdebit\b", r"\bwithdraw", r"\bmoney\s+out\b", r"\bpaid\s+out\b", r"\boutflow", r"\bcharge", r"\bspent\b", r"\bsoll\b"], reject_money=True),
        "credit": pick([r"\bcredit\b", r"\bdeposit", r"\bmoney\s+in\b", r"\bpaid\s+in\b", r"\binflow", r"\bpayment", r"\breceived\b", r"\bhaben\b"], reject_money=True),
        "amount": pick([r"\bamount\b", r"\bsigned\b", r"\bbetrag\b", r"\bvalue\b"], reject_summary=True),
        "bal": pick([r"\brunning\s*bal", r"\bending\s*bal", r"\bbalance\b", r"\brunning\b", r"\bsaldo\b"], reject_summary=True),
        "type": pick([r"\btype\b", r"\btrans(?:action)?\s+type\b", r"\bcategory\b"]),
    }


def refine_split_columns(cols: dict[str, int], sample_rows: list[list[str]]) -> dict[str, int]:
    if cols["amount"] == -1 or (cols["debit"] != -1 and cols["credit"] != -1):
        return cols
    has_money = lambda idx: any(idx < len(r) and parse_money_detail(r[idx]) is not None for r in sample_rows)
    amt_details = [
        d for r in sample_rows if cols["amount"] < len(r) and (d := parse_money_detail(r[cols["amount"]])) is not None
    ]
    amt_has_money = bool(amt_details)
    amt_mixed = any(d[0] < 0 for d in amt_details) and any(d[0] > 0 for d in amt_details)
    res = dict(cols)
    if res["debit"] != -1 and amt_has_money and (not has_money(res["debit"]) or amt_mixed):
        res["debit"] = -1
    if res["credit"] != -1 and amt_has_money and (not has_money(res["credit"]) or amt_mixed):
        res["credit"] = -1
    return res


def find_header_row(rows: list[list[str]]) -> tuple[int, dict[str, int]]:
    best_i = 0
    best_cols = detect_cols(rows[0])
    best_score = -1
    for i, rec in enumerate(rows[:16]):
        non_empty = sum(1 for c in rec if c.strip())
        if non_empty < 2 or any(looks_like_data(c) for c in rec):
            continue
        sample = rows[i + 1 : i + 7]
        cols = refine_split_columns(detect_cols(rec), sample)
        if cols["debit"] == -1 and cols["credit"] == -1 and cols["amount"] == -1:
            continue
        if cols["date"] == -1 and cols["desc"] == -1:
            continue
        if non_empty == 2 and cols["date"] == -1:
            continue
        score = 0
        if cols["date"] != -1:
            score += 4
        if cols["debit"] != -1 and cols["credit"] != -1:
            score += 4
        elif cols["amount"] != -1:
            score += 3
        if cols["desc"] != -1:
            score += 2
        if cols["bal"] != -1:
            score += 2
        mcols = [c for c in (cols["debit"], cols["credit"], cols["amount"]) if c != -1]
        if any(any(c < len(r) and parse_money_detail(r[c]) is not None for c in mcols) for r in sample):
            score += 4
        if score > best_score:
            best_score = score
            best_i = i
            best_cols = cols
    return best_i, best_cols


def format_iso(year: int, month: int, day: int) -> str:
    try:
        dt = datetime.date(year, month, day)
        return dt.isoformat()
    except ValueError:
        return ""


def infer_date_format(rows: list[list[str]], header_i: int, date_i: int, currency: str, explicit: str) -> str:
    fmt = (explicit or "auto").strip().lower()
    if fmt in ("mdy", "dmy"):
        return fmt
    if date_i != -1:
        dmy_votes = mdy_votes = 0
        for rec in rows[header_i + 1 :]:
            if date_i >= len(rec):
                continue
            m = re.match(r"^(\d{1,2})[/-](\d{1,2})[/-]\d{2,4}$", rec[date_i].strip())
            if m:
                p1, p2 = int(m.group(1)), int(m.group(2))
                if p1 > 12 and p2 <= 12:
                    dmy_votes += 1
                elif p2 > 12 and p1 <= 12:
                    mdy_votes += 1
        if dmy_votes > mdy_votes:
            return "dmy"
        if mdy_votes > dmy_votes:
            return "mdy"
    return "dmy" if currency in ("GBP", "EUR") else "auto"


def normalize_iso(raw: str, date_format: str = "auto") -> str:
    s = raw.strip()
    fmt = (date_format or "auto").strip().lower()
    m = re.match(r"^(\d{4})[/-](\d{1,2})[/-](\d{1,2})", s)
    if m:
        return format_iso(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    m = re.match(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$", s)
    if m:
        p1, p2, yr = int(m.group(1)), int(m.group(2)), m.group(3)
        year = int(f"20{yr}" if len(yr) == 2 else yr)
        use_dmy = fmt == "dmy" or (fmt == "auto" and p1 > 12 and p2 <= 12)
        if use_dmy and p2 > 12 and p1 <= 12 and fmt == "auto":
            use_dmy = False
        mo, dy = (p2, p1) if use_dmy else (p1, p2)
        return format_iso(year, mo, dy)
    m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$", s)
    if m:
        yr = m.group(3)
        year = int(f"20{yr}" if len(yr) == 2 else yr)
        return format_iso(year, int(m.group(2)), int(m.group(1)))
    m = re.match(r"^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?[\s,-]+(\d{2,4})$", s)
    if m and m.group(2).lower() in MONTH_MAP:
        yr = m.group(3)
        year = int(f"20{yr}" if len(yr) == 2 else yr)
        return format_iso(year, MONTH_MAP[m.group(2).lower()], int(m.group(1)))
    m = re.match(r"^([A-Za-z]{3,9})\.?[\s-]+(\d{1,2}),?[\s-]+(\d{2,4})$", s)
    if m and m.group(1).lower() in MONTH_MAP:
        yr = m.group(3)
        year = int(f"20{yr}" if len(yr) == 2 else yr)
        return format_iso(year, MONTH_MAP[m.group(1).lower()], int(m.group(2)))
    return ""


def detect_currency_from_money_cols(
    rows: list[list[str]], header_i: int, cols: dict[str, int], preamble_currency: str | None
) -> str:
    mcols = [c for c in (cols["debit"], cols["credit"], cols["amount"], cols["bal"]) if c != -1]
    hdr = rows[header_i]
    for idx in mcols:
        if idx < len(hdr):
            cur = detect_currency(hdr[idx])
            if cur:
                return cur
    for rec in rows[header_i + 1 :]:
        for idx in mcols:
            if idx < len(rec):
                d = parse_money_detail(rec[idx])
                if d and d[3]:
                    return d[3]
    return preamble_currency or "USD"


def fmt(cents: int | None, currency: str = "USD") -> str:
    if cents is None:
        return "N/A"
    sign = "-" if cents < 0 else ""
    sym = {
        "EUR": "€",
        "GBP": "£",
        "CAD": "CA$",
        "AUD": "AU$",
        "CHF": "CHF ",
        "NZD": "NZ$",
        "JPY": "¥",
    }.get(currency, "$")
    return f"{sign}{sym}{abs(cents) / 100:,.2f}"


def main() -> int:
    ap = argparse.ArgumentParser(description="Audit bank statement CSV in integer cents.")
    ap.add_argument("csv_path")
    ap.add_argument("--opening", default=None)
    ap.add_argument("--closing", default=None)
    ap.add_argument("--currency", default=None)
    ap.add_argument("--date-format", default="auto")
    ap.add_argument("--type", choices=["checking", "credit_card"], default="checking")
    ap.add_argument("--positive-charges", action="store_true", default=False)
    args = ap.parse_args()

    with open(args.csv_path, encoding="utf-8-sig", newline="") as fh:
        raw_text = fh.read()
    delim = detect_delimiter(raw_text)

    # Preserve original 1-based CSV line numbers across blank lines
    rows: list[list[str]] = []
    line_nums: list[int] = []
    reader = csv.reader(io.StringIO(raw_text), delimiter=delim)
    for rec in reader:
        if any(c.strip() for c in rec):
            rows.append([c.strip() for c in rec])
            line_nums.append(reader.line_num)

    if len(rows) < 2:
        print("CSV needs header + at least 1 row.", file=sys.stderr)
        return 1

    header_i, cols = find_header_row(rows)
    delta = lambda d, c: (d - c) if args.type == "credit_card" else (c - d)

    opening = parse_balance_cents(args.opening, args.type) if args.opening is not None else None
    closing = parse_balance_cents(args.closing, args.type) if args.closing is not None else None
    preamble_currency: str | None = None

    open_re = re.compile(r"\b(?:opening|beginning|previous|starting|start|initial)\s+balance\b", re.I)
    close_re = re.compile(r"\b(?:closing|ending|end|new|final)\s+balance\b", re.I)
    for pre in rows[:header_i]:
        if preamble_currency is None and re.search(r"\bcurrency\b", " ".join(pre), re.I):
            for cell in pre:
                cur = detect_currency(cell)
                if cur:
                    preamble_currency = cur
                    break
        o_idx = next((idx for idx, c in enumerate(pre) if open_re.search(c)), -1)
        c_idx = next((idx for idx, c in enumerate(pre) if close_re.search(c)), -1)
        if o_idx != -1 and c_idx != -1:
            if opening is None:
                end = c_idx if c_idx > o_idx else len(pre)
                for cell in pre[o_idx + 1 : end]:
                    d = parse_money_detail(cell)
                    if d is not None:
                        if d[3] and not preamble_currency:
                            preamble_currency = d[3]
                        opening = parse_balance_cents(cell, args.type)
                        break
            if closing is None:
                end = o_idx if o_idx > c_idx else len(pre)
                for cell in pre[c_idx + 1 : end]:
                    d = parse_money_detail(cell)
                    if d is not None:
                        if d[3] and not preamble_currency:
                            preamble_currency = d[3]
                        closing = parse_balance_cents(cell, args.type)
                        break
            continue
        if o_idx != -1 and opening is None:
            for cell in reversed(pre):
                d = parse_money_detail(cell)
                if d is not None:
                    if d[3] and not preamble_currency:
                        preamble_currency = d[3]
                    opening = parse_balance_cents(cell, args.type)
                    break
        if c_idx != -1 and closing is None:
            for cell in reversed(pre):
                d = parse_money_detail(cell)
                if d is not None:
                    if d[3] and not preamble_currency:
                        preamble_currency = d[3]
                    closing = parse_balance_cents(cell, args.type)
                    break

    currency = (
        args.currency.upper()
        if args.currency
        else detect_currency_from_money_cols(rows, header_i, cols, preamble_currency)
    )
    date_fmt = infer_date_format(rows, header_i, cols["date"], currency, args.date_format)

    raw_staged = []
    for idx in range(header_i + 1, len(rows)):
        rec = rows[idx]
        orig_line = line_nums[idx]
        first = (rec[0] if rec else "").strip().upper()
        date_cell = rec[cols["date"]].strip() if cols["date"] != -1 and cols["date"] < len(rec) else ""
        desc_cell = rec[cols["desc"]].strip() if cols["desc"] != -1 and cols["desc"] < len(rec) else ""
        type_cell = rec[cols["type"]].strip() if cols["type"] != -1 and cols["type"] < len(rec) else ""
        if first.startswith("AUDIT SUMMARY") or (not re.search(r"\d", date_cell) and re.match(r"^(?:TOTALS?|GRAND TOTAL|SUMMARY)\b", first)):
            continue
        rd = parse_money_detail(rec[cols["debit"]]) if cols["debit"] != -1 and cols["debit"] < len(rec) else None
        rc = parse_money_detail(rec[cols["credit"]]) if cols["credit"] != -1 and cols["credit"] < len(rec) else None
        amt = (
            parse_money_detail(rec[cols["amount"]])
            if cols["debit"] == -1 and cols["credit"] == -1 and cols["amount"] != -1 and cols["amount"] < len(rec)
            else None
        )
        has_amt = (rd is not None and rd[1] > 0) or (rc is not None and rc[1] > 0) or (amt is not None and amt[1] > 0)
        row_bal = parse_balance_cents(rec[cols["bal"]], args.type) if cols["bal"] != -1 and cols["bal"] < len(rec) else None
        if not has_amt and row_bal is not None and re.match(r"^(?:beginning|opening|starting|previous)\s+balance\b", desc_cell, re.I):
            if opening is None:
                opening = row_bal
            continue
        if not has_amt and row_bal is None:
            continue
        raw_staged.append((orig_line, date_cell, normalize_iso(date_cell, date_fmt), desc_cell, type_cell, rd, rc, amt, row_bal))

    def count_matches(seq):
        cur = opening
        hits = 0
        for _, _, _, _, d, c, rb in seq:
            if cur is not None:
                exp = cur + delta(d, c)
                if rb is not None:
                    if rb == exp:
                        hits += 1
                    cur = rb
                else:
                    cur = exp
            elif rb is not None:
                cur = rb
        return hits

    positive_charges = bool(args.positive_charges)
    if args.type == "credit_card" and not positive_charges and cols["debit"] == -1 and cols["credit"] == -1 and cols["amount"] != -1:
        non_zero = [r for r in raw_staged if r[7] is not None and r[7][1] > 0]
        if non_zero and all(r[7][2] == "NONE" for r in non_zero):
            decided = False
            has_bals = any(r[8] is not None for r in raw_staged)
            has_bounds = opening is not None and closing is not None
            if has_bals or has_bounds:
                def build(inv: bool):
                    out = []
                    for r in raw_staged:
                        amt = r[7]
                        d = c = 0
                        if amt and amt[1] > 0:
                            if inv:
                                d, c = (amt[1], 0) if amt[0] > 0 else (0, amt[1])
                            else:
                                d, c = (amt[1], 0) if amt[0] < 0 else (0, amt[1])
                        out.append((r[0], r[1], r[2], r[3], d, c, r[8]))
                    return out

                norm_s, inv_s = build(False), build(True)
                norm_m = max(count_matches(norm_s), count_matches(list(reversed(norm_s))))
                inv_m = max(count_matches(inv_s), count_matches(list(reversed(inv_s))))
                norm_ok = has_bounds and (opening + delta(sum(x[4] for x in norm_s), sum(x[5] for x in norm_s)) == closing)
                inv_ok = has_bounds and (opening + delta(sum(x[4] for x in inv_s), sum(x[5] for x in inv_s)) == closing)
                if (inv_m > norm_m and (inv_m >= 2 or (opening is not None and inv_m >= 1))) or (inv_ok and not norm_ok and inv_m >= norm_m):
                    positive_charges = True
                    decided = True
                elif norm_m > 0 or norm_ok:
                    decided = True

            if not decided and cols["type"] != -1:
                pos_sale = neg_sale = 0
                for r in non_zero:
                    t = r[4].lower()
                    if re.search(r"\b(?:sale|purchase|charge|debit)\b", t):
                        if r[7][0] > 0:
                            pos_sale += 1
                        else:
                            neg_sale += 1
                    elif re.search(r"\b(?:payment|return|refund|credit)\b", t):
                        if r[7][0] < 0:
                            pos_sale += 1
                        else:
                            neg_sale += 1
                if pos_sale > neg_sale:
                    positive_charges = True
                    decided = True
                elif neg_sale > pos_sale:
                    decided = True

            if not decided:
                neg_pay = pos_pay = pos_non = neg_non = 0
                for r in non_zero:
                    is_pay = bool(STRONG_CC_PAYMENT_RE.search(r[3]))
                    if r[7][0] < 0:
                        if is_pay:
                            neg_pay += 1
                        else:
                            neg_non += 1
                    else:
                        if is_pay:
                            pos_pay += 1
                        else:
                            pos_non += 1
                if (neg_pay > pos_pay and pos_non >= neg_non and pos_non >= 1) or (
                    pos_pay == 0 and neg_non == 0 and neg_pay == 0 and pos_non >= 1
                ):
                    positive_charges = True

    staged = []
    for orig_line, dt, iso, desc, _, rd, rc, amt, row_bal in raw_staged:
        d = c = 0
        if cols["debit"] != -1 or cols["credit"] != -1:
            d = rd[1] if rd is not None else 0
            c = rc[1] if rc is not None else 0
        elif amt is not None and amt[1] > 0:
            if amt[2] == "DR":
                d = amt[1]
            elif amt[2] == "CR":
                c = amt[1]
            elif positive_charges:
                d, c = (amt[1], 0) if amt[0] > 0 else (0, amt[1])
            else:
                d, c = (amt[1], 0) if amt[0] < 0 else (0, amt[1])
        staged.append((orig_line, dt, iso, desc, d, c, row_bal))

    inc = dec = 0
    for idx in range(1, len(staged)):
        p_iso, c_iso = staged[idx - 1][2], staged[idx][2]
        if p_iso and c_iso:
            if c_iso > p_iso:
                inc += 1
            elif c_iso < p_iso:
                dec += 1

    if len(staged) >= 2:
        fwd = count_matches(staged)
        rev = count_matches(list(reversed(staged)))
        if (inc == 0 and dec >= 1 and rev >= fwd) or (dec > inc * 2 and rev > fwd) or (
            inc == 0 and dec == 0 and rev > fwd and (rev >= 2 or (opening is not None and rev >= 1))
        ):
            staged.reverse()

    cursor = opening
    tot_d = tot_c = verified = 0
    mismatches = []
    for line_no, dt, _, desc, d, c, row_bal in staged:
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
                    mismatches.append((line_no, dt, desc, row_bal, expected, var, is_flip, d or c))
                cursor = row_bal
            else:
                cursor = expected
        elif row_bal is not None:
            cursor = row_bal

    comp_close = opening + delta(tot_d, tot_c) if opening is not None else None
    close_var = (closing - comp_close) if (closing is not None and comp_close is not None) else None
    has_err = bool(mismatches) or (close_var is not None and close_var != 0)
    print(f"Status: {'DISCREPANCY' if has_err else 'RECONCILED'} ({len(mismatches)} broken row(s), {verified} verified row(s))")
    print(f"Totals: Debits {fmt(tot_d, currency)} | Credits {fmt(tot_c, currency)} | Computed Closing {fmt(comp_close, currency)} | Closing Variance {fmt(close_var, currency)}")
    for line_no, dt, desc, printed, expected, var, is_flip, amt in mismatches:
        print(f"- CSV Line #{line_no} ({dt} {desc}): printed {fmt(printed, currency)} vs expected {fmt(expected, currency)} (variance {fmt(var, currency)})")
        if is_flip:
            print(f"  -> SIGN FLIP DETECTED: moving {fmt(amt, currency)} between Debit and Credit eliminates the {fmt(abs(var), currency)} variance.")
    return 2 if has_err else 0


if __name__ == "__main__":
    raise SystemExit(main())
