import { browser } from 'wxt/browser';
import type { BookmarkNode, SyncPayload } from './types';
import { storage } from './storage';
import { runtimeFlags } from './state';

const FIXED_GUID_BY_ID: Record<string, string> = {
  '0': 'root',
  '1': 'bar',
  '2': 'other',
  '3': 'mobile',
};

function fnv(str: string): string {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

export function computeHash(n: BookmarkNode): string {
  return fnv(
    `${n.type}|${n.title}|${n.url ?? ''}|${n.parentGuid ?? ''}|${n.index}|${!!n.deleted}`,
  );
}

export interface LocalSnapshot {
  payload: SyncPayload;
  idByGuid: Map<string, string>;
}

export async function readLocal(): Promise<LocalSnapshot> {
  const bm: any = browser.bookmarks;
  const idGuidMap = await storage.getIdGuidMap();
  const tree: any[] = await bm.getTree();
  const root = tree[0];
  const idByGuid = new Map<string, string>();
  const nodes: BookmarkNode[] = [];
  let rootGuid = 'root';

  const guidFor = (id: string): string => {
    if (FIXED_GUID_BY_ID[id]) return FIXED_GUID_BY_ID[id];
    if (!idGuidMap[id]) idGuidMap[id] = crypto.randomUUID();
    return idGuidMap[id];
  };

  const walk = (n: any, parentGuid: string | null, index: number): void => {
    const guid = guidFor(n.id);
    if (parentGuid === null) rootGuid = guid;
    idByGuid.set(guid, n.id);
    const isFolder = !n.url;
    const node: BookmarkNode = {
      guid,
      parentGuid,
      type: isFolder ? 'folder' : 'bookmark',
      title: n.title ?? '',
      url: n.url,
      index,
      dateAdded: n.dateAdded ?? Date.now(),
      dateModified: n.dateAdded ?? Date.now(),
      hash: '',
    };
    node.hash = computeHash(node);
    nodes.push(node);
    if (Array.isArray(n.children)) {
      n.children.forEach((c: any, i: number) => walk(c, guid, i));
    }
  };

  walk(root, null, 0);
  // 顶层固定文件夹 index 统一为固定顺序，保证顺序判定稳定。
  const ROOT_INDEX_ORDER: Record<string, number> = { bar: 0, other: 1, mobile: 2 };
  for (const n of nodes) {
    if (n.parentGuid === rootGuid) {
      const fixedIndex = ROOT_INDEX_ORDER[n.guid];
      if (fixedIndex !== undefined) n.index = fixedIndex;
    }
  }
  await storage.setIdGuidMap(idGuidMap);

  const payload: SyncPayload = {
    version: 1,
    updatedAt: Date.now(),
    rootGuid,
    nodes,
  };
  return { payload, idByGuid };
}

export async function applyMerged(merged: SyncPayload): Promise<void> {
  const bm: any = browser.bookmarks;
  const snap = await readLocal();
  const idByGuid = new Map(snap.idByGuid);
  const idGuidMap = { ...(await storage.getIdGuidMap()) };

  const currentMap = new Map(snap.payload.nodes.map((n) => [n.guid, n]));
  const liveMerged = merged.nodes.filter((n) => !n.deleted);
  const mergedMap = new Map(liveMerged.map((n) => [n.guid, n]));
  const rootGuid = merged.rootGuid;

  const depth = (guid: string): number => {
    let d = 0;
    let cur = mergedMap.get(guid);
    while (cur && cur.parentGuid) {
      d++;
      cur = mergedMap.get(cur.parentGuid);
    }
    return d;
  };

  runtimeFlags.applying = true;
  try {
    const creates = liveMerged
      .filter((n) => n.guid !== rootGuid && !idByGuid.has(n.guid))
      .sort((a, b) => depth(a.guid) - depth(b.guid));

    for (const n of creates) {
      const parentGuid = n.parentGuid ?? rootGuid;
      // 书签根下只允许固定的顶层文件夹，其它未知节点跳过
      if (
        parentGuid === rootGuid &&
        n.guid !== 'bar' &&
        n.guid !== 'other' &&
        n.guid !== 'mobile'
      ) {
        continue;
      }
      const parentId = idByGuid.get(parentGuid);
      if (!parentId) continue;
      try {
        const info: { parentId: string; title: string; url?: string } = {
          parentId,
          title: n.title,
        };
        if (n.type === 'bookmark' && n.url) info.url = n.url;
        const created = await bm.create(info);
        idByGuid.set(n.guid, created.id);
        idGuidMap[created.id] = n.guid;
      } catch {
        /* 单条创建失败不影响其他 */
      }
    }

    for (const n of liveMerged) {
      if (n.guid === rootGuid) continue;
      if (!currentMap.has(n.guid)) continue;
      const localId = idByGuid.get(n.guid);
      if (!localId) continue;
      const cur = currentMap.get(n.guid)!;
      if (cur.title !== n.title || (cur.url ?? '') !== (n.url ?? '')) {
        try {
          const info: { title: string; url?: string } = { title: n.title };
          if (n.type === 'bookmark' && n.url) info.url = n.url;
          await bm.update(localId, info);
        } catch {
          /* ignore */
        }
      }
      const newParent = n.parentGuid ?? rootGuid;
      const newParentId = idByGuid.get(newParent);
      if (newParentId && cur.parentGuid !== newParent) {
        try {
          await bm.move(localId, { parentId: newParentId });
        } catch {
          /* ignore */
        }
      }
    }

    const descendantsOf = (guid: string): string[] => {
      const out: string[] = [];
      const stack = [guid];
      const seen = new Set<string>();
      while (stack.length) {
        const g = stack.pop()!;
        if (seen.has(g)) continue;
        seen.add(g);
        for (const n of snap.payload.nodes) {
          if (n.parentGuid === g) {
            out.push(n.guid);
            if (n.type === 'folder') stack.push(n.guid);
          }
        }
      }
      return out;
    };

    for (const cur of snap.payload.nodes) {
      if (cur.guid === rootGuid) continue;
      if (mergedMap.has(cur.guid)) continue;
      const parentGuid = cur.parentGuid ?? rootGuid;
      if (parentGuid !== rootGuid && !mergedMap.has(parentGuid)) continue;
      const localId = idByGuid.get(cur.guid);
      if (!localId) continue;
      try {
        if (cur.type === 'folder') await bm.removeTree(localId);
        else await bm.remove(localId);
      } catch {
        /* ignore */
      }
      idByGuid.delete(cur.guid);
      delete idGuidMap[localId];
      if (cur.type === 'folder') {
        // removeTree 会一并删除后代，这里同步清理其 GUID 映射，避免 idGuidMap 残留
        for (const g of descendantsOf(cur.guid)) {
          const id = idByGuid.get(g);
          if (id) delete idGuidMap[id];
          idByGuid.delete(g);
        }
      }
    }

    // 按 payload 的 index 重排同级顺序（仅在顺序确有变化时移动，降低开销）
    const currentOrder = new Map<string, string[]>();
    for (const n of snap.payload.nodes) {
      if (n.guid === rootGuid) continue;
      if (!mergedMap.has(n.guid)) continue;
      const pg = n.parentGuid ?? rootGuid;
      const arr = currentOrder.get(pg);
      if (arr) arr.push(n.guid);
      else currentOrder.set(pg, [n.guid]);
    }

    const desiredOrder = new Map<string, { guid: string; index: number }[]>();
    for (const n of liveMerged) {
      if (n.guid === rootGuid) continue;
      const pg = n.parentGuid ?? rootGuid;
      const item = { guid: n.guid, index: n.index ?? 0 };
      const arr = desiredOrder.get(pg);
      if (arr) arr.push(item);
      else desiredOrder.set(pg, [item]);
    }

    for (const [pg, list] of desiredOrder) {
      // 根下的固定文件夹（书签栏/其他书签/移动设备）顺序不动
      if (pg === rootGuid) continue;
      const parentId = idByGuid.get(pg);
      if (!parentId) continue;
      list.sort((a, b) => a.index - b.index);
      const desiredGuids = list.map((i) => i.guid);
      const currentGuids = currentOrder.get(pg) ?? [];
      if (
        desiredGuids.length === currentGuids.length &&
        desiredGuids.every((g, idx) => g === currentGuids[idx])
      ) {
        continue; // 顺序已一致，跳过移动
      }
      let i = 0;
      for (const item of list) {
        const childId = idByGuid.get(item.guid);
        if (!childId) continue;
        try {
          await bm.move(childId, { parentId, index: i });
        } catch {
          /* 某些特殊项可能不允许重排，忽略 */
        }
        i++;
      }
    }

    await storage.setIdGuidMap(idGuidMap);
  } finally {
    runtimeFlags.applying = false;
  }
}