import { useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import {
  WebdavClient,
  normalizeBaseUrl,
  normalizeSavePath,
} from '../../lib/webdav';
import { storage } from '../../lib/storage';
import {
  addRecord,
  listRecords,
  downloadRecord,
  clearCloudExports,
  type CloudRecord,
} from '../../lib/cloudConfig';
import { clearLocalHistory, clearCloudHistory } from '../../lib/history';
import {
  encryptConfig,
  decryptConfig,
  type ConfigBundle,
} from '../../lib/configTransfer';
import {
  hasBuiltinConfig,
  readBuiltinConfig,
  buildShareZip,
  downloadBlob,
} from '../../lib/share';
import { DEFAULT_FILENAME, type AppConfig, type SyncState } from '../../lib/types';
import Modal from './Modal';
import HistoryPanel from './HistoryPanel';

interface Msg {
  type: 'ok' | 'err' | 'info';
  text: string;
}

function formatStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function triggerDownload(bytes: Uint8Array, filename: string): void {
  const ab = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([ab], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function App() {
  const [baseUrl, setBaseUrl] = useState('');
  const [savePath, setSavePath] = useState(DEFAULT_FILENAME);
  const [username, setUsername] = useState('');
  const [webdavPassword, setWebdavPassword] = useState('');
  const [syncPassword, setSyncPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [autoSync, setAutoSync] = useState(true);
  const [interval, setIntervalMin] = useState(20);

  const [exportPassword, setExportPassword] = useState('');
  const [exportPassword2, setExportPassword2] = useState('');
  const [exporting, setExporting] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPassword, setImportPassword] = useState('');
  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const [builtinAvailable, setBuiltinAvailable] = useState(false);
  const [builtinPassword, setBuiltinPassword] = useState('');
  const [usingBuiltin, setUsingBuiltin] = useState(false);

  const [sharePassword, setSharePassword] = useState('');
  const [sharePassword2, setSharePassword2] = useState('');
  const [sharing, setSharing] = useState(false);

  const [exportDestLocal, setExportDestLocal] = useState(true);
  const [exportDestCloud, setExportDestCloud] = useState(false);
  const [shareDestLocal, setShareDestLocal] = useState(true);
  const [shareDestCloud, setShareDestCloud] = useState(false);
  const [importSource, setImportSource] = useState<'local' | 'cloud'>('local');

  const [exportTags, setExportTags] = useState<string[]>([]);
  const [exportTagInput, setExportTagInput] = useState('');
  const [shareTags, setShareTags] = useState<string[]>([]);
  const [shareTagInput, setShareTagInput] = useState('');
  const [cloudRecords, setCloudRecords] = useState<CloudRecord[]>([]);
  const [cloudRecordsLoading, setCloudRecordsLoading] = useState(false);
  const [cloudRecordsError, setCloudRecordsError] = useState<string | null>(null);
  const [selectedCloudFile, setSelectedCloudFile] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string[]>([]);

  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [builtinOpen, setBuiltinOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const [msg, setMsg] = useState<Msg | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      const cfg = await storage.getConfig();
      if (cfg.webdav) {
        setBaseUrl(cfg.webdav.url);
        setSavePath(cfg.webdav.path || DEFAULT_FILENAME);
        setUsername(cfg.webdav.username);
        setWebdavPassword(cfg.webdav.password);
      }
      setAutoSync(cfg.autoSync);
      setIntervalMin(cfg.syncIntervalMinutes);
      const sec = await storage.getSecret();
      if (sec) {
        setSyncPassword(sec);
        setRemember(true);
      } else {
        setRemember(false);
      }
    })();
  }, []);

  useEffect(() => {
    void (async () => {
      setBuiltinAvailable(await hasBuiltinConfig());
    })();
  }, []);

  async function ensurePermission(targetUrl: string): Promise<boolean> {
    try {
      const origin = new URL(targetUrl).origin + '/*';
      const granted = await (browser.permissions.request as any)({ origins: [origin] });
      return !!granted;
    } catch {
      return false;
    }
  }

  async function buildBundleFromForm(): Promise<ConfigBundle> {
    const base = normalizeBaseUrl(baseUrl);
    const path = normalizeSavePath(savePath) || DEFAULT_FILENAME;
    const existing = await storage.getConfig();
    const app: AppConfig = {
      ...(base
        ? {
            webdav: {
              url: base,
              username: username.trim(),
              password: webdavPassword,
              path,
            },
          }
        : {}),
      autoSync,
      syncIntervalMinutes: interval,
      history: existing.history,
    };
    return {
      version: 1,
      exportedAt: Date.now(),
      app,
      syncPassword: syncPassword.trim() ? syncPassword : undefined,
    };
  }

  async function applyBundle(
    bundle: ConfigBundle,
  ): Promise<{ granted: boolean; state: SyncState | null }> {
    const app = bundle.app;
    await storage.setConfig(app);
    if (bundle.syncPassword) await storage.setSecret(bundle.syncPassword);
    else await storage.setSecret(undefined);

    let granted = true;
    if (app.webdav) {
      setBaseUrl(app.webdav.url);
      setSavePath(app.webdav.path || DEFAULT_FILENAME);
      setUsername(app.webdav.username);
      setWebdavPassword(app.webdav.password);
      granted = await ensurePermission(app.webdav.url);
    }
    setAutoSync(app.autoSync);
    setIntervalMin(app.syncIntervalMinutes);
    if (bundle.syncPassword) {
      setSyncPassword(bundle.syncPassword);
      setRemember(true);
    } else {
      setSyncPassword('');
      setRemember(false);
    }

    // 导入的保留策略写回云端（如启用云端历史）
    if (app.history && app.history.cloudEnabled !== false && app.webdav) {
      try {
        const { saveCloudPolicy } = await import('../../lib/history');
        await saveCloudPolicy(app, app.history.cloud);
      } catch {
        /* 忽略云端保留策略推送失败 */
      }
    }

    await browser.runtime.sendMessage({ type: 'reloadSchedule' });
    if (!granted) return { granted: false, state: null };

    const state = (await browser.runtime.sendMessage({ type: 'syncNow' })) as SyncState;
    return { granted: true, state };
  }

  async function onTest() {
    setMsg(null);
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
      setMsg({ type: 'err', text: '请先填写 WebDAV 地址' });
      return;
    }
    setTesting(true);
    try {
      await ensurePermission(base);
      const client = new WebdavClient({
        url: base,
        username: username.trim(),
        password: webdavPassword,
        path: normalizeSavePath(savePath) || DEFAULT_FILENAME,
      });
      const r = await client.testConnection();
      setMsg({ type: r.ok ? 'ok' : 'err', text: r.message });
    } catch (e) {
      setMsg({ type: 'err', text: String((e as Error).message) });
    } finally {
      setTesting(false);
    }
  }

  async function onSave() {
    setMsg(null);
    const base = normalizeBaseUrl(baseUrl);
    const path = normalizeSavePath(savePath) || DEFAULT_FILENAME;
    if (!base || !username.trim()) {
      setMsg({ type: 'err', text: '请填写 WebDAV 地址与账号' });
      return;
    }
    if (!syncPassword.trim()) {
      setMsg({ type: 'err', text: '请设置同步密码（用于端到端加密）' });
      return;
    }
    setSaving(true);
    try {
      const granted = await ensurePermission(base);
      if (!granted) {
        setMsg({ type: 'err', text: '未授予访问该服务器域名的权限，无法同步' });
        return;
      }
      // 回显规范化后的地址与路径（自动处理首尾斜杠）
      setBaseUrl(base);
      setSavePath(path);

      const existing = await storage.getConfig();
      const cfg: AppConfig = {
        webdav: {
          url: base,
          username: username.trim(),
          password: webdavPassword,
          path,
        },
        autoSync,
        syncIntervalMinutes: interval,
        history: existing.history,
      };
      await storage.setConfig(cfg);
      if (remember) await storage.setSecret(syncPassword);
      else await storage.setSecret(undefined);

      // 把最新的云端保留策略一并推送到云端（即使用户没单独点“保存保留策略”）。
      // 先探测云端可达：不可达时跳过，避免用本地旧缓存覆盖其它设备更新的策略。
      if (cfg.history && cfg.history.cloudEnabled !== false) {
        try {
          const { getCloudPolicy, saveCloudPolicy } = await import('../../lib/history');
          const remote = await getCloudPolicy(cfg);
          const local = cfg.history.cloud;
          const same =
            (remote.days ?? null) === (local.days ?? null) &&
            (remote.count ?? null) === (local.count ?? null);
          if (!same) await saveCloudPolicy(cfg, local);
        } catch (e) {
          console.warn('云端保留策略未推送（可能网络不可达）', e);
        }
      }

      await browser.runtime.sendMessage({ type: 'reloadSchedule' });
      setMsg({ type: 'info', text: '已保存，正在同步…' });
      const st = (await browser.runtime.sendMessage({ type: 'syncNow' })) as SyncState;
      if (st.status === 'success') {
        setMsg({ type: 'ok', text: `已保存并同步完成：${st.lastMessage ?? ''}` });
      } else {
        setMsg({ type: 'err', text: `已保存，但同步失败：${st.lastError ?? '未知错误'}` });
      }
    } catch (e) {
      setMsg({ type: 'err', text: String((e as Error).message) });
    } finally {
      setSaving(false);
    }
  }

  function formClient(): WebdavClient {
    const base = normalizeBaseUrl(baseUrl);
    if (!base || !username.trim()) throw new Error('请先填写 WebDAV 地址与账号');
    return new WebdavClient({
      url: base,
      username: username.trim(),
      password: webdavPassword,
      path: normalizeSavePath(savePath) || DEFAULT_FILENAME,
    });
  }

  function addExportTag() {
    const v = exportTagInput.trim();
    if (!v) return;
    setExportTags((prev) => (prev.includes(v) ? prev : [...prev, v.slice(0, 40)]));
    setExportTagInput('');
  }
  function removeExportTag(t: string) {
    setExportTags((prev) => prev.filter((x) => x !== t));
  }
  function addShareTag() {
    const v = shareTagInput.trim();
    if (!v) return;
    setShareTags((prev) => (prev.includes(v) ? prev : [...prev, v.slice(0, 40)]));
    setShareTagInput('');
  }
  function removeShareTag(t: string) {
    setShareTags((prev) => prev.filter((x) => x !== t));
  }
  function toggleTagFilter(t: string) {
    setTagFilter((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]));
  }
  async function loadCloudConfigRecords() {
    setCloudRecordsError(null);
    setCloudRecordsLoading(true);
    try {
      const base = normalizeBaseUrl(baseUrl);
      if (!base || !username.trim()) throw new Error('请先填写 WebDAV 地址与账号');
      await ensurePermission(base);
      const client = formClient();
      const recs = await listRecords(client, 'config');
      setCloudRecords(recs);
      setSelectedCloudFile((cur) =>
        cur && recs.some((r) => r.file === cur) ? cur : recs[0]?.file ?? null,
      );
    } catch (e) {
      setCloudRecords([]);
      setSelectedCloudFile(null);
      setCloudRecordsError(String((e as Error).message));
    } finally {
      setCloudRecordsLoading(false);
    }
  }

  function openExport() {
    setModalError(null);
    setExportDestLocal(true);
    setExportDestCloud(false);
    setExportTags([]);
    setExportTagInput('');
    setExportOpen(true);
  }

  async function onExport() {
    setModalError(null);
    if (!exportPassword) {
      setModalError('请先设置导出密码');
      return;
    }
    if (exportPassword !== exportPassword2) {
      setModalError('两次输入的导出密码不一致');
      return;
    }
    if (!exportDestLocal && !exportDestCloud) {
      setModalError('请至少选择一个导出目的地');
      return;
    }
    setExporting(true);
    try {
      // 先申请权限（保留用户手势），再执行耗时加密
      if (exportDestCloud) {
        const base = normalizeBaseUrl(baseUrl);
        if (!base || !username.trim()) throw new Error('导出到云端需先填写 WebDAV 地址与账号');
        await ensurePermission(base);
      }
      const encrypted = await encryptConfig(await buildBundleFromForm(), exportPassword);
      const done: string[] = [];
      if (exportDestLocal) {
        triggerDownload(encrypted, `bookmark-sync-config-${formatStamp()}.bmcfg`);
        done.push('本地');
      }
      if (exportDestCloud) {
        const client = formClient();
        await addRecord(client, 'config', encrypted, exportTags, 'application/octet-stream');
        done.push('云端');
      }
      setExportOpen(false);
      setExportPassword('');
      setExportPassword2('');
      setExportTags([]);
      setExportTagInput('');
      setMsg({
        type: 'ok',
        text: `配置已导出到：${done.join('、')}。请妥善保管导出密码，导入时需要用到。`,
      });
    } catch (e) {
      setModalError(String((e as Error).message));
    } finally {
      setExporting(false);
    }
  }

  function openImport() {
    setModalError(null);
    setImportFile(null);
    setImportPassword('');
    setImportSource('local');
    setCloudRecords([]);
    setCloudRecordsError(null);
    setSelectedCloudFile(null);
    setTagFilter([]);
    setImportOpen(true);
  }

  function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    setImportFile(e.target.files?.[0] ?? null);
  }

  async function onImport() {
    setModalError(null);
    if (!importPassword) {
      setModalError('请输入导出时设置的密码');
      return;
    }
    if (importSource === 'local' && !importFile) {
      setModalError('请先选择配置文件');
      return;
    }
    setImporting(true);
    try {
      // 先申请权限（保留用户手势），避免解密后请求权限失效
      const earlyBase = normalizeBaseUrl(baseUrl);
      if (earlyBase && username.trim()) await ensurePermission(earlyBase);
      let buf: Uint8Array;
      if (importSource === 'local') {
        buf = new Uint8Array(await importFile!.arrayBuffer());
      } else {
        const base = normalizeBaseUrl(baseUrl);
        if (!base || !username.trim()) throw new Error('从云端导入需先填写 WebDAV 地址与账号');
        await ensurePermission(base);
        const client = formClient();
        let remote: Uint8Array | null = null;
        if (selectedCloudFile) {
          remote = await downloadRecord(client, 'config', selectedCloudFile);
        } else {
          // 兼容旧版固定文件
          remote = await client.getExportFile('config.bmcfg');
        }
        if (!remote) throw new Error('云端没有可导入的配置（历史记录或旧版固定文件）');
        buf = remote;
      }
      const bundle = await decryptConfig(buf, importPassword);
      const { granted, state } = await applyBundle(bundle);

      setImportOpen(false);
      setImportPassword('');
      setImportFile(null);
      if (importInputRef.current) importInputRef.current.value = '';

      if (!granted) {
        setMsg({
          type: 'info',
          text: '配置已导入，但未授予云盘域名访问权限。请点击下方“保存”完成授权。',
        });
        return;
      }
      if (state && state.status === 'success') {
        setMsg({ type: 'ok', text: `配置已导入并同步完成：${state.lastMessage ?? ''}` });
      } else {
        setMsg({ type: 'err', text: `配置已导入，但同步失败：${state?.lastError ?? '未知错误'}` });
      }
    } catch (e) {
      setModalError(String((e as Error).message));
    } finally {
      setImporting(false);
    }
  }

  function openUseBuiltin() {
    setMsg(null);
    if (!builtinPassword) {
      setMsg({ type: 'err', text: '请输入分享者提供的分享密码' });
      return;
    }
    setBuiltinOpen(true);
  }

  async function doUseBuiltin() {
    setBuiltinOpen(false);
    setUsingBuiltin(true);
    try {
      const buf = await readBuiltinConfig();
      const bundle = await decryptConfig(buf, builtinPassword);
      const { granted, state } = await applyBundle(bundle);
      setBuiltinPassword('');

      if (!granted) {
        setMsg({
          type: 'info',
          text: '已应用内置配置，但未授予云盘域名访问权限。请点击下方“保存并同步”完成授权。',
        });
        return;
      }
      if (state && state.status === 'success') {
        setMsg({ type: 'ok', text: `已使用内置配置并同步完成：${state.lastMessage ?? ''}` });
      } else {
        setMsg({ type: 'err', text: `已使用内置配置，但同步失败：${state?.lastError ?? '未知错误'}` });
      }
    } catch (e) {
      setMsg({ type: 'err', text: String((e as Error).message) });
    } finally {
      setUsingBuiltin(false);
    }
  }

  function openShare() {
    setModalError(null);
    setShareDestLocal(true);
    setShareDestCloud(false);
    setShareTags([]);
    setShareTagInput('');
    setShareOpen(true);
  }

  async function onShare() {
    setModalError(null);
    if (!sharePassword) {
      setModalError('请先设置分享密码');
      return;
    }
    if (sharePassword !== sharePassword2) {
      setModalError('两次输入的分享密码不一致');
      return;
    }
    if (!shareDestLocal && !shareDestCloud) {
      setModalError('请至少选择一个分享目的地');
      return;
    }
    setSharing(true);
    try {
      // 先申请权限（保留用户手势），再打包
      if (shareDestCloud) {
        const base = normalizeBaseUrl(baseUrl);
        if (!base || !username.trim()) throw new Error('分享到云端需先填写 WebDAV 地址与账号');
        await ensurePermission(base);
      }
      const blob = await buildShareZip(await buildBundleFromForm(), sharePassword);
      const done: string[] = [];
      if (shareDestLocal) {
        downloadBlob(blob, `bookmark-sync-share-${formatStamp()}.zip`);
        done.push('本地');
      }
      if (shareDestCloud) {
        const client = formClient();
        const buf = new Uint8Array(await blob.arrayBuffer());
        await addRecord(client, 'share', buf, shareTags, 'application/zip');
        done.push('云端');
      }
      setShareOpen(false);
      setSharePassword('');
      setSharePassword2('');
      setShareTags([]);
      setShareTagInput('');
      setMsg({
        type: 'ok',
        text: `分享包已生成到：${done.join('、')}。请把分享密码另行告知接收方。`,
      });
    } catch (e) {
      setModalError(String((e as Error).message));
    } finally {
      setSharing(false);
    }
  }

  function openReset() {
    setMsg(null);
    setResetOpen(true);
  }

  async function doReset() {
    setResetOpen(false);
    try {
      await storage.clearAll();
      setMsg({ type: 'ok', text: '本地同步状态已重置' });
    } catch (e) {
      setMsg({ type: 'err', text: String((e as Error).message) });
    }
  }

  function openClear() {
    setModalError(null);
    setClearOpen(true);
  }

  async function onClearAll() {
    setModalError(null);
    try {
      const cfg = await storage.getConfig();
      const failures: string[] = [];
      if (cfg.webdav) {
        try {
          await clearCloudExports(cfg);
        } catch (e) {
          failures.push('云端导出历史');
          console.warn('清空云端导出历史失败', e);
        }
        try {
          await clearCloudHistory(cfg);
        } catch (e) {
          failures.push('云端历史快照');
          console.warn('清空云端历史快照失败', e);
        }
      }
      try {
        await clearLocalHistory();
      } catch (e) {
        failures.push('本地历史快照');
        console.warn('清空本地历史失败', e);
      }
      await storage.clearAll();
      await storage.clearConfig();
      setBaseUrl('');
      setSavePath(DEFAULT_FILENAME);
      setUsername('');
      setWebdavPassword('');
      setSyncPassword('');
      setRemember(false);
      setAutoSync(true);
      setIntervalMin(20);
      await browser.runtime.sendMessage({ type: 'reloadSchedule' });
      setClearOpen(false);
      if (failures.length) {
        setMsg({
          type: 'err',
          text: `配置已清空，但以下历史未能清除：${failures.join('、')}。可在网络恢复后重试。`,
        });
      } else {
        setMsg({ type: 'ok', text: '已清空全部配置（含历史记录），扩展已恢复未配置状态。' });
      }
    } catch (e) {
      setModalError(String((e as Error).message));
    }
  }

  return (
    <div className="page">
      <header className="hd">
        <div className="logo">书</div>
        <div>
          <h1>书签同步 · 设置</h1>
          <p className="sub">WebDAV 存储 + 端到端加密，数据只存在你自己的云盘</p>
        </div>
      </header>


      {builtinAvailable && (
        <section className="card builtin">
          <h2>检测到分享包内置配置</h2>
          <p className="hint">
            此扩展来自一个分享包，内含一份加密配置（WebDAV 连接与同步密码）。输入分享者提供的分享密码即可一键使用；也可以忽略它，在下方手动填写各项信息。
          </p>
          <label>
            <span>分享密码</span>
            <input
              type="password"
              value={builtinPassword}
              onChange={(e) => setBuiltinPassword(e.target.value)}
              placeholder="输入分享者提供的密码"
            />
          </label>
          <div className="row-actions">
            <button className="primary" onClick={openUseBuiltin} disabled={usingBuiltin}>
              {usingBuiltin ? '应用中…' : '使用内置配置'}
            </button>
          </div>
        </section>
      )}

      <div className="card-outer-actions">
        <button className="secondary" onClick={openExport}>导出配置</button>
        <button className="secondary" onClick={openImport}>导入配置</button>
        <button className="secondary" onClick={openShare}>分享</button>
      </div>

      <section className="card">
        <h2>1. WebDAV 云盘连接</h2>
        <p className="hint">
          需原生支持标准 WebDAV 的云盘（如坚果云、Nextcloud、InfiniCLOUD、群晖 NAS）。坚果云请使用“应用密码”。
        </p>
        <label>
          <span>WebDAV 地址</span>
          <input
            type="text"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://dav.jianguoyun.com/dav"
          />
        </label>
        <label>
          <span>保存路径</span>
          <input
            type="text"
            value={savePath}
            onChange={(e) => setSavePath(e.target.value)}
            placeholder="bookmark-sync/bookmarks.enc"
          />
        </label>
        <p className="hint small">
          地址填服务器根；保存路径为相对路径，可填目录或完整文件名（留空默认 bookmarks.enc）。开头/结尾的多余斜杠会自动处理。
        </p>
        <label>
          <span>账号</span>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="邮箱 / 用户名"
          />
        </label>
        <label>
          <span>应用密码</span>
          <input
            type="password"
            value={webdavPassword}
            onChange={(e) => setWebdavPassword(e.target.value)}
            placeholder="应用专用密码"
          />
        </label>
        <div className="row-actions">
          <button className="ghost" onClick={onTest} disabled={testing}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>2. 端到端加密</h2>
        <p className="hint">
          同步密码仅在本机使用，用于加密书签后再上传。云盘上只有密文。
          <b>请务必牢记——忘记密码将无法恢复数据。</b>
        </p>
        <label>
          <span>同步密码</span>
          <input
            type="password"
            value={syncPassword}
            onChange={(e) => setSyncPassword(e.target.value)}
            placeholder="设置一个强密码"
          />
        </label>
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>在本机保存同步密码（自动同步需要）</span>
        </label>
      </section>

      <section className="card">
        <h2>3. 同步策略</h2>
        <label className="check">
          <input type="checkbox" checked={autoSync} onChange={(e) => setAutoSync(e.target.checked)} />
          <span>开启自动同步（本地变更后上传 + 定时拉取）</span>
        </label>
        <label>
          <span>定时拉取间隔（分钟）</span>
          <input
            type="number"
            min={1}
            max={1440}
            value={interval}
            onChange={(e) => setIntervalMin(Number(e.target.value) || 20)}
          />
        </label>
      </section>


      <HistoryPanel />

      <div className="bottom">
        <button className="primary" onClick={onSave} disabled={saving}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button className="danger" onClick={openReset}>
          重置本地同步状态
        </button>
        <button className="danger" onClick={openClear}>
          清空全部配置
        </button>

      </div>

      <Modal
        open={exportOpen}
        title="导出配置"
        onClose={() => setExportOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setExportOpen(false)}>
              取消
            </button>
            <button className="primary" onClick={onExport} disabled={exporting}>
              {exporting ? '导出中…' : '确认导出'}
            </button>
          </>
        }
      >
        <p className="hint">
          设置一个导出密码用于加密导出文件。<b>忘记该密码将无法导入</b>，请与导出文件一起妥善保管。
        </p>
        <label>
          <span>导出密码</span>
          <input
            type="password"
            value={exportPassword}
            onChange={(e) => setExportPassword(e.target.value)}
            placeholder="自定义，用于加密导出文件"
          />
        </label>
        <label>
          <span>确认导出密码</span>
          <input
            type="password"
            value={exportPassword2}
            onChange={(e) => setExportPassword2(e.target.value)}
            placeholder="再次输入"
          />
        </label>
        <div className="row-actions" style={{ marginTop: 14 }}>
          <span className="policy-title">导出目的地</span>
          <label className="check">
            <input
              type="checkbox"
              checked={exportDestLocal}
              onChange={(e) => setExportDestLocal(e.target.checked)}
            />
            <span>本地</span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={exportDestCloud}
              onChange={(e) => setExportDestCloud(e.target.checked)}
            />
            <span>云端</span>
          </label>
        </div>
        {exportDestCloud && (
          <>
            <div className="row-actions" style={{ marginTop: 14 }}>
              <span className="policy-title">标签（云端）</span>
              <input
                type="text"
                value={exportTagInput}
                onChange={(e) => setExportTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addExportTag();
                  }
                }}
                placeholder="输入标签后回车或点添加"
                style={{ width: 180 }}
              />
              <button className="ghost" onClick={addExportTag}>
                添加
              </button>
            </div>
            {exportTags.length > 0 && (
              <div className="row-actions">
                {exportTags.map((t) => (
                  <span className="tag-chip" key={t}>
                    {t}
                    <button type="button" className="tag-x" onClick={() => removeExportTag(t)}>
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </>
        )}
        {modalError && <div className="modal-error">{modalError}</div>}
      </Modal>

      <Modal
        open={importOpen}
        title="导入配置"
        onClose={() => setImportOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setImportOpen(false)}>
              取消
            </button>
            <button
              className="primary"
              onClick={onImport}
              disabled={
                importing ||
                (importSource === 'local' && !importFile) ||
                (importSource === 'cloud' && cloudRecordsLoading)
              }
            >
              {importing ? '导入中…' : '导入'}
            </button>
          </>
        }
      >
        <p className="hint">导入将覆盖当前设备上的 WebDAV 连接与同步配置。</p>
        <div className="row-actions">
          <span className="policy-title">导入来源</span>
          <label className="check">
            <input
              type="radio"
              name="importSource"
              checked={importSource === 'local'}
              onChange={() => setImportSource('local')}
            />
            <span>本地</span>
          </label>
          <label className="check">
            <input
              type="radio"
              name="importSource"
              checked={importSource === 'cloud'}
              onChange={() => {
                setImportSource('cloud');
                void loadCloudConfigRecords();
              }}
            />
            <span>云端</span>
          </label>
        </div>
        {importSource === 'local' && (
          <label>
            <span>选择配置文件（.bmcfg）</span>
            <input
              ref={importInputRef}
              type="file"
              accept=".bmcfg,application/octet-stream"
              onChange={onPickFile}
            />
          </label>
        )}
        {importSource === 'cloud' && (
          <div>
            <div className="row-actions" style={{ marginTop: 10 }}>
              <span className="policy-title">按标签筛选</span>
              {Array.from(new Set(cloudRecords.flatMap((r) => r.tags))).map((t) => (
                <button
                  type="button"
                  key={t}
                  className={tagFilter.includes(t) ? 'tag-chip active' : 'tag-chip'}
                  onClick={() => toggleTagFilter(t)}
                >
                  {t}
                </button>
              ))}
              {cloudRecords.length === 0 && !cloudRecordsLoading && (
                <span className="hint">（无历史，将尝试旧版固定文件）</span>
              )}
            </div>
            {cloudRecordsLoading && <p className="hint">读取云端历史…</p>}
            {cloudRecordsError && <div className="modal-error">{cloudRecordsError}</div>}
            <div className="history-list">
              {(tagFilter.length
                ? cloudRecords.filter((r) => r.tags.some((t) => tagFilter.includes(t)))
                : cloudRecords
              ).map((r) => (
                <div className="history-item" key={r.file}>
                  <div className="history-meta">
                    <input
                      type="radio"
                      name="cloudRecord"
                      checked={selectedCloudFile === r.file}
                      onChange={() => setSelectedCloudFile(r.file)}
                    />
                    <span>{new Date(r.createdAt).toLocaleString()}</span>
                    {r.tags.length > 0 && <em>{r.tags.join('、')}</em>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <label>
          <span>导出密码</span>
          <input
            type="password"
            value={importPassword}
            onChange={(e) => setImportPassword(e.target.value)}
            placeholder="输入导出时设置的密码"
          />
        </label>
        {modalError && <div className="modal-error">{modalError}</div>}
      </Modal>

      <Modal
        open={shareOpen}
        title="分享（打包插件 + 配置）"
        onClose={() => setShareOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setShareOpen(false)}>
              取消
            </button>
            <button className="primary" onClick={onShare} disabled={sharing}>
              {sharing ? '生成中…' : '生成分享包'}
            </button>
          </>
        }
      >
        <p className="hint">
          生成一个压缩包，内含插件本体与用分享密码加密的配置。接收方解压后加载扩展，可用分享密码使用内置配置。分享密码请另行告知接收方。
        </p>
        <label>
          <span>分享密码</span>
          <input
            type="password"
            value={sharePassword}
            onChange={(e) => setSharePassword(e.target.value)}
            placeholder="自定义，用于加密内置配置"
          />
        </label>
        <label>
          <span>确认分享密码</span>
          <input
            type="password"
            value={sharePassword2}
            onChange={(e) => setSharePassword2(e.target.value)}
            placeholder="再次输入"
          />
        </label>
        <div className="row-actions" style={{ marginTop: 14 }}>
          <span className="policy-title">分享目的地</span>
          <label className="check">
            <input
              type="checkbox"
              checked={shareDestLocal}
              onChange={(e) => setShareDestLocal(e.target.checked)}
            />
            <span>本地</span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={shareDestCloud}
              onChange={(e) => setShareDestCloud(e.target.checked)}
            />
            <span>云端</span>
          </label>
        </div>
        {shareDestCloud && (
          <>
            <div className="row-actions" style={{ marginTop: 14 }}>
              <span className="policy-title">标签（云端）</span>
              <input
                type="text"
                value={shareTagInput}
                onChange={(e) => setShareTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addShareTag();
                  }
                }}
                placeholder="输入标签后回车或点添加"
                style={{ width: 180 }}
              />
              <button className="ghost" onClick={addShareTag}>
                添加
              </button>
            </div>
            {shareTags.length > 0 && (
              <div className="row-actions">
                {shareTags.map((t) => (
                  <span className="tag-chip" key={t}>
                    {t}
                    <button type="button" className="tag-x" onClick={() => removeShareTag(t)}>
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </>
        )}
        {modalError && <div className="modal-error">{modalError}</div>}
      </Modal>

      <Modal
        open={clearOpen}
        title="清空全部配置"
        onClose={() => setClearOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setClearOpen(false)}>
              取消
            </button>
            <button className="danger" onClick={onClearAll}>
              确认清空
            </button>
          </>
        }
      >
        <p className="hint">
          将删除 WebDAV 连接、同步密码、同步策略与本地同步状态，恢复到未配置状态。<b>云盘上的书签数据不会被删除。</b>确定要清空吗？
        </p>
        {modalError && <div className="modal-error">{modalError}</div>}
      </Modal>

      <Modal
        open={resetOpen}
        title="重置本地同步状态"
        onClose={() => setResetOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setResetOpen(false)}>
              取消
            </button>
            <button className="danger" onClick={doReset}>
              确认重置
            </button>
          </>
        }
      >
        <p className="hint">
          确定要清除本地同步基线、ETag 与 GUID 映射吗？<b>云盘上的数据不会被删除。</b>
        </p>
      </Modal>

      <Modal
        open={builtinOpen}
        title="使用内置配置"
        onClose={() => setBuiltinOpen(false)}
        footer={
          <>
            <button className="ghost" onClick={() => setBuiltinOpen(false)}>
              取消
            </button>
            <button className="primary" onClick={doUseBuiltin} disabled={usingBuiltin}>
              {usingBuiltin ? '应用中…' : '确认使用'}
            </button>
          </>
        }
      >
        <p className="hint">
          将使用分享包内置配置覆盖当前设备上的 WebDAV 连接与同步配置，确定继续吗？
        </p>
      </Modal>

      <Modal
        open={!!msg}
        title={msg?.type === 'ok' ? '成功' : msg?.type === 'err' ? '失败' : '提示'}
        onClose={() => setMsg(null)}
        footer={
          <button className="primary" onClick={() => setMsg(null)}>
            知道了
          </button>
        }
      >
        <p className="hint">{msg?.text}</p>
      </Modal>

      <footer className="ft">
        首次使用会与云盘已有数据合并（拉取 + 合并 + 上传）。若为全新云盘，则上传本机书签。
      </footer>
    </div>
  );
}