import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { syncNow } from '../lib/sync';
import { restoreSnapshot } from '../lib/history';
import { storage } from '../lib/storage';
import { runtimeFlags } from '../lib/state';
import type { SyncPayload, SyncState } from '../lib/types';

const ALARM = 'periodic-sync';
const DEBOUNCE_MS = 5000;

export default defineBackground(() => {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // 串行队列：所有同步与恢复都在同一条 Promise 链上依次执行，
  // 避免「恢复」与「同步」并发修改书签 / GUID 映射。
  let opChain: Promise<unknown> = Promise.resolve();
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = opChain.then(fn, fn);
    opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function enqueueSync(reason?: string): Promise<SyncState> {
    return enqueue(() => syncNow(reason));
  }

  function triggerDebounced(): void {
    if (runtimeFlags.applying) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void enqueueSync('书签变更触发');
    }, DEBOUNCE_MS);
  }

  async function setupAlarm(): Promise<void> {
    const config = await storage.getConfig();
    const want = !!(
      config.autoSync &&
      config.syncIntervalMinutes > 0 &&
      config.webdav?.url
    );

    const existing = await browser.alarms.get(ALARM);

    if (!want) {
      if (existing) await browser.alarms.clear(ALARM);
      return;
    }

    const period = Math.max(1, config.syncIntervalMinutes);

    // 若已存在相同周期的定时任务则直接沿用，避免每次 service worker
    // 重启都 clear+create 把倒计时重置（长周期会被反复重置而永不触发）。
    if (existing && existing.periodInMinutes === period) {
      return;
    }

    await browser.alarms.clear(ALARM);
    browser.alarms.create(ALARM, { periodInMinutes: period });
  }

  /** 恢复也进入同一队列，保证与同步不并发 */
  function enqueueRestore(payload: SyncPayload): Promise<{ ok: boolean }> {
    return enqueue(async () => {
      const password = await storage.getSecret();
      const config = await storage.getConfig();
      if (!password) throw new Error('未设置同步密码，无法恢复历史');
      await restoreSnapshot(payload, password, config);
      return { ok: true };
    });
  }

  const bm: any = browser.bookmarks;
  bm.onCreated.addListener(() => triggerDebounced());
  bm.onRemoved.addListener(() => triggerDebounced());
  bm.onChanged.addListener(() => triggerDebounced());
  bm.onMoved.addListener(() => triggerDebounced());
  if (bm.onImportEnded?.addListener) {
    bm.onImportEnded.addListener(() => triggerDebounced());
  }

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void enqueueSync('定时同步');
  });

  browser.runtime.onInstalled.addListener(() => {
    void setupAlarm();
    void enqueueSync('扩展安装/更新');
  });

  browser.runtime.onStartup.addListener(() => {
    void setupAlarm();
    void enqueueSync('浏览器启动');
  });

  (browser.runtime.onMessage.addListener as any)((msg: any) => {
    if (msg?.type === 'syncNow') return enqueueSync('手动同步');
    if (msg?.type === 'restoreSnapshot') return enqueueRestore(msg.payload as SyncPayload);
    if (msg?.type === 'getState') return storage.getSyncState();
    if (msg?.type === 'reloadSchedule') return setupAlarm().then(() => ({ ok: true }));
    return Promise.resolve({ ok: false, error: 'unknown message' });
  });

  void setupAlarm();
});