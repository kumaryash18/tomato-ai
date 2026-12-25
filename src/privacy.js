"use strict";

/**
 * PII redaction and safe provider error reporting.
 * Redaction runs before prompts reach external providers, the cache, or shadow comparisons.
 */

const { providers } = require("./config");
const { now } = require("./utils");

// Masks Indian PAN, Aadhaar, email, and phone numbers in free-form text.
function redact(value) {
  return String(value)
    .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, "[REDACTED_PAN]")
    .replace(/\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[REDACTED_AADHAAR]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(?<!\d)(?:\+?91[\s.-]?)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g, "[REDACTED_PHONE]");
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

module.exports = { redact, redactStrings, cleanMessages, safeProviderError, logProviderEvent };
