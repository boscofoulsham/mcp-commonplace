/**
 * Server version reported to MCP clients (serverInfo). Keep in step with package.json.
 * It is not exported from index.ts: the Workers runtime refuses to start a Worker whose entry module has a named
 * export that is not a function or a handler object.
 */
export const VERSION = "2.0.0";
