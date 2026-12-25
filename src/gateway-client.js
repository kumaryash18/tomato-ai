"use strict";

/**
 * Loopback client used by the refund reference agent to call this gateway's
 * own /v1/chat/completions endpoint with a customer's API key.
 */

async function callGateway(apiKey, request, body, gatewayUrl) {
  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };
  if (request.headers["x-tomato-chaos"]) headers["x-tomato-chaos"] = request.headers["x-tomato-chaos"];
  const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: "POST", headers, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error && result.error.message || "Gateway request failed"), {
      status: response.status, code: result.error && result.error.code
    });
  }
  return { result, provider: response.headers.get("x-tomato-provider") };
}

module.exports = { callGateway };
