// 协议转换层：Anthropic Messages API ⇄ OpenAI Chat Completions API
// 以 Anthropic 形态的 IR 为规范表示：文本 / 图片 / tool_use / tool_result 块，
// 支持非流式与 SSE 流式双向转换。
import { randomBytes } from 'node:crypto';

const genId = (prefix) => prefix + randomBytes(12).toString('hex');

function safeJsonParse(text, fallback) {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function parseToolArgs(text) {
  const v = safeJsonParse(text, null);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function toIntOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

// OpenAI 的 tool_call id 进入 Anthropic 时需要满足 ^[a-zA-Z0-9_-]+$
function sanitizeToolId(id) {
  const s = String(id ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return s || genId('toolu_');
}

export function mapFinishToStop(finish) {
  switch (finish) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'end_turn';
    case 'stop':
    default:
      return 'end_turn';
  }
}

export function mapStopToFinish(stop) {
  switch (stop) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
    default:
      return 'stop';
  }
}

// ---------------------------------------------------------------------------
// 请求：OpenAI → IR
// ---------------------------------------------------------------------------

function imageUrlToBlock(url) {
  if (typeof url !== 'string' || !url) return null;
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  return { type: 'image', source: { type: 'url', url } };
}

function openAIContentToBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const block = imageUrlToBlock(url);
      if (block) blocks.push(block);
    }
    // input_audio / file 等类型无对应语义，忽略
  }
  return blocks;
}

function normalizeMessages(messages) {
  const out = [];
  for (const m of messages) {
    const blocks = m.blocks.filter((b) => !(b.type === 'text' && !b.text));
    if (!blocks.length) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.blocks.push(...blocks);
    else out.push({ role: m.role, blocks: [...blocks] });
  }
  return out;
}

export function fromOpenAIRequest(body) {
  const systemParts = [];
  const messages = [];

  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      const txt = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (p && p.type === 'text' ? p.text : '')).filter(Boolean).join('\n')
          : '';
      if (txt) systemParts.push(txt);
    } else if (role === 'user') {
      const blocks = openAIContentToBlocks(m.content);
      if (blocks.length) messages.push({ role: 'user', blocks });
    } else if (role === 'assistant') {
      const blocks = [];
      if (typeof m.content === 'string') {
        if (m.content) blocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        blocks.push(...openAIContentToBlocks(m.content));
      }
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const fn = tc?.function || {};
        blocks.push({
          type: 'tool_use',
          id: tc?.id || genId('call_'),
          name: fn.name || 'function',
          input: parseToolArgs(fn.arguments),
        });
      }
      if (m.function_call) {
        blocks.push({
          type: 'tool_use',
          id: genId('call_'),
          name: m.function_call.name || 'function',
          input: parseToolArgs(m.function_call.arguments),
        });
      }
      if (blocks.length) messages.push({ role: 'assistant', blocks });
    } else if (role === 'tool' || role === 'function') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id || m.name || 'unknown',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      };
      // 连续的 tool 结果合并进同一条 user 消息
      const last = messages[messages.length - 1];
      if (last && last.role === 'user' && last.blocks.every((b) => b.type === 'tool_result')) last.blocks.push(block);
      else messages.push({ role: 'user', blocks: [block] });
    }
  }

  const tools = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      const fn = t?.type === 'function' ? t.function : (t?.function || t);
      if (fn && fn.name) {
        tools.push({
          name: fn.name,
          description: fn.description || '',
          input_schema: fn.parameters || fn.input_schema || { type: 'object', properties: {} },
        });
      }
    }
  }
  if (Array.isArray(body.functions)) {
    for (const fn of body.functions) {
      if (fn?.name) {
        tools.push({
          name: fn.name,
          description: fn.description || '',
          input_schema: fn.parameters || { type: 'object', properties: {} },
        });
      }
    }
  }

  let toolChoice;
  const tc = body.tool_choice;
  if (tc === 'auto') toolChoice = { type: 'auto' };
  else if (tc === 'none') toolChoice = { type: 'none' };
  else if (tc === 'required') toolChoice = { type: 'any' };
  else if (tc && typeof tc === 'object') {
    const name = tc.type === 'function' ? (tc.function?.name || tc.name) : (tc.name || null);
    if (name) toolChoice = { type: 'tool', name };
  }

  const stopRaw = body.stop ?? body.stop_sequences;
  const stopSequences = typeof stopRaw === 'string'
    ? [stopRaw]
    : Array.isArray(stopRaw) ? stopRaw.filter((s) => typeof s === 'string') : [];

  return {
    system: systemParts.length ? systemParts.join('\n\n') : '',
    messages: normalizeMessages(messages),
    tools,
    tool_choice: toolChoice,
    max_tokens: toIntOrNull(body.max_completion_tokens ?? body.max_tokens),
    temperature: typeof body.temperature === 'number' ? body.temperature : null,
    top_p: typeof body.top_p === 'number' ? body.top_p : null,
    stop_sequences: stopSequences,
    stream: !!body.stream,
  };
}

// ---------------------------------------------------------------------------
// 请求：Anthropic → IR
// ---------------------------------------------------------------------------

function anthropicContentToBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') {
      if (typeof b.text === 'string' && b.text) blocks.push({ type: 'text', text: b.text });
    } else if (b.type === 'image') {
      if (b.source) blocks.push({ type: 'image', source: b.source });
    } else if (b.type === 'tool_use') {
      blocks.push({
        type: 'tool_use',
        id: b.id || genId('toolu_'),
        name: b.name || 'tool',
        input: b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input : {},
      });
    } else if (b.type === 'tool_result') {
      let inner;
      if (typeof b.content === 'string') inner = b.content;
      else if (Array.isArray(b.content)) {
        inner = b.content
          .map((x) => {
            if (x && x.type === 'text' && typeof x.text === 'string') return { type: 'text', text: x.text };
            if (x && x.type === 'image' && x.source) return { type: 'image', source: x.source };
            return null;
          })
          .filter(Boolean);
      } else inner = '';
      const tr = { type: 'tool_result', tool_use_id: b.tool_use_id || 'unknown', content: inner };
      if (b.is_error) tr.is_error = true;
      blocks.push(tr);
    }
    // thinking / redacted_thinking / document 等对 OpenAI 上游无对应语义，忽略
  }
  return blocks;
}

export function fromAnthropicRequest(body) {
  let system = '';
  if (typeof body.system === 'string') system = body.system;
  else if (Array.isArray(body.system)) {
    system = body.system.map((b) => (b && b.type === 'text' ? b.text : '')).filter(Boolean).join('\n\n');
  }

  const messages = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const blocks = anthropicContentToBlocks(m.content);
    if (blocks.length) messages.push({ role: m.role, blocks });
  }

  const tools = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t !== 'object' || !t.name) continue;
    // 跳过 Anthropic 内置工具（带 type 且非 custom），只转换自定义工具
    if (t.type && t.type !== 'custom' && !t.input_schema) continue;
    tools.push({
      name: t.name,
      description: t.description || '',
      input_schema: t.input_schema || { type: 'object', properties: {} },
    });
  }

  let toolChoice;
  const tc = body.tool_choice;
  if (tc && typeof tc === 'object') {
    if (tc.type === 'auto' || tc.type === 'any' || tc.type === 'none') toolChoice = { type: tc.type };
    else if (tc.type === 'tool' && tc.name) toolChoice = { type: 'tool', name: tc.name };
  }

  return {
    system,
    messages: normalizeMessages(messages),
    tools,
    tool_choice: toolChoice,
    max_tokens: toIntOrNull(body.max_tokens),
    temperature: typeof body.temperature === 'number' ? body.temperature : null,
    top_p: typeof body.top_p === 'number' ? body.top_p : null,
    stop_sequences: Array.isArray(body.stop_sequences) ? body.stop_sequences.filter((s) => typeof s === 'string') : [],
    stream: !!body.stream,
  };
}

// ---------------------------------------------------------------------------
// 请求：IR → OpenAI
// ---------------------------------------------------------------------------

function imageSourceToUrl(source) {
  if (!source) return '';
  if (source.type === 'base64') return `data:${source.media_type || 'image/png'};base64,${source.data || ''}`;
  if (source.type === 'url') return source.url || '';
  return '';
}

function toolResultContentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b.type === 'text' ? b.text || '' : b.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

function blocksToOpenAIContent(blocks) {
  if (blocks.every((b) => b.type === 'text')) return blocks.map((b) => b.text).join('');
  return blocks
    .map((b) => {
      if (b.type === 'text') return { type: 'text', text: b.text };
      if (b.type === 'image') return { type: 'image_url', image_url: { url: imageSourceToUrl(b.source) } };
      return null;
    })
    .filter(Boolean);
}

export function toOpenAIRequest(ir, { model }) {
  const messages = [];
  if (ir.system) messages.push({ role: 'system', content: ir.system });

  for (const m of ir.messages) {
    if (m.role === 'assistant') {
      const texts = m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const toolUses = m.blocks.filter((b) => b.type === 'tool_use');
      if (!texts && !toolUses.length) continue;
      const msg = { role: 'assistant', content: texts || (toolUses.length ? null : '') };
      if (toolUses.length) {
        msg.tool_calls = toolUses.map((tu) => ({
          id: sanitizeToolId(tu.id),
          type: 'function',
          function: { name: tu.name, arguments: JSON.stringify(tu.input ?? {}) },
        }));
      }
      messages.push(msg);
    } else {
      const toolResults = m.blocks.filter((b) => b.type === 'tool_result');
      const others = m.blocks.filter((b) => b.type !== 'tool_result');
      for (const tr of toolResults) {
        messages.push({
          role: 'tool',
          tool_call_id: sanitizeToolId(tr.tool_use_id),
          content: toolResultContentToText(tr.content),
        });
      }
      if (others.length) messages.push({ role: 'user', content: blocksToOpenAIContent(others) });
    }
  }

  const req = { model, messages };
  if (ir.max_tokens != null) req.max_tokens = ir.max_tokens;
  if (ir.temperature != null) req.temperature = ir.temperature;
  if (ir.top_p != null) req.top_p = ir.top_p;
  if (ir.stop_sequences?.length) req.stop = ir.stop_sequences.slice(0, 4);
  if (ir.tools?.length) {
    req.tools = ir.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } },
    }));
    if (ir.tool_choice) {
      if (ir.tool_choice.type === 'auto') req.tool_choice = 'auto';
      else if (ir.tool_choice.type === 'any') req.tool_choice = 'required';
      else if (ir.tool_choice.type === 'none') req.tool_choice = 'none';
      else if (ir.tool_choice.type === 'tool') req.tool_choice = { type: 'function', function: { name: ir.tool_choice.name } };
    }
  }
  if (ir.stream) req.stream = true;
  return req;
}

// ---------------------------------------------------------------------------
// 请求：IR → Anthropic
// ---------------------------------------------------------------------------

function blocksToAnthropicContent(blocks) {
  // Anthropic 要求 tool_result 位于 user 消息内容的最前面
  const ordered = [...blocks.filter((b) => b.type === 'tool_result'), ...blocks.filter((b) => b.type !== 'tool_result')];
  const out = [];
  for (const b of ordered) {
    if (b.type === 'text') {
      if (b.text) out.push({ type: 'text', text: b.text });
    } else if (b.type === 'image') {
      const s = b.source || {};
      if (s.type === 'base64' && s.data) {
        out.push({ type: 'image', source: { type: 'base64', media_type: s.media_type || 'image/png', data: s.data } });
      } else if (s.type === 'url' && s.url) {
        out.push({ type: 'image', source: { type: 'url', url: s.url } });
      }
    } else if (b.type === 'tool_use') {
      out.push({ type: 'tool_use', id: sanitizeToolId(b.id), name: b.name, input: b.input ?? {} });
    } else if (b.type === 'tool_result') {
      let content;
      if (typeof b.content === 'string') content = b.content;
      else if (Array.isArray(b.content)) {
        content = b.content
          .map((x) => {
            if (x.type === 'text' && x.text) return { type: 'text', text: x.text };
            if (x.type === 'image' && x.source?.type === 'base64' && x.source.data) {
              return { type: 'image', source: { type: 'base64', media_type: x.source.media_type || 'image/png', data: x.source.data } };
            }
            if (x.type === 'image' && x.source?.type === 'url' && x.source.url) {
              return { type: 'image', source: { type: 'url', url: x.source.url } };
            }
            return null;
          })
          .filter(Boolean);
        if (!content.length) content = '';
      } else content = '';
      const tr = { type: 'tool_result', tool_use_id: sanitizeToolId(b.tool_use_id), content };
      if (b.is_error) tr.is_error = true;
      out.push(tr);
    }
  }
  return out;
}

export function toAnthropicRequest(ir, { model }) {
  const req = {
    model,
    max_tokens: ir.max_tokens ?? 4096,
    messages: ir.messages.map((m) => ({ role: m.role, content: blocksToAnthropicContent(m.blocks) })),
  };
  if (ir.system) req.system = ir.system;
  if (ir.temperature != null) req.temperature = ir.temperature;
  if (ir.top_p != null) req.top_p = ir.top_p;
  if (ir.stop_sequences?.length) req.stop_sequences = ir.stop_sequences;
  if (ir.tools?.length) {
    req.tools = ir.tools.map((t) => ({
      name: t.name,
      description: t.description || '',
      input_schema: t.input_schema || { type: 'object', properties: {} },
    }));
    if (ir.tool_choice) {
      if (ir.tool_choice.type === 'auto' || ir.tool_choice.type === 'any' || ir.tool_choice.type === 'none') {
        req.tool_choice = { type: ir.tool_choice.type };
      } else if (ir.tool_choice.type === 'tool') {
        req.tool_choice = { type: 'tool', name: ir.tool_choice.name };
      }
    }
  }
  if (ir.stream) req.stream = true;
  return req;
}

// ---------------------------------------------------------------------------
// 非流式响应
// ---------------------------------------------------------------------------

export function anthropicToOpenAIResponse(msg, { fallbackModel } = {}) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  let text = '';
  const toolCalls = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') text += b.text || '';
    else if (b.type === 'tool_use') {
      toolCalls.push({
        id: b.id || genId('call_'),
        type: 'function',
        function: { name: b.name || 'tool', arguments: JSON.stringify(b.input ?? {}) },
      });
    }
  }
  const message = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const input = msg?.usage?.input_tokens ?? 0;
  const output = msg?.usage?.output_tokens ?? 0;
  return {
    id: 'chatcmpl-' + randomBytes(12).toString('hex'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: msg?.model || fallbackModel,
    choices: [{
      index: 0,
      message,
      finish_reason: mapStopToFinish(msg?.stop_reason || (toolCalls.length ? 'tool_use' : 'end_turn')),
    }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  };
}

export function openAIToAnthropicResponse(json, { fallbackModel } = {}) {
  const choice = json?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.content === 'string' && msg.content) {
    content.push({ type: 'text', text: msg.content });
  } else if (Array.isArray(msg.content)) {
    const txt = msg.content.map((p) => (p && p.type === 'text' ? p.text : '')).filter(Boolean).join('');
    if (txt) content.push({ type: 'text', text: txt });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    content.push({
      type: 'tool_use',
      id: tc.id || genId('toolu_'),
      name: tc.function?.name || 'tool',
      input: parseToolArgs(tc.function?.arguments),
    });
  }
  if (msg.function_call) {
    content.push({
      type: 'tool_use',
      id: genId('toolu_'),
      name: msg.function_call.name || 'tool',
      input: parseToolArgs(msg.function_call.arguments),
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  const input = json?.usage?.prompt_tokens ?? 0;
  const output = json?.usage?.completion_tokens ?? 0;
  const hasToolUse = content.some((b) => b.type === 'tool_use');
  const stopReason = choice.finish_reason ? mapFinishToStop(choice.finish_reason) : (hasToolUse ? 'tool_use' : 'end_turn');

  return {
    id: 'msg_' + randomBytes(12).toString('hex'),
    type: 'message',
    role: 'assistant',
    model: json?.model || fallbackModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: input, output_tokens: output },
  };
}

// ---------------------------------------------------------------------------
// SSE 解析
// ---------------------------------------------------------------------------

function parseSSEBlock(raw) {
  let event = null;
  const dataLines = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const sep = line.indexOf(':');
    const field = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? '' : line.slice(sep + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value.trim();
    else if (field === 'data') dataLines.push(value);
  }
  if (!dataLines.length && !event) return null;
  return { event, data: dataLines.join('\n') };
}

class SSEReader {
  constructor() {
    this.buf = '';
  }

  push(text) {
    this.buf += text;
    this.buf = this.buf.replace(/\r\n/g, '\n');
    const events = [];
    let idx;
    while ((idx = this.buf.indexOf('\n\n')) !== -1) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      const ev = parseSSEBlock(raw);
      if (ev) events.push(ev);
    }
    return events;
  }

  flush() {
    const events = [];
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) {
      const ev = parseSSEBlock(rest);
      if (ev) events.push(ev);
    }
    return events;
  }
}

// ---------------------------------------------------------------------------
// 流式：OpenAI 上游 SSE → Anthropic 入口 SSE
// ---------------------------------------------------------------------------

export function createOpenAIToAnthropicStream({ model }) {
  const msgId = 'msg_' + randomBytes(12).toString('hex');
  const reader = new SSEReader();
  let out = [];
  let sentStart = false;
  let finished = false;
  let nextBlock = 0;
  let active = null; // { index, type: 'text' | 'tool_use', toolKey? }
  const toolBlocks = new Map(); // OpenAI tool_call index → { index, id, name }
  let finishReason = null;
  let resolvedModel = model;
  let sawTool = false;
  let usage = { input: 0, output: 0 };

  const emit = (name, data) => {
    out.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const ensureStart = () => {
    if (sentStart) return;
    sentStart = true;
    emit('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: resolvedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  };

  const closeActive = () => {
    if (!active) return;
    emit('content_block_stop', { type: 'content_block_stop', index: active.index });
    active = null;
  };

  const openText = () => {
    if (active && active.type === 'text') return;
    closeActive();
    const index = nextBlock++;
    emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    active = { index, type: 'text' };
  };

  const openTool = (key, id, name) => {
    closeActive();
    const index = nextBlock++;
    const entry = { index, id: id || genId('call_'), name: name || '' };
    toolBlocks.set(key, entry);
    sawTool = true;
    emit('content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
    });
    active = { index, type: 'tool_use', toolKey: key };
  };

  const handleChunk = (json) => {
    if (json?.error) {
      emit('error', {
        type: 'error',
        error: { type: 'api_error', message: json.error.message || 'upstream error' },
      });
      return;
    }
    if (json?.model) resolvedModel = json.model;
    if (json?.usage) {
      if (json.usage.prompt_tokens != null) usage.input = json.usage.prompt_tokens;
      if (json.usage.completion_tokens != null) usage.output = json.usage.completion_tokens;
    }
    const choice = json?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      ensureStart();
      openText();
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: active.index,
        delta: { type: 'text_delta', text: delta.content },
      });
    }

    if (delta.function_call) {
      ensureStart();
      let entry = toolBlocks.get('__fn');
      if (!entry) openTool('__fn', genId('call_'), delta.function_call.name || 'function');
      entry = toolBlocks.get('__fn');
      const args = delta.function_call.arguments;
      if (typeof args === 'string' && args && active?.toolKey === '__fn') {
        emit('content_block_delta', {
          type: 'content_block_delta',
          index: entry.index,
          delta: { type: 'input_json_delta', partial_json: args },
        });
      }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const key = tc.index ?? 0;
        let entry = toolBlocks.get(key);
        if (!entry) {
          ensureStart();
          openTool(key, tc.id, tc.function?.name);
          entry = toolBlocks.get(key);
        } else if (active?.toolKey !== key) {
          // 交错的工具调用增量：重开一个新块保持序列化输出合法
          ensureStart();
          openTool(key, entry.id, entry.name);
          entry = toolBlocks.get(key);
        }
        const args = tc.function?.arguments;
        if (typeof args === 'string' && args && active?.toolKey === key) {
          emit('content_block_delta', {
            type: 'content_block_delta',
            index: entry.index,
            delta: { type: 'input_json_delta', partial_json: args },
          });
        }
      }
    }

    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  const processEvents = (events) => {
    for (const ev of events) {
      const dataStr = (ev.data || '').trim();
      if (!dataStr) continue;
      if (dataStr === '[DONE]') {
        finalize();
        continue;
      }
      const json = safeJsonParse(dataStr, null);
      if (json) handleChunk(json);
    }
  };

  const finalize = () => {
    if (finished) return;
    finished = true;
    ensureStart();
    closeActive();
    const stop = finishReason ? mapFinishToStop(finishReason) : (sawTool ? 'tool_use' : 'end_turn');
    emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { input_tokens: usage.input, output_tokens: usage.output },
    });
    emit('message_stop', { type: 'message_stop' });
  };

  return {
    push(text) {
      out = [];
      processEvents(reader.push(text));
      const res = out;
      out = [];
      return res;
    },
    end() {
      out = [];
      processEvents(reader.flush());
      finalize();
      const res = out;
      out = [];
      return res;
    },
  };
}

// ---------------------------------------------------------------------------
// 流式：Anthropic 上游 SSE → OpenAI 入口 SSE
// ---------------------------------------------------------------------------

export function createAnthropicToOpenAIStream({ model }) {
  const created = Math.floor(Date.now() / 1000);
  const reader = new SSEReader();
  let id = 'chatcmpl-' + randomBytes(12).toString('hex');
  let resolvedModel = model;
  let out = [];
  let finished = false;
  let roleSent = false;
  let toolCounter = 0;
  const blockToTool = new Map(); // Anthropic content block index → OpenAI tool_call index
  let stopReason = null;
  let usage = { input: 0, output: 0 };

  const send = (obj) => {
    out.push(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const chunk = (delta, finish = null) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: resolvedModel,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const ensureRole = () => {
    if (roleSent) return;
    roleSent = true;
    send(chunk({ role: 'assistant', content: '' }));
  };

  const handleEvent = (event, dataStr) => {
    const json = safeJsonParse(dataStr, null);
    if (!json) return;
    const type = json.type || event;

    if (type === 'message_start') {
      const msg = json.message || {};
      if (msg.model) resolvedModel = msg.model;
      if (msg.id) id = 'chatcmpl-' + String(msg.id).replace(/^msg_/, '');
      if (msg.usage?.input_tokens != null) usage.input = msg.usage.input_tokens;
      ensureRole();
    } else if (type === 'content_block_start') {
      ensureRole();
      const cb = json.content_block || {};
      if (cb.type === 'tool_use') {
        const t = toolCounter++;
        blockToTool.set(json.index, t);
        send(chunk({
          tool_calls: [{
            index: t,
            id: cb.id || genId('call_'),
            type: 'function',
            function: { name: cb.name || '', arguments: '' },
          }],
        }));
      } else if (cb.type === 'text' && cb.text) {
        send(chunk({ content: cb.text }));
      }
    } else if (type === 'content_block_delta') {
      const d = json.delta || {};
      if (d.type === 'text_delta') {
        ensureRole();
        if (d.text) send(chunk({ content: d.text }));
      } else if (d.type === 'input_json_delta') {
        const t = blockToTool.get(json.index);
        if (t != null && d.partial_json) {
          send(chunk({ tool_calls: [{ index: t, function: { arguments: d.partial_json } }] }));
        }
      }
    } else if (type === 'message_delta') {
      if (json.delta?.stop_reason) stopReason = json.delta.stop_reason;
      if (json.usage) {
        if (json.usage.output_tokens != null) usage.output = json.usage.output_tokens;
        if (json.usage.input_tokens != null) usage.input = json.usage.input_tokens;
      }
    } else if (type === 'message_stop') {
      finalize();
    } else if (type === 'error') {
      send({ error: { message: json.error?.message || 'upstream error', type: json.error?.type || 'api_error', code: null } });
      out.push('data: [DONE]\n\n');
      finished = true;
    }
  };

  const finalize = () => {
    if (finished) return;
    finished = true;
    ensureRole();
    const finish = mapStopToFinish(stopReason || (toolCounter ? 'tool_use' : 'end_turn'));
    const finalChunk = chunk({}, finish);
    finalChunk.usage = {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    };
    send(finalChunk);
    out.push('data: [DONE]\n\n');
  };

  const processEvents = (events) => {
    for (const ev of events) {
      const dataStr = (ev.data || '').trim();
      if (!dataStr) continue;
      handleEvent(ev.event, dataStr);
    }
  };

  return {
    push(text) {
      out = [];
      processEvents(reader.push(text));
      const res = out;
      out = [];
      return res;
    },
    end() {
      out = [];
      processEvents(reader.flush());
      finalize();
      const res = out;
      out = [];
      return res;
    },
  };
}

// count_tokens 在 OpenAI 上游时的粗略估算（仅作兜底）
export function estimateInputTokens(body) {
  let chars = 0;
  const walk = (v) => {
    if (typeof v === 'string') chars += v.length;
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(body?.messages);
  walk(body?.system);
  walk(body?.tools);
  return Math.max(1, Math.ceil(chars / 2.5));
}
