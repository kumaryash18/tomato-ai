"use strict";

/**
 * POST /api/agent/refund — the tool-calling reference agent.
 * Authenticates via a platform API key in the body rather than the admin token,
 * so it is registered outside the admin plugin.
 */

const { db } = require("../db");
const { renderTemplate } = require("../utils");
const { callGateway } = require("../gateway-client");

module.exports = async function agentRoutes(app) {
  app.post("/api/agent/refund", async (request, reply) => {
    const body = request.body;
    const apiKey = body.api_key;
    if (typeof apiKey !== "string" || !apiKey) {
      return reply.code(401).send({ error: "A valid platform API key is required" });
    }
    const orderId = String(body.order_id || "ORD-1001");
    const promptName = String(body.prompt_name || "refund-agent");
    const activePrompt = db.prepare("SELECT template, version FROM prompts WHERE name = ? AND active = 1").get(promptName);
    const systemPrompt = activePrompt
      ? renderTemplate(activePrompt.template, { order_id: orderId })
      : "You are a helpful Tomato refund specialist. Look up the order before answering.";
    const toolSpec = [{
      type: "function",
      function: { name: "lookup_order", description: "Look up order status and refund eligibility", parameters: {
        type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"]
      } }
    }];
    const gatewayUrl = app.getGatewayUrl();
    const first = await callGateway(apiKey, request, { model: "auto", messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Check order ${orderId} and explain refund eligibility.` }
    ], tools: toolSpec, tool_choice: "required" }, gatewayUrl);
    const toolCall = first.result.choices[0].message.tool_calls && first.result.choices[0].message.tool_calls[0];
    if (!toolCall || toolCall.function.name !== "lookup_order") {
      return reply.code(502).send({ error: "The model did not return the required lookup_order tool call" });
    }
    const args = JSON.parse(toolCall.function.arguments);
    if (!args || typeof args.order_id !== "string" || !/^ORD-\d+$/i.test(args.order_id)) {
      return reply.code(502).send({ error: "The model returned an invalid order identifier" });
    }
    const orderRow = db.prepare("SELECT id, status, amount_inr, refundable FROM orders WHERE id = ?")
      .get(args.order_id.toUpperCase());
    const order = orderRow ? { ...orderRow, refundable: Boolean(orderRow.refundable) } : null;
    const final = await callGateway(apiKey, request, { model: "auto", messages: [
      { role: "system", content: "Explain the refund decision briefly based on the tool result. Never promise an unapproved refund." },
      { role: "user", content: `Order ${args.order_id} result: ${JSON.stringify(order)}. Customer asked about a refund.` }
    ] }, gatewayUrl);
    return {
      order_id: args.order_id,
      order,
      answer: final.result.choices[0].message.content,
      prompt_name: promptName,
      prompt_version: activePrompt ? activePrompt.version : null,
      providers: [first.provider, final.provider],
      traces: "Open the dashboard traces for this team."
    };
  });
};
