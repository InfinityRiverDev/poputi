import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const HACKATHON_MCP_ENDPOINT = 'https://mcp.yookassa.ru/hackathon';
export const DEFAULT_ALLOWED_TOOLS = ['create_payment', 'get_payment', 'get_payments', 'create_invoice', 'get_invoice', 'get_receipts', 'get_refund', 'get_refunds'] as const;
const MUTATIONS = new Set(['create_payment', 'create_invoice', 'create_refund']);
export type ToolArguments = Record<string, unknown>;
export interface ToolSchema { name: string; inputSchema: Record<string, unknown>; [key: string]: unknown }
export interface NormalizedToolResult<T = unknown> { data: T; content: unknown[]; isError: boolean }
export interface McpSession {
  listTools(options?: { cursor?: string }): Promise<{ tools: ToolSchema[]; nextCursor?: string }>;
  callTool(request: { name: string; arguments: ToolArguments }, options: { signal: AbortSignal; timeout: number }): Promise<unknown>;
  close(): Promise<void>;
}
export class McpIntegrationError extends Error {
  constructor(public code: 'CONFIGURATION' | 'TOOL_BLOCKED' | 'TIMEOUT' | 'CONNECTION_FAILED' | 'TOOL_FAILED' | 'AUTOPAYMENT_BLOCKED', message: string, public outcomeUnknown = false) { super(message); this.name = 'McpIntegrationError'; }
}
export function normalizeToolResult<T = unknown>(raw: unknown): NormalizedToolResult<T> {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const content = Array.isArray(r.content) ? r.content : [];
  let data: unknown = r.structuredContent;
  if (data === undefined) {
    const texts = content.filter((c): c is { type: string; text: string } => !!c && typeof c === 'object' && (c as any).type === 'text' && typeof (c as any).text === 'string').map(c => c.text);
    const parsed = texts.map(t => { try { return JSON.parse(t) as unknown; } catch { return t; } });
    data = parsed.length === 1 ? parsed[0] : parsed;
  }
  return { data: data as T, content, isError: r.isError === true };
}

export interface YooKassaMcpOptions {
  token: string;
  endpoint?: string;
  timeoutMs?: number;
  allowedTools?: readonly string[];
  /** Isolated test seam: factory must create a session scoped to these options. */
  sessionFactory?: () => Promise<McpSession>;
}
/** One instance per selected merchant credential. Never share mutable tenant context. */
export class YooKassaMcpClient {
  private readonly allowed: Set<string>;
  private readonly timeoutMs: number;
  private session?: McpSession;
  private connecting?: Promise<McpSession>;
  private readonly factory: () => Promise<McpSession>;

  constructor(options: YooKassaMcpOptions) {
    if (!options.token?.trim()) throw new McpIntegrationError('CONFIGURATION', 'MCP token is required');
    const endpoint = options.endpoint ?? HACKATHON_MCP_ENDPOINT;
    if (endpoint !== HACKATHON_MCP_ENDPOINT) throw new McpIntegrationError('CONFIGURATION', 'Only the hackathon MCP endpoint is enabled');
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new McpIntegrationError('CONFIGURATION', 'Invalid MCP timeout');
    this.allowed = new Set(options.allowedTools ?? DEFAULT_ALLOWED_TOOLS);
    this.factory = options.sessionFactory ?? (async () => {
      const client = new Client({ name: 'poputi', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${options.token}` } } });
      try { await client.connect(transport); } catch { await client.close().catch(() => {}); throw new McpIntegrationError('CONNECTION_FAILED', 'MCP connection failed'); }
      return {
        listTools: cursor => client.listTools(cursor) as Promise<{ tools: ToolSchema[]; nextCursor?: string }>,
        callTool: (request, config) => client.callTool(request, undefined, config),
        close: () => client.close(),
      };
    });
  }
  private async connected(): Promise<McpSession> {
    if (this.session) return this.session;
    if (!this.connecting) {
      let abandoned = false;
      const pending = this.factory().then(async s => {
        if (abandoned) { await s.close().catch(() => {}); throw new McpIntegrationError('TIMEOUT', 'MCP connection completed after timeout'); }
        return s;
      });
      this.connecting = this.withTimeout(pending, false).then(s => (this.session = s)).catch(e => { abandoned = true; throw e; }).finally(() => { this.connecting = undefined; });
    }
    return this.connecting;
  }
  private async withTimeout<T>(operation: Promise<T>, mutation: boolean, abort?: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<T>((_, reject) => { timer = setTimeout(() => { abort?.abort(); reject(new McpIntegrationError('TIMEOUT', 'MCP operation timed out', mutation)); }, this.timeoutMs); })]);
    } catch (e) {
      if (e instanceof McpIntegrationError) throw e;
      throw new McpIntegrationError('CONNECTION_FAILED', 'MCP operation failed; verify state before retrying', mutation);
    } finally { clearTimeout(timer); }
  }
  async listTools(): Promise<ToolSchema[]> {
    const session = await this.connected();
    const tools: ToolSchema[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await this.withTimeout(session.listTools(cursor ? { cursor } : undefined), false);
      tools.push(...page.tools.filter(t => this.allowed.has(t.name)));
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new McpIntegrationError('TOOL_FAILED', 'Invalid MCP pagination');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tools;
  }
  async callTool<T = unknown>(name: string, args: ToolArguments): Promise<NormalizedToolResult<T>> {
    if (!this.allowed.has(name)) throw new McpIntegrationError('TOOL_BLOCKED', 'MCP tool is not allowed');
    if (name === 'create_payment' && (args.payment_method_id || (args.save_payment_method && args.save_payment_method !== 'none'))) throw new McpIntegrationError('AUTOPAYMENT_BLOCKED', 'Stored payment methods and automatic charges are disabled');
    const session = await this.connected();
    const abort = new AbortController();
    try {
      const raw = await this.withTimeout(session.callTool({ name, arguments: args }, { signal: abort.signal, timeout: this.timeoutMs }), MUTATIONS.has(name), abort);
      const result = normalizeToolResult<T>(raw);
      if (result.isError) throw new McpIntegrationError('TOOL_FAILED', 'MCP tool rejected operation', MUTATIONS.has(name));
      return result;
    } catch (e) {
      // No replay: even a lost response may already have created a payment.
      if (this.session === session) this.session = undefined;
      await session.close().catch(() => {});
      throw e;
    }
  }
  createPayment<T = unknown>(args: ToolArguments) { return this.callTool<T>('create_payment', args); }
  getPayment<T = unknown>(id: string) { return this.callTool<T>('get_payment', { id }); }
  getReceipts<T = unknown>(args: ToolArguments) { return this.callTool<T>('get_receipts', args); }
  createInvoice<T = unknown>(args: ToolArguments) { return this.callTool<T>('create_invoice', args); }
  getInvoice<T = unknown>(id: string) { return this.callTool<T>('get_invoice', { id }); }
  createRefund<T = unknown>(args: ToolArguments) { return this.callTool<T>('create_refund', args); }
  getRefund<T = unknown>(id: string) { return this.callTool<T>('get_refund', { id }); }
  async close() { const session = this.session; this.session = undefined; await session?.close(); }
}
