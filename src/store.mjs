// 连接存储：单文件 JSON，原子写（临时文件 + rename）。
// 记录里只有密钥哈希、公开的信标随机值与加密后的配置密文，不含任何明文密钥。
import fs from 'node:fs';
import path from 'node:path';

export class ConnectionStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'connections.json');
    this.map = new Map();
    this.load();
  }

  load() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
    } catch {
      // 目录创建失败时按空库启动，后续写入会再次报错
    }
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.connections && typeof data.connections === 'object') {
        for (const [hash, record] of Object.entries(data.connections)) {
          this.map.set(hash, record);
        }
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // 数据文件损坏时留档，不让服务启动失败（云端临时目录被清理时同样走这里）
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch {
          // 忽略留档失败
        }
      }
    }
  }

  persist() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const body = JSON.stringify({ version: 1, connections: Object.fromEntries(this.map) }, null, 2);
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get(keyHash) {
    return this.map.get(keyHash) || null;
  }

  add(keyHash, record) {
    this.map.set(keyHash, record);
    this.persist();
  }

  remove(keyHash) {
    const had = this.map.delete(keyHash);
    if (had) this.persist();
    return had;
  }

  count() {
    return this.map.size;
  }
}
