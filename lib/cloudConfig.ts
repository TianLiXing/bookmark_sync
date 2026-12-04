import { WebdavClient, WebdavError } from './webdav';
import type { AppConfig } from './types';

export interface CloudRecord {
  file: string;
  tags: string[];
  createdAt: number;
  size?: number;
}

export type ExportKind = 'config' | 'share';

export const MAX_RECORDS = 30;

export function kindDir(client: WebdavClient, kind: ExportKind): string {
  return `${client.exportDirRel()}/${kind}`;
}

function indexRel(client: WebdavClient, kind: ExportKind): string {
  return `${kindDir(client, kind)}/index.json`;
}

function encodeJson(obj: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj));
}

function decodeJson<T>(bytes: Uint8Array): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

/** 仅接受安全的纯文件名（拒绝任何目录成分、.. 与反斜杠） */
function safeName(file: unknown): string | null {
  const raw = String(file ?? '');
  if (!raw) return null;
  if (raw.includes('/') || raw.includes('\\') || raw.includes('..')) return null;
  return raw;
}

export function normalizeTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const v = String(t ?? '').trim();
    if (v && !out.includes(v)) out.push(v.slice(0, 40));
  }
  return out.slice(0, 10);
}

function toRecords(raw: Uint8Array | null): CloudRecord[] {
  if (!raw) return [];
  const arr = decodeJson<CloudRecord[]>(raw);
  if (!Array.isArray(arr)) return [];
  const out: CloudRecord[] = [];
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    const file = safeName(r.file);
    if (!file) continue;
    out.push({
      file,
      tags: Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === 'string') : [],
      createdAt: Number(r.createdAt) || 0,
      size: typeof r.size === 'number' ? r.size : undefined,
    });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export async function listRecords(
  client: WebdavClient,
  kind: ExportKind,
): Promise<CloudRecord[]> {
  return toRecords(await client.getRaw(indexRel(client, kind)));
}

/** 追加一条云端历史（写文件 + 条件更新索引 + 只保留最新 30 份） */
export async function addRecord(
  client: WebdavClient,
  kind: ExportKind,
  data: Uint8Array,
  tags: string[],
  contentType: string,
): Promise<CloudRecord> {
  const now = Date.now();
  const ext = kind === 'config' ? 'bmcfg' : 'zip';
  const file = `${kind}-${now}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await client.putRawPath(`${kindDir(client, kind)}/${file}`, data, contentType);

  const record: CloudRecord = {
    file,
    tags: normalizeTags(tags),
    createdAt: now,
    size: data.length,
  };
  const idxRel = indexRel(client, kind);

  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await client.getRawWithMeta(idxRel);
    const existing = toRecords(raw ? raw.data : null);
    const records = [record, ...existing.filter((r) => r.file !== file)].sort(
      (a, b) => b.createdAt - a.createdAt,
    );
    const keep = records.slice(0, MAX_RECORDS);
    const drop = records.slice(MAX_RECORDS);
    try {
      await client.putRaw(idxRel, encodeJson(keep), 'application/json', raw?.etag ?? undefined);
    } catch (e) {
      if (e instanceof WebdavError && e.code === 'PRECONDITION' && attempt < 2) {
        continue; // 索引被并发修改，重新读取后再写
      }
      throw e;
    }
    for (const d of drop) {
      try {
        await client.deleteRaw(`${kindDir(client, kind)}/${d.file}`);
      } catch (e) {
        console.warn('删除云端历史文件失败', d.file, e);
      }
    }
    return record;
  }
  throw new Error('云端索引并发更新冲突，请重试');
}

export async function downloadRecord(
  client: WebdavClient,
  kind: ExportKind,
  file: string,
): Promise<Uint8Array | null> {
  const name = safeName(file);
  if (!name) return null;
  return client.getRaw(`${kindDir(client, kind)}/${name}`);
}

/** 清空云端导出/分享历史（删除文件与索引），用于“清空全部配置” */
export async function clearCloudExports(config: AppConfig): Promise<void> {
  if (!config.webdav) return;
  const client = new WebdavClient(config.webdav);
  let failed = false;
  for (const kind of ['config', 'share'] as ExportKind[]) {
    try {
      const records = await listRecords(client, kind);
      for (const r of records) {
        try {
          await client.deleteRaw(`${kindDir(client, kind)}/${r.file}`);
        } catch (e) {
          failed = true;
          console.warn('删除云端导出文件失败', r.file, e);
        }
      }
      try {
        await client.deleteRaw(indexRel(client, kind));
      } catch {
        /* 索引不存在忽略 */
      }
    } catch (e) {
      failed = true;
      console.warn('清除云端导出历史失败', kind, e);
    }
  }
  if (failed) throw new Error('部分云端导出历史未能清除');
}