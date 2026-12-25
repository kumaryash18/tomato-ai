"use strict";

/**
 * Admin API plugin. Authentication is enforced by the root `onRequest` hook in
 * src/app.js before any admin route is parsed or dispatched.
 */

const teamRoutes = require("./teams");
const observabilityRoutes = require("./observability");
const workflowRoutes = require("./workflows");

module.exports = async function adminRoutes(app) {
  app.register(teamRoutes);
  app.register(observabilityRoutes);
  app.register(workflowRoutes);
};
