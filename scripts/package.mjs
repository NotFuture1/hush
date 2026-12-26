// Zips the built extension into dist/hush-v<version>.zip, ready for "Load unpacked".
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (pkg.version !== version) throw new Error(`package.json ${pkg.version} != manifest.json ${version}`);

for (const f of ['rules/easylist.json', 'rules/easyprivacy.json', 'rules/meta.json', 'cosmetic/generic.css', 'cosmetic/cosmetic.json', 'rules/cookies.json', 'cosmetic/cookies.css', 'cosmetic/cookies.json']) {
  if (!existsSync(path.join(ROOT, f))) throw new Error(`missing ${f} — run npm run build first`);
}

mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const out = path.join(ROOT, 'dist', `hush-v${version}.zip`);
rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out,
  'manifest.json', 'src', 'rules', 'cosmetic',
  'icons/16.png', 'icons/32.png', 'icons/48.png', 'icons/128.png',
  '-x', '*.DS_Store'], { cwd: ROOT, stdio: 'inherit' });
console.log(out);
