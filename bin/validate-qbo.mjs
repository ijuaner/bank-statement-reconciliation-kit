#!/usr/bin/env node
/**
 * Zero-dependency QuickBooks Web Connect (.QBO / OFX 1.02 SGML) Error OL-222 Linter & Auto-Fixer.
 * Catches & auto-repairs the real-world causes of QuickBooks Desktop/Online .QBO rejection offline:
 *   1. Missing OFXHEADER:100 / VERSION:102 / ENCODING:USASCII / blank-line separator before <OFX>
 *   2. Non-USASCII bytes or illegal control chars (em-dashes, curly quotes, €, accents)
 *   3. Unescaped raw &, <, > or truncated SGML entities (&am) inside <NAME> / <MEMO>
 *   4. Over-length <NAME> (>32 chars) or <MEMO> (>255 chars)
 *   5. Missing/non-numeric <INTU.BID> (preserves valid existing BID unless --override-bid is passed)
 *   6. Missing/duplicate <FITID> values (preserving valid bank IDs up to 255 chars, incl. 36-char UUIDs)
 *   7. Invalid <DTPOSTED> calendar dates or formatted <TRNAMT> (incl. EU comma decimals & parentheses)
 */
import fs from "node:fs";
import { isDirectEntrypoint } from "./audit-csv.mjs";

const KNOWN_TRN_TAGS = [
  "STMTTRN",
  "TRNTYPE",
  "DTPOSTED",
  "DTUSER",
  "DTAVAIL",
  "TRNAMT",
  "FITID",
  "CORRECTFITID",
  "CORRECTACTION",
  "SRVRTID",
  "CHECKNUM",
  "REFNUM",
  "SIC",
  "PAYEEID",
  "NAME",
  "EXTDNAME",
  "MEMO",
  "PAYEE",
  "ADDR1",
  "ADDR2",
  "ADDR3",
  "CITY",
  "STATE",
  "POSTALCODE",
  "COUNTRY",
  "PHONE",
  "BANKACCTTO",
  "CCACCTTO",
  "BANKID",
  "BRANCHID",
  "ACCTID",
  "ACCTTYPE",
  "ACCTKEY",
  "CURRENCY",
  "ORIGCURRENCY",
  "CURRATE",
  "CURSYM",
  "IMAGEDATA",
  "INV401KSOURCE",
];
const NEXT_TRN_TAG_PATTERN = KNOWN_TRN_TAGS.join("|");
const MAX_FITID_LEN = 255;

function toSafeAscii(raw) {
  return (raw || "")
    .replace(/[\u2014\u2013\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/\u20AC/g, "EUR")
    .replace(/\u00A3/g, "GBP")
    .replace(/\u00A5/g, "JPY")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeStandardEntities(raw) {
  return raw.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/gi,
    (full, named, dec, hex) => {
      if (named) {
        switch (named.toLowerCase()) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
          default:
            return full;
        }
      }
      const cp = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : -1;
      if (Number.isInteger(cp) && cp >= 0x20 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
      return full;
    }
  );
}

function escapeQboText(raw, maxLen) {
  const trimmed = (raw || "").trim();
  let withoutBrokenTail = trimmed.replace(/&(?:amp|lt|gt|quot|apos)$/, "");
  if (trimmed.length >= maxLen - 2) {
    withoutBrokenTail = withoutBrokenTail.replace(
      /&(?:amp|am|a|lt|l|gt|g|quot|quo|qu|q|apos|apo|ap|#\d*|#x[0-9a-f]*)$/,
      ""
    );
  }
  const decoded = decodeStandardEntities(withoutBrokenTail);
  const cleaned = toSafeAscii(decoded);
  let out = "";
  for (const ch of cleaned) {
    const piece = ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
    if (out.length + piece.length > maxLen) break;
    out += piece;
  }
  return out.trimEnd();
}

function makeUniqueFitId(seed, seen) {
  let attempt = 0;
  while (attempt < 50) {
    const input = attempt === 0 ? seed : `${seed}|${attempt}`;
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i += 1) {
      const c = input.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= c + i;
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    const candidate = `SC${h1.toString(16).padStart(8, "0")}${h2
      .toString(16)
      .padStart(8, "0")}`.toUpperCase();
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
    attempt += 1;
  }
  const fallback = `SC${Date.now().toString(36).toUpperCase()}${seen.size}`;
  seen.add(fallback);
  return fallback;
}

function extractTrnTagMatch(block, tag) {
  const pairedRe = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i");
  const paired = pairedRe.exec(block);
  if (paired && !new RegExp(`<${tag}>`, "i").test(paired[1])) {
    return {
      fullMatch: paired[0],
      value: (paired[1] ?? "").trim(),
      hasClosingTag: true,
      start: paired.index,
      end: paired.index + paired[0].length,
    };
  }
  const openRe = new RegExp(
    `<${tag}>([\\s\\S]*?)(?=\\r?\\n|<\\/?(?:${NEXT_TRN_TAG_PATTERN})>|$)`,
    "i"
  );
  const open = openRe.exec(block);
  if (!open) return null;
  return {
    fullMatch: open[0],
    value: (open[1] ?? "").trim(),
    hasClosingTag: false,
    start: open.index,
    end: open.index + open[0].length,
  };
}

function replaceTrnTagValue(block, tag, newValue) {
  const found = extractTrnTagMatch(block, tag);
  if (!found) return block;
  const replacement = found.hasClosingTag
    ? `<${tag}>${newValue}</${tag}>`
    : `<${tag}>${newValue}`;
  return block.slice(0, found.start) + replacement + block.slice(found.end);
}

function extractSimpleTag(body, tag) {
  const escaped = tag.replace(/\./g, "\\.");
  const paired = body.match(new RegExp(`<${escaped}>\\s*([^<]*?)\\s*</${escaped}>`, "i"));
  if (paired) return paired[1].trim();
  const open = body.match(new RegExp(`<${escaped}>[ \\t]*([^\\r\\n<]+)`, "i"));
  return open ? open[1].trim() : null;
}

function replaceSimpleTag(body, tag, newValue) {
  const escaped = tag.replace(/\./g, "\\.");
  const pairedRe = new RegExp(`<${escaped}>[^<]*?</${escaped}>`, "i");
  if (pairedRe.test(body)) {
    return body.replace(pairedRe, `<${tag}>${newValue}</${tag}>`);
  }
  return body.replace(new RegExp(`<${escaped}>[^\\r\\n<]*`, "i"), `<${tag}>${newValue}`);
}

function isValidCalendarDate(year, month, day) {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function isValidOfxDate(raw) {
  const m = (raw || "")
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(?:\d{6}(?:\.\d{3})?)?(?:\[[^\]]+\])?$/);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function normalizeDateToOfx(raw, currency = null) {
  const clean = (raw || "").trim();
  if (isValidOfxDate(clean)) return clean;

  const iso = clean.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
    return `${iso[1]}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}120000`;
  }

  const slash = clean.match(/^(\d{1,2})[/. -](\d{1,2})[/. -](\d{4})$/);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const y = Number(slash[3]);
    const preferDmy = Boolean(currency && currency !== "USD");
    let month;
    let day;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (preferDmy) {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
    if (!isValidCalendarDate(y, month, day)) return null;
    return `${slash[3]}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}120000`;
  }
  return null;
}

function normalizeAmountToOfx(raw) {
  const s = (raw || "").trim();
  if (/^[+-]?\d+(?:\.\d{1,2})?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num)) return null;
    return num.toFixed(2);
  }
  const parens = /^\((.+)\)$/.exec(s);
  const inner = (parens ? parens[1] : s).replace(/[$€£¥\s]/g, "");

  let normalizedNumberText = null;
  if (/^[+-]?\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(inner)) {
    normalizedNumberText = inner.replace(/\./g, "").replace(",", ".");
  } else if (/^[+-]?\d+,\d{1,2}$/.test(inner)) {
    normalizedNumberText = inner.replace(",", ".");
  } else if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(inner)) {
    normalizedNumberText = inner.replace(/,/g, "");
  } else if (/^[+-]?\d+(?:\.\d{1,2})?$/.test(inner)) {
    normalizedNumberText = inner;
  }
  if (!normalizedNumberText) return null;
  const parsed = Number(normalizedNumberText);
  if (!Number.isFinite(parsed)) return null;
  const finalNum = parens ? -Math.abs(parsed) : parsed;
  return finalNum.toFixed(2);
}

function insertFitIdInOrder(block, freshId) {
  const lineBreak = block.includes("\r\n") ? "\r\n" : "\n";
  for (const anchorTag of ["TRNAMT", "DTPOSTED", "TRNTYPE"]) {
    const anchor = extractTrnTagMatch(block, anchorTag);
    if (anchor) {
      return `${block.slice(0, anchor.end)}${lineBreak}<FITID>${freshId}${block.slice(anchor.end)}`;
    }
  }
  const prefix = block.startsWith("\r") || block.startsWith("\n") ? "" : lineBreak;
  return `${lineBreak}<FITID>${freshId}${prefix}${block}`;
}

export function validateQbo(rawText) {
  const cleanInput = (rawText || "").replace(/^\uFEFF/, "");
  const errors = [];
  const warnings = [];

  // 1. Header block & blank line separator
  const ofxMatch = /<OFX>/i.exec(cleanInput);
  if (!ofxMatch) {
    errors.push({ code: "MISSING_OFX_ROOT", message: "Missing <OFX> root element." });
    return { ok: false, errors, warnings, txCount: 0 };
  }
  const ofxIdx = ofxMatch.index;
  const headerPart = cleanInput.slice(0, ofxIdx);
  const bodyPart = cleanInput.slice(ofxIdx);

  if (!/OFXHEADER:\s*100/i.test(headerPart)) {
    errors.push({ code: "MISSING_OFXHEADER", message: "Header missing required OFXHEADER:100." });
  }
  if (!/DATA:\s*OFXSGML/i.test(headerPart)) {
    errors.push({ code: "MISSING_DATA_SGML", message: "Header missing DATA:OFXSGML." });
  }
  const encMatch = headerPart.match(/ENCODING:\s*([^\r\n]+)/i);
  if (encMatch && encMatch[1].trim().toUpperCase() !== "USASCII") {
    errors.push({
      code: "NON_USASCII_ENCODING",
      message: `Header declares ENCODING:${encMatch[1].trim()} (QuickBooks Desktop requires ENCODING:USASCII).`,
    });
  }
  if (!/VERSION:\s*102/i.test(headerPart)) {
    warnings.push({ code: "NON_102_VERSION", message: "QuickBooks Desktop expects VERSION:102." });
  }
  if (!/(?:\r?\n){2}$/.test(headerPart)) {
    errors.push({
      code: "MISSING_HEADER_SEPARATOR",
      message: "OFX 1.02 requires an empty line (\\r\\n\\r\\n) between headers and <OFX>.",
    });
  }

  // 2. Strict USASCII & control-char check
  const nonAscii = [];
  const seenCodes = new Set();
  for (let i = 0; i < cleanInput.length; i += 1) {
    const code = cleanInput.charCodeAt(i);
    const illegalControl = code < 32 && code !== 9 && code !== 10 && code !== 13;
    if ((code > 127 || illegalControl) && !seenCodes.has(code)) {
      seenCodes.add(code);
      nonAscii.push({
        label: illegalControl
          ? `control (U+${code.toString(16).toUpperCase().padStart(4, "0")})`
          : `'${cleanInput[i]}' (U+${code.toString(16).toUpperCase().padStart(4, "0")})`,
      });
      if (nonAscii.length >= 5) break;
    }
  }
  if (nonAscii.length > 0) {
    const sample = nonAscii.map((x) => x.label).join(", ");
    errors.push({
      code: "NON_ASCII_BYTES",
      message: `File contains non-ASCII or illegal control characters: ${sample}.`,
    });
  }

  // 3. Structural envelope checks
  if (!/<\/OFX>/i.test(bodyPart)) {
    errors.push({ code: "MISSING_OFX_CLOSE", message: "Missing closing </OFX> tag." });
  }
  const openTrnCount = (bodyPart.match(/<STMTTRN>/gi) || []).length;
  const closeTrnCount = (bodyPart.match(/<\/STMTTRN>/gi) || []).length;
  if (openTrnCount !== closeTrnCount) {
    errors.push({
      code: "UNCLOSED_STMTTRN",
      message: `Mismatched <STMTTRN> (${openTrnCount}) vs </STMTTRN> (${closeTrnCount}) tags.`,
    });
  }

  // 4. INTU.BID check
  const intuBid = extractSimpleTag(bodyPart, "INTU.BID");
  if (!intuBid || !/^\d{1,10}$/.test(intuBid)) {
    errors.push({
      code: "INVALID_INTU_BID",
      message: "Missing or non-numeric <INTU.BID> tag (causes QuickBooks Error OL-222).",
    });
  }

  // 5. Currency vs US routing BANKID consistency warning
  const currency = extractSimpleTag(bodyPart, "CURDEF")?.toUpperCase() ?? null;
  const bankId = extractSimpleTag(bodyPart, "BANKID");
  if (bankId && !/^\d{1,12}$/.test(bankId)) {
    warnings.push({
      code: "INVALID_BANKID",
      message: `Non-numeric <BANKID> '${bankId}'; QuickBooks expects digits (or 000000000 for non-US banks).`,
    });
  } else if (currency && currency !== "USD" && bankId === "021000021") {
    warnings.push({
      code: "NON_USD_US_BANKID",
      message: `Currency is ${currency} but <BANKID> is hardcoded to US Chase routing 021000021; prefer 000000000 for non-US banks.`,
    });
  }

  // 6. Inspect every <STMTTRN> transaction block
  const trnRegex = /<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi;
  const seenFitIds = new Map();
  let txCount = 0;
  let match;

  while ((match = trnRegex.exec(bodyPart)) !== null) {
    txCount += 1;
    const block = match[1];

    const trnType = extractTrnTagMatch(block, "TRNTYPE")?.value ?? "";
    if (!trnType) {
      errors.push({ code: "MISSING_TRNTYPE", message: `Transaction #${txCount} is missing <TRNTYPE>.` });
    }

    const fitId = extractTrnTagMatch(block, "FITID")?.value ?? "";
    if (!fitId) {
      errors.push({ code: "MISSING_FITID", message: `Transaction #${txCount} is missing <FITID>.` });
    } else if (fitId.length > MAX_FITID_LEN || /[&<>]/.test(fitId)) {
      errors.push({
        code: "INVALID_FITID",
        message: `Transaction #${txCount} <FITID> exceeds 255 chars or contains raw &/</>. `,
      });
    } else if (seenFitIds.has(fitId)) {
      errors.push({
        code: "DUPLICATE_FITID",
        message: `Duplicate <FITID> '${fitId}' on transaction #${txCount} (first seen on #${seenFitIds.get(fitId)}). QuickBooks will skip it silently.`,
      });
    } else {
      seenFitIds.set(fitId, txCount);
    }

    const dtPosted = extractTrnTagMatch(block, "DTPOSTED")?.value ?? "";
    if (!dtPosted || !isValidOfxDate(dtPosted)) {
      errors.push({
        code: "INVALID_DTPOSTED",
        message: `Transaction #${txCount} has invalid <DTPOSTED> '${dtPosted}' (expected valid calendar YYYYMMDD...).`,
      });
    }

    const trnAmt = extractTrnTagMatch(block, "TRNAMT")?.value ?? "";
    if (!trnAmt || !/^[+-]?\d+(?:\.\d{1,2})?$/.test(trnAmt)) {
      errors.push({
        code: "INVALID_TRNAMT",
        message: `Transaction #${txCount} has invalid <TRNAMT> '${trnAmt}'.`,
      });
    }

    for (const [tag, maxLen] of [
      ["NAME", 32],
      ["MEMO", 255],
    ]) {
      const found = extractTrnTagMatch(block, tag);
      if (!found) continue;
      const val = found.value;
      if (val.length > maxLen) {
        errors.push({
          code: `${tag}_TOO_LONG`,
          message: `Transaction #${txCount} <${tag}> is ${val.length} chars (max ${maxLen}): '${val}'.`,
        });
      }
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/i.test(val)) {
        errors.push({
          code: "UNESCAPED_SGML_AMP",
          message: `Transaction #${txCount} <${tag}> contains unescaped or truncated '&' entity: '${val}'.`,
        });
      }
      if (val.includes("<") || val.includes(">")) {
        errors.push({
          code: "UNESCAPED_SGML_ANGLE",
          message: `Transaction #${txCount} <${tag}> contains unescaped '<' or '>': '${val}'.`,
        });
      }
    }
  }

  if (txCount === 0) {
    warnings.push({ code: "NO_TRANSACTIONS", message: "No <STMTTRN> transaction blocks found." });
  }

  return { ok: errors.length === 0, errors, warnings, txCount };
}

export function repairQbo(rawText, options = {}) {
  const before = validateQbo(rawText);
  const cleanInput = (rawText || "").replace(/^\uFEFF/, "");
  const ofxMatch = /<OFX>/i.exec(cleanInput);
  if (!ofxMatch) {
    return { fixedText: cleanInput, changed: false, appliedFixes: [], before, after: before };
  }

  const appliedFixes = [];
  const chosenBid = String(options.intuBid || "2430").replace(/\D/g, "").slice(0, 10) || "2430";
  const overrideExistingBid = Boolean(options.overrideExistingBid);

  const standardHeader = [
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
    "",
  ].join("\r\n");

  const origHeader = cleanInput.slice(0, ofxMatch.index);
  let body = cleanInput.slice(ofxMatch.index);
  const origEnc = origHeader.match(/ENCODING:\s*([^\r\n]+)/i)?.[1]?.trim().toUpperCase();
  if (
    !/(?:\r?\n){2}$/.test(origHeader) ||
    !/OFXHEADER:\s*100/i.test(origHeader) ||
    !/DATA:\s*OFXSGML/i.test(origHeader) ||
    !/VERSION:\s*102/i.test(origHeader) ||
    (origEnc && origEnc !== "USASCII")
  ) {
    appliedFixes.push("Normalized OFX 1.02 USASCII header and blank line before <OFX>");
  }

  const existingBid = extractSimpleTag(body, "INTU.BID");
  const existingBidValid = Boolean(existingBid && /^\d{1,10}$/.test(existingBid));
  if (!existingBidValid) {
    if (/<INTU\.BID>/i.test(body)) {
      body = replaceSimpleTag(body, "INTU.BID", chosenBid);
      appliedFixes.push(`Replaced invalid <INTU.BID> with ${chosenBid}`);
    } else if (/<\/SONRS>/i.test(body)) {
      body = body.replace(/<\/SONRS>/i, `<INTU.BID>${chosenBid}\r\n</SONRS>`);
      appliedFixes.push(`Inserted <INTU.BID>${chosenBid}`);
    }
  } else if (overrideExistingBid && chosenBid !== existingBid) {
    body = replaceSimpleTag(body, "INTU.BID", chosenBid);
    appliedFixes.push(`Overrode <INTU.BID> ${existingBid} -> ${chosenBid}`);
  }

  const currency = extractSimpleTag(body, "CURDEF")?.toUpperCase() ?? null;
  const bankId = extractSimpleTag(body, "BANKID");
  if ((bankId && !/^\d{1,12}$/.test(bankId)) || (currency && currency !== "USD" && bankId === "021000021")) {
    const nextBody = replaceSimpleTag(body, "BANKID", "000000000");
    if (nextBody !== body) {
      body = nextBody;
      appliedFixes.push(`Set neutral <BANKID>000000000 (${currency || "non-US"})`);
    }
  }

  const seenFitIds = new Set();
  let fixedTextFields = 0;
  let fixedFitIds = 0;
  let fixedDates = 0;
  let fixedAmounts = 0;
  let fixedTypes = 0;
  let txIndex = 0;

  body = body.replace(/<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi, (_, inner) => {
    txIndex += 1;
    let block = inner;

    const dtMatch = extractTrnTagMatch(block, "DTPOSTED");
    if (dtMatch && !isValidOfxDate(dtMatch.value)) {
      const normalized = normalizeDateToOfx(dtMatch.value, currency);
      if (normalized) {
        block = replaceTrnTagValue(block, "DTPOSTED", normalized);
        fixedDates += 1;
      }
    }

    const amtMatch = extractTrnTagMatch(block, "TRNAMT");
    if (amtMatch && !/^[+-]?\d+(?:\.\d{1,2})?$/.test(amtMatch.value)) {
      const normalized = normalizeAmountToOfx(amtMatch.value);
      if (normalized) {
        block = replaceTrnTagValue(block, "TRNAMT", normalized);
        fixedAmounts += 1;
      }
    }

    const trnTypeMatch = extractTrnTagMatch(block, "TRNTYPE");
    if (!trnTypeMatch || !trnTypeMatch.value) {
      const amtStr = extractTrnTagMatch(block, "TRNAMT")?.value ?? "";
      const inferred = amtStr.startsWith("-") ? "DEBIT" : "CREDIT";
      const lb = block.includes("\r\n") ? "\r\n" : "\n";
      if (trnTypeMatch) {
        block = replaceTrnTagValue(block, "TRNTYPE", inferred);
      } else {
        const prefix = block.startsWith("\r") || block.startsWith("\n") ? "" : lb;
        block = `${lb}<TRNTYPE>${inferred}${prefix}${block}`;
      }
      fixedTypes += 1;
    }

    for (const [tag, maxLen] of [
      ["NAME", 32],
      ["MEMO", 255],
    ]) {
      const found = extractTrnTagMatch(block, tag);
      if (!found) continue;
      const cleaned = escapeQboText(found.value, maxLen);
      const repaired = tag === "NAME" ? cleaned || "Bank Transaction" : cleaned;
      if (repaired !== found.value) {
        block = replaceTrnTagValue(block, tag, repaired);
        fixedTextFields += 1;
      }
    }

    const dtNow = extractTrnTagMatch(block, "DTPOSTED")?.value ?? "";
    const amtNow = extractTrnTagMatch(block, "TRNAMT")?.value ?? "";
    const nameNow = extractTrnTagMatch(block, "NAME")?.value ?? "";
    const fitMatch = extractTrnTagMatch(block, "FITID");
    const sanitizedExisting = fitMatch?.value
      ? toSafeAscii(fitMatch.value).replace(/[&<>]/g, "").slice(0, MAX_FITID_LEN)
      : "";

    if (!sanitizedExisting || seenFitIds.has(sanitizedExisting)) {
      const freshId = makeUniqueFitId(`${dtNow}|${amtNow}|${nameNow}|${txIndex}`, seenFitIds);
      block = fitMatch ? replaceTrnTagValue(block, "FITID", freshId) : insertFitIdInOrder(block, freshId);
      fixedFitIds += 1;
    } else {
      seenFitIds.add(sanitizedExisting);
      if (fitMatch && sanitizedExisting !== fitMatch.value) {
        block = replaceTrnTagValue(block, "FITID", sanitizedExisting);
        fixedFitIds += 1;
      }
    }

    return `<STMTTRN>${block}</STMTTRN>`;
  });

  if (fixedTextFields > 0) appliedFixes.push(`Cleaned & escaped ${fixedTextFields} <NAME>/<MEMO> field(s)`);
  if (fixedFitIds > 0) appliedFixes.push(`Assigned/cleaned ${fixedFitIds} unique <FITID> value(s)`);
  if (fixedDates > 0) appliedFixes.push(`Normalized ${fixedDates} <DTPOSTED> date(s)`);
  if (fixedAmounts > 0) appliedFixes.push(`Normalized ${fixedAmounts} <TRNAMT> amount(s)`);
  if (fixedTypes > 0) appliedFixes.push(`Inferred ${fixedTypes} missing <TRNTYPE> tag(s)`);

  let hadRemainingNonAscii = false;
  const asciiBody = body
    .split(/\r?\n/)
    .map((line) => {
      if (/[^\x09\x20-\x7E]/.test(line)) {
        hadRemainingNonAscii = true;
        const leadingTabs = line.match(/^\t+/)?.[0] ?? "";
        return leadingTabs + toSafeAscii(line);
      }
      return line;
    })
    .join("\r\n");
  if (hadRemainingNonAscii) appliedFixes.push("Transliterated remaining non-ASCII bytes to USASCII");

  const fixedText = standardHeader + asciiBody.replace(/\r?\n$/, "") + "\r\n";
  const after = validateQbo(fixedText);
  return { fixedText, changed: fixedText !== cleanInput, appliedFixes, before, after };
}

function parseCliArgs(argv) {
  const args = { file: null, fix: false, out: null, bid: "2430", overrideBid: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--fix") args.fix = true;
    else if (a === "--override-bid") args.overrideBid = true;
    else if (a === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (a === "--bid" && argv[i + 1]) args.bid = argv[++i];
    else if (!a.startsWith("-") && !args.file) args.file = a;
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.file) {
    console.error(
      "Usage: node bin/validate-qbo.mjs <statement.qbo> [--fix] [--out fixed.qbo] [--bid 2430] [--override-bid]"
    );
    process.exit(1);
  }
  const raw = fs.readFileSync(args.file, "utf8");

  if (args.fix) {
    const repaired = repairQbo(raw, {
      intuBid: args.bid,
      overrideExistingBid: args.overrideBid,
    });
    if (args.out) {
      fs.writeFileSync(args.out, repaired.fixedText, "utf8");
      console.log(
        `QBO Auto-Fix: ${repaired.after.ok ? "PASS" : "REMAINING ERRORS"} -> wrote ${args.out} (${repaired.appliedFixes.length} fix group(s), ${repaired.after.errors.length} error(s), ${repaired.after.warnings.length} warning(s))`
      );
      for (const f of repaired.appliedFixes) console.log(`  [FIXED] ${f}`);
    } else {
      process.stdout.write(repaired.fixedText);
    }
    process.exit(repaired.after.ok ? 0 : 2);
  }

  const result = validateQbo(raw);
  console.log(
    `QBO Validation: ${result.ok ? "PASS" : "FAIL (OL-222 Risk)"} — ${result.txCount} transaction(s), ${result.errors.length} error(s), ${result.warnings.length} warning(s)`
  );
  for (const e of result.errors) console.log(`  [ERROR ${e.code}] ${e.message}`);
  for (const w of result.warnings) console.log(`  [WARN  ${w.code}] ${w.message}`);
  process.exit(result.ok ? 0 : 2);
}

if (isDirectEntrypoint(import.meta.url)) {
  main();
}
