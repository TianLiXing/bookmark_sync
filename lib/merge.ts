import type {
  BookmarkNode,
  ConflictRecord,
  MergeResult,
  SyncPayload,
} from './types';

function sig(n: BookmarkNode): string {
  return `${n.type}|${n.title}|${n.url ?? ''}|${n.parentGuid ?? ''}|${n.index}|${!!n.deleted}`;
}

function nodeEqual(a: BookmarkNode, b: BookmarkNode): boolean {
  return sig(a) === sig(b);
}

function liveNode(n: BookmarkNode | undefined): BookmarkNode | undefined {
  return n && !n.deleted ? n : undefined;
}

function makeTombstone(base: BookmarkNode): BookmarkNode {
  return {
    ...base,
    deleted: true,
    deletedAt: Date.now(),
    url: undefined,
    hash: '',
  };
}

function liveEqual(a: SyncPayload, b: SyncPayload): boolean {
  const am = new Map<string, string>();
  for (const n of a.nodes) if (!n.deleted) am.set(n.guid, sig(n));
  const bm = new Map<string, string>();
  for (const n of b.nodes) if (!n.deleted) bm.set(n.guid, sig(n));
  if (am.size !== bm.size) return false;
  for (const [k, v] of am) if (bm.get(k) !== v) return false;
  return true;
}

function fullEqual(a: SyncPayload, b: SyncPayload): boolean {
  const am = new Map<string, string>();
  for (const n of a.nodes) am.set(n.guid, sig(n));
  const bm = new Map<string, string>();
  for (const n of b.nodes) bm.set(n.guid, sig(n));
  if (am.size !== bm.size) return false;
  for (const [k, v] of am) if (bm.get(k) !== v) return false;
  return true;
}

interface DedupeResult {
  nodes: BookmarkNode[];
  deduped: number;
}

/**
 * 按“逻辑位置 + 内容”去重（路径指纹去重）。
 *
 * 背景：书签/文件夹的 guid 只在单设备随机生成并靠本地 storage 持久；扩展重装、换构建目录
 * （dev 与 prod 输出路径不同）会改变扩展 ID 从而清空 storage，导致同一份书签重新生成一批
 * 新 guid。此时本地新 guid 与云盘旧 guid 无法按 guid 对齐，就会产生重复。
 *
 * 该函数以“父级（已收敛后）+ 标题/URL”为分组键，把内容与逻辑位置相同、仅 guid 不同的节点
 * 收敛为一份；分组内的胜出者取 **GUID 升序最小**，保证不同设备对同一冲突组得到一致的胜出者，
 * 从而一次同步即可收敛，避免来回抖动。
 */
function dedupeTree(output: BookmarkNode[], rootGuid: string): DedupeResult {
  const byGuid = new Map<string, BookmarkNode>();
  for (const n of output) if (!byGuid.has(n.guid)) byGuid.set(n.guid, n);

  const childrenRaw = new Map<string, BookmarkNode[]>();
  for (const n of output) {
    if (n.guid === rootGuid) continue;
    const pg = n.parentGuid ?? rootGuid;
    const arr = childrenRaw.get(pg);
    if (arr) arr.push(n);
    else childrenRaw.set(pg, [n]);
  }

  const remap = new Map<string, string>();
  const resolve = (g: string): string => {
    let x = g;
    const seen = new Set<string>();
    while (remap.has(x) && !seen.has(x)) {
      seen.add(x);
      x = remap.get(x)!;
    }
    return x;
  };

  const byGuidAsc = (a: BookmarkNode, b: BookmarkNode) =>
    a.guid < b.guid ? -1 : a.guid > b.guid ? 1 : 0;

  const result: BookmarkNode[] = [];
  const emitted = new Set<string>();
  let deduped = 0;

  const root = byGuid.get(rootGuid);
  if (root) {
    result.push({ ...root, parentGuid: null });
  }
  emitted.add(rootGuid);

  const queue: string[] = [rootGuid];
  const processed = new Set<string>();

  while (queue.length) {
    const parentKeep = queue.shift()!;
    if (processed.has(parentKeep)) continue;
    processed.add(parentKeep);

    const kids: BookmarkNode[] = [];
    for (const [rawParent, list] of childrenRaw) {
      if (resolve(rawParent) === parentKeep) kids.push(...list);
    }
    if (kids.length === 0) continue;

    const folderGroups = new Map<string, BookmarkNode[]>();
    const bookmarkGroups = new Map<string, BookmarkNode[]>();
    const tombstones: BookmarkNode[] = [];

    for (const n of kids) {
      if (n.deleted) {
        tombstones.push(n);
        continue;
      }
      if (n.type === 'folder') {
        const k = `F|${n.title ?? ''}`;
        const a = folderGroups.get(k);
        if (a) a.push(n);
        else folderGroups.set(k, [n]);
      } else {
        const k = `B|${(n.url ?? '').trim()}|${(n.title ?? '').trim()}`;
        const a = bookmarkGroups.get(k);
        if (a) a.push(n);
        else bookmarkGroups.set(k, [n]);
      }
    }

    for (const n of tombstones) {
      if (emitted.has(n.guid)) continue;
      emitted.add(n.guid);
      result.push({ ...n, parentGuid: parentKeep });
    }

    for (const list of folderGroups.values()) {
      list.sort(byGuidAsc);
      const win = list[0];
      for (let i = 1; i < list.length; i++) {
        remap.set(list[i].guid, win.guid);
        emitted.add(list[i].guid);
        deduped++;
      }
      if (!emitted.has(win.guid)) {
        emitted.add(win.guid);
        result.push({ ...win, parentGuid: parentKeep });
      }
      queue.push(win.guid);
    }

    for (const list of bookmarkGroups.values()) {
      list.sort(byGuidAsc);
      const win = list[0];
      if (!emitted.has(win.guid)) {
        emitted.add(win.guid);
        result.push({ ...win, parentGuid: parentKeep });
      }
      for (let i = 1; i < list.length; i++) {
        emitted.add(list[i].guid);
        deduped++;
      }
    }
  }

  // 安全兜底：把未能在树遍历中触及的节点（父级缺失等异常情况）挂到根，避免数据丢失
  for (const n of output) {
    if (emitted.has(n.guid)) continue;
    emitted.add(n.guid);
    if (n.deleted) {
      result.push({ ...n });
      continue;
    }
    const parentKeep = resolve(n.parentGuid ?? rootGuid);
    const pg = emitted.has(parentKeep) ? parentKeep : rootGuid;
    result.push({ ...n, parentGuid: pg });
  }

  return { nodes: result, deduped };
}

export function mergePayloads(
  local: SyncPayload,
  remote: SyncPayload,
  base: SyncPayload | undefined,
): MergeResult {
  const lmap = new Map(local.nodes.map((n) => [n.guid, n]));
  const rmap = new Map(remote.nodes.map((n) => [n.guid, n]));
  const bmap = new Map((base?.nodes ?? []).map((n) => [n.guid, n]));
  const guids = new Set<string>([
    ...lmap.keys(),
    ...rmap.keys(),
    ...bmap.keys(),
  ]);

  const output: BookmarkNode[] = [];
  const conflicts: ConflictRecord[] = [];

  for (const guid of guids) {
    const lRaw = lmap.get(guid);
    const rRaw = rmap.get(guid);
    const bRaw = bmap.get(guid);
    const lv = liveNode(lRaw);
    const rv = liveNode(rRaw);
    const bv = liveNode(bRaw);
    let result: BookmarkNode | undefined;

    if (!lv && !rv) {
      if (bRaw) {
        result = bRaw.deleted ? bRaw : makeTombstone(bRaw);
      }
    } else if (lv && !rv) {
      if (bv) {
        if (nodeEqual(lv, bv)) {
          result = makeTombstone(bv);
        } else {
          result = lv;
          conflicts.push({
            guid,
            kind: 'delete-vs-edit',
            detail: '本地已修改、远程已删除，保留本地修改',
          });
        }
      } else {
        result = lv;
      }
    } else if (!lv && rv) {
      if (bv) {
        if (nodeEqual(rv, bv)) {
          result = makeTombstone(bv);
        } else {
          result = rv;
          conflicts.push({
            guid,
            kind: 'delete-vs-edit',
            detail: '远程已修改、本地已删除，保留远程修改',
          });
        }
      } else {
        result = rv;
      }
    } else if (lv && rv) {
      if (nodeEqual(lv, rv)) {
        result = lv;
      } else if (bv && nodeEqual(lv, bv)) {
        result = rv;
      } else if (bv && nodeEqual(rv, bv)) {
        result = lv;
      } else {
        const newer = lv.dateModified >= rv.dateModified ? lv : rv;
        result = newer;
        conflicts.push({
          guid,
          kind: 'lww',
          detail: '双方均有修改，采用较新版本',
        });
      }
    }

    if (result) output.push(result);
  }

  const rootGuid = local.rootGuid || remote.rootGuid;
  const { nodes: deduped, deduped: dedupedCount } = dedupeTree(output, rootGuid);

  const merged: SyncPayload = {
    version: 1,
    updatedAt: Date.now(),
    rootGuid,
    nodes: deduped,
  };

  return {
    merged,
    conflicts,
    dedupedCount,
    changedFromLocal: !liveEqual(local, merged),
    changedFromRemote: !fullEqual(remote, merged),
  };
}