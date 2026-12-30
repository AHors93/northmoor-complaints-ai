import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AppError, NO_CASE, type LogContext, type Logger } from '@northmoor/shared';
import type { ToolTokenClaims, ToolTokenVerifier } from '@northmoor/tool-tokens';
import { callTool, TOOLS, type ToolCallDeps } from '../domain/tools.ts';

export const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 256 * 1024;
const TRACE_ID = /^[A-Za-z0-9-]{8,64}$/;

export interface McpHttpDeps extends ToolCallDeps {
  readonly verifier: ToolTokenVerifier;
  /** A logger for one request, so every line carries its trace and case. */
  readonly loggerFor: (context: LogContext) => Logger;
}

function jsonRpcError(res: ServerResponse, status: number, message: string, headers = {}) {
  res
    .writeHead(status, { 'content-type': 'application/json', ...headers })
    .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES)
      throw new AppError('Request too large', { code: 'REQUEST_TOO_LARGE', retryable: false });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new AppError('Request is not JSON', { code: 'REQUEST_INVALID', retryable: false });
  }
}

/** One MCP server per request: stateless, and bound to that request's authenticated token. */
function buildServer(deps: McpHttpDeps, claims: ToolTokenClaims, traceId: string): McpServer {
  const server = new McpServer(
    { name: 'northmoor-core-banking', version: '1.0.0' },
    {
      instructions:
        'Read-only access to the legacy core banking system for one complaint case. Every call ' +
        "needs the case id and the case's account number, and the tool token must be for that case.",
    },
  );
  const log = deps.loggerFor({ traceId, caseId: claims.case_id });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        outputSchema: tool.output,
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      async (input) => {
        let outcome;
        try {
          outcome = await callTool(deps, { claims, traceId }, tool, input);
        } catch (error) {
          // The call couldn't be audited, so it fails: nothing is returned unaudited.
          const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
          log.error('tool call could not be completed', { tool: tool.name, errorCode: code });
          return { isError: true, content: [{ type: 'text', text: `${code}: Tool call failed` }] };
        }
        if (outcome.ok) {
          return {
            content: [{ type: 'text', text: JSON.stringify(outcome.output) }],
            structuredContent: outcome.output,
          };
        }
        log.warn('tool call failed', {
          tool: tool.name,
          errorCode: outcome.code,
          errorName: outcome.cause instanceof Error ? outcome.cause.name : undefined,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: `${outcome.code}: ${outcome.message}` }],
        };
      },
    );
  }
  return server;
}

/** The MCP endpoint over Streamable HTTP. Every request needs a core_banking:read tool token. */
export function createMcpHttpServer(deps: McpHttpDeps): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') {
      return void res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    }
    if (url.pathname !== MCP_PATH) return jsonRpcError(res, 404, 'Not found');
    // Stateless: there are no sessions to stream to or close.
    if (req.method !== 'POST')
      return jsonRpcError(res, 405, 'Method not allowed', { allow: 'POST' });

    const header = req.headers['x-trace-id'];
    const traceId = typeof header === 'string' && TRACE_ID.test(header) ? header : randomUUID();
    const log = deps.loggerFor({ traceId, caseId: NO_CASE });
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    let claims: ToolTokenClaims;
    try {
      if (bearer === undefined) {
        throw new AppError('No tool token', { code: 'TOOL_TOKEN_MISSING', retryable: false });
      }
      claims = await deps.verifier.authenticate(bearer);
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'TOOL_TOKEN_INVALID';
      log.warn('request refused', { errorCode: code });
      return jsonRpcError(res, 401, 'A valid tool token is required', {
        'www-authenticate': 'Bearer error="invalid_token"',
      });
    }
    if (claims.scope !== 'core_banking:read') {
      log.warn('request refused', { errorCode: 'TOOL_TOKEN_WRONG_SCOPE' });
      return jsonRpcError(res, 403, 'The tool token is not for core banking', {
        'www-authenticate': 'Bearer error="insufficient_scope", scope="core_banking:read"',
      });
    }

    const body = await readJson(req);
    const server = buildServer(deps, claims, traceId);
    // No sessionIdGenerator: the transport is stateless.
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const known = error instanceof AppError;
      if (!known) {
        deps.loggerFor({ traceId: 'unknown', caseId: NO_CASE }).error('request failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
      if (!res.headersSent) {
        jsonRpcError(res, known ? 400 : 500, known ? error.message : 'Internal error');
      } else res.destroy();
    });
  });
}
