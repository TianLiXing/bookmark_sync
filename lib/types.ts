export interface BookmarkNode {
  guid: string;
  parentGuid: string | null;
  type: 'folder' | 'bookmark';
  title: string;
  url?: string;
  index: number;
  dateAdded: number;
  dateModified: number;
  hash: string;
  deleted?: boolean;
  deletedAt?: number;
}

export interface SyncPayload {
  version: number;
  updatedAt: number;
  rootGuid: string;
  nodes: BookmarkNode[];
}

export interface WebdavConfig {
  /** WebDAV 服务器地址（不含保存路径），例如 https://dav.jianguoyun.com/dav */
  url: string;
  username: string;
  password: string;
  /** 保存路径（相对地址），可填目录或完整文件名，例如 bookmark-sync/bookmarks.enc */
  path?: string;
}

export type SnapshotSource = 'local' | 'cloud' | 'file';

export interface SnapshotItem {
  /** 本地: IndexedDB 记录 id；云端: 文件名；文件: 空串 */
  id: string;
  source: SnapshotSource;
  createdAt: number;
  size?: number;
  label?: string;
}

export interface RetentionPolicy {
  /** 保留最近多少天；null/空 = 不按天限制 */
  days?: number | null;
  /** 最多保留多少份；null/空 = 不按份限制 */
  count?: number | null;
}

export interface HistoryConfig {
  local: RetentionPolicy;
  cloud: RetentionPolicy;
  cloudEnabled?: boolean;
}

export interface AppConfig {
  webdav?: WebdavConfig;
  autoSync: boolean;
  syncIntervalMinutes: number;
  history?: HistoryConfig;
}

export type SyncStatus = 'idle' | 'syncing' | 'success' | 'error';

export interface SyncState {
  status: SyncStatus;
  lastSyncAt?: number;
  lastError?: string;
  lastMessage?: string;
  conflictCount?: number;
}

export interface ConflictRecord {
  guid: string;
  kind: 'lww' | 'delete-vs-edit' | 'add-vs-add';
  detail?: string;
}

export interface MergeResult {
  merged: SyncPayload;
  conflicts: ConflictRecord[];
  dedupedCount: number;
  changedFromLocal: boolean;
  changedFromRemote: boolean;
}

export const DEFAULT_HISTORY: HistoryConfig = {
  local: { days: 7, count: 30 },
  cloud: { days: 7, count: 10 },
  cloudEnabled: true,
};

export const DEFAULT_CONFIG: AppConfig = {
  autoSync: true,
  syncIntervalMinutes: 20,
  history: DEFAULT_HISTORY,
};

export const DEFAULT_FILENAME = 'bookmarks.enc';