import { browser } from 'wxt/browser';
import JSZip from 'jszip';
import { encryptConfig, type ConfigBundle } from './configTransfer';

/** 分享包内置的加密配置文件名 */
export const BUILTIN_CONFIG_FILENAME = 'shared-config.bmcfg';
/** 构建时生成、列出扩展全部文件的清单 */
const FILELIST = 'bundle-files.json';
/** 解压后得到的扩展目录名 */
const ROOT_DIR = 'bookmark-sync';

function runtimeUrl(path: string): string {
  return (browser.runtime as unknown as { getURL: (p: string) => string }).getURL(path);
}

export async function hasBuiltinConfig(): Promise<boolean> {
  try {
    const res = await fetch(runtimeUrl(BUILTIN_CONFIG_FILENAME));
    return res.ok;
  } catch {
    return false;
  }
}

export async function readBuiltinConfig(): Promise<Uint8Array> {
  const res = await fetch(runtimeUrl(BUILTIN_CONFIG_FILENAME));
  if (!res.ok) throw new Error('未找到内置配置文件');
  return new Uint8Array(await res.arrayBuffer());
}

async function loadFileList(): Promise<string[]> {
  const res = await fetch(runtimeUrl(FILELIST));
  if (!res.ok) {
    throw new Error('缺少文件清单（bundle-files.json），当前可能为开发模式，请使用构建版再分享');
  }
  const list = (await res.json()) as unknown;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('扩展文件清单为空，无法生成分享包');
  }
  return list.filter((x): x is string => typeof x === 'string');
}

/**
 * 生成分享包：把扩展自身的全部文件 + 用分享密码加密的配置打包成一个 zip。
 * 解压后即为一个可直接「加载已解压的扩展程序」的目录，且内置了一份加密配置。
 */
export async function buildShareZip(
  bundle: ConfigBundle,
  password: string,
): Promise<Blob> {
  const files = await loadFileList();
  const zip = new JSZip();
  const root = zip.folder(ROOT_DIR);
  if (!root) throw new Error('创建压缩包失败');

  for (const filePath of files) {
    if (filePath === BUILTIN_CONFIG_FILENAME) continue;
    const res = await fetch(runtimeUrl(filePath));
    if (!res.ok) throw new Error(`读取扩展文件失败：${filePath}`);
    root.file(filePath, await res.arrayBuffer());
  }

  const cfg = await encryptConfig(bundle, password);
  root.file(BUILTIN_CONFIG_FILENAME, cfg);

  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}