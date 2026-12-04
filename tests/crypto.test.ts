import { describe, it, expect } from 'vitest';
import { encryptPayload, decryptPayload, CryptoError } from '../lib/crypto';
import type { SyncPayload } from '../lib/types';

const payload: SyncPayload = {
  version: 1,
  updatedAt: 1,
  rootGuid: 'root',
  nodes: [
    { guid: 'root', parentGuid: null, type: 'folder', title: '', index: 0, dateAdded: 1, dateModified: 1, hash: '' },
  ],
};

describe('crypto（BMK1 加密容器）', () => {
  it('加解密往返一致', async () => {
    const enc = await encryptPayload(payload, 'pass-123');
    const dec = await decryptPayload(enc, 'pass-123');
    expect(dec.rootGuid).toBe('root');
    expect(dec.nodes.length).toBe(1);
  });

  it('错误密码被拒绝', async () => {
    const enc = await encryptPayload(payload, 'pass-123');
    await expect(decryptPayload(enc, 'wrong')).rejects.toBeInstanceOf(CryptoError);
  });

  it('篡改数据被拒绝', async () => {
    const enc = await encryptPayload(payload, 'pass-123');
    enc[enc.length - 1] ^= 0xff;
    await expect(decryptPayload(enc, 'pass-123')).rejects.toBeInstanceOf(CryptoError);
  });

  it('异常超大 KDF 迭代数被直接拒绝（防 DoS）', async () => {
    const enc = await encryptPayload(payload, 'pass-123');
    new DataView(enc.buffer).setUint32(6, 0xffffffff, false);
    await expect(decryptPayload(enc, 'pass-123')).rejects.toBeInstanceOf(CryptoError);
  });
});