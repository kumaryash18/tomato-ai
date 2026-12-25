"use strict";

/**
 * PII detection and redaction, including Hindi-text PII patterns.
 * Redaction runs before prompts reach external providers, the cache, or shadow comparisons.
 */

const { providers } = require("./config");
const { now } = require("./utils");

// Ordered rules: format-based PII (ASCII and Devanagari digits) plus Hindi-labeled fields.
// Labeled rules capture the label in group 1 and the PII value in group 2.
const PII_RULES = [
  { type: "pan", regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, token: "[REDACTED_PAN]" },
  { type: "aadhaar", regex: /(?<![0-9०-९])[2-9२-९][0-9०-९]{3}[\s-]?[0-9०-९]{4}[\s-]?[0-9०-९]{4}(?![0-9०-९])/gu, token: "[REDACTED_AADHAAR]" },
  { type: "email", regex: /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, token: "[REDACTED_EMAIL]" },
  { type: "phone", regex: /(?<![0-9०-९])(?:\+?(?:91|९१)[\s.-]?)?[6-9६-९][0-9०-९]{4}[\s.-]?[0-9०-९]{5}(?![0-9०-९])/gu, token: "[REDACTED_PHONE]" },
  { type: "name_hi", regex: /((?:नाम|ग्राहक का नाम|उपभोक्ता का नाम|कस्टमर का नाम)\s*[:\-]\s*)([^\n,।|]{2,60})/gu, token: "[REDACTED_NAME]", group: 2, prefix: 1 },
  { type: "address_hi", regex: /((?:पता|एड्रेस|ठिकाना|पता विवरण)\s*[:\-]\s*)((?:(?!\s*(?:फ़ोन|फोन|मोबाइल|आधार|पैन|ईमेल|ई-मेल|नाम)\s*[:\-])[^\n।|]){5,160})/gu, token: "[REDACTED_ADDRESS]", group: 2, prefix: 1 },
  { type: "phone_hi", regex: /((?:फ़ोन|फोन|मोबाइल|दूरभाष)\s*(?:नंबर|नम्बर)?\s*[:\-]\s*)((?:\+?[0-9०-९]{1,3}[\s.-]?)?[0-9०-९]{2,5}[\s.-]?[0-9०-९]{5,8})(?![0-9०-९])/gu, token: "[REDACTED_PHONE]", group: 2, prefix: 1 },
  { type: "aadhaar_hi", regex: /(आधार\s*(?:कार्ड)?\s*(?:नंबर|नम्बर|संख्या)?\s*[:\-]\s*)([0-9०-९]{4}[\s-]?[0-9०-९]{4}[\s-]?[0-9०-९]{4})/gu, token: "[REDACTED_AADHAAR]", group: 2, prefix: 1 },
  { type: "pan_hi", regex: /(पैन\s*(?:कार्ड)?\s*(?:नंबर|नम्बर)?\s*[:\-]\s*)([A-Z]{5}[0-9]{4}[A-Z])/gi, token: "[REDACTED_PAN]", group: 2, prefix: 1 },
  { type: "email_hi", regex: /((?:ईमेल|ई-मेल|इमेल)\s*(?:आईडी|पता)?\s*[:\-]\s*)([\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/gi, token: "[REDACTED_EMAIL]", group: 2, prefix: 1 },
];

// Trims trailing separators picked up by labeled value patterns (e.g. ", " before the next field).
function trimValue(value) {
  return value.replace(/[\s,;]+$/, "");
}

// Detects PII spans in text. Returns { type, value, start, end } for each distinct match.
function detectPII(value) {
  const text = String(value || "");
  const findings = [];
  PII_RULES.forEach((rule, priority) => {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let match;
    while ((match = regex.exec(text))) {
      const captured = match[rule.group || 0];
      const matched = rule.group ? trimValue(captured) : captured;
      if (!matched) {
        regex.lastIndex += 1;
        continue;
      }
      const start = match.index + (rule.prefix ? match[rule.prefix].length : 0);
      findings.push({ type: rule.type, value: matched, start, end: start + matched.length, priority });
    }
  });
  // Keep the widest span in overlapping regions so detection matches what redact() removes.
  findings.sort((a, b) => a.start - b.start || b.end - a.end || a.priority - b.priority);
  const distinct = [];
  for (const finding of findings) {
    const previous = distinct[distinct.length - 1];
    if (previous && finding.start < previous.end) continue;
    distinct.push(finding);
  }
  return distinct.map(({ type, value: matched, start, end }) => ({ type, value: matched, start, end }));
}

// Masks detected PII in free-form text (including common Hindi-labeled PII).
function redact(value) {
  let output = String(value);
  for (const rule of PII_RULES) {
    output = output.replace(rule.regex, rule.group
      ? (_, prefix, captured) => {
        const trimmed = trimValue(captured);
        return prefix + rule.token + captured.slice(trimmed.length);
      }
      : rule.token);
  }
  return output;
}

// Recursively redacts every string inside a JSON-like structure (e.g. tool definitions).
function redactStrings(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactStrings);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactStrings(child)]));
  }
  return value;
}

// Sanitizes chat messages while preserving object structure and non-string content parts.
function cleanMessages(messages) {
  return messages.map(message => {
    const copy = { ...message };
    if (typeof copy.content === "string") copy.content = redact(copy.content);
    else if (Array.isArray(copy.content)) {
      copy.content = copy.content.map(part => part && typeof part.text === "string"
        ? { ...part, text: redact(part.text) } : part);
    }
    if (typeof copy.name === "string") copy.name = redact(copy.name);
    if (Array.isArray(copy.tool_calls)) copy.tool_calls = redactStrings(copy.tool_calls);
    return copy;
  });
}

// Ensures upstream error messages never leak configured API keys or PII into logs/traces.
function safeProviderError(error, provider) {
  let message = redact(error && error.message || "Unknown provider error");
  for (const configuredProvider of providers) {
    if (configuredProvider.apiKey) message = message.split(configuredProvider.apiKey).join("[REDACTED_SECRET]");
  }
  if (provider && provider.apiKey) message = message.split(provider.apiKey).join("[REDACTED_SECRET]");
  return message.slice(0, 1000);
}

function logProviderEvent(event, details) {
  console.warn(JSON.stringify({ timestamp: now(), event, ...details }));
}

module.exports = { detectPII, redact, redactStrings, cleanMessages, safeProviderError, logProviderEvent };
