// 连接密钥生成与上游配置加解密。
// 设计：连接密钥 = HKDF(信标真随机 || 本地 CSPRNG 熵)，服务端只存密钥哈希；
// 上游配置用「连接密钥 + 信标随机值」再次派生的密钥做 AES-256-GCM 加密，服务端不落明文。
import { createHash, createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const KEY_PREFIX = 'br_';
const KEY_BYTES = 32;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function hashKeyBytes(keyBytes) {
  return createHash('sha256').update(keyBytes).digest('hex');
}

// 由信标随机数 + 本地熵派生 256 位连接密钥
export function generateConnectionKey(beaconMaterialHex) {
  const beaconBytes = Buffer.from(beaconMaterialHex, 'hex');
  const localEntropy = randomBytes(32);
  const salt = randomBytes(16);
  const ikm = Buffer.concat([beaconBytes, localEntropy]);
  const keyBytes = Buffer.from(hkdfSync('sha256', ikm, salt, 'beacon-relay/connection-key/v1', KEY_BYTES));
  return {
    key: KEY_PREFIX + keyBytes.toString('base64url'),
    keyBytes,
    keyHash: hashKeyBytes(keyBytes),
  };
}

// 仅接受规范编码的 br_ 密钥
export function parseKey(key) {
  if (typeof key !== 'string') return null;
  const k = key.trim();
  if (!k.startsWith(KEY_PREFIX)) return null;
  const b64 = k.slice(KEY_PREFIX.length);
  if (!KEY_PATTERN.test(b64)) return null;
  const bytes = Buffer.from(b64, 'base64url');
  if (bytes.length !== KEY_BYTES || bytes.toString('base64url') !== b64) return null;
  return bytes;
}

function deriveDataKey(keyBytes, beaconBytes, salt) {
  return Buffer.from(hkdfSync(
    'sha256',
    Buffer.concat([keyBytes, beaconBytes]),
    salt,
    'beacon-relay/upstream-config/v1',
    32,
  ));
}

export function encryptConfig(payload, { keyBytes, beaconMaterialHex, aad }) {
  const beaconBytes = Buffer.from(beaconMaterialHex, 'hex');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const dataKey = deriveDataKey(keyBytes, beaconBytes, salt);
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptConfig(cryptoBox, { keyBytes, beaconMaterialHex, aad }) {
  try {
    const beaconBytes = Buffer.from(beaconMaterialHex, 'hex');
    const salt = Buffer.from(cryptoBox.salt, 'base64');
    const iv = Buffer.from(cryptoBox.iv, 'base64');
    const tag = Buffer.from(cryptoBox.tag, 'base64');
    const dataKey = deriveDataKey(keyBytes, beaconBytes, salt);
    const decipher = createDecipheriv('aes-256-gcm', dataKey, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(cryptoBox.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    return null;
  }
}

export function maskSecret(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 1) + '••••';
  return s.slice(0, 3) + '••••' + s.slice(-4);
}
