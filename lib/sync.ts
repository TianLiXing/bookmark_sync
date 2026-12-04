import { WebdavClient, WebdavError } from './webdav';
import { encryptPayload, decryptPayload } from './crypto';
import { readLocal, applyMerged } from './bookmarks';
import { mergePayloads } from './merge';
import { storage } from './storage';
import { recordSnapshots } from './history';
import type { BookmarkNode, SyncPayload, SyncState } from './types';

class SyncError extends Error {}

let running: Promise<SyncState> | null = null;

export function isSyncing(): boolean {
  return running !== null;
}

/** 比较除 dateModified/hash 外的内容是否相同 */
function sameContent(a: BookmarkNode, b: BookmarkNode): boolean {
  return (
    a.type === b.type &&
    a.title === b.title &&
    (a.url ?? '') === (b.url ?? '') &&
    (a.parentGuid ?? '') === (b.parentGuid ?? '') &&
    (a.index ?? 0) === (b.index ?? 0) &&
    !!a.deleted === !!b.deleted
  );
}

/**
 * 用基线推断真实的本地修改时间：与基线内容一致的节点沿用基线的 dateModified，
 * 内容有变化的节点记为当前时间。这样 LWW 合并使用的是近似的“最后修改”而非创建时间。
 */
function stampLocalModifications(local: SyncPayload, base: SyncPayload): void {
  const bmap = new Map(base.nodes.map((n) => [n.guid, n]));
  const now = Date.now();
  for (const n of local.nodes) {
    const b = bmap.get(n.guid);
    if (b && sameContent(n, b)) {
      if (b.dateModified) n.dateModified = b.dateModified;
    } else {
      n.dateModified = now;
    }
  }
}

export function syncNow(reason?: string): Promise<SyncState> {
  if (running) return running;
  running = doSync(reason).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(reason?: string): Promise<SyncState> {
  const prev = await storage.getSyncState();
  await storage.setSyncState({
    status: 'syncing',
    lastSyncAt: prev.lastSyncAt,
    lastMessage: reason ?? '正在同步…',
  });

  try {
    const config = await storage.getConfig();
    const password = await storage.getSecret();

    if (!config.webdav || !config.webdav.url || !config.webdav.username) {
      throw new SyncError('未配置 WebDAV 连接，请先在设置中填写。');
    }
    if (!password) {
      throw new SyncError('未设置同步密码，请先在设置中设置。');
    }

    const client = new WebdavClient(config.webdav);
    try {
      await client.ensureDirectory();
    } catch {
      /* 目录可能已存在或不允许 MKCOL，交给后续 stat/put 判定 */
    }
    const remoteStat = await client.stat();
    const base = await storage.getBaseline();

    let remotePayload: SyncPayload | undefined;
    if (remoteStat) {
      const remote = await client.get();
      if (remote) {
        remotePayload = await decryptPayload(remote.data, password);
      }
    }

    const local = await readLocal();
    if (base) stampLocalModifications(local.payload, base);

    if (!remotePayload) {
      const encrypted = await encryptPayload(local.payload, password);
      const putRes = await client.put(encrypted, remoteStat?.etag ?? undefined);
      await storage.setBaseline(local.payload);
      await storage.setLastETag(putRes.etag ?? undefined);
      await recordSnapshots(local.payload, password, config);
      const state: SyncState = {
        status: 'success',
        lastSyncAt: Date.now(),
        lastMessage: '已上传本机书签（首次初始化）',
        conflictCount: 0,
      };
      await storage.setSyncState(state);
      return state;
    }

    const result = mergePayloads(local.payload, remotePayload, base);
    const changed = result.changedFromRemote || result.changedFromLocal;

    if (result.changedFromLocal) {
      await applyMerged(result.merged);
    }

    let etag = remoteStat?.etag ?? undefined;

    if (result.changedFromRemote) {
      const encrypted = await encryptPayload(result.merged, password);
      try {
        const putRes = await client.put(encrypted, etag);
        etag = putRes.etag ?? undefined;
      } catch (e) {
        if (!(e instanceof WebdavError) || e.code !== 'PRECONDITION') throw e;

        const again = await client.get();
        if (!again) throw e;
        const remote2 = await decryptPayload(again.data, password);
        const local2 = await readLocal();
        const res2 = mergePayloads(local2.payload, remote2, base);
        const changed2 = res2.changedFromRemote || res2.changedFromLocal;
        if (res2.changedFromLocal) await applyMerged(res2.merged);
        const enc2 = await encryptPayload(res2.merged, password);
        const put2 = await client.put(enc2, again.etag ?? undefined);
        etag = put2.etag ?? undefined;
        await storage.setBaseline(res2.merged);
        await storage.setLastETag(etag);
        if (changed2) await recordSnapshots(res2.merged, password, config);
        const dedup2 = res2.dedupedCount ? `，合并重复 ${res2.dedupedCount} 项` : '';
        const state2: SyncState = {
          status: 'success',
          lastSyncAt: Date.now(),
          lastMessage: `同步完成（已解决并发冲突）${dedup2}`,
          conflictCount: res2.conflicts.length,
        };
        await storage.setSyncState(state2);
        return state2;
      }
    }

    await storage.setBaseline(result.merged);
    await storage.setLastETag(etag);
    if (changed) await recordSnapshots(result.merged, password, config);

    const parts: string[] = [];
    if (result.conflicts.length) parts.push(`冲突 ${result.conflicts.length} 项`);
    if (result.dedupedCount) parts.push(`合并重复 ${result.dedupedCount} 项`);
    const state: SyncState = {
      status: 'success',
      lastSyncAt: Date.now(),
      lastMessage: changed
        ? `同步完成${parts.length ? '，' + parts.join('，') : ''}`
        : '已是最新',
      conflictCount: result.conflicts.length,
    };
    await storage.setSyncState(state);
    return state;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const state: SyncState = {
      status: 'error',
      lastSyncAt: prev.lastSyncAt,
      lastError: message,
      lastMessage: '同步失败',
    };
    await storage.setSyncState(state);
    return state;
  }
}