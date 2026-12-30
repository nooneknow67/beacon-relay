# BEACON RELAY 说明文档

> 项目目录：`f:\game\planes\beacon-relay`　｜　文档整理：2026-12-30
>
> 一句话：用 randomnessbeacon.com 量子真随机数派生连接密钥、无需登录的 LLM 协议转换网关（Anthropic ⇄ OpenAI 双向兼容）。

## 1. 项目是什么

BEACON RELAY 是一个零依赖的 Node.js 网页服务（Node.js ≥ 20），包含「网站页面 + 连接管理 API + 协议转换网关」三部分：

- **建立连接**：在网页上填写上游地址、上游 API Key、模型 ID、上游兼容协议（OpenAI 兼容 / Anthropic 兼容），提交后由服务端向 randomnessbeacon.com 量子信标取真随机数，与本地 CSPRNG 熵混合派生出连接密钥并下发。
- **加密存储**：服务端只保存连接密钥的 SHA-256 哈希；上游配置（含 API Key）用「连接密钥 + 信标随机值」再次派生的密钥做 AES-256-GCM 加密，不落明文。
- **查询 / 删除**：无需登录、没有账户列表；凭连接密钥可检索连接配置、接入地址与代码片段，或删除连接。连接建立后**不可修改**，填错只能删除重建。
- **协议转换网关**：同时开放 OpenAI 风格入口 `/v1/chat/completions` 与 Anthropic 风格入口 `/v1/messages`，按连接里声明的上游协议自动直通或双向转换；覆盖文本、system、多轮、图片、工具调用、流式 SSE、用量与停止原因。

## 2. 在线服务与本地运行

| 形态 | 地址 | 说明 |
| --- | --- | --- |
| 公网网站 | https://37svohk6abag7k5vvyw.traesite.cn | 部署在函数运行时上，站点 ID `37svohk6abag7k5vvyw`，详见 [部署记录.md](./部署记录.md) |
| 本地运行 | http://127.0.0.1:8787 | 在项目目录执行 `node server.mjs`，连接数据存 `data/connections.json`，重启不丢 |

本地启动：

```bash
cd f:\game\planes\beacon-relay
node server.mjs
```

> 需要 Node.js ≥ 20，无第三方依赖，不需要 `npm install`。
> 本地服务当前未随项目自动启动，需要时手动运行；公网版独立运行，不依赖本地机器。

## 3. 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口，固定绑定 `0.0.0.0` |
| `DATA_DIR` | `<项目目录>/data` | 连接记录 `connections.json` 所在目录（自动创建） |
| `BEACON_ENDPOINT` | `https://www.randomnessbeacon.com/index/random/find` | 真随机信标接口；集成自测时指向本机 mock |

公网部署时运行时环境设置为 `PORT=8000`、`DATA_DIR=/tmp/beacon-relay-data`。

## 4. 目录结构

```text
beacon-relay/
├── README.md                # 仓库首页：在线站点地址、本地运行、目录与文档索引
├── server.mjs               # 服务入口：路由、连接管理 API、网关转发
├── package.json             # 元数据与脚本（零依赖，type=module）
├── package-lock.json        # lockfileVersion 3，无依赖
├── build.sh                 # 云端构建：源码拷入 dist 并校验关键文件
├── run.sh                   # 云端启动：exec node server.mjs（端口取 PORT）
├── execution-config.json    # 函数运行时配置（nodejs20 / 构建与启动脚本 / 端口 / DATA_DIR）
├── src/
│   ├── beacon.mjs           # 量子信标接口客户端（取数、校验、重试）
│   ├── crypto.mjs           # 连接密钥派生、密钥哈希、AES-256-GCM 加解密、脱敏
│   ├── store.mjs            # 连接存储（单文件 JSON、原子写）
│   └── protocol.mjs         # 协议转换层（Anthropic ⇄ OpenAI，含 SSE 流式）
├── public/
│   ├── index.html           # 单页：建立连接 / 查询与删除 / 接口文档
│   ├── style.css            # 页面样式（深色终端风格，响应式）
│   └── app.js               # 页面交互（表单、结果卡片、代码片段、弹窗）
├── tools/
│   ├── selftest.mjs         # 单元自测（14 项，不联网）
│   └── integration-test.mjs # 本地集成自测（24 项，mock 上游 + mock 信标）
├── docs/                    # 本文档目录
│   ├── README.md            # 主说明文档（本文件）
│   ├── 接口文档.md          # 连接 API、网关 API、协议转换与流式映射
│   ├── 开发与测试.md        # 模块职责、数据流、加密细节、自测说明
│   └── 部署记录.md          # 公网站点信息、部署历史、执行配置与注意事项
├── data/                    # 本地运行时数据（connections.json，已加入 .gitignore）
├── .gitignore
└── .gitattributes           # 换行规范：*.sh / *.mjs / *.json / *.md 强制 LF
```

## 5. 核心流程

### 5.1 建立连接

1. 前端 `POST /api/connections`，提交 `upstream_base_url`、`upstream_api_key`、`model_id`、`upstream_protocol`。
2. 服务端校验参数，然后向 randomnessbeacon.com 发送 `POST {"external_id":1}`，取 `data.output_value` 与 `data.output_value_pqc`（各 512 bit 真随机数，当前信标每 60 秒一个脉冲）。
3. 真随机材料与本地 CSPRNG 熵经 HKDF-SHA256 派生 256 位连接密钥（`br_` + 43 位 base64url），返回给用户一次。
4. 连接 ID 取密钥哈希前 12 位十六进制（`conn_xxxxxxxxxxxx`）；用「连接密钥 + 信标值」派生的密钥对整份上游配置做 AES-256-GCM 加密后写入存储。
5. 页面展示密钥（提示只显示一次）、连接信息与 OpenAI / Anthropic 两种客户端接入代码片段。

### 5.2 调用网关

1. 客户端把 `baseURL` / `apiKey` 指向网关地址与连接密钥，调用 `/v1/chat/completions` 或 `/v1/messages`。
2. 网关从 `Authorization: Bearer <key>` 或 `x-api-key: <key>` 取密钥，按密钥哈希检索记录，用客户端提供的密钥解密出上游配置。
3. 同协议：请求体仅把 `model` 改写为连接的模型 ID（Anthropic 缺 `max_tokens` 时补 4096），响应与 SSE 原样透传。
4. 跨协议：请求先转成内部 IR（Anthropic 形态内容块），再转成上游协议；响应与 SSE 流再转回客户端入口协议。
5. 上游地址、请求头见 [接口文档.md](./接口文档.md)。

### 5.3 查询 / 删除

- `POST /api/connections/lookup`（body `{key}`）→ 返回连接公开视图（掩码后的上游 Key、模型、协议、上游地址、信标脉冲、入口地址）。
- `DELETE /api/connections`（body `{key}` 或请求头 `x-connection-key`）→ 删除记录，密钥立即失效。
- 没有修改接口：`PUT /api/connections` 等返回 404。

## 6. 密钥与加密设计

| 项目 | 设计 |
| --- | --- |
| 真随机来源 | `POST https://www.randomnessbeacon.com/index/random/find`，body `{"external_id":1}`；取 `data.output_value`（512 bit）与 `data.output_value_pqc`（512 bit）拼接 |
| 连接密钥 | `HKDF-SHA256(ikm = 信标随机 ‖ 本地 32 字节 CSPRNG, salt = 随机 16 字节, info = "beacon-relay/connection-key/v1")` → 32 字节；编码为 `br_` + base64url |
| 服务端留存 | 只存 `SHA-256(连接密钥)` 与公开的信标脉冲信息、密文；不存连接密钥明文、不存上游 Key 明文 |
| 上游配置加密 | `AES-256-GCM`，密钥 = `HKDF-SHA256(ikm = 连接密钥 ‖ 信标随机值, salt = 随机 16 字节, info = "beacon-relay/upstream-config/v1")`，AAD = 连接 ID |
| 为什么混合本地熵 | 信标随机数公开广播且该站明确提示「不能用于密钥」；与本地 CSPRNG 混合后，即使信标值公开或不变，连接密钥仍不可预测、每条连接彼此独立 |
| 检索方式 | 输入密钥 → 计算哈希 → 命中记录 → 用该密钥解密配置 → 返回公开视图；密钥丢失无法找回 |

> 说明：随机材料直接来自该接口返回值，未对信标签名做链上验证；信标接口当前返回的最新脉冲长期停留在 `#609341`（时间戳 2025-10-17 02:14:00 UTC），因此每条连接的真随机贡献相同，但连接密钥与数据加密密钥都混入了本地 CSPRNG，各连接仍相互独立。

## 7. 协议转换一览

| 客户端入口 ＼ 上游声明 | 上游 OpenAI 兼容 | 上游 Anthropic 兼容 |
| --- | --- | --- |
| `POST /v1/chat/completions` | 同协议直通（仅改写 model） | 请求转 Anthropic；响应与 SSE 流转回 OpenAI |
| `POST /v1/messages` | 请求转 OpenAI；响应与 SSE 流转回 Anthropic | 同协议直通（仅改写 model，补默认 max_tokens） |

- 覆盖：文本、system、多轮、图片（data URL ⇄ base64 / URL source）、工具定义与调用（`tool_calls` ⇄ `tool_use`、`tool` ⇄ `tool_result`、`tool_choice`）、`max_tokens` / `max_completion_tokens`、`temperature`、`top_p`、`stop` / `stop_sequences`、`finish_reason` ⇄ `stop_reason`、`usage`、SSE 流式（`delta.content` ⇄ `text_delta`，`tool_calls[].function.arguments` ⇄ `input_json_delta`）。
- 另有 `GET /v1/models`、`POST /v1/messages/count_tokens`（OpenAI 上游时为本地估算）。
- 不做等价转换：扩展思考（thinking / reasoning）、音频与文件输入、`logprobs`、`response_format` 等；跨协议时忽略，同协议直通时原样透传。

完整字段映射、请求/响应示例、流式事件序列、错误格式见 [接口文档.md](./接口文档.md)。

## 8. 存储与生命周期（重要）

| 形态 | 存储位置 | 持久性 |
| --- | --- | --- |
| 本地运行 | `DATA_DIR/connections.json`（默认 `beacon-relay/data/`） | 持久，重启后连接仍在 |
| 公网部署 | 实例临时目录 `/tmp/beacon-relay-data/connections.json` | 不持久：实例重启、重新部署或切换到其他实例后，已有连接可能丢失；需重新建立连接 |

- 该限制已写入公网网页：建立连接表单上方的「公网存储提示」、侧边说明、查询 / 删除页说明、接口文档与两张结果卡片均有提示。
- 连接不可修改：只提供建立、查询、删除三种操作；删除后记录清除、旧密钥立即失效。
- 建连接口带内存限流：同一 IP 10 分钟内最多创建 30 条连接（超过返回 429）。

## 9. 自测

```bash
cd f:\game\planes\beacon-relay
npm test                    # 单元自测：14 项（不访问网络）
npm run test:integration    # 集成自测：24 项（本机 mock 上游 + mock 信标，拉起真实 server.mjs）
```

- 单元自测覆盖：密钥派生与校验、加解密往返与错误密钥/AAD/信标值拒绝、Key 脱敏、信标响应解析与重试、存储重载与删除、请求/响应双向转换、双向 SSE 流式转换（含分片与错误事件）。
- 集成自测覆盖：非法建连拒绝、建立/查询/删除、磁盘无明文、同协议直通与流式直通、跨协议非流式/流式双向、models、count_tokens、鉴权失败、上游错误映射、重启持久化、不可修改（PUT 404）。
- 详情见 [开发与测试.md](./开发与测试.md)。

## 10. 已知限制与注意事项

1. **公网连接可能丢失**（见第 8 节），不保证持久存储；当前不接入外部数据库。
2. **上游必须公网可达**：公网版从云端实例访问填写的上游地址；本机/内网地址在公网版连不上。
3. **信标依赖**：建连时若信标接口不可用（重试 3 次仍失败）会返回 502 且不创建连接。
4. **模型固定**：客户端请求里的 `model` 一律被改写为连接的模型 ID。
5. **工具调用流式交错**：OpenAI 上游并行工具调用若出现参数交错增量，转换器会按到达顺序重开新块，极少数情况下可能丢失交错参数（常规顺序流不受影响）。
6. **count_tokens 估算**：OpenAI 上游时返回按字符数粗估的 `input_tokens`（约 chars / 2.5），非精确计数。
7. **请求体上限**：64 MB（为图片 base64 预留），超限返回 413。
8. **超时**：网关到上游 600 秒（非流式）/ 900 秒（流式）；count_tokens 60 秒。
9. **可见性**：公网站点当前为「仅自己可见」（创建时为「所有人可见」，之后被改为私有），可按需切换；见 [部署记录.md](./部署记录.md)。

## 11. 文档索引

- [接口文档.md](./接口文档.md)：连接管理 API、网关 API、鉴权、错误格式、请求/响应示例、协议转换字段与 SSE 映射、限制。
- [开发与测试.md](./开发与测试.md)：模块职责、数据流、密钥派生公式与存储结构、测试脚本说明、扩展建议。
- [部署记录.md](./部署记录.md)：公网站点信息、部署历史与执行配置、部署方式、可见性与存储注意事项。
