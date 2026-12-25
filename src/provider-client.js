"use strict";

/**
 * Low-level provider adapters and response validation.
 * Supports the Gemini native API, OpenAI-compatible chat completions (with SSE
 * streaming), and deterministic local fallback completions.
 */

const crypto = require("node:crypto");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const { countTokens, messageText } = require("./utils");

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const schemaValidators = new Map();

// Deterministic offline completion used when no external provider is available.
function localCompletion(request) {
  const userMessage = [...request.messages].reverse().find(m => m.role === "user");
  const prompt = String(userMessage && userMessage.content || "");
  if (request.tools && request.tools.length && /\b(refund|return|order)\b/i.test(prompt)) {
    const orderId = (prompt.match(/\bORD-\d+\b/i) || prompt.match(/\b[A-Z0-9]{4,}\b/i) || ["ORD-1001"])[0];
    const tool = request.tools.find(t => t.function && /order/i.test(t.function.name));
    if (tool) {
      return {
        message: {
          role: "assistant", content: null,
          tool_calls: [{
            id: `call_${crypto.randomBytes(5).toString("hex")}`, type: "function",
            function: { name: tool.function.name, arguments: JSON.stringify({ order_id: orderId }) }
          }]
        },
        usage: { prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: 10 }
      };
    }
  }
  const schema = request.response_format && request.response_format.type === "json_schema"
    ? request.response_format.json_schema && request.response_format.json_schema.schema
    : null;
  if (schema && schema.type === "object") {
    const object = {};
    for (const [key, property] of Object.entries(schema.properties || {})) {
      if (property.type === "string") object[key] = "";
      else if (property.type === "boolean") object[key] = false;
      else if (property.type === "integer" || property.type === "number") object[key] = 0;
      else if (property.type === "array") object[key] = [];
      else if (property.type === "object") object[key] = {};
    }
    const content = JSON.stringify(object);
    return { message: { role: "assistant", content }, usage: {
      prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: countTokens(content)
    } };
  }
  const content = `I can help with that. ${prompt ? `You asked: ${prompt.slice(0, 240)}` : "Please share more details."}`;
  return {
    message: { role: "assistant", content },
    usage: { prompt_tokens: countTokens(messageText(request.messages)), completion_tokens: countTokens(content) }
  };
}

// Parses SSE `data:` frames and dispatches each JSON event to onEvent.
async function forEachSseEvent(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  const dispatch = async () => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    if (data === "[DONE]") return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      throw Object.assign(new Error("Provider returned malformed SSE JSON"), { status: 502, retryable: true });
    }
    await onEvent(event);
  };
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) await dispatch();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (done) break;
  }
  if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
  await dispatch();
}

/**
 * Calls a single provider. When onDelta is supplied, streams response deltas
 * through it while still returning the assembled completion object.
 */
async function callProvider(provider, request, outputRepair, onDelta = null) {
  if (provider.local) return localCompletion(request);
  const messages = outputRepair
    ? [...request.messages, { role: "system", content: "Return only valid JSON matching the requested JSON schema." }]
    : request.messages;
  if (provider.kind === "gemini") {
    const systemParts = [];
    const contents = [];
    const toolNames = new Map();
    for (const message of messages) {
      if (message.role === "system" || message.role === "developer") {
        systemParts.push({ text: typeof message.content === "string" ? message.content : "" });
        continue;
      }
      if (message.role === "tool") {
        let response;
        try {
          response = JSON.parse(message.content);
        } catch {
          response = { result: message.content };
        }
        contents.push({ role: "user", parts: [{
          functionResponse: {
            name: message.name || toolNames.get(message.tool_call_id) || "tool",
            response
          }
        }] });
        continue;
      }
      const parts = [];
      if (typeof message.content === "string" && message.content) parts.push({ text: message.content });
      else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part && part.type === "text" && typeof part.text === "string") parts.push({ text: part.text });
          else if (part && part.type === "image_url" && part.image_url && typeof part.image_url.url === "string") {
            const dataUri = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(part.image_url.url);
            if (dataUri) parts.push({ inlineData: { mimeType: dataUri[1], data: dataUri[2] } });
          }
        }
      }
      for (const toolCall of message.tool_calls || []) {
        if (toolCall.type === "function" && toolCall.function) {
          if (toolCall.id) toolNames.set(toolCall.id, toolCall.function.name);
          let args = {};
          try {
            args = JSON.parse(toolCall.function.arguments || "{}");
          } catch {
            throw Object.assign(new Error(`Invalid JSON arguments for tool ${toolCall.function.name}`), { retryable: false });
          }
          parts.push({ functionCall: { name: toolCall.function.name, args } });
        }
      }
      if (parts.length) contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
    }

    const generationConfig = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.max_tokens !== undefined) generationConfig.maxOutputTokens = request.max_tokens;
    if (request.response_format && request.response_format.type === "json_schema") {
      generationConfig.responseMimeType = "application/json";
      const schema = request.response_format.json_schema && request.response_format.json_schema.schema;
      if (schema) generationConfig.responseSchema = schema;
    } else if (request.response_format && request.response_format.type === "json_object") {
      generationConfig.responseMimeType = "application/json";
    }

    const payload = { contents };
    if (systemParts.length) payload.systemInstruction = { parts: systemParts };
    if (Object.keys(generationConfig).length) payload.generationConfig = generationConfig;
    if (request.tools && request.tools.length) {
      payload.tools = [{
        functionDeclarations: request.tools
          .filter(tool => tool.type === "function" && tool.function)
          .map(tool => ({
            name: tool.function.name,
            description: tool.function.description || "",
            parameters: tool.function.parameters || { type: "object", properties: {} }
          }))
      }];
      if (request.tool_choice === "none") {
        payload.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      } else if (request.tool_choice === "required") {
        payload.toolConfig = { functionCallingConfig: { mode: "ANY" } };
      } else if (request.tool_choice && typeof request.tool_choice === "object" &&
        request.tool_choice.function && request.tool_choice.function.name) {
        payload.toolConfig = { functionCallingConfig: {
          mode: "ANY", allowedFunctionNames: [request.tool_choice.function.name]
        } };
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const endpoint = `${provider.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(provider.model)}:${
        onDelta ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": provider.apiKey },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!response.ok) {
        const errorResult = await response.json().catch(() => ({}));
        throw Object.assign(new Error(errorResult.error && errorResult.error.message || `Gemini returned HTTP ${response.status}`), {
          status: response.status,
          providerCode: errorResult.error && (errorResult.error.status || errorResult.error.code),
          retryable: response.status === 429 || response.status >= 500
        });
      }
      if (onDelta) {
        let content = "";
        const toolCalls = [];
        let usageMetadata = null;
        await forEachSseEvent(response, async event => {
          usageMetadata = event.usageMetadata || usageMetadata;
          const parts = event.candidates && event.candidates[0] && event.candidates[0].content &&
            event.candidates[0].content.parts || [];
          for (const part of parts) {
            if (typeof part.text === "string") {
              content += part.text;
              await onDelta({ content: part.text }, provider);
            }
            if (part.functionCall && part.functionCall.name) {
              const index = toolCalls.length;
              const toolCall = {
                id: `call_${crypto.randomBytes(5).toString("hex")}`,
                type: "function",
                function: {
                  name: part.functionCall.name,
                  arguments: JSON.stringify(part.functionCall.args || {})
                }
              };
              toolCalls.push(toolCall);
              await onDelta({ tool_calls: [{ index, ...toolCall }] }, provider);
            }
          }
        });
        const promptTokens = Number(usageMetadata && usageMetadata.promptTokenCount) ||
          countTokens(messageText(messages));
        const completionTokens = Number(usageMetadata && usageMetadata.candidatesTokenCount) ||
          countTokens(content);
        return {
          message: { role: "assistant", content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens }
        };
      }
      const result = await response.json().catch(() => ({}));
      const candidate = result.candidates && result.candidates[0];
      if (!candidate || !candidate.content || !Array.isArray(candidate.content.parts)) {
        throw Object.assign(new Error("Gemini returned no completion candidate"), { retryable: false });
      }
      const text = candidate.content.parts.filter(part => typeof part.text === "string").map(part => part.text).join("");
      const toolCalls = candidate.content.parts.filter(part => part.functionCall && part.functionCall.name)
        .map(part => ({
          id: `call_${crypto.randomBytes(5).toString("hex")}`,
          type: "function",
          function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) }
        }));
      return {
        message: { role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        usage: {
          prompt_tokens: Number(result.usageMetadata && result.usageMetadata.promptTokenCount) || countTokens(messageText(messages)),
          completion_tokens: Number(result.usageMetadata && result.usageMetadata.candidatesTokenCount) || countTokens(text)
        }
      };
    } catch (error) {
      if (error.name === "AbortError") error.retryable = true;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  const payload = {
    model: provider.model,
    messages,
    stream: Boolean(onDelta)
  };
  for (const key of ["temperature", "max_tokens", "tools", "tool_choice", "response_format"]) {
    if (request[key] !== undefined) payload[key] = request[key];
  }
  if (onDelta) payload.stream_options = { include_usage: true };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) {
      const errorResult = await response.json().catch(() => ({}));
      throw Object.assign(new Error(errorResult.error && errorResult.error.message || `Provider returned HTTP ${response.status}`), {
        status: response.status,
        providerCode: errorResult.error && (errorResult.error.code || errorResult.error.type),
        retryable: response.status === 429 || response.status >= 500
      });
    }
    if (onDelta) {
      let content = "";
      const toolCalls = [];
      let usage = null;
      let finishReason = null;
      await forEachSseEvent(response, async event => {
        if (event.usage) usage = event.usage;
        const choice = event.choices && event.choices[0];
        if (!choice) return;
        const delta = choice.delta || {};
        if (typeof delta.content === "string") content += delta.content;
        if (Array.isArray(delta.tool_calls)) {
          for (const part of delta.tool_calls) {
            const index = Number(part.index) || 0;
            const current = toolCalls[index] || {
              id: part.id || `call_${crypto.randomBytes(5).toString("hex")}`,
              type: part.type || "function",
              function: { name: "", arguments: "" }
            };
            if (part.id) current.id = part.id;
            if (part.type) current.type = part.type;
            if (part.function && part.function.name) current.function.name += part.function.name;
            if (part.function && part.function.arguments) current.function.arguments += part.function.arguments;
            toolCalls[index] = current;
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (delta.content !== undefined || delta.tool_calls !== undefined || delta.role !== undefined) {
          await onDelta(delta, provider);
        }
      });
      return {
        message: { role: "assistant", content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        usage: {
          prompt_tokens: Number(usage && usage.prompt_tokens) || countTokens(messageText(messages)),
          completion_tokens: Number(usage && usage.completion_tokens) || countTokens(content)
        },
        finishReason
      };
    }
    const result = await response.json().catch(() => ({}));
    const choice = result.choices && result.choices[0];
    if (!choice || !choice.message) throw new Error("Provider returned no completion choice");
    return {
      message: choice.message,
      usage: {
        prompt_tokens: Number(result.usage && result.usage.prompt_tokens) || countTokens(messageText(messages)),
        completion_tokens: Number(result.usage && result.usage.completion_tokens) || countTokens(choice.message.content)
      }
    };
  } catch (error) {
    if (error.name === "AbortError") error.retryable = true;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Compiled AJV validators are cached by schema text (bounded to 100 entries).
function validateSchema(value, schema) {
  if (!schema || !schema.schema) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "Output is not valid JSON";
  }
  const cacheKey = JSON.stringify(schema.schema);
  let validator = schemaValidators.get(cacheKey);
  try {
    if (!validator) {
      validator = ajv.compile(schema.schema);
      schemaValidators.set(cacheKey, validator);
      if (schemaValidators.size > 100) schemaValidators.delete(schemaValidators.keys().next().value);
    }
  } catch (error) {
    return `Invalid JSON Schema: ${error.message}`;
  }
  if (validator(parsed)) return null;
  return validator.errors.map(issue =>
    `${issue.instancePath || "Output"} ${issue.message || "does not match the schema"}`).join("; ");
}

module.exports = { callProvider, validateSchema, localCompletion, forEachSseEvent };
