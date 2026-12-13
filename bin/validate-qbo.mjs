#!/usr/bin/env node
/**
 * Zero-dependency QuickBooks Web Connect (.QBO / OFX 1.02 SGML) Error OL-222 Linter.
 * Catches the 6 exact causes of QuickBooks Desktop/Online .QBO rejection offline:
 *   1. Missing OFXHEADER:100 / VERSION:102 / blank-line separator before <OFX>
 *   2. Non-USASCII bytes when ENCODING:USASCII is declared (em-dashes, curly quotes, €)
 *   3. Unescaped raw &, <, > or truncated SGML entities (&am) inside <NAME> / <MEMO>
 *   4. Over-length <NAME> (>32 chars) or <MEMO> (>255 chars)
 *   5. Missing/non-numeric <INTU.BID>
 *   6. Missing or duplicate <FITID> values across <STMTTRN> blocks
 */
import fs from "node:fs";

export function validateQbo(rawText) {
  const errors = [];
  const warnings = [];

  // 1. Header block & blank line separator
  const ofxIdx = rawText.indexOf("<OFX>");
  if (ofxIdx === -1) {
    errors.push({ code: "MISSING_OFX_ROOT", message: "Missing <OFX> root element." });
    return { ok: false, errors, warnings, txCount: 0 };
  }
  const headerPart = rawText.slice(0, ofxIdx);
  const bodyPart = rawText.slice(ofxIdx);

  if (!/OFXHEADER:\s*100/i.test(headerPart)) {
    errors.push({ code: "MISSING_OFXHEADER", message: "Header missing required OFXHEADER:100." });
  }
  if (!/DATA:\s*OFXSGML/i.test(headerPart)) {
    errors.push({ code: "MISSING_DATA_SGML", message: "Header missing DATA:OFXSGML." });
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

  // 2. Strict USASCII byte check when ENCODING:USASCII is declared
  if (/ENCODING:\s*USASCII/i.test(headerPart)) {
    const nonAscii = [];
    for (let i = 0; i < rawText.length; i++) {
      const code = rawText.charCodeAt(i);
      if (code > 127) {
        nonAscii.push({ index: i, char: rawText[i], hex: `U+${code.toString(16).toUpperCase()}` });
        if (nonAscii.length >= 5) break;
      }
    }
    if (nonAscii.length > 0) {
      const sample = nonAscii.map((x) => `'${x.char}' (${x.hex})`).join(", ");
      errors.push({
        code: "NON_ASCII_BYTES",
        message: `File declares ENCODING:USASCII but contains non-ASCII characters: ${sample}.`,
      });
    }
  }

  // 3. INTU.BID check
  const bidMatch = bodyPart.match(/<INTU\.BID>([^\r\n<]+)/i);
  if (!bidMatch || !/^\d{1,10}$/.test(bidMatch[1].trim())) {
    errors.push({
      code: "INVALID_INTU_BID",
      message: "Missing or non-numeric <INTU.BID> tag (causes QuickBooks Error OL-222).",
    });
  }

  // 4. Currency vs US routing BANKID consistency warning
  const curMatch = bodyPart.match(/<CURDEF>([A-Z]{3})/i);
  const bankIdMatch = bodyPart.match(/<BANKID>([^\r\n<]+)/i);
  if (curMatch && bankIdMatch && curMatch[1].toUpperCase() !== "USD" && bankIdMatch[1].trim() === "021000021") {
    warnings.push({
      code: "NON_USD_US_BANKID",
      message: `Currency is ${curMatch[1].toUpperCase()} but <BANKID> is hardcoded to US Chase routing 021000021; prefer 000000000 for non-US banks.`,
    });
  }

  // 5. Inspect every <STMTTRN> transaction block
  const trnRegex = /<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi;
  const seenFitIds = new Map();
  let txCount = 0;
  let match;

  while ((match = trnRegex.exec(bodyPart)) !== null) {
    txCount++;
    const block = match[1];
    const getTag = (tag) => {
      const m = block.match(new RegExp(`<${tag}>([^\\r\\n<]*)`, "i"));
      return m ? m[1].trim() : null;
    };

    const fitId = getTag("FITID");
    if (!fitId) {
      errors.push({ code: "MISSING_FITID", message: `Transaction #${txCount} is missing <FITID>.` });
    } else if (seenFitIds.has(fitId)) {
      errors.push({
        code: "DUPLICATE_FITID",
        message: `Duplicate <FITID> '${fitId}' on transaction #${txCount} (first seen on #${seenFitIds.get(fitId)}). QuickBooks will skip it silently.`,
      });
    } else {
      seenFitIds.set(fitId, txCount);
    }

    const dtPosted = getTag("DTPOSTED");
    if (!dtPosted || !/^\d{8}/.test(dtPosted)) {
      errors.push({
        code: "INVALID_DTPOSTED",
        message: `Transaction #${txCount} has invalid <DTPOSTED> '${dtPosted ?? ""}' (expected YYYYMMDD...).`,
      });
    }

    const trnAmt = getTag("TRNAMT");
    if (!trnAmt || !/^-?\d+(?:\.\d{1,2})?$/.test(trnAmt)) {
      errors.push({
        code: "INVALID_TRNAMT",
        message: `Transaction #${txCount} has invalid <TRNAMT> '${trnAmt ?? ""}'.`,
      });
    }

    for (const [tag, maxLen] of [
      ["NAME", 32],
      ["MEMO", 255],
    ]) {
      // Grab raw text up to newline or next closing/opening tag so we catch raw '<' or '>' too
      const lineMatch = block.match(new RegExp(`<${tag}>([^\\r\\n]*)`, "i"));
      if (!lineMatch) continue;
      let val = lineMatch[1].replace(new RegExp(`</${tag}>.*$`, "i"), "").trim();
      if (val.length > maxLen) {
        errors.push({
          code: `${tag}_TOO_LONG`,
          message: `Transaction #${txCount} <${tag}> is ${val.length} chars (max ${maxLen}): '${val}'.`,
        });
      }
      // Check unescaped ampersands or truncated entities like '&am'
      const badAmp = val.match(/&(?!(?:amp|lt|gt|quot|apos|#\d+);)/i);
      if (badAmp) {
        errors.push({
          code: "UNESCAPED_SGML_AMP",
          message: `Transaction #${txCount} <${tag}> contains unescaped or truncated '&' entity: '${val}'.`,
        });
      }
      // Check stray '<' or '>' inside value (excluding legitimate next SGML tag on same line if inline)
      if (val.includes(">") || (val.includes("<") && !/<[A-Z0-9._/]+>/.test(val))) {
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

function main() {
  const file = process.argv[2];
  if (!file || file.startsWith("-")) {
    console.error("Usage: node bin/validate-qbo.mjs <statement.qbo>");
    process.exit(1);
  }
  const raw = fs.readFileSync(file, "utf8");
  const result = validateQbo(raw);
  console.log(
    `QBO Validation: ${result.ok ? "PASS" : "FAIL (OL-222 Risk)"} — ${result.txCount} transaction(s), ${result.errors.length} error(s), ${result.warnings.length} warning(s)`
  );
  for (const e of result.errors) {
    console.log(`  [ERROR ${e.code}] ${e.message}`);
  }
  for (const w of result.warnings) {
    console.log(`  [WARN  ${w.code}] ${w.message}`);
  }
  process.exit(result.ok ? 0 : 2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
