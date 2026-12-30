// BEACON RELAY 服务端
// 无登录的 LLM 协议转换网关：连接管理 API + Anthropic / OpenAI 双向协议转换代理。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectionStore } from './src/store.mjs';
import { fetchBeaconRandom } from './src/beacon.mjs';
import {
  generateConnectionKey,
  parseKey,
  hashKeyBytes,
  encryptConfig,
  decryptConfig,
  maskSecret,
} from './src/crypto.mjs';
import * as P from './src/protocol.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 8787;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const BEACON_SOURCE = 'https://randomnessbeacon.com/';
const startedAt = Date.now();

const store = new ConnectionStore(DATA_DIR);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-api-key, content-type, anthropic-version, anthropic-beta',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, obj, extra = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
    ...extra,
  });
  res.end(body);
}

function sendSSEHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...CORS_HEADERS,
  });
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, '请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) throw new HttpError(400, '请求体为空');
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON');
  }
}

function originOf(req) {
  const protoRaw = req.headers['x-forwarded-proto'];
  const proto = (typeof protoRaw === 'string' && protoRaw.split(',')[0].trim()) || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`;
  return `${proto}://${host}`;
}

// ---------------------------------------------------------------------------
// 连接校验与视图
// ---------------------------------------------------------------------------

function validateCreateBody(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: '请求体格式不正确' };
  const rawUrl = typeof body.upstream_base_url === 'string' ? body.upstream_base_url.trim() : '';
  if (!rawUrl) return { ok: false, error: '请填写上游地址' };
  if (rawUrl.length > 2048) return { ok: false, error: '上游地址过长（最多 2048 字符）' };
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: '上游地址不是合法的 URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: '上游地址只支持 http / https' };
  if (url.username || url.password) return { ok: false, error: '上游地址不能包含账号或密码' };

  const apiKey = typeof body.upstream_api_key === 'string' ? body.upstream_api_key.trim() : '';
  if (!apiKey) return { ok: false, error: '请填写上游 API Key' };
  if (apiKey.length > 8192) return { ok: false, error: '上游 API Key 过长' };

  const modelId = typeof body.model_id === 'string' ? body.model_id.trim() : '';
  if (!modelId) return { ok: false, error: '请填写模型 ID' };
  if (modelId.length > 256) return { ok: false, error: '模型 ID 过长（最多 256 字符）' };

  const protocol = body.upstream_protocol;
  if (protocol !== 'openai' && protocol !== 'anthropic') {
    return { ok: false, error: '请选择上游兼容协议（OpenAI 或 Anthropic）' };
  }

  return {
    ok: true,
    value: {
      upstream_base_url: rawUrl.replace(/\/+$/, ''),
      upstream_api_key: apiKey,
      model_id: modelId,
      upstream_protocol: protocol,
    },
  };
}

function resolveConnection(key) {
  const keyBytes = parseKey(key);
  if (!keyBytes) return { status: 'invalid' };
  const keyHash = hashKeyBytes(keyBytes);
  const record = store.get(keyHash);
  if (!record) return { status: 'missing' };
  const config = decryptConfig(record.crypto, {
    keyBytes,
    beaconMaterialHex: record.beacon?.value_hex,
    aad: record.id,
  });
  if (!config) return { status: 'corrupt', record, keyHash };
  return { status: 'ok', record, config, keyBytes, keyHash };
}

function buildPublicView(record, config, req) {
  const origin = originOf(req);
  return {
    id: record.id,
    model_id: config.model_id,
    upstream_base_url: config.upstream_base_url,
    upstream_protocol: config.upstream_protocol,
    upstream_api_key_masked: maskSecret(config.upstream_api_key),
    created_at: record.created_at,
    immutable: true,
    beacon: {
      source: record.beacon?.source || BEACON_SOURCE,
      pulse_index: record.beacon?.pulse_index ?? null,
      timestamp: record.beacon?.timestamp ?? null,
      material_sha256: record.beacon?.material_sha256 || null,
    },
    endpoints: {
      openai_base_url: `${origin}/v1`,
      anthropic_base_url: origin,
      chat_completions_url: `${origin}/v1/chat/completions`,
      messages_url: `${origin}/v1/messages`,
    },
  };
}

// 建连接口限流，避免恶意刷信标
const createHits = new Map();
function checkCreateRate(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const limit = 30;
  const arr = (createHits.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    createHits.set(ip, arr);
    return false;
  }
  arr.push(now);
  createHits.set(ip, arr);
  if (createHits.size > 2000) {
    for (const [k, v] of createHits) {
      if (!v.some((t) => now - t < windowMs)) createHits.delete(k);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// 网站 API：建立 / 查询 / 删除（没有修改接口）
// ---------------------------------------------------------------------------

async function handleApi(req, res, pathname) {
  if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendJson(res, 200, {
      ok: true,
      service: 'beacon-relay',
      beacon_source: BEACON_SOURCE,
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    });
  }

  if (pathname === '/api/connections' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (!checkCreateRate(ip)) {
      return sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: '创建过于频繁，请稍后再试' } });
    }
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: { code: 'INVALID_REQUEST', message: err.message } });
    }
    const parsed = validateCreateBody(body);
    if (!parsed.ok) return sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: parsed.error } });

    let beacon;
    try {
      beacon = await fetchBeaconRandom();
    } catch (err) {
      console.error('[beacon] fetch failed:', err?.cause?.message || err?.message || err);
      return sendJson(res, 502, { error: { code: 'BEACON_UNAVAILABLE', message: '量子信标服务暂不可用，未创建连接，请稍后重试' } });
    }

    const { key, keyBytes, keyHash } = generateConnectionKey(beacon.materialHex);
    const id = 'conn_' + keyHash.slice(0, 12);
    const cryptoBox = encryptConfig(parsed.value, {
      keyBytes,
      beaconMaterialHex: beacon.materialHex,
      aad: id,
    });
    const record = {
      v: 1,
      id,
      key_hash: keyHash,
      created_at: new Date().toISOString(),
      beacon: {
        source: beacon.source,
        pulse_index: beacon.pulseIndex,
        timestamp: beacon.timestamp,
        material_sha256: beacon.materialSha256,
        value_hex: beacon.materialHex,
      },
      crypto: cryptoBox,
    };
    store.add(keyHash, record);
    return sendJson(res, 201, {
      key,
      connection: buildPublicView(record, parsed.value, req),
      key_notice: '连接密钥只下发这一次，服务端不保存明文；请立即妥善保存。',
    });
  }

  if (pathname === '/api/connections/lookup' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: { code: 'INVALID_REQUEST', message: err.message } });
    }
    const key = typeof body?.key === 'string' ? body.key.trim() : '';
    if (!key) return sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: '请输入连接密钥' } });
    const resolved = resolveConnection(key);
    if (resolved.status === 'corrupt') {
      return sendJson(res, 500, { error: { code: 'CONNECTION_CORRUPT', message: '连接数据损坏，无法解密' } });
    }
    if (resolved.status !== 'ok') {
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '没有找到该密钥对应的连接' } });
    }
    return sendJson(res, 200, { connection: buildPublicView(resolved.record, resolved.config, req) });
  }

  if (pathname === '/api/connections' && req.method === 'DELETE') {
    let key = typeof req.headers['x-connection-key'] === 'string' ? req.headers['x-connection-key'].trim() : '';
    if (!key) {
      try {
        const body = await readJson(req);
        key = typeof body?.key === 'string' ? body.key.trim() : '';
      } catch {
        // 无请求体时按缺少密钥处理
      }
    }
    if (!key) return sendJson(res, 400, { error: { code: 'INVALID_REQUEST', message: '请输入连接密钥' } });
    const resolved = resolveConnection(key);
    if (resolved.status !== 'ok' && resolved.status !== 'corrupt') {
      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '没有找到该密钥对应的连接' } });
    }
    store.remove(resolved.keyHash);
    return sendJson(res, 200, { ok: true, deleted: true, id: resolved.record.id });
  }

  return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' } });
}

// ---------------------------------------------------------------------------
// 网关：鉴权与错误格式
// ---------------------------------------------------------------------------

function extractKey(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  return '';
}

function openAIErrorType(status) {
  if (status === 401) return 'invalid_request_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

function openAIError(res, status, message, type, code) {
  const t = type || openAIErrorType(status);
  return sendJson(res, status, { error: { message, type: t, param: null, code: code ?? t } });
}

function anthropicTypeForStatus(status) {
  switch (status) {
    case 400: return 'invalid_request_error';
    case 401: return 'authentication_error';
    case 403: return 'permission_error';
    case 404: return 'not_found_error';
    case 413: return 'request_too_large';
    case 429: return 'rate_limit_error';
    case 529: return 'overloaded_error';
    default: return status >= 500 ? 'api_error' : 'invalid_request_error';
  }
}

function anthropicError(res, status, message, type) {
  return sendJson(res, status, { type: 'error', error: { type: type || anthropicTypeForStatus(status), message } });
}

function extractErrorMessage(text, fallback) {
  if (!text) return fallback;
  try {
    const j = JSON.parse(text);
    const msg = j?.error?.message || j?.message || j?.detail || j?.error?.type;
    if (typeof msg === 'string' && msg) return msg.slice(0, 1000);
  } catch {
    // 非 JSON 错误体，截断原文
  }
  return String(text).slice(0, 500) || fallback;
}

// ---------------------------------------------------------------------------
// 网关：上游地址与请求头
// ---------------------------------------------------------------------------

function upstreamChatUrl(base, protocol, kind = 'chat') {
  let b = base.replace(/\/+$/, '');
  if (protocol === 'openai') {
    if (b.endsWith('/chat/completions')) b = b.slice(0, -'/chat/completions'.length);
    if (!/\/v\d+[a-z0-9.-]*$/i.test(b)) b += '/v1';
    return `${b}/chat/completions`;
  }
  if (b.endsWith('/messages')) b = b.slice(0, -'/messages'.length);
  if (!/\/v1$/i.test(b)) b += '/v1';
  return kind === 'count_tokens' ? `${b}/messages/count_tokens` : `${b}/messages`;
}

function buildUpstreamHeaders(config, ingress, reqHeaders, stream) {
  const headers = {
    'content-type': 'application/json',
    accept: stream ? 'text/event-stream' : 'application/json',
  };
  if (config.upstream_protocol === 'openai') {
    headers.authorization = `Bearer ${config.upstream_api_key}`;
  } else {
    headers['x-api-key'] = config.upstream_api_key;
    const ver = typeof reqHeaders['anthropic-version'] === 'string' && reqHeaders['anthropic-version'].trim()
      ? reqHeaders['anthropic-version'].trim()
      : '2023-06-01';
    headers['anthropic-version'] = ver;
    if (ingress === 'anthropic' && typeof reqHeaders['anthropic-beta'] === 'string' && reqHeaders['anthropic-beta'].trim()) {
      headers['anthropic-beta'] = reqHeaders['anthropic-beta'].trim();
    }
  }
  return headers;
}

// 同协议直通时，只把客户端 model 统一改写为连接配置的模型 ID
function rewriteClientBody(ingress, body, modelId) {
  const out = { ...body, model: modelId };
  if (ingress === 'anthropic' && (out.max_tokens == null || !Number.isFinite(Number(out.max_tokens)))) {
    out.max_tokens = 4096;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 网关：/v1/chat/completions 与 /v1/messages
// ---------------------------------------------------------------------------

async function handleProxy(req, res, ingress) {
  const isOpenAI = ingress === 'openai';
  const fail = (status, message, type, code) => (
    isOpenAI ? openAIError(res, status, message, type, code) : anthropicError(res, status, message, type)
  );

  const key = extractKey(req);
  if (!key) return fail(401, '缺少连接密钥：请使用 Authorization: Bearer <key> 或 x-api-key: <key>', undefined, 'invalid_api_key');
  const resolved = resolveConnection(key);
  if (resolved.status === 'invalid' || resolved.status === 'missing') {
    return fail(401, '连接密钥无效或连接已删除', undefined, 'invalid_api_key');
  }
  if (resolved.status === 'corrupt') return fail(500, '连接数据损坏，无法解密');
  const { config } = resolved;

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return fail(err.status || 400, err.message);
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return fail(400, 'messages 字段缺失或不是数组');
  }

  const stream = !!body.stream;
  const sameProtocol = ingress === config.upstream_protocol;
  let upstreamBody;
  if (sameProtocol) {
    upstreamBody = rewriteClientBody(ingress, body, config.model_id);
  } else if (ingress === 'openai') {
    upstreamBody = P.toAnthropicRequest(P.fromOpenAIRequest(body), { model: config.model_id });
  } else {
    upstreamBody = P.toOpenAIRequest(P.fromAnthropicRequest(body), { model: config.model_id });
  }

  const url = upstreamChatUrl(config.upstream_base_url, config.upstream_protocol);
  const headers = buildUpstreamHeaders(config, ingress, req.headers, stream);
  const aborter = new AbortController();
  const timer = setTimeout(() => aborter.abort(), stream ? 900000 : 600000);
  res.on('close', () => {
    if (!res.writableEnded) aborter.abort();
  });

  let upstreamRes;
  try {
    upstreamRes = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: aborter.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    return fail(502, `上游服务连接失败：${err?.cause?.code || err?.message || 'network error'}`);
  }

  try {
    if (!upstreamRes.ok) {
      const text = await upstreamRes.text().catch(() => '');
      clearTimeout(timer);
      return fail(upstreamRes.status, extractErrorMessage(text, `上游返回 ${upstreamRes.status}`));
    }

    const contentType = upstreamRes.headers.get('content-type') || '';
    const upstreamStreaming = contentType.includes('text/event-stream');

    if (!stream || !upstreamStreaming) {
      const json = await upstreamRes.json().catch(() => null);
      clearTimeout(timer);
      if (!json) return fail(502, '上游返回了无法解析的响应');
      const out = sameProtocol
        ? json
        : isOpenAI
          ? P.anthropicToOpenAIResponse(json, { fallbackModel: config.model_id })
          : P.openAIToAnthropicResponse(json, { fallbackModel: config.model_id });
      return sendJson(res, 200, out);
    }

    sendSSEHeaders(res);
    if (sameProtocol) {
      for await (const chunk of upstreamRes.body) {
        if (res.writableEnded) break;
        res.write(chunk);
      }
    } else {
      const translator = isOpenAI
        ? P.createAnthropicToOpenAIStream({ model: config.model_id })
        : P.createOpenAIToAnthropicStream({ model: config.model_id });
      const decoder = new TextDecoder('utf-8');
      for await (const chunk of upstreamRes.body) {
        if (res.writableEnded) break;
        const text = decoder.decode(chunk, { stream: true });
        for (const piece of translator.push(text)) res.write(piece);
      }
      for (const piece of translator.push(decoder.decode())) res.write(piece);
      for (const piece of translator.end()) res.write(piece);
    }
    if (!res.writableEnded) res.end();
    clearTimeout(timer);
  } catch (err) {
    clearTimeout(timer);
    if (!res.headersSent) return fail(502, `上游流式响应中断：${err?.message || 'stream error'}`);
    if (!res.writableEnded) res.end();
  }
}

// ---------------------------------------------------------------------------
// 网关：/v1/messages/count_tokens 与 /v1/models
// ---------------------------------------------------------------------------

async function handleCountTokens(req, res) {
  const key = extractKey(req);
  if (!key) return anthropicError(res, 401, '缺少连接密钥：请使用 Authorization: Bearer <key> 或 x-api-key: <key>');
  const resolved = resolveConnection(key);
  if (resolved.status === 'invalid' || resolved.status === 'missing') {
    return anthropicError(res, 401, '连接密钥无效或连接已删除');
  }
  if (resolved.status === 'corrupt') return anthropicError(res, 500, '连接数据损坏，无法解密', 'api_error');
  const { config } = resolved;

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return anthropicError(res, err.status || 400, err.message);
  }
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    return anthropicError(res, 400, 'messages 字段缺失或不是数组');
  }

  if (config.upstream_protocol !== 'anthropic') {
    return sendJson(res, 200, { input_tokens: P.estimateInputTokens(body) });
  }

  const url = upstreamChatUrl(config.upstream_base_url, 'anthropic', 'count_tokens');
  const headers = buildUpstreamHeaders(config, 'anthropic', req.headers, false);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const upstreamRes = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, model: config.model_id }),
      signal: controller.signal,
    });
    const text = await upstreamRes.text();
    clearTimeout(timer);
    if (!upstreamRes.ok) {
      return anthropicError(res, upstreamRes.status, extractErrorMessage(text, `上游返回 ${upstreamRes.status}`));
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return anthropicError(res, 502, '上游返回了无法解析的响应', 'api_error');
    }
    return sendJson(res, 200, json);
  } catch (err) {
    clearTimeout(timer);
    return anthropicError(res, 502, `上游服务连接失败：${err?.cause?.code || err?.message || 'network error'}`, 'api_error');
  }
}

async function handleModels(req, res) {
  const key = extractKey(req);
  const wantsAnthropic = !!(req.headers['x-api-key'] && !req.headers.authorization);
  const fail = (status, message) => (
    wantsAnthropic ? anthropicError(res, status, message) : openAIError(res, status, message)
  );
  if (!key) return fail(401, '缺少连接密钥');
  const resolved = resolveConnection(key);
  if (resolved.status !== 'ok') return fail(401, '连接密钥无效或连接已删除');
  const model = resolved.config.model_id;

  if (wantsAnthropic) {
    return sendJson(res, 200, {
      data: [{ type: 'model', id: model, display_name: model, created_at: new Date(0).toISOString() }],
      has_more: false,
      first_id: model,
      last_id: model,
    });
  }
  return sendJson(res, 200, {
    object: 'list',
    data: [{ id: model, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'beacon-relay' }],
  });
}

async function handleGateway(req, res, pathname) {
  if (pathname === '/v1/models') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return openAIError(res, 405, 'Method not allowed');
    return handleModels(req, res);
  }
  if (pathname === '/v1/chat/completions') {
    if (req.method !== 'POST') return openAIError(res, 405, 'Method not allowed');
    return handleProxy(req, res, 'openai');
  }
  if (pathname === '/v1/messages') {
    if (req.method !== 'POST') return anthropicError(res, 405, 'Method not allowed');
    return handleProxy(req, res, 'anthropic');
  }
  if (pathname === '/v1/messages/count_tokens') {
    if (req.method !== 'POST') return anthropicError(res, 405, 'Method not allowed');
    return handleCountTokens(req, res);
  }
  if (pathname.startsWith('/v1/messages')) return anthropicError(res, 404, '接口不存在');
  return openAIError(res, 404, '接口不存在');
}

// ---------------------------------------------------------------------------
// 静态文件与路由
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  const entry = STATIC_FILES[pathname];
  if (!entry) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  fs.readFile(path.join(PUBLIC_DIR, entry.file), (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('500 Internal Server Error');
      return;
    }
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Content-Length': String(data.length),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    const url = new URL(req.url || '/', 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
    if (pathname === '/v1' || pathname.startsWith('/v1/')) return await handleGateway(req, res, pathname);
    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[server] unhandled error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } });
    else if (!res.writableEnded) res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请关闭占用程序或设置 PORT 后重试。`);
  } else {
    console.error('服务启动失败：', err);
  }
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  BEACON RELAY 已启动');
  console.log(`  本机:   http://127.0.0.1:${PORT}`);
  console.log(`  数据:   ${DATA_DIR}`);
  console.log(`  信标:   ${BEACON_SOURCE}`);
  console.log('  按 Ctrl+C 停止');
  console.log('');
});
