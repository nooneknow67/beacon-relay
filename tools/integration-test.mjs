// 集成自测：启动本机 mock 上游 + mock 信标，再拉起真实的 relay 服务，
// 覆盖 建连 / 查询 / 网关双向转换（流式与非流式）/ 工具错误映射 / 删除 / 重启持久化。
// 全程只连 127.0.0.1，不访问外网。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(name) {
  passed += 1;
  console.log('  ok -', name);
}

// ---------------------------------------------------------------------------
// mock 上游（同时提供 beacon、OpenAI、Anthropic 端点）
// ---------------------------------------------------------------------------
const mockRequests = [];
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  mockRequests.push({ method: req.method, url: req.url, headers: req.headers, body });

  const sendJson = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'POST' && req.url === '/beacon') {
    return sendJson(200, {
      code: 0,
      msg: '',
      data: {
        output_value: 'ab'.repeat(64),
        output_value_pqc: 'cd'.repeat(64),
        pulse_index: 424242,
        timestamp: '2026-12-30 08:00:00',
        url: 'http://mock.local/pulse/424242',
        type: 'DI QRNG',
        chsh: 2.02,
        method: 'QPE',
      },
    });
  }

  const lastUserText = () => {
    const list = Array.isArray(body.messages) ? body.messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m && m.role === 'user') {
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) return m.content.map((p) => (p && p.type === 'text' ? p.text : '')).filter(Boolean).join('');
      }
    }
    return '';
  };

  // OpenAI 兼容上游
  if (req.url === '/v1/chat/completions') {
    if (req.headers.authorization !== 'Bearer up-openai-key') {
      return sendJson(401, { error: { message: 'bad openai key', type: 'invalid_request_error' } });
    }
    const text = `echo:${body.model}:${lastUserText()}`;
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s', model: body.model, choices: [{ index: 0, delta: { content: text.slice(0, 5) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s', model: body.model, choices: [{ index: 0, delta: { content: text.slice(5) }, finish_reason: 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s', model: body.model, choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    return sendJson(200, {
      id: 'chatcmpl-m',
      object: 'chat.completion',
      created: 1,
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
    });
  }

  // Anthropic 兼容上游
  if (req.url === '/v1/messages') {
    if (req.headers['x-api-key'] !== 'up-anthropic-key') {
      return sendJson(401, { type: 'error', error: { type: 'authentication_error', message: 'bad anthropic key' } });
    }
    if (!req.headers['anthropic-version']) {
      return sendJson(400, { type: 'error', error: { type: 'invalid_request_error', message: 'missing anthropic-version' } });
    }
    if (typeof body.max_tokens !== 'number') {
      return sendJson(400, { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens required' } });
    }
    const text = `echo:${body.model}:${lastUserText()}`;
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      const ev = (name, obj) => res.write(`event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`);
      ev('message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } });
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
      ev('content_block_stop', { type: 'content_block_stop', index: 0 });
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
      ev('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    return sendJson(200, {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 3 },
    });
  }

  if (req.url === '/v1/messages/count_tokens') {
    if (req.headers['x-api-key'] !== 'up-anthropic-key') {
      return sendJson(401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } });
    }
    return sendJson(200, { input_tokens: 42 });
  }

  return sendJson(404, { error: { message: `mock: not found ${req.url}` } });
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// ---------------------------------------------------------------------------
// 启动 relay 子进程
// ---------------------------------------------------------------------------
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beacon-relay-it-'));
let relayLog = '';
let relayChild = null;
let base = '';

async function spawnRelay(port) {
  relayChild = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: tempDataDir,
      BEACON_ENDPOINT: `http://127.0.0.1:${upstreamPort}/beacon`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relayChild.stdout.on('data', (d) => { relayLog += d; });
  relayChild.stderr.on('data', (d) => { relayLog += d; });

  const start = Date.now();
  while (Date.now() - start < 10000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return;
    } catch {
      // 继续等待
    }
    await sleep(100);
  }
  throw new Error('relay 未能在 10 秒内就绪\n' + relayLog);
}

function stopRelay() {
  return new Promise((resolve) => {
    if (!relayChild) return resolve();
    const child = relayChild;
    relayChild = null;
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 2000);
  });
}

async function api(method, urlPath, body, headers = {}) {
  const res = await fetch(base + urlPath, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 非 JSON 响应（SSE 等）
  }
  return { status: res.status, json, text, headers: res.headers };
}

function parseSSE(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event = null;
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    const dataStr = data.join('\n');
    let json = null;
    try {
      json = JSON.parse(dataStr);
    } catch {
      // 可能是 [DONE]
    }
    events.push({ event, data: dataStr, json });
  }
  return events;
}

// ---------------------------------------------------------------------------
// 测试主流程
// ---------------------------------------------------------------------------
let upstreamPort = 0;

try {
  upstreamPort = await listen(upstream);
  const relayPort = await getFreePort();
  base = `http://127.0.0.1:${relayPort}`;
  await spawnRelay(relayPort);
  console.log('[1] 服务启动与连接管理');

  // 非法建连
  let r = await api('POST', '/api/connections', { upstream_base_url: 'ftp://bad', upstream_api_key: 'x', model_id: 'm', upstream_protocol: 'openai' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, 'INVALID_REQUEST');
  ok('非法上游地址被拒绝（400）');

  r = await api('POST', '/api/connections', { upstream_base_url: 'https://x.test/v1', upstream_api_key: 'k', model_id: 'm', upstream_protocol: 'gemini' });
  assert.equal(r.status, 400);
  ok('非法协议类型被拒绝（400）');

  // 创建 OpenAI 上游连接
  r = await api('POST', '/api/connections', {
    upstream_base_url: `http://127.0.0.1:${upstreamPort}/v1`,
    upstream_api_key: 'up-openai-key',
    model_id: 'gpt-test',
    upstream_protocol: 'openai',
  });
  assert.equal(r.status, 201);
  const key1 = r.json.key;
  const conn1 = r.json.connection;
  assert.match(key1, /^br_[A-Za-z0-9_-]{43}$/);
  assert.match(conn1.id, /^conn_[0-9a-f]{12}$/);
  assert.equal(conn1.model_id, 'gpt-test');
  assert.equal(conn1.upstream_protocol, 'openai');
  assert.ok(conn1.upstream_api_key_masked.includes('••••'));
  assert.equal(conn1.beacon.pulse_index, 424242);
  assert.equal(conn1.beacon.material_sha256.length, 64);
  assert.equal(r.json.key_notice.includes('一次'), true);
  ok('建立连接：信标取值、下发密钥、加密入库');

  // 创建 Anthropic 上游连接
  r = await api('POST', '/api/connections', {
    upstream_base_url: `http://127.0.0.1:${upstreamPort}`,
    upstream_api_key: 'up-anthropic-key',
    model_id: 'claude-test',
    upstream_protocol: 'anthropic',
  });
  assert.equal(r.status, 201);
  const key2 = r.json.key;
  const conn2 = r.json.connection;
  ok('建立 Anthropic 上游连接');

  // 创建一条上游 Key 错误的连接，用于验证错误格式映射
  r = await api('POST', '/api/connections', {
    upstream_base_url: `http://127.0.0.1:${upstreamPort}/v1`,
    upstream_api_key: 'wrong-key',
    model_id: 'bad-model',
    upstream_protocol: 'openai',
  });
  assert.equal(r.status, 201);
  const key3 = r.json.key;
  ok('建立错误凭据连接（用于错误映射测试）');

  // 查询
  r = await api('POST', '/api/connections/lookup', { key: key1 });
  assert.equal(r.status, 200);
  assert.equal(r.json.connection.id, conn1.id);
  assert.equal(r.json.connection.model_id, 'gpt-test');
  ok('凭密钥检索连接');

  r = await api('POST', '/api/connections/lookup', { key: 'br_' + 'A'.repeat(43) });
  assert.equal(r.status, 404);
  ok('不存在的密钥返回 404');

  // 不可修改
  r = await api('PUT', '/api/connections', { key: key1, model_id: 'hacked' });
  assert.equal(r.status, 404);
  ok('没有修改接口（PUT 404）');

  // 磁盘检查
  const disk = fs.readFileSync(path.join(tempDataDir, 'connections.json'), 'utf8');
  assert.equal(disk.includes('up-openai-key'), false);
  assert.equal(disk.includes('up-anthropic-key'), false);
  assert.equal(disk.includes(key1), false);
  assert.equal(disk.includes(key2), false);
  assert.ok(disk.includes(conn1.id));
  assert.ok(disk.includes('"key_hash"'));
  ok('落盘不含明文上游 Key 与明文连接密钥');

  console.log('[2] 同协议直通');

  // OpenAI 入口 → OpenAI 上游（非流式）：model 被改写
  r = await api('POST', '/v1/chat/completions', { model: 'client-ignored', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key1}` });
  assert.equal(r.status, 200);
  assert.equal(r.json.choices[0].message.content, 'echo:gpt-test:hi');
  assert.equal(r.json.model, 'gpt-test');
  const lastOA = [...mockRequests].reverse().find((x) => x.url === '/v1/chat/completions');
  assert.equal(lastOA.body.model, 'gpt-test');
  assert.equal(lastOA.headers.authorization, 'Bearer up-openai-key');
  ok('OpenAI 入口 → OpenAI 上游直通（model 改写）');

  // OpenAI 入口 → OpenAI 上游（流式直通）
  r = await api('POST', '/v1/chat/completions', { model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key1}` });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-type').includes('text/event-stream'));
  assert.ok(r.text.includes('echo:'));
  assert.ok(r.text.includes('data: [DONE]'));
  ok('OpenAI 入口 → OpenAI 上游 SSE 直通');

  // Anthropic 入口 → Anthropic 上游（非流式直通）
  r = await api('POST', '/v1/messages', { model: 'client-ignored', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key2 });
  assert.equal(r.status, 200);
  assert.equal(r.json.type, 'message');
  assert.equal(r.json.content[0].text, 'echo:claude-test:hi');
  const lastAN = [...mockRequests].reverse().find((x) => x.url === '/v1/messages');
  assert.equal(lastAN.body.model, 'claude-test');
  assert.equal(lastAN.headers['x-api-key'], 'up-anthropic-key');
  assert.equal(lastAN.headers['anthropic-version'], '2023-06-01');
  ok('Anthropic 入口 → Anthropic 上游直通（model 改写、anthropic 头透传）');

  // Anthropic 入口缺少 max_tokens → 自动补 4096
  r = await api('POST', '/v1/messages', { model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key2 });
  assert.equal(r.status, 200);
  const lastAN2 = [...mockRequests].reverse().find((x) => x.url === '/v1/messages');
  assert.equal(lastAN2.body.max_tokens, 4096);
  ok('Anthropic 入口缺失 max_tokens 时补默认 4096');

  console.log('[3] 跨协议转换');

  // Anthropic 入口 → OpenAI 上游（非流式）
  r = await api('POST', '/v1/messages', {
    model: 'whatever',
    max_tokens: 64,
    system: 'be sys',
    messages: [{ role: 'user', content: 'hi' }],
  }, { 'x-api-key': key1 });
  assert.equal(r.status, 200);
  assert.equal(r.json.type, 'message');
  assert.equal(r.json.role, 'assistant');
  assert.equal(r.json.content[0].text, 'echo:gpt-test:hi');
  assert.equal(r.json.stop_reason, 'end_turn');
  assert.deepEqual(r.json.usage, { input_tokens: 4, output_tokens: 3 });
  const convReq = [...mockRequests].reverse().find((x) => x.url === '/v1/chat/completions' && x.body.messages?.[0]?.role === 'system');
  assert.ok(convReq);
  assert.equal(convReq.body.model, 'gpt-test');
  assert.equal(convReq.body.max_tokens, 64);
  assert.equal(convReq.body.messages[1].content, 'hi');
  ok('Anthropic 入口 → OpenAI 上游（请求转换 + 响应转回 Anthropic）');

  // Anthropic 入口 → OpenAI 上游（流式）
  r = await api('POST', '/v1/messages', {
    model: 'whatever',
    max_tokens: 50,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }, { 'x-api-key': key1 });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-type').includes('text/event-stream'));
  const evsA = parseSSE(r.text);
  const typesA = evsA.map((e) => e.event);
  assert.equal(typesA[0], 'message_start');
  assert.ok(typesA.includes('content_block_start'));
  assert.ok(typesA.includes('content_block_delta'));
  assert.ok(typesA.includes('content_block_stop'));
  assert.equal(typesA[typesA.length - 1], 'message_stop');
  const textFromDeltas = evsA.filter((e) => e.event === 'content_block_delta').map((e) => e.json.delta.text || '').join('');
  assert.equal(textFromDeltas, 'echo:gpt-test:hi');
  const md = evsA.find((e) => e.event === 'message_delta').json;
  assert.equal(md.delta.stop_reason, 'end_turn');
  assert.equal(md.usage.input_tokens, 4);
  assert.equal(md.usage.output_tokens, 3);
  ok('Anthropic 入口 → OpenAI 上游 SSE（转回 Anthropic 事件流）');

  // OpenAI 入口 → Anthropic 上游（非流式）
  r = await api('POST', '/v1/chat/completions', {
    model: 'client-ignored',
    max_tokens: 80,
    messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
  }, { authorization: `Bearer ${key2}` });
  assert.equal(r.status, 200);
  assert.equal(r.json.object, 'chat.completion');
  assert.equal(r.json.choices[0].message.content, 'echo:claude-test:hi');
  assert.equal(r.json.choices[0].finish_reason, 'stop');
  assert.deepEqual(r.json.usage, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
  const convAN = [...mockRequests].reverse().find((x) => x.url === '/v1/messages' && x.body.system === 'sys');
  assert.ok(convAN);
  assert.equal(convAN.body.model, 'claude-test');
  assert.equal(convAN.body.max_tokens, 80);
  assert.deepEqual(convAN.body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  ok('OpenAI 入口 → Anthropic 上游（请求 system 提取 + 响应转回 OpenAI）');

  // OpenAI 入口 → Anthropic 上游（流式）
  r = await api('POST', '/v1/chat/completions', {
    model: 'client-ignored',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }, { authorization: `Bearer ${key2}` });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('content-type').includes('text/event-stream'));
  const evsB = parseSSE(r.text);
  assert.equal(evsB[evsB.length - 1].data, '[DONE]');
  const chunksB = evsB.slice(0, -1).map((e) => e.json);
  assert.equal(chunksB.every((c) => c.object === 'chat.completion.chunk'), true);
  const contentB = chunksB.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  assert.equal(contentB, 'echo:claude-test:hi');
  const finalB = chunksB[chunksB.length - 1];
  assert.equal(finalB.choices[0].finish_reason, 'stop');
  assert.deepEqual(finalB.usage, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
  ok('OpenAI 入口 → Anthropic 上游 SSE（转回 OpenAI 事件流）');

  console.log('[4] 辅助端点与错误映射');

  // models
  r = await api('GET', '/v1/models', undefined, { authorization: `Bearer ${key1}` });
  assert.equal(r.status, 200);
  assert.equal(r.json.object, 'list');
  assert.equal(r.json.data[0].id, 'gpt-test');
  r = await api('GET', '/v1/models', undefined, { 'x-api-key': key2 });
  assert.equal(r.status, 200);
  assert.equal(r.json.data[0].id, 'claude-test');
  assert.equal(r.json.data[0].type, 'model');
  ok('GET /v1/models 两种协议风格');

  // count_tokens
  r = await api('POST', '/v1/messages/count_tokens', { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key2 });
  assert.equal(r.status, 200);
  assert.equal(r.json.input_tokens, 42);
  r = await api('POST', '/v1/messages/count_tokens', { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key1 });
  assert.equal(r.status, 200);
  assert.ok(typeof r.json.input_tokens === 'number' && r.json.input_tokens > 0);
  ok('count_tokens：Anthropic 上游转发 / OpenAI 上游本地估算');

  // 鉴权失败
  r = await api('POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 401);
  assert.ok(r.json.error && r.json.error.message);
  r = await api('POST', '/v1/messages', { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'not-a-key' });
  assert.equal(r.status, 401);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.type, 'authentication_error');
  ok('缺少 / 无效密钥 → 各自协议风格的 401');

  // 上游错误映射：OpenAI 上游 401 → OpenAI 入口保持形状；Anthropic 入口转成 Anthropic 错误形状
  r = await api('POST', '/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key3}` });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.message, 'bad openai key');
  assert.ok(r.json.error.type);
  r = await api('POST', '/v1/messages', { model: 'x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': key3 });
  assert.equal(r.status, 401);
  assert.equal(r.json.type, 'error');
  assert.equal(r.json.error.message, 'bad openai key');
  assert.equal(r.json.error.type, 'authentication_error');
  ok('上游错误按客户端入口协议映射');

  console.log('[5] 重启持久化与删除');

  // 重启后数据仍在
  await stopRelay();
  const relayPort2 = await getFreePort();
  base = `http://127.0.0.1:${relayPort2}`;
  await spawnRelay(relayPort2);
  r = await api('POST', '/api/connections/lookup', { key: key2 });
  assert.equal(r.status, 200);
  assert.equal(r.json.connection.model_id, 'claude-test');
  ok('重启服务后连接仍可检索');

  // 删除
  r = await api('DELETE', '/api/connections', { key: 'br_' + 'B'.repeat(43) });
  assert.equal(r.status, 404);
  r = await api('DELETE', '/api/connections', { key: key1 });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  r = await api('POST', '/api/connections/lookup', { key: key1 });
  assert.equal(r.status, 404);
  r = await api('POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key1}` });
  assert.equal(r.status, 401);
  ok('删除错误密钥（404）与删除连接后密钥立即失效');

  // 清理剩余连接
  r = await api('DELETE', '/api/connections', { key: key2 });
  assert.equal(r.status, 200);
  r = await api('DELETE', '/api/connections', { key: key3 });
  assert.equal(r.status, 200);
  const afterDisk = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'connections.json'), 'utf8'));
  assert.equal(Object.keys(afterDisk.connections).length, 0);
  ok('全部删除后存储为空');

  console.log(`\n集成自测全部通过：${passed} 项`);
} catch (err) {
  console.error('\n集成自测失败：', err);
  if (relayLog) console.error('\n--- relay 日志 ---\n' + relayLog);
  process.exitCode = 1;
} finally {
  await stopRelay();
  await new Promise((resolve) => upstream.close(() => resolve()));
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
