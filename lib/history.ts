import { WebdavClient } from './webdav';
import { encryptPayload, decryptPayload } from './crypto';
import { readLocal, applyMerged } from './bookmarks';
import { storage } from './storage';
import type {
  AppConfig,
  HistoryConfig,
  RetentionPolicy,
  SnapshotItem,
  SyncPayload,
} from './types';
import { DEFAULT_HISTORY } from './types';

const DB_NAME = 'bookmark-sync-history';
const STORE = 'snapshots';
const DB_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

interface HistoryRecord {
  id: string;
  createdAt: number;
  data: Uint8Array;
  size: number;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('byCreatedAt', 'createdAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
  });
}

async function addRecord(rec: HistoryRecord): Promise<void> {
  const db = await openDB();
  try {
    await new Promise<void>((res, rej) => {
      const t = db.transaction(STORE, 'readwrite');
      t.objectStore(STORE).put(rec);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  } finally {
    db.close();
  }
}

async function getAllRecords(): Promise<HistoryRecord[]> {
  const db = await openDB();
  try {
    return await new Promise<HistoryRecord[]>((res, rej) => {
      const t = db.transaction(STORE, 'readonly');
      const req = t.objectStore(STORE).getAll();
      req.onsuccess = () => res((req.result as HistoryRecord[]) ?? []);
      req.onerror = () => rej(req.error);
    });
  } finally {
    db.close();
  }
}

async function getRecord(id: string): Promise<HistoryRecord | undefined> {
  const db = await openDB();
  try {
    return await new Promise<HistoryRecord | undefined>((res, rej) => {
      const t = db.transaction(STORE, 'readonly');
      const req = t.objectStore(STORE).get(id);
      req.onsuccess = () => res(req.result as HistoryRecord | undefined);
      req.onerror = () => rej(req.error);
    });
  } finally {
    db.close();
  }
}

async function deleteRecords(ids: string[]): Promise<void> {
  if (!ids.length) return;
  const db = await openDB();
  try {
    await new Promise<void>((res, rej) => {
      const t = db.transaction(STORE, 'readwrite');
      const store = t.objectStore(STORE);
      for (const id of ids) store.delete(id);
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    });
  } finally {
    db.close();
  }
}

import { computeRetentionDeletes } from './retention';
export { computeRetentionDeletes };

function historyConfig(config: AppConfig): HistoryConfig {
  return config.history ?? DEFAULT_HISTORY;
}

function parseTsFromName(name: string): number | null {
  const m = name.match(/bm-(\d+)\.enc$/);
  return m ? Number(m[1]) : null;
}

// ===== 本地（IndexedDB，加密） =====

async function addLocalRecord(
  payload: SyncPayload,
  password: string,
  createdAt: number,
): Promise<void> {
  const data = await encryptPayload(payload, password);
  const id = `${createdAt}-${Math.random().toString(36).slice(2, 8)}`;
  await addRecord({ id, createdAt, data, size: data.length });
}

export async function pruneLocal(policy?: RetentionPolicy): Promise<void> {
  const recs = await getAllRecords();
  const dels = computeRetentionDeletes(
    recs.map((r) => ({ id: r.id, createdAt: r.createdAt })),
    policy,
  );
  if (dels.length) await deleteRecords(dels);
}

/** 清空本地历史数据库（用于“清空全部配置”） */
export async function clearLocalHistory(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/** 清空云端历史快照（history/ 下的 .enc 与 _retention.json） */
export async function clearCloudHistory(config: AppConfig): Promise<void> {
  if (!config.webdav) return;
  const client = new WebdavClient(config.webdav);
  const files = await client.listHistoryFiles(); // 读取失败则抛出，供调用方提示
  let failed = false;
  for (const f of files) {
    try {
      await client.deleteHistoryFile(f.name);
    } catch (e) {
      failed = true;
      console.warn('删除云端历史快照失败', f.name, e);
    }
  }
  try {
    await client.deleteHistoryFile('_retention.json');
  } catch (e) {
    console.warn('删除云端保留策略文件失败', e);
  }
  if (failed) throw new Error('部分云端历史快照未能删除');
}

export async function listLocalSnapshots(): Promise<SnapshotItem[]> {
  const recs = await getAllRecords();
  return recs
    .map((r) => ({
      id: r.id,
      source: 'local' as const,
      createdAt: r.createdAt,
      size: r.size,
      label: new Date(r.createdAt).toLocaleString(),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadLocalSnapshot(
  id: string,
  password: string,
): Promise<SyncPayload> {
  const rec = await getRecord(id);
  if (!rec) throw new Error('历史快照不存在');
  return decryptPayload(rec.data, password);
}

// ===== 云端（WebDAV history/） =====

export async function listCloudSnapshots(config: AppConfig): Promise<SnapshotItem[]> {
  if (!config.webdav) throw new Error('未配置 WebDAV 连接');
  const client = new WebdavClient(config.webdav);
  const files = await client.listHistoryFiles();
  return files
    .map((f) => {
      const createdAt = parseTsFromName(f.name) ?? f.lastModified ?? 0;
      return {
        id: f.name,
        source: 'cloud' as const,
        createdAt,
        size: f.size ?? undefined,
        label: f.name,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadCloudSnapshot(
  config: AppConfig,
  name: string,
  password: string,
): Promise<SyncPayload> {
  if (!config.webdav) throw new Error('未配置 WebDAV 连接');
  const client = new WebdavClient(config.webdav);
  const data = await client.getHistoryFile(name);
  if (!data) throw new Error('云端历史文件不存在');
  return decryptPayload(data, password);
}

async function recordCloudSnapshot(
  payload: SyncPayload,
  password: string,
  config: AppConfig,
): Promise<void> {
  if (!config.webdav) return;
  const client = new WebdavClient(config.webdav);
  await client.ensureHistoryDir();
  const name = `bm-${Date.now()}.enc`;
  const data = await encryptPayload(payload, password);
  await client.putHistoryFile(name, data);
  await pruneCloud(config);
}

export async function pruneCloud(config: AppConfig): Promise<void> {
  if (!config.webdav) return;
  const client = new WebdavClient(config.webdav);
  const policy = await getEffectiveCloudPolicy(client, config);
  const files = await client.listHistoryFiles();
  const items = files.map((f) => ({
    id: f.name,
    createdAt: parseTsFromName(f.name) ?? f.lastModified ?? 0,
  }));
  const dels = computeRetentionDeletes(items, policy);
  for (const name of dels) {
    try {
      await client.deleteHistoryFile(name);
    } catch {
      /* 单条删除失败忽略 */
    }
  }
}

async function getEffectiveCloudPolicy(
  client: WebdavClient,
  config: AppConfig,
): Promise<RetentionPolicy> {
  try {
    const txt = await client.getRetentionJson();
    if (txt) {
      const j = JSON.parse(txt) as RetentionPolicy;
      const fallback = historyConfig(config).cloud;
      return {
        days: j.days ?? fallback?.days ?? null,
        count: j.count ?? fallback?.count ?? null,
      };
    }
  } catch {
    /* ignore */
  }
  return historyConfig(config).cloud ?? DEFAULT_HISTORY.cloud;
}

/** 读取云端保留策略（设置页进入时调用） */
export async function getCloudPolicy(config: AppConfig): Promise<RetentionPolicy> {
  if (!config.webdav) return historyConfig(config).cloud ?? DEFAULT_HISTORY.cloud;
  const client = new WebdavClient(config.webdav);
  return getEffectiveCloudPolicy(client, config);
}

/** 保存云端保留策略到云端 history/_retention.json */
export async function saveCloudPolicy(
  config: AppConfig,
  policy: RetentionPolicy,
): Promise<void> {
  if (!config.webdav) throw new Error('未配置 WebDAV 连接');
  const client = new WebdavClient(config.webdav);
  await client.ensureHistoryDir();
  await client.putRetentionJson(
    JSON.stringify({ days: policy.days ?? null, count: policy.count ?? null }),
  );
}

// ===== 记录 / 恢复 =====

/** 同步成功后记录快照（本地必做；云端按开关 best-effort） */
export async function recordSnapshots(
  payload: SyncPayload,
  password: string,
  config: AppConfig,
): Promise<void> {
  try {
    await addLocalRecord(payload, password, Date.now());
    await pruneLocal(historyConfig(config).local);
  } catch (e) {
    console.warn('记录本地历史快照失败', e);
  }
  if (historyConfig(config).cloudEnabled !== false && config.webdav) {
    try {
      await recordCloudSnapshot(payload, password, config);
    } catch (e) {
      console.warn('记录云端历史快照失败', e);
    }
  }
}

/** 恢复前先把当前状态备份到本地历史 */
export async function backupCurrent(password: string, config: AppConfig): Promise<void> {
  try {
    const cur = await readLocal();
    await addLocalRecord(cur.payload, password, Date.now());
    await pruneLocal(historyConfig(config).local);
  } catch (e) {
    console.warn('恢复前备份当前书签失败', e);
  }
}

/** 把本地书签恢复为给定快照（覆盖式），并覆盖上传云端主文件 */
export async function restoreSnapshot(
  payload: SyncPayload,
  password: string,
  config: AppConfig,
): Promise<void> {
  await backupCurrent(password, config);
  await applyMerged(payload);
  await storage.setBaseline(payload);
  await storage.setLastETag(undefined);
  if (config.webdav) {
    const client = new WebdavClient(config.webdav);
    try {
      await client.ensureDirectory();
    } catch {
      /* ignore */
    }
    const enc = await encryptPayload(payload, password);
    await client.put(enc);
  }
}