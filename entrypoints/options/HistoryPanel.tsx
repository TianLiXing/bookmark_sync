import { useEffect, useRef, useState } from 'react';
import Modal from './Modal';
import { browser } from 'wxt/browser';
import { storage } from '../../lib/storage';
import { decryptPayload } from '../../lib/crypto';
import {
  listLocalSnapshots,
  loadLocalSnapshot,
  listCloudSnapshots,
  loadCloudSnapshot,

  getCloudPolicy,
  saveCloudPolicy,
  pruneLocal,
} from '../../lib/history';
import type { AppConfig, RetentionPolicy, SnapshotItem } from '../../lib/types';
import './HistoryPanel.css';

function fmtSize(n?: number): string {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function fmtTime(n: number): string {
  return n ? new Date(n).toLocaleString() : '—';
}
function numOrNull(s: string): number | null {
  const v = Number(s);
  return s.trim() !== '' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}
const DEFAULT_H = {
  local: { days: 7, count: 30 } as RetentionPolicy,
  cloud: { days: 7, count: 10 } as RetentionPolicy,
  cloudEnabled: true,
};

type ListSource = 'local' | 'cloud' | 'file';

export default function HistoryPanel() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [secret, setSecret] = useState<string | undefined>(undefined);

  const [localDays, setLocalDays] = useState('7');
  const [localCount, setLocalCount] = useState('30');
  const [cloudDays, setCloudDays] = useState('7');
  const [cloudCount, setCloudCount] = useState('10');
  const [cloudEnabled, setCloudEnabled] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);

  // 消息弹窗（保存/恢复等结果反馈）
  const [messageModal, setMessageModal] = useState<{
    type: 'ok' | 'err' | 'info';
    title: string;
    text: string;
  } | null>(null);

  // 历史列表弹窗
  const [listSource, setListSource] = useState<ListSource | null>(null);
  const [listItems, setListItems] = useState<SnapshotItem[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  // 恢复确认弹窗
  const [restoreTarget, setRestoreTarget] = useState<SnapshotItem | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const lastPersistedHistoryRef = useRef<string>('');
  const historyKey = (h: NonNullable<AppConfig['history']>): string =>
    JSON.stringify({
      local: { days: h.local?.days ?? null, count: h.local?.count ?? null },
      cloud: { days: h.cloud?.days ?? null, count: h.cloud?.count ?? null },
      cloudEnabled: h.cloudEnabled !== false,
    });

  async function loadConfig(): Promise<AppConfig> {
    const cfg = await storage.getConfig();
    setConfig(cfg);
    setSecret(await storage.getSecret());
    const h = cfg.history ?? DEFAULT_H;
    setLocalDays(h.local?.days != null ? String(h.local.days) : '');
    setLocalCount(h.local?.count != null ? String(h.local.count) : '');
    setCloudEnabled(h.cloudEnabled !== false);

    // 第一次进入设置页：从云端拉取云端保留策略并回显（未配置 WebDAV 时用本地缓存）
    let cloud = h.cloud ?? DEFAULT_H.cloud;
    if (cfg.webdav?.url && cfg.webdav?.username) {
      try {
        cloud = await getCloudPolicy(cfg);
      } catch {
        /* 拉取失败则回退本地缓存 */
      }
    }
    setCloudDays(cloud?.days != null ? String(cloud.days) : '');
    setCloudCount(cloud?.count != null ? String(cloud.count) : '');
    return cfg;
  }

  useEffect(() => {
    void (async () => {
      await loadConfig();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 修改保留策略时自动写入本地 config.history，确保直接点“保存”也能带上最新策略
  useEffect(() => {
    if (!config) return;
    const history = {
      local: {
        days: numOrNull(localDays),
        count: numOrNull(localCount),
      } as RetentionPolicy,
      cloud: {
        days: numOrNull(cloudDays),
        count: numOrNull(cloudCount),
      } as RetentionPolicy,
      cloudEnabled,
    };
    lastPersistedHistoryRef.current = historyKey(history);
    void (async () => {
      try {
        const cfg = await storage.getConfig();
        await storage.setConfig({ ...cfg, history });
      } catch {
        /* ignore */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localDays, localCount, cloudDays, cloudCount, cloudEnabled]);

  // 监听 storage 变化：保存/导入后自动刷新 secret、config 与保留策略输入框
  useEffect(() => {
    const handler = (changes: Record<string, unknown>, area: string) => {
      if (area !== 'local') return;
      if (!('config' in changes) && !('secret' in changes)) return;
      void (async () => {
        setSecret(await storage.getSecret());
        const cfg = await storage.getConfig();
        setConfig(cfg);
        const h = cfg.history;
        // 仅当配置被“外部”修改（如导入）时才回填输入框，
        // 避免自身自动持久化写入触发的回填打断用户输入。
        if (h && historyKey(h) !== lastPersistedHistoryRef.current) {
          setLocalDays(h.local?.days != null ? String(h.local.days) : '');
          setLocalCount(h.local?.count != null ? String(h.local.count) : '');
          setCloudEnabled(h.cloudEnabled !== false);
          setCloudDays(h.cloud?.days != null ? String(h.cloud.days) : '');
          setCloudCount(h.cloud?.count != null ? String(h.cloud.count) : '');
        }
      })();
    };
    browser.storage.onChanged.addListener(handler as any);
    return () => browser.storage.onChanged.removeListener(handler as any);
  }, []);

  async function openList(src: ListSource) {
    setListSource(src);
    setListError(null);
    setListItems([]);
    setFile(null);
    if (fileRef.current) fileRef.current.value = '';
    if (src === 'file') return;

    setListLoading(true);
    try {
      const cfg = config ?? (await storage.getConfig());
      const list =
        src === 'local'
          ? await listLocalSnapshots()
          : await listCloudSnapshots(cfg);
      setListItems(list);
    } catch (e) {
      setListError(String((e as Error).message));
    } finally {
      setListLoading(false);
    }
  }

  function closeList() {
    setListSource(null);
  }

  function askRestore(item: SnapshotItem) {
    setRestoreError(null);
    setListSource(null);
    setRestoreTarget(item);
  }

  async function doRestore() {
    if (!restoreTarget) return;
    if (!secret) {
      setRestoreError('未保存同步密码，无法解密历史。请先设置并勾选“在本机保存同步密码”。');
      return;
    }
    setRestoring(true);
    setRestoreError(null);
    try {
      const cfg = config ?? (await storage.getConfig());
      let payload;
      if (restoreTarget.source === 'local') {
        payload = await loadLocalSnapshot(restoreTarget.id, secret);
      } else if (restoreTarget.source === 'cloud') {
        payload = await loadCloudSnapshot(cfg, restoreTarget.id, secret);
      } else {
        if (!file) throw new Error('未选择文件');
        const bytes = new Uint8Array(await file.arrayBuffer());
        payload = await decryptPayload(bytes, secret);
      }
      await browser.runtime.sendMessage({ type: 'restoreSnapshot', payload });
      setRestoreTarget(null);
      setFile(null);
      await loadConfig();
      setMessageModal({ type: 'ok', title: '恢复成功', text: '已恢复到所选历史版本。' });
    } catch (e) {
      setRestoreError(String((e as Error).message));
    } finally {
      setRestoring(false);
    }
  }

  async function onSavePolicy() {
    setSavingPolicy(true);
    try {
      const cfg = await storage.getConfig();
      const local: RetentionPolicy = { days: numOrNull(localDays), count: numOrNull(localCount) };
      const cloud: RetentionPolicy = { days: numOrNull(cloudDays), count: numOrNull(cloudCount) };
      const next: AppConfig = { ...cfg, history: { local, cloud, cloudEnabled } };
      await storage.setConfig(next);
      setConfig(next);
      try {
        await pruneLocal(local);
      } catch {
        /* ignore */
      }

      if (cloudEnabled) {
        if (!next.webdav || !next.webdav.url || !next.webdav.username) {
          setMessageModal({
            type: 'err',
            title: '保存失败',
            text: '云端历史已启用，但尚未配置 WebDAV，云端保留策略未保存。请先在上方配置并保存 WebDAV 连接。',
          });
          setSavingPolicy(false);
          return;
        }
        try {
          await saveCloudPolicy(next, cloud);
        } catch (e) {
          setMessageModal({
            type: 'err',
            title: '保存失败',
            text: '云端保留策略写入失败：' + String((e as Error).message),
          });
          setSavingPolicy(false);
          return;
        }
      }

      setMessageModal({
        type: 'ok',
        title: '保存成功',
        text: cloudEnabled ? '保留策略已保存（本地 + 云端）。' : '保留策略已保存（本地）。',
      });
    } catch (e) {
      setMessageModal({ type: 'err', title: '保存失败', text: String((e as Error).message) });
    } finally {
      setSavingPolicy(false);
    }
  }

  const canUse = !!secret;
  const listTitle =
    listSource === 'local' ? '本地历史' : listSource === 'cloud' ? '云端历史' : '导入历史文件';

  return (
    <section className="card">
      <h2>4. 历史版本与恢复</h2>
      <p className="hint">
        定期保存书签快照，可把本地书签恢复到某个历史版本。历史快照用同步密码加密存储。
        {!canUse && (
          <b> 需先在上方“端到端加密”里设置并勾选“在本机保存同步密码”后才能使用历史功能。</b>
        )}
      </p>

      <div className="history-policy">
        <div className="policy-row">
          <span className="policy-title">本地历史保留</span>
          <label className="inline">
            <span>保留天数</span>
            <input type="number" min={1} value={localDays} onChange={(e) => setLocalDays(e.target.value)} placeholder="留空不限" />
          </label>
          <label className="inline">
            <span>最多份数</span>
            <input type="number" min={1} value={localCount} onChange={(e) => setLocalCount(e.target.value)} placeholder="留空不限" />
          </label>
        </div>
        <div className="policy-row">
          <span className="policy-title">云端历史保留</span>
          <label className="inline">
            <span>保留天数</span>
            <input type="number" min={1} value={cloudDays} onChange={(e) => setCloudDays(e.target.value)} placeholder="留空不限" />
          </label>
          <label className="inline">
            <span>最多份数</span>
            <input type="number" min={1} value={cloudCount} onChange={(e) => setCloudCount(e.target.value)} placeholder="留空不限" />
          </label>
          <label className="check">
            <input type="checkbox" checked={cloudEnabled} onChange={(e) => setCloudEnabled(e.target.checked)} />
            <span>启用云端历史</span>
          </label>
        </div>
      </div>

      <div className="history-actions">
        <button className="history-btn" onClick={onSavePolicy} disabled={savingPolicy || !canUse}>
          {savingPolicy ? '保存中…' : '保存保留策略'}
        </button>
      </div>

      <div className="history-actions">
        <span className="history-actions-label">恢复策略：</span>
        <button className="history-btn" onClick={() => openList('local')} disabled={!canUse}>
          本地历史
        </button>
        <button className="history-btn" onClick={() => openList('cloud')} disabled={!canUse}>
          云端历史
        </button>
        <button className="history-btn" onClick={() => openList('file')} disabled={!canUse}>
          导入文件
        </button>
      </div>

      {/* 历史列表弹窗（本地/云端/导入文件） */}
      <Modal
        open={!!listSource}
        title={listTitle}
        onClose={closeList}
        footer={
          listSource === 'file' ? (
            <>
              <button className="ghost" onClick={closeList}>
                关闭
              </button>
              <button
                className="primary"
                disabled={!file}
                onClick={() => {
                  if (file) askRestore({ id: '', source: 'file', createdAt: 0, label: file.name });
                }}
              >
                恢复此文件
              </button>
            </>
          ) : (
            <button className="ghost" onClick={closeList}>
              关闭
            </button>
          )
        }
      >
        {listSource === 'file' ? (
          <label>
            <span>选择历史快照文件（.enc）</span>
            <input
              ref={fileRef}
              type="file"
              accept=".enc,application/octet-stream"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </label>
        ) : (
          <div className="history-list">
            {listLoading && <p className="hint">读取中…</p>}
            {listError && <div className="modal-error">{listError}</div>}
            {!listLoading && !listError && listItems.length === 0 && (
              <p className="hint">暂无历史记录。</p>
            )}
            {!listLoading &&
              !listError &&
              listItems.map((it) => (
                <div className="history-item" key={it.id}>
                  <div className="history-meta">
                    <span>{it.label ?? fmtTime(it.createdAt)}</span>
                    {it.size ? <em>{fmtSize(it.size)}</em> : null}
                  </div>
                  <button className="ghost" onClick={() => askRestore(it)}>
                    恢复
                  </button>
                </div>
              ))}
          </div>
        )}
      </Modal>

      {/* 恢复确认弹窗 */}
      <Modal
        open={!!restoreTarget}
        title="恢复历史版本"
        onClose={() => setRestoreTarget(null)}
        footer={
          <>
            <button className="ghost" onClick={() => setRestoreTarget(null)}>
              取消
            </button>
            <button className="primary" onClick={doRestore} disabled={restoring}>
              {restoring ? '恢复中…' : '确认恢复'}
            </button>
          </>
        }
      >
        <p className="hint">
          将把本地书签恢复到{' '}
          {restoreTarget ? restoreTarget.label ?? fmtTime(restoreTarget.createdAt) : ''}{' '}
          的状态。恢复前会自动备份当前状态。
          <b> 此操作会覆盖当前本地书签，并覆盖云端主文件。</b>
          其它设备可能部分跟随、或在同步时保留其本地修改。
        </p>
        {restoreError && <div className="modal-error">{restoreError}</div>}
      </Modal>

      {/* 消息弹窗（成功/失败） */}
      <Modal
        open={!!messageModal}
        title={messageModal?.title ?? ''}
        onClose={() => setMessageModal(null)}
        footer={
          <button className="primary" onClick={() => setMessageModal(null)}>
            知道了
          </button>
        }
      >
        <p className="hint">{messageModal?.text}</p>
      </Modal>
    </section>
  );
}