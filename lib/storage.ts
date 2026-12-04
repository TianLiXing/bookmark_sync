import { browser } from 'wxt/browser';
import {
  DEFAULT_CONFIG,
  type AppConfig,
  type SyncPayload,
  type SyncState,
} from './types';

const KEY_CONFIG = 'config';
const KEY_SECRET = 'secret';
const KEY_BASELINE = 'baseline';
const KEY_ETAG = 'lastETag';
const KEY_IDGUID = 'idGuidMap';
const KEY_STATE = 'syncState';

async function getRaw<T>(key: string): Promise<T | undefined> {
  const res = await browser.storage.local.get(key);
  return res[key] as T | undefined;
}

async function setRaw(key: string, value: unknown): Promise<void> {
  await browser.storage.local.set({ [key]: value });
}

export const storage = {
  async getConfig(): Promise<AppConfig> {
    const cfg = await getRaw<Partial<AppConfig>>(KEY_CONFIG);
    return { ...DEFAULT_CONFIG, ...(cfg ?? {}) };
  },
  async setConfig(config: AppConfig): Promise<void> {
    await setRaw(KEY_CONFIG, config);
  },

  async getSecret(): Promise<string | undefined> {
    return getRaw<string>(KEY_SECRET);
  },
  async setSecret(secret: string | undefined): Promise<void> {
    if (secret) await setRaw(KEY_SECRET, secret);
    else await browser.storage.local.remove(KEY_SECRET);
  },

  async getBaseline(): Promise<SyncPayload | undefined> {
    return getRaw<SyncPayload>(KEY_BASELINE);
  },
  async setBaseline(payload: SyncPayload): Promise<void> {
    await setRaw(KEY_BASELINE, payload);
  },

  async getLastETag(): Promise<string | undefined> {
    return getRaw<string>(KEY_ETAG);
  },
  async setLastETag(etag: string | undefined): Promise<void> {
    if (etag) await setRaw(KEY_ETAG, etag);
    else await browser.storage.local.remove(KEY_ETAG);
  },

  async getIdGuidMap(): Promise<Record<string, string>> {
    return (await getRaw<Record<string, string>>(KEY_IDGUID)) ?? {};
  },
  async setIdGuidMap(map: Record<string, string>): Promise<void> {
    await setRaw(KEY_IDGUID, map);
  },

  async getSyncState(): Promise<SyncState> {
    return (await getRaw<SyncState>(KEY_STATE)) ?? { status: 'idle' };
  },
  async setSyncState(state: SyncState): Promise<void> {
    await setRaw(KEY_STATE, state);
  },

  async clearAll(): Promise<void> {
    await browser.storage.local.remove([
      KEY_BASELINE,
      KEY_ETAG,
      KEY_IDGUID,
      KEY_STATE,
    ]);
  },

  async clearConfig(): Promise<void> {
    await browser.storage.local.remove([KEY_CONFIG, KEY_SECRET]);
  },
};