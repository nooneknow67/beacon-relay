// 单元自测：加密、信标解析、存储、协议转换（含流式）。不访问网络、不启动服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateConnectionKey,
  parseKey,
  hashKeyBytes,
  encryptConfig,
  decryptConfig,
  maskSecret,
} from '../src/crypto.mjs';
import { fetchBeaconRandom } from '../src/beacon.mjs';
import { ConnectionStore } from '../src/store.mjs';
import * as P from '../src/protocol.mjs';

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log('  ok -', name);
}

// ---------------------------------------------------------------------------
// 1. 加密与密钥
// ---------------------------------------------------------------------------
console.log('[1] crypto');
const beaconHex = 'ab'.repeat(64) + 'cd'.repeat(64);
{
  const gen = generateConnectionKey(beaconHex);
  assert.match(gen.key, /^br_[A-Za-z0-9_-]{43}$/);
  const keyBytes = parseKey(gen.key);
  assert.equal(keyBytes.length, 32);
  assert.equal(hashKeyBytes(keyBytes), gen.keyHash);
  assert.equal(parseKey(gen.key + 'x'), null);
  assert.equal(parseKey('sk-xxx'), null);
  assert.equal(parseKey(gen.key.slice(0, -1) + '!'), null);
  assert.deepEqual(parseKey(gen.key + ' '), keyBytes);

  const payload = { upstream_base_url: 'https://api.example.com/v1', upstream_api_key: 'sk-live-1234567890', model_id: 'm-1', upstream_protocol: 'openai' };
  const box = encryptConfig(payload, { keyBytes, beaconMaterialHex: beaconHex, aad: 'conn_test' });
  assert.ok(box.ciphertext && box.salt && box.iv && box.tag);
  assert.equal(JSON.stringify(box).includes('sk-live'), false);

  ok('密钥派生与格式校验', () => {
    assert.equal(gen.keyHash.length, 64);
  });
  ok('AES-256-GCM 加解密往返', () => {
    const out = decryptConfig(box, { keyBytes, beaconMaterialHex: beaconHex, aad: 'conn_test' });
    assert.deepEqual(out, payload);
  });
  ok('错误密钥 / 错误 AAD / 错误信标值均无法解密', () => {
    const wrongKey = generateConnectionKey(beaconHex).keyBytes;
    assert.equal(decryptConfig(box, { keyBytes: wrongKey, beaconMaterialHex: beaconHex, aad: 'conn_test' }), null);
    assert.equal(decryptConfig(box, { keyBytes, beaconMaterialHex: beaconHex, aad: 'conn_other' }), null);
    assert.equal(decryptConfig(box, { keyBytes, beaconMaterialHex: 'ef'.repeat(128), aad: 'conn_test' }), null);
  });
  ok('Key 脱敏', () => {
    assert.equal(maskSecret('sk-1234567890abcdef'), 'sk-••••cdef');
    assert.equal(maskSecret('short'), 's••••');
  });
}

// ---------------------------------------------------------------------------
// 2. 信标解析（mock fetch）
// ---------------------------------------------------------------------------
console.log('[2] beacon');
await (async () => {
  const sample = {
    code: 0,
    msg: '',
    data: {
      output_value: '11'.repeat(64),
      output_value_pqc: '22'.repeat(64),
      pulse_index: 609341,
      timestamp: '2026-01-01 00:00:00',
      url: 'https://example.invalid/pulse/609341',
      type: 'DI QRNG',
      chsh: 2.019,
      method: 'QPE',
    },
  };
  let calls = 0;
  const beacon = await fetchBeaconRandom({
    endpoint: 'http://mock.invalid/beacon',
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => sample };
    },
  });
  assert.equal(calls, 1);
  assert.equal(beacon.materialHex.length, 256);
  assert.equal(beacon.pulseIndex, 609341);
  assert.equal(beacon.materialSha256.length, 64);
  assert.equal(beacon.materialHex, '11'.repeat(64) + '22'.repeat(64));

  // 首次失败、第二次成功（验证重试）
  let attempts = 0;
  const beacon2 = await fetchBeaconRandom({
    endpoint: 'http://mock.invalid/beacon',
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('network down');
      return { ok: true, status: 200, json: async () => sample };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(beacon2.outputValue.length, 128);
  passed += 1;
  console.log('  ok - 信标响应解析 / 重试');
})();

// ---------------------------------------------------------------------------
// 3. 存储
// ---------------------------------------------------------------------------
console.log('[3] store');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beacon-relay-store-'));
  try {
    const store = new ConnectionStore(dir);
    store.add('hash1', { id: 'conn_1', hello: 'world' });
    assert.equal(store.get('hash1').id, 'conn_1');
    const reopened = new ConnectionStore(dir);
    assert.equal(reopened.get('hash1').hello, 'world');
    assert.equal(reopened.remove('hash1'), true);
    assert.equal(new ConnectionStore(dir).get('hash1'), null);
    passed += 1;
    console.log('  ok - 原子写入与重载 / 删除');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. 请求转换：OpenAI → Anthropic
// ---------------------------------------------------------------------------
console.log('[4] protocol requests');
{
  const openai = {
    model: 'client-model',
    max_tokens: 128,
    temperature: 0.5,
    stop: 'END',
    messages: [
      { role: 'system', content: 'sys prompt' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get', arguments: '{"a":1}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '42' },
      { role: 'user', content: 'thanks' },
    ],
    tools: [{ type: 'function', function: { name: 'get', description: 'd', parameters: { type: 'object', properties: { a: { type: 'number' } } } } }],
    tool_choice: 'auto',
  };
  const ir = P.fromOpenAIRequest(openai);
  const anth = P.toAnthropicRequest(ir, { model: 'claude-target' });

  ok('OpenAI → Anthropic：请求字段与块结构', () => {
    assert.equal(anth.model, 'claude-target');
    assert.equal(anth.system, 'sys prompt');
    assert.equal(anth.max_tokens, 128);
    assert.equal(anth.temperature, 0.5);
    assert.deepEqual(anth.stop_sequences, ['END']);
    assert.equal(anth.tools[0].name, 'get');
    assert.ok(anth.tools[0].input_schema);
    assert.deepEqual(anth.tool_choice, { type: 'auto' });

    assert.equal(anth.messages.length, 3);
    assert.equal(anth.messages[0].role, 'user');
    assert.deepEqual(anth.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });

    assert.equal(anth.messages[1].role, 'assistant');
    assert.equal(anth.messages[1].content[0].type, 'tool_use');
    assert.equal(anth.messages[1].content[0].id, 'call_1');
    assert.deepEqual(anth.messages[1].content[0].input, { a: 1 });

    // tool_result 必须在 user 内容最前面，且后续 user 文本合并入同一条
    assert.equal(anth.messages[2].role, 'user');
    assert.equal(anth.messages[2].content[0].type, 'tool_result');
    assert.equal(anth.messages[2].content[0].tool_use_id, 'call_1');
    assert.equal(anth.messages[2].content[0].content, '42');
    assert.equal(anth.messages[2].content[1].type, 'text');
    assert.equal(anth.messages[2].content[1].text, 'thanks');
  });
}

// ---------------------------------------------------------------------------
// 5. 请求转换：Anthropic → OpenAI
// ---------------------------------------------------------------------------
{
  const anth = {
    model: 'claude-src',
    max_tokens: 512,
    system: [{ type: 'text', text: 'S1' }, { type: 'text', text: 'S2' }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ok' },
          { type: 'tool_use', id: 'toolu_1', name: 'calc', input: { x: 2 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '4' }] },
          { type: 'text', text: 'now' },
        ],
      },
    ],
    tools: [{ name: 'calc', description: 'c', input_schema: { type: 'object', properties: { x: { type: 'number' } } } }],
    tool_choice: { type: 'tool', name: 'calc' },
    stop_sequences: ['STOP'],
    temperature: 0.2,
    top_p: 0.9,
    stream: true,
  };
  const ir = P.fromAnthropicRequest(anth);
  const openai = P.toOpenAIRequest(ir, { model: 'gpt-target' });

  ok('Anthropic → OpenAI：请求字段与消息结构', () => {
    assert.equal(openai.model, 'gpt-target');
    assert.equal(openai.max_tokens, 512);
    assert.equal(openai.stream, true);
    assert.equal(openai.temperature, 0.2);
    assert.equal(openai.top_p, 0.9);
    assert.deepEqual(openai.stop, ['STOP']);
    assert.deepEqual(openai.tool_choice, { type: 'function', function: { name: 'calc' } });
    assert.equal(openai.tools[0].type, 'function');
    assert.equal(openai.tools[0].function.name, 'calc');

    assert.equal(openai.messages[0].role, 'system');
    assert.equal(openai.messages[0].content, 'S1\n\nS2');

    const userMsg = openai.messages[1];
    assert.equal(userMsg.role, 'user');
    assert.equal(userMsg.content[0].text, 'hi');
    assert.equal(userMsg.content[1].type, 'image_url');
    assert.equal(userMsg.content[1].image_url.url, 'data:image/jpeg;base64,BBBB');

    const asst = openai.messages[2];
    assert.equal(asst.role, 'assistant');
    assert.equal(asst.content, 'ok');
    assert.equal(asst.tool_calls[0].id, 'toolu_1');
    assert.equal(asst.tool_calls[0].function.name, 'calc');
    assert.equal(asst.tool_calls[0].function.arguments, '{"x":2}');

    assert.equal(openai.messages[3].role, 'tool');
    assert.equal(openai.messages[3].tool_call_id, 'toolu_1');
    assert.equal(openai.messages[3].content, '4');
    assert.equal(openai.messages[4].role, 'user');
    assert.equal(openai.messages[4].content, 'now');
  });

  ok('同协议字段映射：system 字符串、多轮与 stop_sequence', () => {
    const anth2 = {
      model: 'm',
      max_tokens: 64,
      system: 'plain system',
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'world' }, { role: 'user', content: 'again' }],
    };
    const o = P.toOpenAIRequest(P.fromAnthropicRequest(anth2), { model: 't' });
    assert.equal(o.messages[0].role, 'system');
    assert.equal(o.messages[0].content, 'plain system');
    assert.equal(o.messages.length, 4);
    assert.equal(o.messages[1].content, 'hello');
    assert.equal(P.mapStopToFinish('end_turn'), 'stop');
    assert.equal(P.mapStopToFinish('max_tokens'), 'length');
    assert.equal(P.mapStopToFinish('tool_use'), 'tool_calls');
    assert.equal(P.mapFinishToStop('length'), 'max_tokens');
    assert.equal(P.mapFinishToStop('tool_calls'), 'tool_use');
  });
}

// ---------------------------------------------------------------------------
// 6. 响应转换
// ---------------------------------------------------------------------------
console.log('[5] protocol responses');
ok('Anthropic 响应 → OpenAI 响应', () => {
  const anth = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-x',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'toolu_9', name: 'calc', input: { x: 2 } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 11, output_tokens: 22 },
  };
  const o = P.anthropicToOpenAIResponse(anth, { fallbackModel: 'cm' });
  assert.equal(o.object, 'chat.completion');
  assert.equal(o.model, 'claude-x');
  assert.equal(o.choices[0].message.content, 'hello');
  assert.equal(o.choices[0].finish_reason, 'tool_calls');
  assert.equal(o.choices[0].message.tool_calls[0].id, 'toolu_9');
  assert.equal(o.choices[0].message.tool_calls[0].function.arguments, '{"x":2}');
  assert.deepEqual(o.usage, { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 });
});

ok('OpenAI 响应 → Anthropic 响应', () => {
  const o = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'gpt-x',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: 'hi',
          tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'calc', arguments: '{"x":2}' } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  };
  const a = P.openAIToAnthropicResponse(o, { fallbackModel: 'cm' });
  assert.equal(a.type, 'message');
  assert.equal(a.role, 'assistant');
  assert.equal(a.model, 'gpt-x');
  assert.equal(a.content[0].type, 'text');
  assert.equal(a.content[0].text, 'hi');
  assert.equal(a.content[1].type, 'tool_use');
  assert.equal(a.content[1].id, 'call_9');
  assert.deepEqual(a.content[1].input, { x: 2 });
  assert.equal(a.stop_reason, 'tool_use');
  assert.deepEqual(a.usage, { input_tokens: 3, output_tokens: 4 });
});

// ---------------------------------------------------------------------------
// 7. 流式：OpenAI 上游 → Anthropic 入口
// ---------------------------------------------------------------------------
console.log('[6] streaming OpenAI → Anthropic');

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
    events.push({ event, data: data.join('\n') });
  }
  return events;
}

function runTranslator(translator, input, split = 13) {
  let out = '';
  for (let i = 0; i < input.length; i += split) {
    out += translator.push(input.slice(i, i + split)).join('');
  }
  out += translator.end().join('');
  return out;
}

ok('OpenAI SSE → Anthropic SSE（文本 + 工具调用 + 用量 + 分片）', () => {
  const sse = [
    'data: {"id":"c1","model":"gpt-x","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get","arguments":"{\\"a\\""}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":":1}"}}]}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
    'data: [DONE]\n\n',
  ].join('');

  const translator = P.createOpenAIToAnthropicStream({ model: 'claude-target' });
  const out = runTranslator(translator, sse, 11);
  const events = parseSSE(out);
  const types = events.map((e) => e.event);

  assert.deepEqual(types, [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'content_block_start',
    'content_block_delta',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);

  const start = JSON.parse(events[0].data);
  assert.equal(start.message.role, 'assistant');
  assert.equal(start.message.model, 'gpt-x');

  const textBlock = JSON.parse(events[1].data);
  assert.equal(textBlock.index, 0);
  assert.equal(textBlock.content_block.type, 'text');
  assert.equal(JSON.parse(events[2].data).delta.text, 'Hel');
  assert.equal(JSON.parse(events[3].data).delta.text, 'lo');

  const toolStart = JSON.parse(events[5].data);
  assert.equal(toolStart.index, 1);
  assert.equal(toolStart.content_block.type, 'tool_use');
  assert.equal(toolStart.content_block.id, 'call_a');
  assert.equal(toolStart.content_block.name, 'get');
  assert.equal(JSON.parse(events[6].data).delta.partial_json, '{"a"');
  assert.equal(JSON.parse(events[7].data).delta.partial_json, ':1}');

  const msgDelta = JSON.parse(events[9].data);
  assert.equal(msgDelta.delta.stop_reason, 'tool_use');
  assert.equal(msgDelta.usage.input_tokens, 10);
  assert.equal(msgDelta.usage.output_tokens, 5);
  assert.equal(JSON.parse(events[10].data).type, 'message_stop');
});

// ---------------------------------------------------------------------------
// 8. 流式：Anthropic 上游 → OpenAI 入口
// ---------------------------------------------------------------------------
console.log('[7] streaming Anthropic → OpenAI');

ok('Anthropic SSE → OpenAI SSE（文本 + 工具调用 + 用量 + 分片）', () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_abc","type":"message","role":"assistant","model":"claude-x","content":[],"usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_9","name":"calc","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":2}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":7}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');

  const translator = P.createAnthropicToOpenAIStream({ model: 'gpt-target' });
  const out = runTranslator(translator, sse, 17);
  const events = parseSSE(out);
  const dataEvents = events.map((e) => e.data);
  assert.equal(dataEvents[dataEvents.length - 1], '[DONE]');

  const chunks = dataEvents.slice(0, -1).map((d) => JSON.parse(d));
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks[0].model, 'claude-x');
  assert.equal(chunks[1].choices[0].delta.content, 'Hi');

  const toolChunk = chunks.find((c) => c.choices[0].delta.tool_calls);
  assert.ok(toolChunk);
  const tc = toolChunk.choices[0].delta.tool_calls[0];
  assert.equal(tc.index, 0);
  assert.equal(tc.id, 'toolu_9');
  assert.equal(tc.function.name, 'calc');

  const argsChunk = chunks.find((c) => c.choices[0].delta.tool_calls?.[0]?.function?.arguments);
  assert.ok(argsChunk);
  assert.equal(argsChunk.choices[0].delta.tool_calls[0].function.arguments, '{"x":2}');

  const final = chunks[chunks.length - 1];
  assert.equal(final.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(final.usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 });
  assert.equal(chunks.every((c) => c.object === 'chat.completion.chunk'), true);
});

ok('流式错误事件：上游 error 透传为客户端协议错误', () => {
  const t1 = P.createOpenAIToAnthropicStream({ model: 'x' });
  const out1 = runTranslator(t1, 'data: {"error":{"message":"upstream boom"}}\n\n', 9);
  const ev1 = parseSSE(out1).find((e) => e.event === 'error');
  assert.ok(ev1);
  assert.equal(JSON.parse(ev1.data).error.message, 'upstream boom');

  const t2 = P.createAnthropicToOpenAIStream({ model: 'x' });
  const out2 = runTranslator(t2, 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n', 9);
  assert.match(out2, /"error":\{"message":"busy"/);
  assert.match(out2, /data: \[DONE\]/);
});

console.log(`\n全部通过：${passed} 项`);
