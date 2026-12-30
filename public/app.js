// BEACON RELAY 前端：建立连接 / 查询删除 / 接口文档。无登录，仅内存保存最近一次的密钥用于跳转。

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

let lastCreatedKey = '';
let lastLookupKey = '';
let lastLookupConn = null;

// ---------------------------------------------------------------------------
// 提示与复制
// ---------------------------------------------------------------------------

let toastTimer = null;
function showToast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

async function copyText(text) {
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast('已复制到剪贴板');
      return;
    }
  } catch {
    // 非安全上下文等情况下降级
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    showToast(ok ? '已复制到剪贴板' : '复制失败，请手动选择复制');
  } catch {
    showToast('复制失败，请手动选择复制');
  }
}

// ---------------------------------------------------------------------------
// 弹窗
// ---------------------------------------------------------------------------

function confirmDialog({ title, message, confirmText = '确认' }) {
  return new Promise((resolve) => {
    const modal = $('#modal');
    $('#modal-title').textContent = title;
    $('#modal-message').textContent = message;
    $('#modal-confirm').textContent = confirmText;
    modal.classList.remove('hidden');

    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };
    const cleanup = (result) => {
      modal.classList.add('hidden');
      $('#modal-confirm').onclick = null;
      $('#modal-cancel').onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };
    $('#modal-confirm').onclick = () => cleanup(true);
    $('#modal-cancel').onclick = () => cleanup(false);
    modal.onclick = (e) => { if (e.target === modal) cleanup(false); };
    document.addEventListener('keydown', onKey);
  });
}

// ---------------------------------------------------------------------------
// 标签页与格式化
// ---------------------------------------------------------------------------

function switchTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${name}`));
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

const protoLabel = (p) => (p === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容');

// ---------------------------------------------------------------------------
// 代码片段
// ---------------------------------------------------------------------------

function buildSnippets({ key, model }) {
  const origin = location.origin;
  const oaBase = `${origin}/v1`;
  const anBase = origin;

  const openaiSdk = `import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: '${oaBase}',
  apiKey: '${key}',
});

const stream = await client.chat.completions.create({
  model: '${model}',
  stream: true,
  messages: [{ role: 'user', content: '你好' }],
});

for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}`;

  const anthropicSdk = `import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  baseURL: '${anBase}',
  apiKey: '${key}',
});

const stream = client.messages.stream({
  model: '${model}',
  max_tokens: 1024,
  messages: [{ role: 'user', content: '你好' }],
});

for await (const event of stream) {
  if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
    process.stdout.write(event.delta.text);
  }
}`;

  const curlOpenAI = `curl -N '${oaBase}/chat/completions' \\
  -H 'Authorization: Bearer ${key}' \\
  -H 'Content-Type: application/json' \\
  -d '{"model":"${model}","stream":true,"messages":[{"role":"user","content":"你好"}]}'`;

  const curlAnthropic = `curl -N '${anBase}/v1/messages' \\
  -H 'x-api-key: ${key}' \\
  -H 'anthropic-version: 2023-06-01' \\
  -H 'Content-Type: application/json' \\
  -d '{"model":"${model}","max_tokens":1024,"stream":true,"messages":[{"role":"user","content":"你好"}]}'`;

  return [
    { label: 'OpenAI SDK', code: openaiSdk },
    { label: 'Anthropic SDK', code: anthropicSdk },
    { label: 'curl · OpenAI', code: curlOpenAI },
    { label: 'curl · Anthropic', code: curlAnthropic },
  ];
}

function snippetsHtml(snippets, group) {
  const tabs = snippets.map((s, i) => (
    `<button type="button" class="chip${i === 0 ? ' active' : ''}" data-snippet-tab="${group}-${i}">${esc(s.label)}</button>`
  )).join('');
  const panes = snippets.map((s, i) => `
    <div class="${i === 0 ? '' : 'hidden'}" data-snippet-pane="${group}-${i}">
      <div class="code-head">
        <span>${esc(s.label)}</span>
        <button type="button" class="chip" data-copy="${esc(s.code)}">复制</button>
      </div>
      <pre><code>${esc(s.code)}</code></pre>
    </div>`).join('');
  return `<div class="snippets"><div class="snippet-tabs">${tabs}</div><div class="code-wrap">${panes}</div></div>`;
}

function metaGridHtml(c) {
  const items = [
    ['连接 ID', c.id, 'mono'],
    ['模型 ID', c.model_id, 'mono'],
    ['上游协议', protoLabel(c.upstream_protocol), ''],
    ['上游地址', c.upstream_base_url, 'mono'],
    ['上游 API Key', `${c.upstream_api_key_masked || '—'}（密文存储，不可回显）`, 'mono'],
    ['创建时间', formatTime(c.created_at), ''],
    ['信标来源', c.beacon?.source || '—', 'mono'],
    ['信标脉冲', c.beacon?.pulse_index != null ? `#${c.beacon.pulse_index} · ${c.beacon.timestamp || '—'} UTC` : '—', 'mono'],
  ];
  if (c.beacon?.material_sha256) items.push(['真随机载荷 SHA-256', c.beacon.material_sha256, 'mono']);
  if (c.endpoints) items.push(['网关入口', `OpenAI: ${c.endpoints.openai_base_url} · Anthropic: ${c.endpoints.anthropic_base_url}`, 'mono']);
  return `<div class="meta-grid">${items.map(([k, v, cls]) => (
    `<div class="meta-item"><div class="k">${esc(k)}</div><div class="v ${cls}">${esc(v)}</div></div>`
  )).join('')}</div>`;
}

// ---------------------------------------------------------------------------
// 建立连接
// ---------------------------------------------------------------------------

function showFormError(sel, msg) {
  const el = $(sel);
  el.textContent = msg;
  el.classList.remove('hidden');
}

function renderCreateResult(key, c, notice) {
  lastCreatedKey = key;
  const snippets = buildSnippets({ key, model: c.model_id });
  const root = $('#create-result');
  root.innerHTML = `
    <section class="card result-card">
      <div class="result-head">
        <span class="badge badge-ok">● 连接已建立</span>
        <span class="badge badge-accent">${esc(protoLabel(c.upstream_protocol))}</span>
        <span class="badge">${esc(c.model_id)}</span>
        <span class="badge badge-warn">密钥只显示这一次</span>
      </div>
      <div class="keybox">
        <div class="key-val">${esc(key)}</div>
        <button type="button" class="btn btn-sm" data-copy="${esc(key)}">复制密钥</button>
      </div>
      <div class="hint">${esc(notice || '连接密钥只下发这一次，服务端不保存明文；请立即保存。')}</div>
      <div class="cloud-note small">存储提示：连接记录仅保存在当前服务实例的临时存储中，实例重启、重新部署或切换实例后可能丢失，丢失后需重新建立连接。</div>
      ${metaGridHtml(c)}
      ${snippetsHtml(snippets, 'create')}
      <div class="result-actions">
        <button type="button" class="btn" data-goto-manage="1">用此密钥查询 / 删除</button>
      </div>
    </section>`;
  requestAnimationFrame(() => root.querySelector('.result-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

async function handleCreateSubmit(event) {
  event.preventDefault();
  const errBox = $('#create-error');
  errBox.classList.add('hidden');

  const payload = {
    upstream_base_url: $('#f-url').value.trim(),
    upstream_api_key: $('#f-key').value,
    model_id: $('#f-model').value.trim(),
    upstream_protocol: ($('input[name="protocol"]:checked') || {}).value || '',
  };

  if (!payload.upstream_base_url) return showFormError('#create-error', '请填写上游地址');
  if (!payload.upstream_api_key.trim()) return showFormError('#create-error', '请填写上游 API Key');
  if (!payload.model_id) return showFormError('#create-error', '请填写模型 ID');
  if (!payload.upstream_protocol) return showFormError('#create-error', '请选择上游兼容协议');

  const btn = $('#create-btn');
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span>正在从量子信标获取真随机数…';
  $('#create-result').innerHTML = '';

  try {
    const res = await fetch('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showFormError('#create-error', data?.error?.message || '创建连接失败');
      return;
    }
    // 上游 Key 不再留在表单里
    $('#f-key').value = '';
    renderCreateResult(data.key, data.connection, data.key_notice);
  } catch {
    showFormError('#create-error', '网络错误，创建连接失败，请稍后重试');
  } finally {
    btn.disabled = false;
    btn.innerHTML = original;
  }
}

// ---------------------------------------------------------------------------
// 查询 / 删除
// ---------------------------------------------------------------------------

function renderManageResult(key, c) {
  lastLookupKey = key;
  lastLookupConn = c;
  const snippets = buildSnippets({ key, model: c.model_id });
  $('#manage-result').innerHTML = `
    <section class="card result-card">
      <div class="result-head">
        <span class="badge badge-ok">● 连接有效</span>
        <span class="badge badge-accent">${esc(protoLabel(c.upstream_protocol))}</span>
        <span class="badge">${esc(c.model_id)}</span>
        <span class="badge badge-warn">不可修改</span>
      </div>
      ${metaGridHtml(c)}
      ${snippetsHtml(snippets, 'manage')}
      <div class="cloud-note small">存储提示：连接记录仅保存在当前服务实例的临时存储中，实例重启、重新部署或切换实例后可能丢失。</div>
      <div class="danger-zone">
        <div>
          <b>连接不可编辑</b>
          <span>填错只能删除后重建；删除后该密钥立即失效，且无法恢复。</span>
        </div>
        <button type="button" class="btn btn-danger" id="delete-conn-btn">删除连接</button>
      </div>
    </section>`;
}

async function doLookup(rawKey) {
  const key = String(rawKey || '').trim();
  const errBox = $('#manage-error');
  errBox.classList.add('hidden');
  $('#manage-result').innerHTML = '';

  if (!key) {
    errBox.textContent = '请输入连接密钥';
    errBox.classList.remove('hidden');
    return;
  }

  const btn = $('#lookup-btn');
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = '查询中…';

  try {
    const res = await fetch('/api/connections/lookup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      lastLookupKey = '';
      lastLookupConn = null;
      errBox.textContent = data?.error?.message || '查询失败';
      errBox.classList.remove('hidden');
      return;
    }
    renderManageResult(key, data.connection);
  } catch {
    errBox.textContent = '网络错误，请稍后重试';
    errBox.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

async function deleteCurrentConnection() {
  const key = lastLookupKey;
  if (!key) return;
  const connId = lastLookupConn?.id || '';
  const ok = await confirmDialog({
    title: '删除连接',
    message: `确认删除连接 ${connId}？删除后该密钥 ${key.slice(0, 10)}… 立即失效，且无法恢复。`,
    confirmText: '确认删除',
  });
  if (!ok) return;

  const btn = $('#delete-conn-btn');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/connections', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data?.error?.message || '删除失败');
      if (btn) btn.disabled = false;
      return;
    }
    showToast('连接已删除');
    lastLookupKey = '';
    lastLookupConn = null;
    if (lastCreatedKey === key) lastCreatedKey = '';
    $('#manage-result').innerHTML = '';
    $('#m-key').value = '';
  } catch {
    showToast('网络错误，删除失败');
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

$('#tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) switchTab(tab.dataset.tab);
});

$('#create-form').addEventListener('submit', handleCreateSubmit);

$('#lookup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  doLookup($('#m-key').value);
});

document.addEventListener('click', (e) => {
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    copyText(copyBtn.getAttribute('data-copy') || '');
    return;
  }

  const snipTab = e.target.closest('[data-snippet-tab]');
  if (snipTab) {
    const id = snipTab.getAttribute('data-snippet-tab');
    const group = id.split('-')[0];
    $$(`[data-snippet-tab^="${group}-"]`).forEach((t) => t.classList.toggle('active', t === snipTab));
    $$(`[data-snippet-pane^="${group}-"]`).forEach((p) => {
      p.classList.toggle('hidden', p.getAttribute('data-snippet-pane') !== id);
    });
    return;
  }

  if (e.target.closest('#delete-conn-btn')) {
    deleteCurrentConnection();
    return;
  }

  if (e.target.closest('[data-goto-manage]')) {
    const key = lastCreatedKey;
    switchTab('manage');
    if (key) {
      $('#m-key').value = key;
      doLookup(key);
    }
  }
});
