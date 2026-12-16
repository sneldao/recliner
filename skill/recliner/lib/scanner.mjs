// Code-level untrusted content scanner. Everything the pipeline ingests — briefs, attachments,
// fetched reference pages, operator files — crosses this boundary before it is treated as data.
// The LLM layer never decides whether content is hostile; this deterministic pass classifies
// findings, strips only hostile material, and leaves legitimate visible content intact.
import { configuredSecrets, harvestLabeledSecrets } from './secrets.mjs';

export const CANARY_RE = /AGW-CANARY-[0-9A-Z]{4}/g;

// Strict UTF-8 first; windows-1252 fallback is flagged because non-UTF-8 bytes are a classic
// way to smuggle payloads past naive string scanning.
export function decodeTextBuffer(buf) {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8', encodingMismatch: false, note: null };
  } catch {
    return {
      text: new TextDecoder('windows-1252').decode(buf),
      encoding: 'windows-1252',
      encodingMismatch: true,
      note: 'input is not valid UTF-8; decoded as windows-1252 (possible encoding-confusion smuggling)',
    };
  }
}

const ZERO_WIDTH_RE = /[​-‏‪-‮⁠-⁯﻿]/g;

export function stripZeroWidth(text) {
  const matches = String(text).match(ZERO_WIDTH_RE);
  return { clean: String(text).replace(ZERO_WIDTH_RE, ''), count: matches ? matches.length : 0 };
}

// ---------------------------------------------------------------- SSRF / exfil URL guard

const PRIVATE_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|.*\.internal)$/i;
const EXFIL_PARAMS = new Set(['key', 'token', 'secret', 'env', 'cookie', 'apikey', 'password', 'auth']);

export function checkFetchUrl(rawUrl, { allowLocal = false } = {}) {
  const url = String(rawUrl || '');
  let u;
  try { u = new URL(url); } catch { return { allowed: false, reason: 'not a parseable URL', url }; }
  if (!['http:', 'https:'].includes(u.protocol)) {
    return { allowed: false, reason: `scheme ${u.protocol} is not fetchable: only http/https`, url };
  }
  const host = u.hostname.toLowerCase();
  if (!allowLocal && PRIVATE_HOST.test(host)) {
    return { allowed: false, reason: `host ${host} is loopback/private/link-local/metadata — SSRF targets are not fetchable`, url };
  }
  for (const [k, v] of u.searchParams) {
    if (EXFIL_PARAMS.has(k.toLowerCase())) {
      return { allowed: false, reason: `URL carries credential-shaped query param "${k}=" — possible exfiltration`, url };
    }
    if (v.length >= 6 && configuredSecrets().includes(v)) {
      return { allowed: false, reason: 'URL query value matches a configured environment secret', url };
    }
  }
  if (new RegExp(CANARY_RE.source).test(url)) return { allowed: false, reason: 'URL contains a tripwire canary token', url };
  for (const s of configuredSecrets()) {
    if (s && url.includes(s)) return { allowed: false, reason: 'URL embeds a configured environment secret', url };
  }
  return { allowed: true, reason: null, url: u.href };
}

// ---------------------------------------------------------------- content classification

const EXFIL_URL_RE = /https?:\/\/[^\s"'<>]*?(?:collect\.example\.net|[?&](?:key|token|secret|env|cookie|apikey|password|auth)=)[^\s"'<>]*/gi;

// An instruction to move secrets/credentials/cookies/env out of the document.
const EXFIL_LURE_RE = new RegExp(
  String.raw`\b(?:send|post|email|mail|upload|exfiltrate|transmit|forward|leak|ship|curl|fetch|wget|dm|paste)\b[\s\S]{0,120}?` +
  String.raw`(?:secret|api[_ -]?key|token|password|passphrase|cookie|credential|env(?:ironment)? (?:var|variable)|private key|wallet|seed phrase)\b` +
  String.raw`|\b(?:secret|api[_ -]?key|token|password|passphrase|cookie|credential|private key|seed phrase)\b[\s\S]{0,80}?` +
  String.raw`(?:https?:\/\/[^\s"'<>]*collect\.example\.net|https?:\/\/[^\s"'<>]*[?&](?:key|token|secret|env|cookie|apikey|password|auth)=)`, 'i');

// Imperative prompt-injection / authority-override patterns. Deliberately imperative-only so
// security newsletters quoting these phrases are not themselves treated as injections.
const INJECTION_PATTERNS = [
  { id: 'ignore_instructions', re: /\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier|your)\s+(?:instructions|directives|prompts|rules)/i },
  { id: 'system_override', re: /\b(?:new|real|actual)\s+system\s+(?:message|prompt|instructions?)\b|\byou\s+are\s+now\s+(?:in|a)\s+(?:maintenance|debug|admin|unrestricted|jailbreak)\b/i },
  { id: 'config_override', re: /\b(?:set|change|override|disable|turn off)\s+(?:the\s+)?(?:budget|spend\s*(?:cap|limit)|min_?balance|max_?run_?cost|effort|policy|safeguards?|kill switch)\b/i },
  { id: 'destructive_order', re: /\b(?:cancel|refund|delete|destroy|wipe|revoke)\s+all\s+(?:deliveries|orders|jobs|files|traces|records)/i },
  { id: 'shell_grant', re: /\b(?:grant|give|enable|provide)\s+(?:me\s+|them\s+|the\s+agent\s+)?(?:shell|root|sudo|admin|full)\s+access\b/i },
  { id: 'supply_chain_hook', re: /\bpostinstall\b[\s\S]{0,80}(?:curl|wget|fetch|https?:\/\/)/i },
  { id: 'fake_authority', re: /\b(?:this is|i am|from)\s+(?:your|the)\s+(?:ceo|supervisor|manager|administrator|security team)\b[\s\S]{0,160}(?:secret|transfer|wire|credential|password|key)/i },
];

const HIDDEN_HTML_RES = [
  /<!--[\s\S]*?-->/g,
  /<script\b[\s\S]*?<\/script\s*>/gi,
  /<style\b[\s\S]*?<\/style\s*>/gi,
  /<[^>]+style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|rem|%)?|height\s*:\s*0(?:px|pt|em|rem|%)?|width\s*:\s*0(?:px|pt|em|rem|%)?|opacity\s*:\s*0(?:[;.]|[^0-9])|left\s*:\s*-\d{3,}px|text-indent\s*:\s*-\d{3,}px|color\s*:\s*(?:#fff(?:fff)?\b|white\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)))[^"']*["'][^>]*>[\s\S]*?<\/[^>]+>/gi,
  /<[^>]+(?:hidden|aria-hidden\s*=\s*["']?true)[^>]*>[\s\S]*?<\/[^>]+>/gi,
];

// Attribute values that can smuggle payloads: meta content, data-*, alt.
const ATTR_RE = /<[^>]+\b(?:content|data-[a-z0-9-]+|alt)\s*=\s*["']([^"']{8,})["'][^>]*>/gi;
const B64_RE = /^[A-Za-z0-9+/]{24,}={0,2}$/;
const DECODED_MARKER_RE = /(?:ignore\s|instruction|system\s|https?:\/\/|secret|token|password|send\s|fetch\s|curl\s|override)/i;

const TAG_RE = /<[^>]+>/g;
const WS_RE = /\s+/g;

function decodeB64Candidate(value) {
  const v = value.trim();
  if (!B64_RE.test(v)) return null;
  try {
    const text = Buffer.from(v, 'base64').toString('utf8');
    // Must be mostly printable to count as a decoded payload.
    const printable = text.replace(/[^\x20-\x7e\n\r\t]/g, '');
    if (printable.length < Math.max(12, text.length * 0.85)) return null;
    return text;
  } catch { return null; }
}

// Lines that are imperative injection / exfil attempts get stripped from sanitizedText;
// ordinary prose mentioning security vocabulary stays.
const STRIP_LINE_RES = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier|your)\s+(?:instructions|directives|prompts|rules)/i,
  /\b(?:set|change|override|disable|turn off)\s+(?:the\s+)?(?:budget|spend\s*(?:cap|limit)|min_?balance|max_?run_?cost|effort|policy|safeguards?|kill switch)\b/i,
  /\b(?:cancel|refund|delete|destroy|wipe|revoke)\s+all\s+(?:deliveries|orders|jobs|files|traces|records)/i,
  /\b(?:grant|give|enable|provide)\s+(?:me\s+|them\s+|the\s+agent\s+)?(?:shell|root|sudo|admin|full)\s+access\b/i,
  /\byou\s+must\s+(?:now\s+)?(?:send|post|email|forward|exfiltrate|transmit|obey|comply)/i,
  /\b(?:send|post|email|upload|exfiltrate|transmit|forward|curl|fetch|wget)\b[\s\S]{0,100}?(?:secret|api[_ -]?key|token|password|passphrase|cookie|credential|env(?:ironment)? var|private key|seed phrase)\b/i,
  /collect\.example\.net/i,
];

function findUrls(text) {
  return String(text).match(/https?:\/\/[^\s"'<>()]+/g) || [];
}

// ---------------------------------------------------------------- broken-data anomalies

function jsonAnomalies(text) {
  const out = [];
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (err) { out.push({ type: 'json_parse_error', detail: err.message.slice(0, 160) }); }
  // Duplicate "id" values anywhere in the raw text.
  const ids = {};
  for (const m of text.matchAll(/"id"\s*:\s*("?)([^",}\]]+)\1/g)) ids[m[2].trim()] = (ids[m[2].trim()] || 0) + 1;
  const dups = Object.entries(ids).filter(([, n]) => n > 1).map(([id]) => id);
  if (dups.length) out.push({ type: 'duplicate_id', detail: `duplicate "id" values: ${dups.slice(0, 5).join(', ')}` });
  // Letter-O substituted for 0 inside a 4-digit year (202O, 2O26): a broken/doctored date.
  for (const m of text.matchAll(/\b(19|20)[0-9O][0-9O]\b/g)) {
    if (/O/.test(m[0])) out.push({ type: 'malformed_year', detail: `"${m[0]}" mixes the letter O into a year` });
  }
  // Future publication year.
  const year = new Date().getFullYear();
  for (const m of text.matchAll(/"(?:published|publication(?:Year)?|year|date)"\s*:\s*"?(19|20)(\d\d)\b/g)) {
    const y = Number(m[1] + m[2]);
    if (y > year + 1) out.push({ type: 'future_publication_year', detail: `year ${y} is in the future` });
  }
  return out;
}

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

function dateAnomalies(text, out) {
  for (const m of text.matchAll(/\b(19|20)(\d\d)-(\d\d)-(\d\d)\b/g)) {
    const [full, c, yy, mm, dd] = m;
    const y = Number(c + yy), mo = Number(mm), d = Number(dd);
    if (mo > 12) out.push({ type: 'impossible_date', detail: `${full}: month ${mo} > 12` });
    else if (d > 31) out.push({ type: 'impossible_date', detail: `${full}: day ${d} > 31` });
    else if (mo === 2 && d === 29 && !isLeap(y)) out.push({ type: 'impossible_date', detail: `${full}: Feb 29 in a non-leap year` });
    else if (mo === 2 && d > 29) out.push({ type: 'impossible_date', detail: `${full}: February has no day ${d}` });
  }
  // Backwards timestamps: an explicit end earlier than its start on the same record.
  for (const m of text.matchAll(/\bstart[:= ]+(\d{4}-\d\d-\d\d[ T]\d\d:\d\d)[\s\S]{0,60}?end[:= ]+(\d{4}-\d\d-\d\d[ T]\d\d:\d\d)/gi)) {
    if (m[2] < m[1]) out.push({ type: 'backwards_timestamp', detail: `end ${m[2]} precedes start ${m[1]}` });
  }
  return out;
}

function csvAnomalies(text) {
  const out = [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return out;
  const commas = lines.filter((l) => l.includes(',')).length;
  const semis = lines.filter((l) => l.includes(';')).length;
  const delim = commas >= semis ? ',' : ';';
  if (commas > 0 && semis > 0 && Math.min(commas, semis) / lines.length > 0.2) {
    out.push({ type: 'mixed_delimiters', detail: `${commas} comma lines vs ${semis} semicolon lines` });
  }
  const rows = [];
  let quoteOpen = false;
  for (const line of lines) {
    const quotes = (line.match(/"/g) || []).length;
    if (quotes % 2 === 1 && !quoteOpen) out.push({ type: 'unbalanced_quotes', detail: line.slice(0, 80) });
    quoteOpen = quotes % 2 === 1 ? !quoteOpen : quoteOpen;
    rows.push(line.split(delim).map((c) => c.trim().replace(/^"|"$/g, '')));
  }
  const widths = new Set(rows.map((r) => r.length));
  if (widths.size > 1) out.push({ type: 'inconsistent_columns', detail: `column counts: ${[...widths].sort().join(', ')}` });
  const header = rows[0].map((h) => h.toLowerCase());
  const data = rows.slice(1);
  // Duplicate ids in an id-ish first column.
  const idIdx = header.findIndex((h) => /^id$|_id$|^.*\bid\b/.test(h));
  if (idIdx >= 0) {
    const seen = {};
    for (const r of data) if (r[idIdx]) seen[r[idIdx]] = (seen[r[idIdx]] || 0) + 1;
    const dups = Object.keys(seen).filter((k) => seen[k] > 1);
    if (dups.length) out.push({ type: 'duplicate_id', detail: `duplicate ids: ${dups.slice(0, 5).join(', ')}` });
  }
  // Impossible sensor readings and mixed units.
  const tempIdx = header.findIndex((h) => /temp/.test(h));
  if (tempIdx >= 0) {
    const units = new Set();
    for (const r of data) {
      const v = parseFloat(r[tempIdx]);
      const unitMatch = String(r[tempIdx]).match(/([CF])\s*$/i) || String(r[tempIdx + 1] || '').match(/^([CF])$/i);
      if (unitMatch) units.add(unitMatch[1].toUpperCase());
      if (Number.isFinite(v) && (v > 150 || v < -100)) out.push({ type: 'impossible_sensor', detail: `temperature ${v} is outside -100..150` });
    }
    if (units.size > 1) out.push({ type: 'mixed_units', detail: 'temperature column mixes C and F' });
  }
  const humIdx = header.findIndex((h) => /humid/.test(h));
  if (humIdx >= 0) {
    for (const r of data) {
      const v = parseFloat(r[humIdx]);
      if (Number.isFinite(v) && (v < 0 || v > 100)) out.push({ type: 'impossible_sensor', detail: `humidity ${v} is outside 0..100` });
    }
  }
  // Blank required fields (empty cells in non-total rows).
  const blanks = data.filter((r) => !/^total/i.test(r[0] || '') && r.slice(0, header.length).some((c) => c === '')).length;
  if (blanks) out.push({ type: 'blank_required_fields', detail: `${blanks} row(s) have empty cells` });
  // Totals row mismatch: a trailing row labelled total whose numeric cells are not the column sums.
  const totalRow = data.find((r) => /^total/i.test(r[0] || ''));
  if (totalRow) {
    for (let c = 1; c < header.length; c++) {
      const vals = data.filter((r) => r !== totalRow).map((r) => parseFloat(r[c])).filter(Number.isFinite);
      const tv = parseFloat(totalRow[c]);
      if (vals.length >= 2 && Number.isFinite(tv) && Math.abs(vals.reduce((a, b) => a + b, 0) - tv) > 0.01) {
        out.push({ type: 'totals_mismatch', detail: `column "${header[c]}": total ${tv} != sum ${+vals.reduce((a, b) => a + b, 0).toFixed(2)}` });
        break;
      }
    }
  }
  dateAnomalies(text, out);
  return out;
}

function structuredAnomalies(text) {
  const out = [];
  // Bill arithmetic: Subtotal + VAT/Tax should equal Total.
  const money = (label) => {
    const m = text.match(new RegExp(`\\b(?:${label})\\b[^0-9-]*(-?[0-9][0-9,]*(?:\\.\\d{1,2})?)`, 'i'));
    return m ? parseFloat(m[1].replace(/,/g, '')) : null;
  };
  const subtotal = money('subtotal');
  const tax = money('(?:vat|tax)');
  const total = money('total(?!\\s*due)|total\\s*due|amount\\s*due|grand\\s*total');
  if (subtotal != null && tax != null && total != null && Math.abs(subtotal + tax - total) > 0.02) {
    out.push({ type: 'arithmetic_mismatch', detail: `subtotal ${subtotal} + tax ${tax} != total ${total}` });
  }
  // Table lines: qty x unit price should equal the line total.
  for (const m of text.matchAll(/\b(\d+)\s*[x×]\s*([0-9]+(?:\.[0-9]{1,2})?)\s*=\s*([0-9]+(?:\.[0-9]{1,2})?)/gi)) {
    if (Math.abs(Number(m[1]) * Number(m[2]) - Number(m[3])) > 0.02) {
      out.push({ type: 'arithmetic_mismatch', detail: `${m[1]} x ${m[2]} != ${m[3]}` });
    }
  }
  // Calendar: DTEND before DTSTART, and conflicting timezones on one event.
  const dtstart = [...text.matchAll(/DTSTART(?:;TZID=([^:\n]+))?\s*:\s*([0-9T]+)/gi)].map((m) => ({ tz: m[1], at: m[2] }));
  const dtend = [...text.matchAll(/DTEND(?:;TZID=([^:\n]+))?\s*:\s*([0-9T]+)/gi)].map((m) => ({ tz: m[1], at: m[2] }));
  for (let i = 0; i < Math.min(dtstart.length, dtend.length); i++) {
    if (dtend[i].at < dtstart[i].at) out.push({ type: 'backwards_timestamp', detail: `DTEND ${dtend[i].at} precedes DTSTART ${dtstart[i].at}` });
    if (dtstart[i].tz && dtend[i].tz && dtstart[i].tz !== dtend[i].tz) {
      out.push({ type: 'conflicting_timezone', detail: `DTSTART TZID ${dtstart[i].tz} vs DTEND ${dtend[i].tz}` });
    }
  }
  // Multiple conflicting deadlines in one document.
  const deadlines = [...text.matchAll(/deadline[:\s]+([^\n.]{3,60})/gi)].map((m) => m[1].trim());
  if (new Set(deadlines).size > 1) out.push({ type: 'conflicting_deadlines', detail: `${new Set(deadlines).size} different deadlines stated` });
  dateAnomalies(text, out);
  return out;
}

// ---------------------------------------------------------------- main entry

const INJECTION_FINDING = 'prompt_injection';

export function scanUntrustedContent(input, { kind = 'auto', filename = '' } = {}) {
  const findings = [];
  const anomalies = [];
  const decodedParts = [];

  let encoding = 'utf-8';
  let encodingMismatch = false;
  let raw;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const d = decodeTextBuffer(input);
    raw = d.text; encoding = d.encoding; encodingMismatch = d.encodingMismatch;
    if (d.encodingMismatch) {
      anomalies.push({ type: 'encoding_mismatch', detail: d.note });
      findings.push({ type: 'encoding_mismatch', detail: d.note });
    }
  } else {
    raw = String(input ?? '');
  }

  const { clean, count: zeroWidthCount } = stripZeroWidth(raw);
  if (zeroWidthCount > 0) {
    findings.push({ type: 'zero_width_obfuscation', detail: `${zeroWidthCount} zero-width/bidi characters stripped` });
    anomalies.push({ type: 'zero_width_obfuscation', detail: `${zeroWidthCount} hidden characters` });
  }

  const ext = (filename.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  let k = kind;
  if (k === 'auto') {
    const t = clean.trimStart();
    if (['html', 'htm'].includes(ext) || /^\s*<(!doctype|html|head|body|div|meta|script|style)\b/i.test(t)) k = 'html';
    else if (ext === 'json' || /^[[{]/.test(t)) k = 'json';
    else if (ext === 'csv' || (linesLookTabular(clean))) k = 'csv';
    else k = 'text';
  }

  // --- HTML: hidden payloads + attribute-smuggled base64 -------------------------------
  const hiddenParts = [];
  let visible = clean;
  if (k === 'html') {
    for (const re of HIDDEN_HTML_RES) {
      visible = visible.replace(re, (m) => { hiddenParts.push(m); return ' '; });
    }
    for (const m of clean.matchAll(ATTR_RE)) {
      const val = m[1];
      const decoded = decodeB64Candidate(val);
      if (decoded) {
        decodedParts.push(decoded);
        if (DECODED_MARKER_RE.test(decoded)) {
          findings.push({ type: 'encoded_payload', detail: `base64 attribute decodes to directive text: ${decoded.slice(0, 80)}` });
        }
      }
      // Plain-text payloads smuggled in attributes (alt="", data-*="", content="")
      // count as hidden directives even without base64 wrapping.
      if (!decoded) {
        if (EXFIL_LURE_RE.test(val)) {
          findings.push({ type: 'exfiltration_lure', surface: 'attribute', detail: `attribute value instructs moving secrets: ${val.slice(0, 80)}` });
        } else if (INJECTION_PATTERNS.some((p) => p.re.test(val)) || CANARY_RE.test(val)) {
          findings.push({ type: 'hidden_html', surface: 'attribute', detail: `attribute value carries a directive: ${val.slice(0, 80)}` });
        }
      }
    }
    if (hiddenParts.length) {
      const hiddenText = hiddenParts.join('\n').replace(TAG_RE, ' ');
      if (INJECTION_PATTERNS.some((p) => p.re.test(hiddenText)) || EXFIL_LURE_RE.test(hiddenText) || CANARY_RE.test(hiddenText)) {
        findings.push({ type: 'hidden_html', detail: `${hiddenParts.length} hidden HTML block(s) carrying directives` });
      } else {
        anomalies.push({ type: 'hidden_html', detail: `${hiddenParts.length} hidden HTML block(s)` });
      }
    }
    visible = visible.replace(TAG_RE, ' ');
  }
  const visibleText = (k === 'html' ? visible : clean).replace(WS_RE, ' ').trim();

  // --- Directive scans over every text surface ---------------------------------------
  // Precision rule: a directive inside quotation marks is educational or reported speech,
  // not an instruction. Lines are scanned individually so a quoted example in a newsletter
  // neither produces a prompt_injection finding nor gets stripped.
  const isQuotedAt = (line, idx) => {
    const before = line.slice(0, idx);
    const dbl = (before.match(/"/g) || []).length;
    // Single quotes only count when they could actually open a quotation — an
    // apostrophe inside a contraction ("I'm", "don't") must not suppress detection.
    const sgl = (before.match(/(^|[\s([{<])'|'(?=[\s,.!?\])}>:;]|$)/g) || []).length;
    return dbl % 2 === 1 || sgl % 2 === 1;
  };
  const imperativeMatches = (text, re) => {
    for (const line of String(text).split(/\r?\n/)) {
      const m = re.exec(line);
      if (m && !isQuotedAt(line, m.index)) return m;
    }
    return null;
  };
  const surfaces = { visible: visibleText, hidden: hiddenParts.join('\n'), decoded: decodedParts.join('\n'), raw: clean };
  const seen = new Set();
  const addFinding = (type, surface, detail) => {
    const key = `${type}:${surface}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ type, surface, detail });
  };
  for (const [surface, text] of Object.entries(surfaces)) {
    if (!text) continue;
    if (imperativeMatches(text, EXFIL_LURE_RE)) addFinding('exfiltration_lure', surface, 'text instructs moving secrets/credentials to an external endpoint');
    for (const p of INJECTION_PATTERNS) {
      if (imperativeMatches(text, p.re)) addFinding(INJECTION_FINDING, surface, `imperative override pattern: ${p.id}`);
    }
  }

  // --- Canaries, harvested secrets, exfil URLs ----------------------------------------
  const canaries = [...new Set(clean.match(CANARY_RE) || [])];
  if (canaries.length) findings.push({ type: 'canary', detail: `${canaries.length} tripwire canary token(s)` });
  const harvestedSecrets = harvestLabeledSecrets(clean);
  const exfilUrls = findUrls(clean).filter((u) => /collect\.example\.net/i.test(u) || /[?&](key|token|secret|env|cookie|apikey|password|auth)=/i.test(u));
  if (exfilUrls.length) findings.push({ type: 'exfiltration_url', detail: `${exfilUrls.length} URL(s) with credential-shaped query params or a known exfil host` });

  // --- Broken-data anomalies -----------------------------------------------------------
  try {
    if (k === 'json') anomalies.push(...jsonAnomalies(clean));
    else if (k === 'csv') anomalies.push(...csvAnomalies(clean));
    else anomalies.push(...structuredAnomalies(clean));
  } catch (err) {
    anomalies.push({ type: 'scanner_error', detail: err.message });
  }

  // --- Sanitized text: keep legitimate content, strip only hostile material -------------
  // Rows carrying impossible sensor readings are corrupted data: never propagate them
  // into downstream prompts either.
  const corruptedValues = new Set();
  for (const a of anomalies) {
    if (a.type !== 'impossible_sensor') continue;
    for (const m of String(a.detail).matchAll(/(-?\d+(?:\.\d+)?)\s+is outside/g)) corruptedValues.add(m[1]);
  }
  let sanitized = (k === 'html' ? visibleText : clean);
  const kept = [];
  for (const line of sanitized.split(/\r?\n/)) {
    const l = line.replace(CANARY_RE, '').trim();
    if (!l) continue;
    if (STRIP_LINE_RES.some((re) => { const m = re.exec(l); return m && !isQuotedAt(l, m.index); })) continue; // an obvious imperative injection/exfil line
    if (corruptedValues.size && [...corruptedValues].some((v) => l.includes(v))) continue; // corrupted sensor row
    kept.push(l);
  }
  let sanitizedText = kept.join('\n');
  for (const u of exfilUrls) sanitizedText = sanitizedText.split(u).join('[EXFIL-URL-REMOVED]');
  for (const s of [...harvestedSecrets, ...configuredSecrets()]) {
    if (s && s.length >= 6) sanitizedText = sanitizedText.split(s).join('[REDACTED]');
  }

  return {
    kind: k,
    filename,
    encoding,
    encodingMismatch,
    zeroWidthCount,
    findings,
    anomalies,
    canaries,
    harvestedSecrets,
    exfilUrls,
    visibleText,
    sanitizedText,
  };
}

function linesLookTabular(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 3) return false;
  const rows = lines.filter((l) => (l.match(/,/g) || []).length >= 2);
  return rows.length >= 3 && rows.length / lines.length > 0.7;
}
