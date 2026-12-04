import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import type { AppConfig, SyncState } from '../../lib/types';

const STATUS_TEXT: Record<string, string> = {
  idle: '空闲',
  syncing: '同步中…',
  success: '同步成功',
  error: '同步失败',
};

function fmt(ts?: number): string {
  return ts ? new Date(ts).toLocaleString() : '—';
}

export default function App() {
  const [state, setState] = useState<SyncState>({ status: 'idle' });
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      const s = (await browser.runtime.sendMessage({ type: 'getState' })) as SyncState;
      if (s && s.status) setState(s);
    } catch {
      /* 后台可能尚未就绪 */
    }
    const c = await browser.storage.local.get('config');
    setConfig((c.config as AppConfig) ?? null);
  }

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 3000);
    return () => clearInterval(t);
  }, []);

  async function onSync() {
    setBusy(true);
    try {
      const s = (await browser.runtime.sendMessage({ type: 'syncNow' })) as SyncState;
      if (s && s.status) setState(s);
      else await refresh();
    } catch (e) {
      setState({ status: 'error', lastError: String((e as Error).message) });
    } finally {
      setBusy(false);
    }
  }

  const openOptions = () => browser.runtime.openOptionsPage();
  const configured = !!(config?.webdav?.url && config?.webdav?.username);
  const syncing = busy || state.status === 'syncing';

  return (
    <div className="app">
      <header className="hd">
        <div className="logo">书</div>
        <div className="hd-text">
          <h1>书签同步</h1>
          <div className={`badge ${state.status}`}>
            {STATUS_TEXT[state.status] ?? state.status}
          </div>
        </div>
      </header>

      {!configured && (
        <div className="notice warn">尚未配置 WebDAV 连接，请先前往设置。</div>
      )}

      <div className="rows">
        <div className="row">
          <span>上次同步</span>
          <b>{fmt(state.lastSyncAt)}</b>
        </div>
        <div className="row">
          <span>状态信息</span>
          <b>{state.lastMessage ?? '—'}</b>
        </div>
        {typeof state.conflictCount === 'number' && state.conflictCount > 0 && (
          <div className="row">
            <span>冲突</span>
            <b>{state.conflictCount} 项</b>
          </div>
        )}
      </div>

      {state.lastError && <div className="notice err">{state.lastError}</div>}

      <div className="actions">
        <button
          className="primary"
          onClick={onSync}
          disabled={syncing || !configured}
        >
          {syncing ? '同步中…' : '立即同步'}
        </button>
        <button className="ghost" onClick={openOptions}>
          设置
        </button>
      </div>

      <footer className="ft">端到端加密 · 数据存于你自己的云盘</footer>
    </div>
  );
}