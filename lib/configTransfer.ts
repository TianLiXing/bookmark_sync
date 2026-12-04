import { PBKDF2_ITERATIONS } from './crypto';
import type { AppConfig } from './types';

const MAGIC = [0x42, 0x4d, 0x43, 0x31]; // "BMC1"
const VERSION = 1;
const KDF_PBKDF2 = 1;
const SALT_LEN = 16;
const IV_LEN = 12;
const HEADER_FIXED = 4 + 1 + 1 + 4 + 1;

export interface ConfigBundle {
  version: 1;
  exportedAt: number;
  app: AppConfig;
  syncPassword?: string;
}

export class ConfigTransferError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ConfigTransferError';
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

export async function encryptConfig(
  bundle: ConfigBundle,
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

  const data = new TextEncoder().encode(JSON.stringify(bundle));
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

export async function decryptConfig(
  blob: Uint8Array,
  password: string,
): Promise<ConfigBundle> {
  if (blob.length < HEADER_FIXED + SALT_LEN + IV_LEN) {
    throw new ConfigTransferError('FORMAT', '配置文件格式无效');
  }
  for (let i = 0; i < 4; i++) {
    if (blob[i] !== MAGIC[i]) {
      throw new ConfigTransferError('FORMAT', '不是本应用导出的配置文件');
    }
  }
  const version = blob[4];
  if (version !== VERSION) {
    throw new ConfigTransferError('VERSION', `不支持的配置文件版本: ${version}`);
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const iterations = view.getUint32(6, false);
  const saltLen = blob[10];
  if (iterations < 1000 || iterations > 2_000_000) {
    throw new ConfigTransferError('FORMAT', '配置文件 KDF 参数异常');
  }
  if (saltLen < 8 || saltLen > 64 || blob.length < 11 + saltLen + IV_LEN) {
    throw new ConfigTransferError('FORMAT', '配置文件格式无效');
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
    throw new ConfigTransferError('DECRYPT', '导出密码错误或配置文件已损坏');
  }

  let parsed: ConfigBundle;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain)) as ConfigBundle;
  } catch {
    throw new ConfigTransferError('FORMAT', '配置文件内容无法解析');
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.app || typeof parsed.app !== 'object') {
    throw new ConfigTransferError('FORMAT', '配置文件缺少必要内容');
  }
  const wd = parsed.app.webdav;
  if (
    wd &&
    (typeof wd.url !== 'string' ||
      typeof wd.username !== 'string' ||
      typeof wd.password !== 'string')
  ) {
    throw new ConfigTransferError('FORMAT', '配置文件中的存储配置无效');
  }
  if (parsed.app.history && typeof parsed.app.history !== 'object') {
    throw new ConfigTransferError('FORMAT', '配置文件中的历史策略无效');
  }
  return parsed;
}