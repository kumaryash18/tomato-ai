const { test } = require("node:test");
const assert = require("node:assert/strict");
const { detectPII, redact, cleanMessages, redactStrings } = require("../src/privacy");

const hindiRecord = "नाम: राहुल शर्मा, पता: 12 एमजी रोड दिल्ली 110001, फोन: ९८७६५४३२१०, " +
  "आधार: २३४५-६७८९-०१२३, पैन: ABCDE1234F, ईमेल: rahul@example.com";

test("detects PII in Hindi-labeled fields with accurate spans", () => {
  const findings = detectPII(hindiRecord);
  const byType = Object.fromEntries(findings.map(finding => [finding.type, finding.value]));
  assert.deepEqual(byType, {
    name_hi: "राहुल शर्मा",
    address_hi: "12 एमजी रोड दिल्ली 110001",
    phone: "९८७६५४३२१०",
    aadhaar: "२३४५-६७८९-०१२३",
    pan: "ABCDE1234F",
    email: "rahul@example.com"
  });
  for (const finding of findings) {
    assert.equal(hindiRecord.slice(finding.start, finding.end), finding.value);
    assert.ok(finding.start >= 0 && finding.end <= hindiRecord.length);
  }
});

test("redacts Hindi-labeled PII and preserves surrounding Hindi text", () => {
  const output = redact(hindiRecord);
  assert.doesNotMatch(output, /राहुल शर्मा|12 एमजी रोड दिल्ली 110001|९८७६५४३२१०|२३४५-६७८९-०१२३|ABCDE1234F|rahul@example\.com/);
  for (const token of ["[REDACTED_NAME]", "[REDACTED_ADDRESS]", "[REDACTED_PHONE]",
    "[REDACTED_AADHAAR]", "[REDACTED_PAN]", "[REDACTED_EMAIL]"]) {
    assert.match(output, new RegExp(token.replace(/[[\]]/g, "\\$&")));
  }
  assert.match(output, /^नाम: \[REDACTED_NAME\], पता: \[REDACTED_ADDRESS\], फोन: \[REDACTED_PHONE\]/);
});

test("detectPII spans reconstruct the exact redacted output", () => {
  const findings = detectPII(hindiRecord);
  let rebuilt = hindiRecord;
  for (const finding of [...findings].reverse()) {
    const token = {
      name_hi: "[REDACTED_NAME]",
      address_hi: "[REDACTED_ADDRESS]",
      phone: "[REDACTED_PHONE]",
      aadhaar: "[REDACTED_AADHAAR]",
      pan: "[REDACTED_PAN]",
      email: "[REDACTED_EMAIL]"
    }[finding.type];
    rebuilt = rebuilt.slice(0, finding.start) + token + rebuilt.slice(finding.end);
  }
  assert.equal(rebuilt, redact(hindiRecord));
});

test("detects Devanagari-digit phone and Aadhaar numbers without Hindi labels", () => {
  const text = "संपर्क ९८७६५ ४३२१० या +९१ ९८७६५४३२१०, आधार २३४५ ६७८९ ०१२३।";
  const findings = detectPII(text);
  assert.equal(findings.length, 3);
  assert.deepEqual(findings.map(finding => finding.type), ["phone", "phone", "aadhaar"]);
  const output = redact(text);
  assert.doesNotMatch(output, /९८७६५|२३४५/);
  assert.equal((output.match(/\[REDACTED_PHONE\]/g) || []).length, 2);
  assert.match(output, /\[REDACTED_AADHAAR\]/);
});

test("handles alternate Hindi labels and formats", () => {
  const text = "ग्राहक का नाम: प्रिया शर्मा\nपता: 45 गांधी नगर, जयपुर\nफोन: 011-23456789";
  assert.equal(redact(text), "ग्राहक का नाम: [REDACTED_NAME]\nपता: [REDACTED_ADDRESS]\nफोन: [REDACTED_PHONE]");
  assert.deepEqual(detectPII(text).map(finding => finding.type), ["name_hi", "address_hi", "phone_hi"]);
});

test("leaves ordinary Hindi prose untouched", () => {
  const prose = "मेरा नाम राहुल है और मैं दिल्ली में काम करता हूँ। कृपया ऑर्डर की स्थिति बताएं।";
  assert.deepEqual(detectPII(prose), []);
  assert.equal(redact(prose), prose);
});

test("redacts Hindi PII inside chat messages and structured tool data", () => {
  const cleaned = cleanMessages([{
    role: "user",
    content: [{ type: "text", text: "नाम: राहुल शर्मा" }]
  }, {
    role: "assistant",
    tool_calls: [{ function: { name: "lookup_order", arguments: "{\"phone\":\"९८७६५४३२१०\"}" } }]
  }]);
  assert.equal(cleaned[0].content[0].text, "नाम: [REDACTED_NAME]");
  assert.match(cleaned[1].tool_calls[0].function.arguments, /\[REDACTED_PHONE\]/);
  assert.deepEqual(redactStrings({ address: "पता: 12 एमजी रोड दिल्ली" }), { address: "पता: [REDACTED_ADDRESS]" });
});
