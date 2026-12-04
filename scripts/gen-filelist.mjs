import fs from 'node:fs';
import path from 'node:path';

const outDir = path.resolve('.output/chrome-mv3');
const FILELIST = 'bundle-files.json';
const EXCLUDE = new Set([FILELIST, 'shared-config.bmcfg']);

function walk(dir, base = '') {
  const files = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) files.push(...walk(full, rel));
    else files.push(rel.split(path.sep).join('/'));
  }
  return files;
}

if (!fs.existsSync(outDir)) {
  console.error('未找到构建产物目录:', outDir);
  process.exit(1);
}

const files = walk(outDir).filter((f) => !EXCLUDE.has(f));
files.push(FILELIST);
files.sort();

fs.writeFileSync(path.join(outDir, FILELIST), JSON.stringify(files, null, 2));
console.log(`已生成 ${FILELIST}，共 ${files.length} 个文件`);