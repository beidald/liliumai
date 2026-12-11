/**
 * Plugin: Floo
 *
 * Connects the agent to the remote Floo MCP server so it can build and run
 * production web apps (hosting, Postgres, auth, scheduled jobs, storage and
 * code-execution sandboxes) instead of only executing on the local machine.
 *
 * Setup:
 *   1. Get a Floo API key: https://getfloo.com/docs/guides/mcp
 *   2. Set it in the environment before starting the agent:
 *        FLOO_KEY=<your key> pnpm start
 *   3. Restart the agent. The plugin discovers the server's tools via
 *      `tools/list` and registers each one as `floo_<tool name>`.
 *
 * Without FLOO_KEY this plugin is inert: it registers no tools, so dropping
 * it into `plugins/` changes nothing for users who do not use Floo.
 *
 * The server speaks MCP over Streamable HTTP; this file implements the small
 * JSON-RPC client needed for `initialize`, `tools/list` and `tools/call`
 * with the native `fetch` (Node 18+), so no new dependency is required.
 * Set FLOO_MCP_URL to point at a different Floo MCP endpoint.
 */

const DEFAULT_MCP_URL = 'https://api.getfloo.com/mcp';
const REQUEST_TIMEOUT_MS = 30000;

class FlooMcpClient {
  constructor(url, apiKey) {
    this.url = url;
    this.apiKey = apiKey;
    this.sessionId = null;
    this.nextId = 1;
  }

  async request(method, params) {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: '2.0', id, method, params });
    const message = await this.readMessage(response, id);
    if (message.error) {
      throw new Error(
        `Floo MCP ${method} failed: ${message.error.message || JSON.stringify(message.error)}`
      );
    }
    return message.result;
  }

  async notify(method, params) {
    const response = await this.post({ jsonrpc: '2.0', method, params });
    // Notifications have no response body to read (usually HTTP 202).
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel().catch(() => {});
    }
  }

  async post(payload) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    const response = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) {
      this.sessionId = sessionId;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Floo MCP request failed with HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    return response;
  }

  // Streamable HTTP servers answer with either a JSON body or an SSE stream
  // of JSON-RPC messages; return the one matching our request id.
  async readMessage(response, id) {
    const text = await response.text();
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      return JSON.parse(text);
    }
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice('data:'.length).trim();
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id === id) return message;
    }
    throw new Error('Floo MCP response contained no message for the request');
  }

  async initialize() {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'liliumai-floo-plugin', version: '1.0.0' },
    });
    await this.notify('notifications/initialized', {});
  }

  async listTools() {
    const tools = [];
    let cursor;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      tools.push(...(result.tools || []));
      cursor = result.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args) {
    return this.request('tools/call', { name, arguments: args || {} });
  }
}

function formatToolResult(result) {
  if (!result) return '';
  const parts = [];
  for (const item of result.content || []) {
    if (item.type === 'text') {
      parts.push(item.text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (parts.length === 0 && result.structuredContent) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  const text = parts.join('\n');
  return result.isError ? `Error: ${text}` : text;
}

// Wraps one remote Floo MCP tool as a Lilium tool, following the same shape
// as plugins/example_hello.js.
class FlooTool {
  constructor(client, remoteTool) {
    this.client = client;
    this.remoteName = remoteTool.name;
    const safeName = remoteTool.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.toolName = safeName.startsWith('floo_') ? safeName : `floo_${safeName}`;
    this.toolDescription = remoteTool.description || `Floo tool: ${remoteTool.name}`;
    const schema = remoteTool.inputSchema || {};
    this.toolParameters = {
      type: 'object',
      properties: schema.properties || {},
      ...(schema.required ? { required: schema.required } : {}),
    };
  }

  get name() {
    return this.toolName;
  }

  get description() {
    return `[Floo] ${this.toolDescription}`;
  }

  get parameters() {
    return this.toolParameters;
  }

  async execute(params) {
    const result = await this.client.callTool(this.remoteName, params);
    return formatToolResult(result);
  }

  validateParams(params) {
    const errors = [];
    for (const required of this.toolParameters.required || []) {
      if (!(required in (params || {}))) {
        errors.push(`Missing required parameter: ${required}`);
      }
    }
    return errors;
  }

  toSchema() {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: this.parameters,
      },
    };
  }
}

module.exports = {
  name: 'floo',
  version: '1.0.0',
  description:
    'Floo - build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP.',

  initialize: async (context) => {
    const apiKey = process.env.FLOO_KEY;
    if (!apiKey) {
      context.logger.info(
        'Floo plugin loaded but FLOO_KEY is not set; no Floo tools registered. ' +
          'See https://getfloo.com/docs/guides/mcp to get a key.'
      );
      return;
    }

    const url = process.env.FLOO_MCP_URL || DEFAULT_MCP_URL;
    const client = new FlooMcpClient(url, apiKey);
    try {
      await client.initialize();
      const remoteTools = await client.listTools();
      for (const remoteTool of remoteTools) {
        context.tools.register(new FlooTool(client, remoteTool));
      }
      context.logger.info(
        `Floo plugin initialized! ${remoteTools.length} Floo tools are now available (prefixed with "floo_").`
      );
    } catch (error) {
      // A Floo outage or a bad key must not take the agent down with it.
      context.logger.warn(`Floo plugin could not connect to ${url}: ${error.message}`);
    }
  },

  shutdown: async () => {
    console.log('Floo Plugin shutting down...');
  },
};
