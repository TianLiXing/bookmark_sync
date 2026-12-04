import { DEFAULT_FILENAME, type WebdavConfig } from './types';

export interface RemoteStat {
  etag: string | null;
  lastModified: number | null;
  size: number | null;
}

export type WebdavErrorCode =
  | 'AUTH'
  | 'NOT_FOUND'
  | 'PRECONDITION'
  | 'NO_PARENT'
  | 'NETWORK'
  | 'CORS'
  | 'SERVER';

export class WebdavError extends Error {
  code: WebdavErrorCode;
  status?: number;
  constructor(code: WebdavErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'WebdavError';
  }
}

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8" ?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop>' +
  '<d:getetag/><d:getlastmodified/><d:getcontentlength/><d:resourcetype/>' +
  '</d:prop></d:propfind>';

/** 规范化服务器地址：去首尾空白，去掉结尾多余斜杠 */
export function normalizeBaseUrl(url: string): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

/** 规范化保存路径：去首尾空白、反斜杠转正斜杠、去掉开头斜杠、合并重复斜杠 */
export function normalizeSavePath(path: string): string {
  return (path ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
}

interface SplitPath {
  dir: string;
  file: string;
}

/** 将保存路径拆成目录与文件名；为空或以 / 结尾视为目录，自动补默认文件名 */
export function splitSavePath(path: string | undefined): SplitPath {
  const p = normalizeSavePath(path ?? '');
  if (!p) return { dir: '', file: DEFAULT_FILENAME };
  if (p.endsWith('/')) {
    return { dir: p.replace(/\/+$/, ''), file: DEFAULT_FILENAME };
  }
  const idx = p.lastIndexOf('/');
  if (idx === -1) return { dir: '', file: p };
  return { dir: p.slice(0, idx), file: p.slice(idx + 1) };
}

function toBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function extractTag(xml: string, tag: string): string | null {
  const re = new RegExp(
    `<(?:[a-zA-Z0-9]+:)?${tag}[^>]*>([\\s\\S]*?)</(?:[a-zA-Z0-9]+:)?${tag}>`,
    'i',
  );
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

interface MultiStatusEntry {
  href: string;
  isCollection: boolean;
  size: number | null;
  lastModified: number | null;
}

/** 解析 PROPFIND 的 multistatus 响应（正则实现，兼容 service worker 无 DOMParser） */
function parseMultistatus(xml: string): MultiStatusEntry[] {
  const out: MultiStatusEntry[] = [];
  const respRe =
    /<(?:[a-zA-Z0-9]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9]+:)?response>/gi;
  let m: RegExpExecArray | null;
  while ((m = respRe.exec(xml))) {
    const block = m[1];
    const href = extractTag(block, 'href');
    if (!href) continue;
    const isCollection =
      /<(?:[a-zA-Z0-9]+:)?collection\b[^>]*\/?>/i.test(block) ||
      href.endsWith('/');
    const sizeStr = extractTag(block, 'getcontentlength');
    const lastMod = extractTag(block, 'getlastmodified');
    out.push({
      href,
      isCollection,
      size: sizeStr ? Number(sizeStr) : null,
      lastModified: lastMod ? Date.parse(lastMod) : null,
    });
  }
  return out;
}

function basenameFromHref(href: string): string {
  const clean = href.split('?')[0];
  const idx = clean.lastIndexOf('/');
  const raw = idx >= 0 ? clean.slice(idx + 1) : clean;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export class WebdavClient {
  private config: WebdavConfig;
  private authHeader: string;

  constructor(config: WebdavConfig) {
    this.config = config;
    this.authHeader = 'Basic ' + toBase64(`${config.username}:${config.password}`);
  }

  private baseUrl(): string {
    return normalizeBaseUrl(this.config.url);
  }

  private split(): SplitPath {
    return splitSavePath(this.config.path);
  }

  private fileUrl(): string {
    const base = this.baseUrl();
    const { dir, file } = this.split();
    return [base, dir, file].filter((s) => s !== '').join('/');
  }

  private directoryUrl(): string | null {
    const base = this.baseUrl();
    const { dir } = this.split();
    return dir ? `${base}/${dir}` : null;
  }

  private async request(input: string, init: RequestInit): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      ...(init.headers as Record<string, string> | undefined),
    };
    try {
      return await fetch(input, { ...init, headers });
    } catch (e) {
      throw new WebdavError(
        'NETWORK',
        `无法连接服务器（可能网络不通或服务器未允许跨域访问）：${String(
          (e as Error)?.message ?? e,
        )}`,
      );
    }
  }

  private ensureOk(res: Response): void {
    if (res.status === 401 || res.status === 403) {
      throw new WebdavError('AUTH', '认证失败：请检查账号与应用密码', res.status);
    }
  }

  /** 确保保存目录存在（逐级自动创建）；无保存目录返回 false，否则返回 true */
  async ensureDirectory(): Promise<boolean> {
    const { dir } = this.split();
    if (!dir) return false;
    await this.ensureDirPath(dir);
    return true;
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    const base = this.baseUrl();
    if (!base) return { ok: false, message: '请填写 WebDAV 地址' };
    const target = this.directoryUrl() ? `${this.directoryUrl()}/` : `${base}/`;
    try {
      const res = await this.request(target, {
        method: 'PROPFIND',
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: '认证失败：请检查账号与应用密码' };
      }
      if (res.status === 404) {
        if (!this.directoryUrl()) {
          return {
            ok: false,
            message: '地址不可访问（服务器返回 404），请检查 WebDAV 地址是否正确',
          };
        }
        try {
          const created = await this.ensureDirectory();
          return {
            ok: true,
            message: created
              ? '保存目录不存在，已自动创建，连接成功'
              : '连接成功',
          };
        } catch (e) {
          return { ok: false, message: (e as Error).message };
        }
      }
      if (!res.ok && res.status !== 207) {
        return { ok: false, message: `服务器返回异常状态码：${res.status}` };
      }
      return { ok: true, message: '连接成功' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async stat(): Promise<RemoteStat | null> {
    const res = await this.request(this.fileUrl(), {
      method: 'PROPFIND',
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    this.ensureOk(res);
    if (res.status === 404) return null;
    if (!res.ok && res.status !== 207) {
      throw new WebdavError('SERVER', `获取文件信息失败：${res.status}`, res.status);
    }
    const text = await res.text();
    const etag = extractTag(text, 'getetag');
    const lastMod = extractTag(text, 'getlastmodified');
    const sizeStr = extractTag(text, 'getcontentlength');
    return {
      etag: etag ? etag.replace(/"/g, '') : null,
      lastModified: lastMod ? Date.parse(lastMod) : null,
      size: sizeStr ? Number(sizeStr) : null,
    };
  }

  async get(): Promise<{ data: Uint8Array; etag: string | null } | null> {
    const res = await this.request(this.fileUrl(), { method: 'GET' });
    this.ensureOk(res);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new WebdavError('SERVER', `下载文件失败：${res.status}`, res.status);
    }
    const buf = await res.arrayBuffer();
    return {
      data: new Uint8Array(buf),
      etag: res.headers.get('ETag')?.replace(/"/g, '') ?? null,
    };
  }

  async put(
    data: Uint8Array,
    ifMatch?: string | null,
  ): Promise<{ etag: string | null }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
    };
    if (ifMatch) headers['If-Match'] = ifMatch;
    const res = await this.request(this.fileUrl(), {
      method: 'PUT',
      headers,
      body: data as unknown as BodyInit,
    });
    this.ensureOk(res);
    if (res.status === 412) {
      throw new WebdavError('PRECONDITION', '远程文件已被其他设备修改', 412);
    }
    if (res.status === 409) {
      throw new WebdavError('NO_PARENT', '目标目录不存在，请检查保存路径', 409);
    }
    if (!res.ok) {
      throw new WebdavError('SERVER', `上传失败：${res.status}`, res.status);
    }
    return { etag: res.headers.get('ETag')?.replace(/"/g, '') ?? null };
  }

  // ===== 历史版本目录（history/）相关能力 =====

  private relUrl(relPath: string): string {
    const base = this.baseUrl();
    const p = normalizeSavePath(relPath);
    return `${base}/${p}`;
  }

  private historyDirRel(): string {
    const { dir } = this.split();
    return dir ? `${dir}/history` : 'history';
  }

  private historyFileRel(name: string): string {
    return `${this.historyDirRel()}/${name}`;
  }

  async ensureHistoryDir(): Promise<void> {
    // 逐级创建 history 目录（其父级保存目录也会一并创建）
    await this.ensureDirPath(this.historyDirRel());
  }

  /** 对单个相对目录做 MKCOL；已存在或已可访问视为成功 */
  private async mkcol(relDir: string): Promise<void> {
    const url = this.relUrl(relDir) + '/';
    const res = await this.request(url, { method: 'MKCOL' });
    this.ensureOk(res);
    if (res.ok || res.status === 405) return; // 已创建 / 已存在
    if (res.status === 409) {
      // 409 可能是“已存在”，也可能是“父目录不存在”——用 PROPFIND 探测
      const probe = await this.request(url, {
        method: 'PROPFIND',
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      if (probe.ok || probe.status === 207) return;
      throw new WebdavError('NO_PARENT', `无法创建目录：${relDir}（父目录不存在）`, 409);
    }
    throw new WebdavError('SERVER', `创建目录失败：${res.status}`, res.status);
  }

  /** 逐级创建相对目录：a/b/c 会依次创建 a、a/b、a/b/c */
  private async ensureDirPath(relDir: string): Promise<void> {
    const norm = normalizeSavePath(relDir);
    if (!norm) return;
    let cur = '';
    for (const seg of norm.split('/').filter(Boolean)) {
      cur = cur ? `${cur}/${seg}` : seg;
      await this.mkcol(cur);
    }
  }

  async listHistoryFiles(): Promise<
    { name: string; size: number | null; lastModified: number | null }[]
  > {
    const res = await this.request(this.relUrl(this.historyDirRel()) + '/', {
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    this.ensureOk(res);
    if (res.status === 404) return [];
    if (!res.ok && res.status !== 207) {
      throw new WebdavError('SERVER', `列出历史目录失败：${res.status}`, res.status);
    }
    const xml = await res.text();
    const result: {
      name: string;
      size: number | null;
      lastModified: number | null;
    }[] = [];
    for (const it of parseMultistatus(xml)) {
      if (it.isCollection) continue;
      const name = basenameFromHref(it.href);
      if (!name || name === '_retention.json' || !name.endsWith('.enc')) continue;
      result.push({ name, size: it.size, lastModified: it.lastModified });
    }
    return result;
  }

  async getHistoryFile(name: string): Promise<Uint8Array | null> {
    const res = await this.request(this.relUrl(this.historyFileRel(name)), {
      method: 'GET',
    });
    this.ensureOk(res);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new WebdavError('SERVER', `下载历史文件失败：${res.status}`, res.status);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async putHistoryFile(name: string, data: Uint8Array): Promise<void> {
    const res = await this.request(this.relUrl(this.historyFileRel(name)), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data as unknown as BodyInit,
    });
    this.ensureOk(res);
    if (!res.ok) {
      throw new WebdavError('SERVER', `写入历史文件失败：${res.status}`, res.status);
    }
  }

  async deleteHistoryFile(name: string): Promise<void> {
    const res = await this.request(this.relUrl(this.historyFileRel(name)), {
      method: 'DELETE',
    });
    this.ensureOk(res);
    if (!res.ok && res.status !== 404) {
      throw new WebdavError('SERVER', `删除历史文件失败：${res.status}`, res.status);
    }
  }

  async getRetentionJson(): Promise<string | null> {
    const res = await this.request(
      this.relUrl(this.historyFileRel('_retention.json')),
      { method: 'GET' },
    );
    this.ensureOk(res);
    if (res.status === 404 || !res.ok) return null;
    return res.text();
  }

  async putRetentionJson(text: string): Promise<void> {
    const res = await this.request(
      this.relUrl(this.historyFileRel('_retention.json')),
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: text as unknown as BodyInit,
      },
    );
    this.ensureOk(res);
    if (!res.ok) {
      throw new WebdavError('SERVER', `写入历史保留策略失败：${res.status}`, res.status);
    }
  }

  // ===== 云端配置/分享导出（保存目录下的 export/） =====

  async getRaw(relPath: string): Promise<Uint8Array | null> {
    const r = await this.getRawWithMeta(relPath);
    return r ? r.data : null;
  }

  async getRawWithMeta(
    relPath: string,
  ): Promise<{ data: Uint8Array; etag: string | null } | null> {
    const res = await this.request(this.relUrl(relPath), { method: 'GET' });
    this.ensureOk(res);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new WebdavError('SERVER', `下载文件失败：${res.status}`, res.status);
    }
    return {
      data: new Uint8Array(await res.arrayBuffer()),
      etag: res.headers.get('ETag')?.replace(/"/g, '') ?? null,
    };
  }

  async putRaw(
    relPath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream',
    ifMatch?: string | null,
  ): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if (ifMatch) headers['If-Match'] = ifMatch;
    const res = await this.request(this.relUrl(relPath), {
      method: 'PUT',
      headers,
      body: data as unknown as BodyInit,
    });
    this.ensureOk(res);
    if (res.status === 412) {
      throw new WebdavError('PRECONDITION', '远程索引已被其他设备修改', 412);
    }
    if (!res.ok) {
      throw new WebdavError('SERVER', `上传文件失败：${res.status}`, res.status);
    }
  }

  exportDirRel(): string {
    const { dir } = this.split();
    return dir ? `${dir}/export` : 'export';
  }

  async putExportFile(
    name: string,
    data: Uint8Array,
    contentType?: string,
  ): Promise<void> {
    await this.ensureDirPath(this.exportDirRel());
    await this.putRaw(`${this.exportDirRel()}/${name}`, data, contentType);
  }

  async getExportFile(name: string): Promise<Uint8Array | null> {
    return this.getRaw(`${this.exportDirRel()}/${name}`);
  }

  /** 列出某相对目录下的文件（不含子目录） */
  async listDirFiles(
    relDir: string,
  ): Promise<{ name: string; size: number | null; lastModified: number | null }[]> {
    const res = await this.request(this.relUrl(relDir) + '/', {
      method: 'PROPFIND',
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    this.ensureOk(res);
    if (res.status === 404) return [];
    if (!res.ok && res.status !== 207) {
      throw new WebdavError('SERVER', `列出目录失败：${res.status}`, res.status);
    }
    const xml = await res.text();
    const out: { name: string; size: number | null; lastModified: number | null }[] = [];
    for (const it of parseMultistatus(xml)) {
      if (it.isCollection) continue;
      const name = basenameFromHref(it.href);
      if (!name) continue;
      out.push({ name, size: it.size, lastModified: it.lastModified });
    }
    return out;
  }

  async deleteRaw(relPath: string): Promise<void> {
    const res = await this.request(this.relUrl(relPath), { method: 'DELETE' });
    this.ensureOk(res);
    if (!res.ok && res.status !== 404) {
      throw new WebdavError('SERVER', `删除文件失败：${res.status}`, res.status);
    }
  }

  /** 确保某文件的父目录存在 */
  async ensureDirForFile(relPath: string): Promise<void> {
    const p = normalizeSavePath(relPath);
    const i = p.lastIndexOf('/');
    if (i > 0) await this.ensureDirPath(p.slice(0, i));
  }

  /** 写入任意相对路径（自动创建父目录） */
  async putRawPath(
    relPath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream',
  ): Promise<void> {
    await this.ensureDirForFile(relPath);
    await this.putRaw(relPath, data, contentType);
  }
}