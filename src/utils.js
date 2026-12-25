"use strict";

/**
 * Small, dependency-free helpers shared across the platform:
 * timestamps, token/cost estimates, template rendering, and pagination.
 */

const crypto = require("node:crypto");

function now() {
  return new Date().toISOString();
}

function countTokens(text) {
  return Math.max(1, Math.ceil(String(text || "").length / 4));
}

function messageText(messages) {
  return messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content || "")).join("\n");
}

function estimateCost(provider, usage) {
  return (usage.prompt_tokens + usage.completion_tokens) * provider.cost / 1000;
}

function renderTemplate(template, variables) {
  return template.replace(/\{\{(\w+)\}\}/g,
    (_, key) => String(variables && variables[key] !== undefined ? variables[key] : ""));
}

function newApiKey() {
  return `tomato_${crypto.randomBytes(24).toString("hex")}`;
}

// Supports both the legacy `limit` parameter and page/page_size pagination.
// `query` is Fastify's parsed request.query object.
function paginationParams(query, defaultSize, maxSize, defaultLimit) {
  const rawPage = query.page;
  const rawSize = query.page_size;
  const paged = rawPage !== undefined || rawSize !== undefined;
  const pageSize = Math.min(maxSize, Math.max(1, Number(rawSize) || defaultSize));
  const page = Math.max(1, Number(rawPage) || 1);
  const limit = Math.min(maxSize, Math.max(1, Number(query.limit) || defaultLimit));
  return { paged, page, pageSize, limit, offset: (page - 1) * pageSize };
}

function paginationMeta(total, page, pageSize) {
  return { total, page, page_size: pageSize, pages: Math.max(1, Math.ceil(total / pageSize)) };
}

module.exports = {
  now,
  countTokens,
  messageText,
  estimateCost,
  renderTemplate,
  newApiKey,
  paginationParams,
  paginationMeta
};
