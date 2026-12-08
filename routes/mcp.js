'use strict';

const crypto = require('crypto');
const express = require('express');
const { z } = require('zod/v4');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { lookupLoanStatus } = require('../services/loan-status');

const TOOL_NAME = 'get_loan_status';

function configuredToken() {
  const token = process.env.AGENT_API_TOKEN;
  if (typeof token !== 'string' || token.trim() === '') return null;
  return token;
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

function bearerAuthorized(authorizationHeader) {
  const expected = configuredToken();
  if (!expected) return false;
  const header = Array.isArray(authorizationHeader)
    ? authorizationHeader.join(',')
    : String(authorizationHeader || '');
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim());
  if (!match) return false;
  return crypto.timingSafeEqual(digest(match[1]), digest(expected));
}

function unauthorized(res) {
  res.set('WWW-Authenticate', 'Bearer');
  res.set('Cache-Control', 'no-store');
  return res.status(401).json({ error: 'Unauthorized' });
}

function toolPayload(identifier) {
  return lookupLoanStatus(identifier);
}

function buildServer() {
  const server = new McpServer({
    name: 'twb-borrower-lookup',
    version: '1.0.0',
  });
  server.registerTool(
    TOOL_NAME,
    {
      title: 'Get loan status',
      description:
        'Read the current status of one loan. Pass identifier as the borrower cell phone or the loan note number. Returns whether a loan matched, the last payment date and amount, whether that payment is posted or pending, whether a bank draft is pending, the amount due, unpaid principal, minimum payment, late fees due, next due date, monthly payment, and an as-of timestamp. A phone number may include spaces, dashes, parentheses, or a leading +1. When found is false, no loan data is included. This tool does not take a payment or change the loan.',
      inputSchema: {
        identifier: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe('Borrower cell phone or loan note number'),
      },
      outputSchema: {
        found: z.boolean(),
        message: z.string().optional(),
        asOf: z.string().optional(),
        amountDue: z.number().optional(),
        principalBalance: z.number().optional(),
        minimumPayment: z.number().optional(),
        lateFeesDue: z.number().optional(),
        nextDueDate: z.string().nullable().optional(),
        monthlyPayment: z.number().optional(),
        paymentStatus: z
          .object({
            lastPaymentDate: z.string().nullable(),
            lastPaymentAmount: z.number().nullable(),
            lastPaymentPosting: z.enum(['posted', 'pending', 'none']),
            bankDraftPending: z.boolean(),
            pendingDraftAmount: z.number().nullable(),
          })
          .optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ identifier }) => {
      const payload = toolPayload(identifier);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    }
  );
  return server;
}

function ensureMcpAccept(req) {
  const accept = String(req.headers.accept || '');
  if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
    req.headers.accept = 'application/json, text/event-stream';
  }
}

async function handleMcp(req, res) {
  ensureMcpAccept(req);
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed', err && err.message ? err.message : 'unknown error');
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
}

function createMcpRouter() {
  const router = express.Router();

  router.use((req, res, next) => {
    if (!bearerAuthorized(req.headers.authorization)) return unauthorized(res);
    if (req.path !== '/') return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'no-store');
    return next();
  });

  router.use(express.json({ limit: '32kb' }));

  router.post('/', handleMcp);

  router.use((err, _req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      });
    }
    return next(err);
  });

  router.use((_req, res) => {
    res.set('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  });

  return router;
}

module.exports = {
  createMcpRouter,
};
