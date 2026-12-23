const { test } = require("node:test");
const { after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-unit-"));
process.env.TOMATO_DATA_DIR = testDataDir;
const { redact, vectorize, similarity, validateSchema, closeDatabase } = require("../server");

after(() => {
  closeDatabase();
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test("redacts phone, email, Aadhaar and PAN-shaped PII", () => {
  const output = redact("Call 9876543210 or +91 98765 43210, test@example.com, 234567890123, 2345-6789-0123, ABCDE1234F");
  assert.doesNotMatch(output, /9876543210|98765 43210|test@example.com|234567890123|2345-6789-0123|ABCDE1234F/);
  assert.match(output, /\[REDACTED_EMAIL\]/);
  assert.match(output, /\[REDACTED_PAN\]/);
});

test("semantic cache vectors rank identical queries above unrelated text", () => {
  const query = vectorize("refund my delivered order");
  assert.equal(similarity(query, vectorize("refund my delivered order")), 1);
  assert.ok(similarity(query, vectorize("weather forecast for tomorrow")) < 0.92);
});

test("JSON Schema validation checks nested constraints and rejects extra fields", () => {
  const schema = { schema: {
    type: "object",
    properties: {
      customer: {
        type: "object",
        properties: { email: { type: "string", format: "email" } },
        required: ["email"],
        additionalProperties: false
      }
    },
    required: ["customer"],
    additionalProperties: false
  } };
  assert.equal(validateSchema('{"customer":{"email":"person@example.com"}}', schema), null);
  assert.match(validateSchema('{"customer":{"email":"not-an-email"}}', schema), /email/);
  assert.match(validateSchema('{"customer":{"email":"person@example.com","extra":true}}', schema), /additional properties/);
});
