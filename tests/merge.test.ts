import { describe, it, expect } from 'vitest';
import { mergePayloads } from '../lib/merge';
import type { BookmarkNode, SyncPayload } from '../lib/types';

function mk(
  guid: string,
  parentGuid: string | null,
  type: 'folder' | 'bookmark',
  title: string,
  url: string | undefined,
  index: number,
): BookmarkNode {
  return { guid, parentGuid, type, title, url, index, dateAdded: 1000, dateModified: 1000, hash: '' };
}
function payload(rootGuid: string, nodes: BookmarkNode[]): SyncPayload {
  return { version: 1, updatedAt: 1000, rootGuid, nodes };
}
const live = (p: SyncPayload, pred: (n: BookmarkNode) => boolean) =>
  p.nodes.filter((n) => !n.deleted && pred(n));

describe('mergePayloads（路径指纹去重）', () => {
  it('重装后同结构不同 GUID 收敛为一份', () => {
    const remote = payload('root', [
      mk('root', null, 'folder', '', undefined, 0),
      mk('bar', 'root', 'folder', '书签栏', undefined, 0),
      mk('f_old', 'bar', 'folder', '工作', undefined, 0),
      mk('b_old', 'f_old', 'bookmark', 'GitHub', 'https://github.com', 0),
    ]);
    const local = payload('root', [
      mk('root', null, 'folder', '', undefined, 0),
      mk('bar', 'root', 'folder', '书签栏', undefined, 0),
      mk('f_new', 'bar', 'folder', '工作', undefined, 0),
      mk('b_new', 'f_new', 'bookmark', 'GitHub', 'https://github.com', 0),
    ]);
    const r = mergePayloads(local, remote, undefined);
    expect(live(r.merged, (n) => n.type === 'bookmark').length).toBe(1);
    expect(live(r.merged, (n) => n.type === 'folder' && n.title === '工作').length).toBe(1);
    expect(r.dedupedCount).toBeGreaterThanOrEqual(2);
  });

  it('不同文件夹内的相同书签不误合并', () => {
    const p = payload('root', [
      mk('root', null, 'folder', '', undefined, 0),
      mk('bar', 'root', 'folder', '书签栏', undefined, 0),
      mk('fa', 'bar', 'folder', 'A', undefined, 0),
      mk('fb', 'bar', 'folder', 'B', undefined, 1),
      mk('bx1', 'fa', 'bookmark', 'X', 'https://x.com', 0),
      mk('bx2', 'fb', 'bookmark', 'X', 'https://x.com', 0),
    ]);
    const r = mergePayloads(p, p, undefined);
    expect(live(r.merged, (n) => n.type === 'bookmark' && n.url === 'https://x.com').length).toBe(2);
    expect(r.dedupedCount).toBe(0);
  });
});