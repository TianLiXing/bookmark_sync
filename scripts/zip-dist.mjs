import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const outDir = path.resolve('.output/chrome-mv3');
if (!fs.existsSync(outDir)) {
  console.error('未找到构建产物目录:', outDir);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
const zip = new JSZip();

function walk(dir, base = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) walk(full, rel);
    else zip.file(rel, fs.readFileSync(full));
  }
}

walk(outDir);

const buf = await zip.generateAsync({
  type: 'nodebuffer',
  compression: 'DEFLATE',
  compressionOptions: { level: 9 },
});
const outFile = path.resolve(`.output/bookmark-sync-${manifest.version}-chrome.zip`);
fs.writeFileSync(outFile, buf);
console.log(`已生成分发包: ${outFile} (${(buf.length / 1024).toFixed(2)} KB)`);