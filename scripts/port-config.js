// @ts-check
/**
 * Centralised port configuration for the local development and verification
 * scripts. All defaults can be overridden with environment variables so the
 * whole stack can be shifted when the default ports are already in use.
 */

/** @type {number} */
const UI_PORT = parseInt(process.env.PORT || '3000', 10);

/** @type {number} */
const BACKEND_PORT = parseInt(process.env.AGENT_SERVER_PORT || '4747', 10);

/** @type {number} */
const AGENT_SERVER_INTEGRATION_PORT = parseInt(
  process.env.AGENT_SERVER_INTEGRATION_PORT || '4748',
  10,
);

/** @type {number} */
const AGENT_SERVER_CONTROLLER_CHAOS_PORT = parseInt(
  process.env.AGENT_SERVER_CONTROLLER_CHAOS_PORT || '4746',
  10,
);

const AGENT_WS_URL =
  process.env.AGENT_WS_URL || `ws://127.0.0.1:${BACKEND_PORT}/ws`;
const AGENT_HEALTH_URL =
  process.env.AGENT_HEALTH_URL || `http://127.0.0.1:${BACKEND_PORT}/health`;

module.exports = {
  UI_PORT,
  BACKEND_PORT,
  AGENT_SERVER_INTEGRATION_PORT,
  AGENT_SERVER_CONTROLLER_CHAOS_PORT,
  AGENT_WS_URL,
  AGENT_HEALTH_URL,
};
