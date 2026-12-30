// 从 randomnessbeacon.com 获取量子真随机脉冲。
// 接口：POST https://www.randomnessbeacon.com/index/random/find  {"external_id":1}
// 返回 data.output_value 与 data.output_value_pqc（各 512 bit），二者拼接作为真随机材料。
import { createHash } from 'node:crypto';

const DEFAULT_ENDPOINT = 'https://www.randomnessbeacon.com/index/random/find';
const SOURCE = 'https://randomnessbeacon.com/';

export class BeaconError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'BeaconError';
    this.cause = cause;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchBeaconRandom({
  endpoint = process.env.BEACON_ENDPOINT || DEFAULT_ENDPOINT,
  fetchImpl = fetch,
  timeoutMs = 12000,
  attempts = 3,
} = {}) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'beacon-relay/1.0',
        },
        body: JSON.stringify({ external_id: 1 }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`beacon http ${res.status}`);
      const json = await res.json();
      if (json?.code !== 0 || !json?.data) throw new Error(json?.msg || 'beacon response invalid');
      const d = json.data;
      const outputValue = String(d.output_value || '').toLowerCase();
      const outputValuePqc = String(d.output_value_pqc || '').toLowerCase();
      if (!/^[0-9a-f]+$/.test(outputValue) || outputValue.length < 64 || outputValue.length % 2 !== 0) {
        throw new Error('beacon output_value malformed');
      }
      const pqc = /^[0-9a-f]+$/.test(outputValuePqc) && outputValuePqc.length % 2 === 0 ? outputValuePqc : '';
      const materialHex = outputValue + pqc;
      return {
        source: SOURCE,
        materialHex,
        outputValue,
        outputValuePqc: pqc,
        materialSha256: createHash('sha256').update(Buffer.from(materialHex, 'hex')).digest('hex'),
        pulseIndex: d.pulse_index ?? null,
        timestamp: d.timestamp ?? null,
        pulseUrl: d.url ?? null,
        beaconType: d.type ?? null,
        chsh: d.chsh ?? null,
        method: d.method ?? null,
      };
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
    if (i < attempts - 1) await sleep(700 * (i + 1));
  }
  throw new BeaconError('量子信标服务暂不可用', lastErr);
}
