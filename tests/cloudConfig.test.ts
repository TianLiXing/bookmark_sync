import { describe, it, expect } from 'vitest';
import {
  addRecord,
  listRecords,
  downloadRecord,
  MAX_RECORDS,
} from '../lib/cloudConfig';
import type { WebdavClient } from '../lib/webdav';

class FakeClient {
  dir = 'bookmark-sync/export';
  files = new Map<string, Uint8Array>();
  exportDirRel() {
    return this.dir;
  }
  async getRawWithMeta(rel: string) {
    const d = this.files.get(rel);
    return d ? { data: d, etag: 'e' + d.length } : null;
  }
  async getRaw(rel: string) {
    return this.files.get(rel) ?? null;
  }
  async putRawPath(rel: string, data: Uint8Array) {
    this.files.set(rel, data);
  }
  async putRaw(rel: string, data: Uint8Array) {
    this.files.set(rel, data);
  }
  async deleteRaw(rel: string) {
    this.files.delete(rel);
  }
}

const asClient = (c: FakeClient) => c as unknown as WebdavClient;

describe('cloudConfig（云端历史索引）', () => {
  it('最多保留 30 条并裁剪旧文件', async () => {
    const c = new FakeClient();
    const client = asClient(c);
    for (let i = 0; i < MAX_RECORDS + 5; i++) {
      await addRecord(client, 'config', new Uint8Array([i]), [`t${i}`], 'application/octet-stream');
    }
    const records = await listRecords(client, 'config');
    expect(records.length).toBe(MAX_RECORDS);
    const files = [...c.files.keys()].filter((k) => k.startsWith('bookmark-sync/export/config/config-'));
    expect(files.length).toBe(MAX_RECORDS);
    // 最新加入的记录仍在
    expect(records.some((r) => r.tags.includes('t34'))).toBe(true);
  });

  it('索引中的路径穿越文件名被拒绝', async () => {
    const c = new FakeClient();
    const client = asClient(c);
    c.files.set(
      'bookmark-sync/export/config/index.json',
      new TextEncoder().encode(
        JSON.stringify([{ file: '../../evil.bmcfg', tags: [], createdAt: 1 }]),
      ),
    );
    expect(await listRecords(client, 'config')).toEqual([]);
    expect(await downloadRecord(client, 'config', '../../evil.bmcfg')).toBeNull();
  });
});