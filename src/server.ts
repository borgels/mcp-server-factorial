import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FactorialClient, type FactorialClientOptions } from './factorial/client.js';
import { registerTools } from './tools/factorial.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: FactorialClient;
  clientOptions?: FactorialClientOptions;
}

let defaultClient: FactorialClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): FactorialClient {
  defaultClient ??= new FactorialClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'factorial',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new FactorialClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
