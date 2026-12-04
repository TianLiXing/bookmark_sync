#!/usr/bin/env node
// 书签恢复工具：把多种副本来源转换为可导入 Chrome 的书签 HTML。
// 用法：
//   node scripts/recover-bookmarks.mjs --chrome <Bookmarks 或 Bookmarks.bak 路径> --out 恢复书签.html
//   node scripts/recover-bookmarks.mjs --baseline <baseline.json> --out 恢复书签.html
//   node scripts/recover-bookmarks.mjs --enc <bookmarks.enc> --password <同步密码> --out 恢复书签.html
import fs from 'node:fs';

const MAGIC = [0x42, 0x4d, 0x4b, 0x31]; // "BMK1"

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function indent(n) {
  return '    '.repeat(n);
}

async function deriveKey(password, salt, iterations) {
  const enc = new TextEncoder().encode(password);
  const baseKey = await crypto.subtle.importKey('raw', enc, 'PBKDF2', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

export async function decryptEnc(input, password) {
  const blob = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (blob.length < 4 + 1 + 1 + 4 + 1 + 16 + 12) {
    throw new Error('不是本应用生成的加密文件（长度不足）');
  }
  for (let i = 0; i < 4; i++) {
    if (blob[i] !== MAGIC[i]) throw new Error('不是本应用生成的加密文件（标识不符）');
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const iterations = view.getUint32(6, false);
  const saltLen = blob[10];
  const salt = blob.slice(11, 11 + saltLen);
  const ivOff = 11 + saltLen;
  const iv = blob.slice(ivOff, ivOff + 12);
  const cipherOff = ivOff + 12;
  const header = blob.slice(0, cipherOff);
  const cipher = blob.slice(cipherOff);
  const key = await deriveKey(password, salt, iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: header, tagLength: 128 },
      key,
      cipher,
    );
  } catch {
    throw new Error('解密失败：同步密码错误或文件已损坏');
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

function nsHtml(body) {
  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
${body}
</DL><p>
`;
}

// 解析 Chrome 原生 Bookmarks / Bookmarks.bak（JSON 树）
export function chromeToHtml(json) {
  const parts = [];
  const roots = json.roots || {};
  const walk = (node, depth) => {
    if (!node) return;
    if (node.type === 'url' || node.url) {
      parts.push(`${indent(depth)}<DT><A HREF="${esc(node.url)}">${esc(node.name)}</A>`);
      return;
    }
    parts.push(`${indent(depth)}<DT><H3>${esc(node.name)}</H3>`);
    parts.push(`${indent(depth)}<DL><p>`);
    for (const c of node.children || []) walk(c, depth + 1);
    parts.push(`${indent(depth)}</DL><p>`);
  };
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    if (roots[key]) walk(roots[key], 1);
  }
  return nsHtml(parts.join('\n'));
}

// 解析插件同步载荷 SyncPayload（baseline 或解密后的 .enc）
export function payloadToHtml(payload) {
  const rootGuid = payload.rootGuid;
  const live = payload.nodes.filter((n) => !n.deleted);
  const childrenOf = new Map();
  for (const n of live) {
    if (n.parentGuid == null) continue;
    if (!childrenOf.has(n.parentGuid)) childrenOf.set(n.parentGuid, []);
    childrenOf.get(n.parentGuid).push(n);
  }
  for (const arr of childrenOf.values()) {
    arr.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  }
  const parts = [];
  const walk = (guid, depth) => {
    for (const n of childrenOf.get(guid) || []) {
      if (n.type === 'folder') {
        parts.push(`${indent(depth)}<DT><H3>${esc(n.title)}</H3>`);
        parts.push(`${indent(depth)}<DL><p>`);
        walk(n.guid, depth + 1);
        parts.push(`${indent(depth)}</DL><p>`);
      } else {
        parts.push(`${indent(depth)}<DT><A HREF="${esc(n.url)}">${esc(n.title)}</A>`);
      }
    }
  };
  walk(rootGuid, 1);
  if (parts.length === 0) {
    for (const n of live) {
      if (n.type !== 'folder') {
        parts.push(`    <DT><A HREF="${esc(n.url)}">${esc(n.title)}</A>`);
      }
    }
  }
  return nsHtml(parts.join('\n'));
}

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--chrome') a.chrome = argv[++i];
    else if (k === '--baseline') a.baseline = argv[++i];
    else if (k === '--enc') a.enc = argv[++i];
    else if (k === '--password') a.password = argv[++i];
    else if (k === '--out') a.out = argv[++i];
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  let html;
  if (a.chrome) {
    html = chromeToHtml(JSON.parse(fs.readFileSync(a.chrome, 'utf8')));
  } else if (a.baseline) {
    html = payloadToHtml(JSON.parse(fs.readFileSync(a.baseline, 'utf8')));
  } else if (a.enc) {
    if (!a.password) {
      console.error('需要 --password <同步密码>');
      process.exit(2);
    }
    const payload = await decryptEnc(new Uint8Array(fs.readFileSync(a.enc)), a.password);
    html = payloadToHtml(payload);
  } else {
    console.error(
      '用法：\n' +
        '  node scripts/recover-bookmarks.mjs --chrome <Bookmarks 或 Bookmarks.bak 路径> --out 恢复书签.html\n' +
        '  node scripts/recover-bookmarks.mjs --baseline <baseline.json> --out 恢复书签.html\n' +
        '  node scripts/recover-bookmarks.mjs --enc <bookmarks.enc> --password <同步密码> --out 恢复书签.html',
    );
    process.exit(2);
  }
  const out = a.out || 'recovered-bookmarks.html';
  fs.writeFileSync(out, html, 'utf8');
  console.log('已生成书签文件：' + out);
  console.log('Chrome 打开 chrome://bookmarks → 右上角 ⋮ → 导入书签 → 选择该 html 文件即可。');
}

if (process.argv[1] && process.argv[1].endsWith('recover-bookmarks.mjs')) {
  main().catch((e) => {
    console.error('错误：' + ((e && e.message) || e));
    process.exit(1);
  });
}