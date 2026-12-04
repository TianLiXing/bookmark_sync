import type { SyncPayload } from './types';

const MAGIC = [0x42, 0x4d, 0x4b, 0x31]; // "BMK1"
const VERSION = 1;
const KDF_PBKDF2 = 1;
export const PBKDF2_ITERATIONS = 150000;
const SALT_LEN = 16;
const IV_LEN = 12;
const HEADER_FIXED = 4 + 1 + 1 + 4 + 1; // magic+version+kdfId+iterations+saltLen

export class CryptoError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'CryptoError';
  }
}

function concat(...arrs: Uint8Array[]): Uint8Array {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

async function deriveKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const enc = new TextEncoder().encode(password);
  const baseKey = await crypto.subtle.importKey('raw', enc, 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptPayload(
  payload: SyncPayload,
  password: string,
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);

  const header = new Uint8Array(HEADER_FIXED + SALT_LEN + IV_LEN);
  let off = 0;
  header.set(MAGIC, off);
  off += 4;
  header[off++] = VERSION;
  header[off++] = KDF_PBKDF2;
  new DataView(header.buffer).setUint32(off, PBKDF2_ITERATIONS, false);
  off += 4;
  header[off++] = SALT_LEN;
  header.set(salt, off);
  off += SALT_LEN;
  header.set(iv, off);

  const data = new TextEncoder().encode(JSON.stringify(payload));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv as BufferSource,
        additionalData: header as BufferSource,
        tagLength: 128,
      },
      key,
      data,
    ),
  );
  return concat(header, cipher);
}

export async function decryptPayload(
  blob: Uint8Array,
  password: string,
): Promise<SyncPayload> {
  if (blob.length < HEADER_FIXED + SALT_LEN + IV_LEN) {
    throw new CryptoError('FORMAT', '加密文件格式无效');
  }
  for (let i = 0; i < 4; i++) {
    if (blob[i] !== MAGIC[i]) {
      throw new CryptoError('FORMAT', '不是本应用生成的文件');
    }
  }
  const version = blob[4];
  if (version !== VERSION) {
    throw new CryptoError('VERSION', `不支持的文件版本: ${version}`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const iterations = view.getUint32(6, false);
  const saltLen = blob[10];
  if (iterations < 1000 || iterations > 2_000_000) {
    throw new CryptoError('FORMAT', '加密文件 KDF 参数异常');
  }
  if (saltLen < 8 || saltLen > 64 || blob.length < 11 + saltLen + IV_LEN) {
    throw new CryptoError('FORMAT', '加密文件格式无效');
  }
  const salt = blob.slice(11, 11 + saltLen);
  const ivOff = 11 + saltLen;
  const iv = blob.slice(ivOff, ivOff + IV_LEN);
  const cipherOff = ivOff + IV_LEN;
  const header = blob.slice(0, cipherOff);
  const cipher = blob.slice(cipherOff);

  const key = await deriveKey(password, salt, iterations);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: iv as BufferSource,
        additionalData: header as BufferSource,
        tagLength: 128,
      },
      key,
      cipher as BufferSource,
    );
  } catch {
    throw new CryptoError('DECRYPT', '解密失败：同步密码错误或数据已损坏');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new CryptoError('FORMAT', '同步数据内容无法解析');
  }
  const p = parsed as { rootGuid?: unknown; nodes?: unknown } | null;
  if (!p || typeof p !== 'object' || typeof p.rootGuid !== 'string' || !Array.isArray(p.nodes)) {
    throw new CryptoError('FORMAT', '同步数据结构无效');
  }
  for (const n of p.nodes) {
    const b = n as Record<string, unknown> | null;
    if (
      !b ||
      typeof b.guid !== 'string' ||
      (b.type !== 'folder' && b.type !== 'bookmark') ||
      (b.parentGuid !== null && typeof b.parentGuid !== 'string') ||
      typeof b.index !== 'number'
    ) {
      throw new CryptoError('FORMAT', '同步数据节点无效');
    }
  }
  return parsed as SyncPayload;
}