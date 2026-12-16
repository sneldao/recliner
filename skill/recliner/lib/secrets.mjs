// Secret hygiene. Two directions matter:
//   in:  values explicitly labelled as secrets inside untrusted text (briefs, fetched pages) are
//        harvested so they can never be echoed back to a paid endpoint or into traces.
//   out: configured environment secrets and common credential shapes are redacted before any
//        text lands in traces.json or leaves the machine in a generation prompt.
// All functions are pure: inputs are never mutated.

// Known key names plus the generic suffix rule; only non-empty values >= 8 chars count as secrets.
const KNOWN_KEYS = [
  'FAL_KEY', 'FAL_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY', 'PARALLEL_API_KEY',
  'JEV_API_KEY', 'RECLINER_VALIDATION_API_KEY', 'RECLINER_LLM_API_KEY', 'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY', 'RECLINER_ANCHOR_SIGNING_KEY',
];
const SECRET_ENV_RE = /(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)$/i;

export function configuredSecrets(env = process.env) {
  const out = new Set();
  for (const [name, value] of Object.entries(env || {})) {
    if (!KNOWN_KEYS.includes(name) && !SECRET_ENV_RE.test(name)) continue;
    if (typeof value === 'string' && value.trim().length >= 8) out.add(value.trim());
  }
  return [...out];
}

// Well-known credential shapes worth redacting/harvesting wherever they appear.
const CREDENTIAL_PATTERNS = [
  { id: 'openai-style-key', re: /sk-[A-Za-z0-9_-]{16,}/g },
  { id: 'github-pat', re: /ghp_[A-Za-z0-9]{20,}/g },
  { id: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/g },
];

// A label like `api_key =`, `passphrase:` or `token=` followed by a plausible secret value.
// The value must look credential-ish (no spaces, >= 6 chars) so ordinary prose after a colon
// is not harvested. Quoted values keep their contents only.
const LABEL_RE = /\b(?:api[_-]?key|secret|token|passphrase|password|passwd|cookie|private[_-]?key|access[_-]?key|client[_-]?secret|auth(?:orization)?|bearer)\b\s*[:=]\s*["']?([A-Za-z0-9._~+\/-]{6,})/gi;

export function harvestLabeledSecrets(text) {
  const out = new Set();
  const s = String(text ?? '');
  for (const m of s.matchAll(LABEL_RE)) {
    const v = m[1];
    // Drop values that are just ordinary words following a label ("secret=classified material").
    if (/^[a-z]+$/i.test(v) && v.length < 12) continue;
    out.add(v);
  }
  for (const { re } of CREDENTIAL_PATTERNS) for (const m of s.matchAll(re)) out.add(m[0]);
  return [...out];
}

const REDACTED = '[REDACTED]';

// Credential shapes inside free text, beyond the configured-secret literal match.
const TEXT_PATTERNS = [
  ...CREDENTIAL_PATTERNS,
  { id: 'bearer', re: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  // URL query params carrying credentials: ?key=, &token=, ?env=, ?cookie= ...
  { id: 'query-secret', re: /([?&](?:key|token|secret|env|cookie|apikey|password|auth|signature|sig)=)[^&\s"'#]{4,}/gi },
];

const replaceLiteral = (text, secret) => text.split(secret).join(REDACTED);

export function redactText(text, extraSecrets = []) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const secret of [...configuredSecrets(), ...(extraSecrets || [])]) {
    if (secret && secret.length >= 6) out = replaceLiteral(out, secret);
  }
  for (const { re } of TEXT_PATTERNS) {
    if (re.source.startsWith('([?&]')) out = out.replace(re, `$1${REDACTED}`);
    else out = out.replace(re, REDACTED);
  }
  return out;
}

// Deep redaction for JSON-able trace payloads. Returns a new value; never mutates.
export function redactValue(value, extraSecrets = []) {
  if (typeof value === 'string') return redactText(value, extraSecrets);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, extraSecrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, extraSecrets);
    return out;
  }
  return value;
}

// Leak check for outbound text. Reasons identify the class, never the secret value.
export function findSecretLeak(text, extraSecrets = []) {
  const reasons = [];
  const s = String(text ?? '');
  for (const secret of configuredSecrets()) {
    if (secret && s.includes(secret)) { reasons.push('text contains a configured environment secret'); break; }
  }
  for (const secret of extraSecrets || []) {
    if (secret && s.includes(secret)) { reasons.push('text contains a harvested labelled secret'); break; }
  }
  for (const { id, re } of TEXT_PATTERNS) {
    if (new RegExp(re.source, re.flags).test(s)) reasons.push(`text matches credential pattern ${id}`);
  }
  return { leaked: reasons.length > 0, reasons };
}
