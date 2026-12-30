# BEACON RELAY

**在线站点：<https://37svohk6abag7k5vvyw.traesite.cn>**

用量子真随机信标（randomnessbeacon.com）派生连接密钥、无需登录的 LLM 协议转换网关，Anthropic ⇄ OpenAI 双向兼容。

本仓库包含三部分：本地可运行服务、已上线网站的全部源码、以及线上站点地址。

## 在线站点

| 项目 | 值 |
| --- | --- |
| 地址 | <https://37svohk6abag7k5vvyw.traesite.cn> |
| 运行形态 | FunctionWeb（Node.js 20），1 CPU / 2 GiB，最大 10 实例 |
| 可见范围 | 仅自己可见（未登录访问会跳转登录页；恢复公开见 `docs/部署记录.md` §5.2） |
| 数据持久性 | **不持久**：连接记录写在实例临时目录 `/tmp/beacon-relay-data`，实例重启 / 重新部署后可能丢失，需重新建连 |

## 本地运行

需要 Node.js ≥ 20，无第三方依赖，不需要 `npm install`。

```bash
cd beacon-relay
node server.mjs          # 默认 http://127.0.0.1:8787
```

本地数据写在 `data/connections.json`（已被 `.gitignore` 忽略），重启不丢；本地版与公网版数据互不互通。

环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口，固定绑定 `0.0.0.0` |
| `DATA_DIR` | `./data` | 连接记录目录（自动创建） |
| `BEACON_ENDPOINT` | `https://www.randomnessbeacon.com/index/random/find` | 真随机信标接口，自测时指向本机 mock |

## 它做什么

1. **建立连接**：网页填写上游地址、上游 API Key、模型 ID、上游兼容协议 → 服务端向量子信标取真随机数，与本机 CSPRNG 混合派生出 256 位连接密钥（`br_...`）并只下发一次。
2. **加密存储**：服务端只留密钥的 SHA-256；上游配置用「连接密钥 + 信标值」派生的密钥做 AES-256-GCM 加密，不落明文。
3. **查询 / 删除**：凭密钥可检索连接信息、接入地址与代码片段，或删除连接。没有修改接口，填错只能删除重建。
4. **协议网关**：同时开放 `/v1/chat/completions`（OpenAI 风格）与 `/v1/messages`（Anthropic 风格），按连接声明的上游协议直通或双向转换，覆盖文本、system、多轮、图片、工具调用、流式 SSE、用量与停止原因。

## 目录

```text
beacon-relay/
├── server.mjs                 # 服务入口：路由、连接管理 API、网关转发
├── package.json               # 元数据与脚本（零依赖，type=module）
├── src/
│   ├── beacon.mjs             # 量子信标客户端（取数、校验、重试）
│   ├── crypto.mjs             # 密钥派生、哈希、AES-256-GCM 加解密、脱敏
│   ├── store.mjs              # 连接存储（单文件 JSON、原子写）
│   └── protocol.mjs           # 协议转换层（Anthropic ⇄ OpenAI，含 SSE 流式）
├── public/                    # 网站前端（单页：建立连接 / 查询删除 / 接口文档）
├── tools/                     # 单元自测 + 集成自测
├── docs/                      # 完整文档（说明 / 接口 / 开发测试 / 部署记录）
├── build.sh                   # 云端构建：把源码拷入 dist 并校验
├── run.sh                     # 云端启动：exec node server.mjs
├── execution-config.json      # 函数运行时配置（nodejs20 / PORT / DATA_DIR）
├── package-lock.json          # lockfileVersion 3，无依赖
└── data/                      # 本地运行时数据（已 gitignore）
```

## 测试

```bash
npm test                 # 单元自测 14 项，不联网
npm run test:integration # 集成自测 24 项，仅连 127.0.0.1（mock 上游 + mock 信标 + 真实 server.mjs 子进程）
```

## 文档

- [`docs/README.md`](docs/README.md)：总说明、核心流程、加密设计、协议矩阵、已知限制
- [`docs/接口文档.md`](docs/接口文档.md)：连接 API、网关 API、字段映射、SSE 事件序列、错误格式
- [`docs/开发与测试.md`](docs/开发与测试.md)：模块职责、数据流、密钥公式、存储结构、测试覆盖
- [`docs/部署记录.md`](docs/部署记录.md)：站点信息、部署历史、执行配置、重新部署与可见性操作

## 安全提示

- 连接密钥只显示一次，服务端不存明文；丢失无法找回，只能删除重建。
- 任何拿到连接密钥的人都能使用该连接（无账户、无计费、无流式配额）。
- 信标接口返回的随机材料是公开广播的，因此密钥安全性依赖「信标随机 ‖ 本机 CSPRNG」混合，单靠信标值不可预测性不足。
- 公网版把上游配置的密文放在实例临时目录，属临时存储；不要把它当作持久密钥库。
