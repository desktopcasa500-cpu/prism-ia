import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { pool } from '../db/pool.js';
import { isPrivateAddress } from './webSearch.js';

const MCP_TIMEOUT = 35_000;
const MAX_TOOL_RESULT = 30_000;
const MAX_TOOLS_PER_SERVER = 128;

function allowedMcpHost(hostname) {
  const hosts = String(process.env.MCP_ALLOWED_HOSTS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  if (process.env.NODE_ENV !== 'production') return true;
  return hosts.includes(String(hostname || '').toLowerCase());
}

function builtinGithubAllowed(userId) {
  const allowed = String(process.env.GITHUB_MCP_ALLOWED_USER_IDS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  return Boolean(allowed.length && allowed.includes(String(userId)));
}

function encryptionKey() {
  const configured = String(process.env.MCP_ENCRYPTION_KEY || '').trim();
  if (!configured) throw new Error('MCP_ENCRYPTION_KEY não configurada');
  return crypto.createHash('sha256').update(configured).digest();
}

export function encryptSecret(value) {
  if (!value) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptSecret(value) {
  if (!value) return '';
  const [ivPart, tagPart, dataPart] = String(value).split('.');
  if (!ivPart || !tagPart || !dataPart) throw new Error('Credencial MCP inválida');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8');
}


async function assertSafeUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('Endpoint MCP inválido'); }
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Endpoint MCP deve usar HTTP ou HTTPS');
  if (url.username || url.password) throw new Error('Credenciais não podem ficar embutidas na URL');
  if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') throw new Error('Endpoints MCP devem usar HTTPS em produção');

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (process.env.NODE_ENV === 'production' && !allowedMcpHost(hostname)) {
    throw new Error('Host MCP não autorizado neste ambiente.');
  }

  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await dns.lookup(hostname, { all: true, verbatim: true }).catch((error) => {
        if (error?.code === 'ENOTFOUND' || error?.code === 'EAI_AGAIN') {
          throw new Error('Não foi possível resolver o endpoint MCP');
        }
        throw error;
      });

  if (!addresses.length) throw new Error('O endpoint MCP não possui endereços de rede.');
  const allowPrivateForDevelopment = process.env.NODE_ENV !== 'production'
    && process.env.MCP_ALLOW_PRIVATE_HOSTS === 'true';
  if (!allowPrivateForDevelopment && (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || addresses.some((entry) => isPrivateAddress(entry.address))
  )) {
    throw new Error('Endpoint MCP local, privado ou reservado bloqueado');
  }
  return { url, addresses };
}

function createPinnedMcpFetch({ url, addresses }) {
  const expectedHostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const dispatcher = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        if (String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase() !== expectedHostname) {
          callback(new Error('O transporte MCP tentou acessar outro host.'));
          return;
        }
        if (options?.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    },
  });

  const fetch = async (input, init = {}) => {
    const requestUrl = input instanceof Request
      ? new URL(input.url)
      : input instanceof URL
        ? input
        : new URL(String(input));
    if (requestUrl.origin !== url.origin) {
      throw new Error('O transporte MCP tentou sair da origem autorizada.');
    }
    return undiciFetch(input, {
      ...init,
      dispatcher,
      redirect: 'error',
    });
  };

  return {
    fetch,
    close: () => dispatcher.close(),
  };
}
function withTimeout(promise, ms = MCP_TIMEOUT) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Servidor MCP demorou demais para responder')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function shortId(id) { return String(id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'server'; }
function sanitizeToolName(name) { return String(name || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'tool'; }

function toolDefinition(server, tool) {
  const modelName = `mcp_${shortId(server.id)}_${sanitizeToolName(tool.name)}`.slice(0, 64);
  return { modelName, serverId: server.id, serverName: server.name, toolName: tool.name, description: String(tool.description || `Ferramenta ${tool.name} do MCP ${server.name}`).slice(0, 1000), inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} } };
}

function normalizeToolResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = content.map((item) => {
    if (item?.type === 'text') return String(item.text || '');
    if (item?.type === 'resource' && item.resource) return JSON.stringify(item.resource);
    return JSON.stringify(item);
  }).filter(Boolean);
  return { text: parts.join('\n').slice(0, MAX_TOOL_RESULT), isError: Boolean(result?.isError) };
}

function transportOptions(token, fetch) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  return {
    authProvider: token ? { token: async () => token } : undefined,
    requestInit: {
      headers,
      redirect: 'error',
    },
    fetch,
    redirectPolicy: 'same-origin',
  };
}

async function connectServer(server) {
  const safeEndpoint = await assertSafeUrl(server.endpoint_url);
  const token = decryptSecret(server.auth_token_encrypted);
  const pinned = createPinnedMcpFetch(safeEndpoint);
  const options = transportOptions(token, pinned.fetch);
  const client = new Client({ name: 'prism-ia', version: '1.3.0' });

  try {
    const transport = new StreamableHTTPClientTransport(safeEndpoint.url, options);
    await withTimeout(client.connect(transport));
    return {
      client,
      transport,
      transportName: 'streamable-http',
      serverName: server.name,
      close: async () => {
        await client.close().catch(() => {});
        await pinned.close().catch(() => {});
      },
    };
  } catch (streamableError) {
    await client.close().catch(() => {});
    const fallbackClient = new Client({ name: 'prism-ia', version: '1.3.0' });
    try {
      const fallbackTransport = new SSEClientTransport(safeEndpoint.url, options);
      await withTimeout(fallbackClient.connect(fallbackTransport));
      return {
        client: fallbackClient,
        transport: fallbackTransport,
        transportName: 'sse',
        serverName: server.name,
        close: async () => {
          await fallbackClient.close().catch(() => {});
          await pinned.close().catch(() => {});
        },
      };
    } catch (sseError) {
      await fallbackClient.close().catch(() => {});
      await pinned.close().catch(() => {});
      throw new Error(`MCP indisponível: ${streamableError?.message || 'HTTP'}; fallback SSE: ${sseError?.message || 'falhou'}`.slice(0, 1000));
    }
  }
}
async function listAllTools(client) {
  const tools = [];
  let cursor;
  do {
    const result = await withTimeout(client.listTools(cursor ? { cursor } : undefined));
    if (Array.isArray(result?.tools)) tools.push(...result.tools);
    cursor = result?.nextCursor || undefined;
    if (tools.length >= MAX_TOOLS_PER_SERVER) break;
  } while (cursor);
  return tools.slice(0, MAX_TOOLS_PER_SERVER);
}

export async function probeMcpServer(server) {
  const connection = await connectServer(server);
  try {
    const tools = await listAllTools(connection.client);
    return { ok: true, transport: connection.transportName, server: connection.serverName, tools: tools.map((tool) => ({ name: tool.name, description: tool.description || '', inputSchema: tool.inputSchema || { type: 'object' } })) };
  } finally { await connection.close().catch(() => {}); }
}

function normalizeServerFilter(serverIds) {
  return [...new Set((Array.isArray(serverIds) ? serverIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
}

export async function createMcpExecutionContext(userId, options = {}) {
  const filter = normalizeServerFilter(options.serverIds);
  const hasFilter = filter.length > 0;
  const uuidIds = filter.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const params = [userId];
  let sql = `SELECT id, name, endpoint_url, auth_token_encrypted, enabled FROM mcp_servers WHERE user_id = $1 AND enabled = TRUE`;
  if (hasFilter) {
    if (!uuidIds.length) sql += ' AND FALSE';
    else { params.push(uuidIds); sql += ` AND id = ANY($${params.length}::uuid[])`; }
  }
  sql += ' ORDER BY created_at ASC';
  const saved = await pool.query(sql, params);
  const servers = [...saved.rows];
  const githubToken = process.env.GITHUB_MCP_TOKEN || process.env.GITHUB_TOKEN;
  if (
    githubToken &&
    builtinGithubAllowed(userId) &&
    (!hasFilter || filter.includes('builtin-github'))
  ) {
    servers.push({
      id: 'builtin-github',
      name: 'GitHub',
      endpoint_url: process.env.GITHUB_MCP_URL || 'https://api.githubcopilot.com/mcp/',
      auth_token_encrypted: encryptSecret(githubToken),
      enabled: true,
      builtin: true,
    });
  }

  const results = await Promise.allSettled(servers.map(async (server) => ({ server, connection: await connectServer(server) })));
  const toolResults = await Promise.all(results.map(async (entry) => {
    if (entry.status === 'rejected') return { server: null, error: entry.reason };
    try { return { ...entry.value, rawTools: await listAllTools(entry.value.connection.client) }; }
    catch (error) { await entry.value.connection.close().catch(() => {}); return { ...entry.value, error }; }
  }));

  const connections = [];
  const registry = new Map();
  const errors = [];
  for (const entry of toolResults) {
    if (entry.error) { errors.push({ server: entry.server?.name || 'MCP', message: entry.error?.message || 'Falha ao conectar ao MCP' }); continue; }
    const tools = (entry.rawTools || []).map((tool) => toolDefinition(entry.server, tool));
    tools.forEach((tool) => registry.set(tool.modelName, { ...tool, client: entry.connection.client }));
    connections.push(entry.connection);
  }

  async function execute(modelName, args = {}) {
    const tool = registry.get(modelName);
    if (!tool) throw new Error(`Ferramenta MCP não encontrada: ${modelName}`);
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const result = await withTimeout(tool.client.callTool({ name: tool.toolName, arguments: safeArgs }));
    return normalizeToolResult(result);
  }

  async function close() { await Promise.allSettled(connections.map((connection) => connection.close())); }

  return { tools: [...registry.values()].map(({ client, ...tool }) => tool), execute, close, errors };
}

export async function getMcpServers(userId) {
  const result = await pool.query(`SELECT id, name, endpoint_url, enabled, created_at, updated_at FROM mcp_servers WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
  return result.rows;
}
