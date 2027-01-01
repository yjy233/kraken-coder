import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { canvasFrame, canvasPolicy } from '../client/canvas.js';
import { localImage } from '../tools/images.js';
import { errorText } from '../core/validation.js';
import { AgentServiceError, createAgentService, type AgentServiceOptions } from './agent-service.js';
import type { ApiError, ServerFrame } from './protocol.js';

export interface AgentServerOptions extends Omit<AgentServiceOptions, 'isolated' | 'onActivity' | 'apiKey'> {
  port?: number;
  webRoot?: string;
}
export interface AgentServer {
  /** Loopback HTTP origin for both Web and local API clients. */
  url: string;
  close(): Promise<void>;
}
const fail = (status: number, code: string, message: string): never => { throw new AgentServiceError(status, code, message); };
const BODY_LIMIT = 128_000;
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') fail(415, 'content_type', 'Use application/json');
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') fail(415, 'content_encoding', 'Compressed request bodies are unsupported');
  if (Number(req.headers['content-length'] ?? 0) > BODY_LIMIT) fail(413, 'body_too_large', 'Request body exceeds 128 KB');
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > BODY_LIMIT) fail(413, 'body_too_large', 'Request body exceeds 128 KB');
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'invalid_json', 'Invalid JSON body'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_body', 'Expected a JSON object');
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, 'invalid_body', 'Unexpected request field');
}

/** HTTP and SSE are adapters over the same service used by the desktop worker. */
export async function startAgentServer(options: AgentServerOptions): Promise<AgentServer> {
  const port = options.port ?? 4317;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be between 0 and 65535');
  const service = await createAgentService(options);
  const streams = new Map<ServerResponse, string>();
  let stopping = false, origin = '';
  const webRoot = options.webRoot ?? fileURLToPath(new URL('../../web/', import.meta.url));
  const assets: Record<string, [string, string]> = {
    '/': [join(webRoot, 'index.html'), 'text/html; charset=utf-8'],
    '/index.html': [join(webRoot, 'index.html'), 'text/html; charset=utf-8'],
    '/agents.js': [join(webRoot, 'agents.js'), 'text/javascript; charset=utf-8'],
    '/src/client/agent-trace.js': [fileURLToPath(new URL('../client/agent-trace.js', import.meta.url)), 'text/javascript; charset=utf-8'],
    '/app.js': [join(webRoot, 'app.js'), 'text/javascript; charset=utf-8'],
    '/styles.css': [join(webRoot, 'styles.css'), 'text/css; charset=utf-8'],
    '/conversation.css': [join(webRoot, 'conversation.css'), 'text/css; charset=utf-8'],
    '/kraken-avatar.jpg': [join(webRoot, 'kraken-avatar.jpg'), 'image/jpeg'],
    '/images.js': [fileURLToPath(new URL('../client/images.js', import.meta.url)), 'text/javascript; charset=utf-8'],
    '/canvas.js': [fileURLToPath(new URL('../client/canvas.js', import.meta.url)), 'text/javascript; charset=utf-8'],
    '/client.js': [fileURLToPath(new URL('../client/client.js', import.meta.url)), 'text/javascript; charset=utf-8'],
  };
  for (const name of ['billing', 'canvas-model', 'canvas-widgets', 'canvas-geo', 'canvas-world', 'canvas-chart', 'canvas-graph', 'canvas-viewer']) {
    assets['/' + name + '.js'] = [fileURLToPath(new URL('../client/' + name + '.js', import.meta.url)), 'text/javascript; charset=utf-8'];
  }
  for (const name of ['canvas', 'canvas-geo', 'canvas-chart', 'canvas-graph']) {
    assets['/' + name + '.css'] = [join(webRoot, name + '.css'), 'text/css; charset=utf-8'];
  }
  const frame = (res: ServerResponse, value: ServerFrame): void => {
    // A slow/abandoned consumer must not buffer unbounded tool output or block a turn.
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 1_000_000) { res.destroy(); return; }
    res.write(`data: ${JSON.stringify(value)}\n\n`);
  };
  const server = createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    void (async () => {
      const actualPort = new URL(origin).port;
      const suffix = actualPort ? `:${actualPort}` : '';
      const hosts = new Set([`127.0.0.1${suffix}`, `localhost${suffix}`]);
      if (!req.headers.host || !hosts.has(req.headers.host)) fail(403, 'host_denied', 'Host must match the local server');
      if (req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) fail(403, 'origin_denied', 'Cross-origin requests are not allowed');
      const url = new URL(req.url ?? '/', origin), path = url.pathname;
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'method_not_allowed', 'Use GET');
        if (path === '/canvas-frame.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': canvasPolicy });
          res.end(req.method === 'HEAD' ? undefined : canvasFrame);
          return;
        }
        const asset = Object.hasOwn(assets, path) ? assets[path]! : undefined;
        if (!asset) return fail(404, 'not_found', 'Not found');
        let content: Buffer;
        try { content = await readFile(asset[0]); } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fail(404, 'asset_missing', 'Web assets are missing');
          throw e;
        }
        res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : content); return;
      }
      // Browser subresource requests may omit Origin. Another localhost port is also a separate origin.
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') fail(403, 'origin_denied', 'Cross-origin requests are not allowed');
      if (stopping) fail(503, 'stopping', 'Server is shutting down');
      if (req.method === 'POST' && path === '/api/v1/images') {
        const input = await body(req); fields(input, ['path']);
        if (typeof input.path !== 'string' || !input.path || input.path.length > 4096) return fail(400, 'invalid_image_path', '图片路径无效');
        // Never fetch URLs or follow server-side paths outside the current project.
        const preview = await localImage((await service.info()).workspace, input.path)
          .catch(() => fail(404, 'image_unavailable', '请检查项目内图片的路径和格式，文件不能超过 10 MB。'));
        if (!preview.data) return fail(403, 'image_outside_workspace', 'Web 仅支持预览当前项目中的图片。');
        json(res, 200, preview); return;
      }
      if (req.method === 'GET' && path === '/api/v1/info') { json(res, 200, await service.info()); return; }
      if (req.method === 'GET' && path === '/api/v1/activity') { json(res, 200, service.activity()); return; }
      if (req.method === 'GET' && path === '/api/v1/extensions') { json(res, 200, await service.extensions()); return; }
      if (path === '/api/v1/model-selection' && req.method === 'GET') {
        json(res, 200, await service.modelSelection(url.searchParams.get('provider') ?? undefined)); return;
      }
      if (req.method === 'POST' && path === '/api/v1/model-selection/catalog') {
        json(res, 200, await service.previewModelCatalog(await body(req))); return;
      }
      if (req.method === 'POST' && path === '/api/v1/model-selection') {
        json(res, 200, await service.saveModelSelection(await body(req))); return;
      }
      if (path === '/api/v1/settings') {
        if (req.method === 'GET') { json(res, 200, await service.settings()); return; }
        if (req.method === 'POST') { json(res, 200, await service.updateSettings(await body(req))); return; }
      }
      if (req.method === 'GET' && path === '/api/v1/archives') { json(res, 200, { sessions: await service.archives() }); return; }
      if (path === '/api/v1/sessions') {
        if (req.method === 'GET') { json(res, 200, { sessions: await service.sessions() }); return; }
        if (req.method === 'POST') {
          fields(await body(req), []);
          json(res, 201, { session: await service.createSession() }); return;
        }
      }
      const match = /^\/api\/v1\/sessions\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (!match) return fail(404, 'not_found', 'Unknown API endpoint');
      const id = match[1]!, tail = match[2];
      if (req.method === 'GET' && tail === undefined) { json(res, 200, await service.session(id)); return; }
      if (req.method === 'GET' && tail === 'events') {
        const unsubscribe = service.subscribe(id, value => {
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          }
          frame(res, value);
        });
        streams.set(res, id);
        const heartbeat = setInterval(() => { if (res.destroyed || res.writableEnded) return; if (res.writableLength > 1_000_000) res.destroy(); else res.write(': heartbeat\n\n'); }, 15_000);
        heartbeat.unref();
        res.on('close', () => { clearInterval(heartbeat); streams.delete(res); unsubscribe(); });
        return;
      }
      if (req.method === 'POST' && (tail === 'archive' || tail === 'restore' || tail === 'delete')) {
        const input = await body(req);
        fields(input, tail === 'delete' ? ['confirm'] : []);
        if (tail === 'delete') {
          if (input.confirm !== true) return fail(400, 'confirmation_required', '请确认永久删除此会话');
          await service.deleteSession(id);
        } else if (tail === 'archive') await service.archiveSession(id);
        else await service.restoreSession(id);
        json(res, 200, { ok: true });
        // The service drops subscriptions on mutation. End their SSE streams too
        // so other tabs reconnect and notice that this session has disappeared.
        for (const [stream, sessionId] of streams) if (sessionId === id) stream.end();
        return;
      }
      if (req.method === 'POST' && tail === 'turns') {
        const input = await body(req); fields(input, ['message']);
        json(res, 202, { turn: await service.startTurn(id, input.message) }); return;
      }
      if (req.method === 'POST' && tail === 'agents/actions') {
        const input = await body(req); fields(input, ['turnId', 'agentId', 'action', 'message']);
        json(res, 200, await service.agentAction(id, input.turnId, input.agentId, input.action, input.message)); return;
      }
      if (req.method === 'POST' && tail === 'inputs') {
        const input = await body(req); fields(input, ['turnId', 'kind', 'message']);
        json(res, 202, { input: await service.queueInput(id, input.turnId, input.kind, input.message) }); return;
      }
      if (req.method === 'POST' && tail === 'inputs/resume') {
        fields(await body(req), []);
        json(res, 202, { turn: await service.resumeFollowUps(id) }); return;
      }
      const removal = /^inputs\/([^/]+)\/remove$/.exec(tail ?? '');
      if (req.method === 'POST' && removal) {
        fields(await body(req), []);
        json(res, 200, await service.removeInput(id, removal[1]!)); return;
      }
      const cancellation = /^turns\/([^/]+)\/cancel$/.exec(tail ?? '');
      if (req.method === 'POST' && cancellation) {
        fields(await body(req), []);
        json(res, 200, await service.cancelTurn(id, cancellation[1]!)); return;
      }
      const jobCancel = /^jobs\/([^/]+)\/cancel$/.exec(tail ?? '');
      if (req.method === 'POST' && jobCancel) {
        fields(await body(req), []);
        json(res, 200, await service.cancelJob(id, jobCancel[1]!)); return;
      }
      const question = /^questions\/([^/]+)$/.exec(tail ?? '');
      if (req.method === 'POST' && question) {
        const input = await body(req); fields(input, ['answers']);
        json(res, 200, await service.answerQuestion(id, question[1]!, input.answers)); return;
      }
      const approval = /^approvals\/([^/]+)$/.exec(tail ?? '');
      if (req.method === 'POST' && approval) {
        const input = await body(req); fields(input, ['approved', 'remember']);
        json(res, 200, await service.approve(id, approval[1]!, input.approved, input.remember)); return;
      }
      fail(404, 'not_found', 'Unknown API endpoint or method');
    })().catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      const status = error instanceof AgentServiceError ? error.status : 500;
      const value: ApiError = { error: { code: error instanceof AgentServiceError ? error.code : 'server_error', message: error instanceof AgentServiceError ? error.message : errorText(error) } };
      json(res, status, value);
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolveListening(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not determine server address');
  origin = `http://127.0.0.1:${address.port}`;
  let closing: Promise<void> | undefined;
  return { url: origin, close() {
    return closing ??= (async () => {
      stopping = true;
      await service.close();
      for (const res of streams.keys()) res.end();
      await new Promise<void>((resolveClosed, reject) => { server.close(error => error ? reject(error) : resolveClosed()); server.closeAllConnections(); });
    })();
  } };
}
