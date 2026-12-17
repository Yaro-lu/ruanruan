import { existsSync,readFileSync, lstatSync, realpathSync, symlinkSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

const directory = process.env.WCB_PERSONA_DIRECTORY ?? fileURLToPath(new URL('../personas/ruanruan/', import.meta.url));
const action = process.argv[2] ?? 'status', active = join(directory, 'prompt-bundle');
function inspect(folder) {
  const metadata = JSON.parse(readFileSync(join(folder, 'VERSION.json'), 'utf8'));
  if (!/^V[1-9]\d*$/.test(metadata.edition ?? '')) throw Error('Invalid persona edition');
  const files = {};
  for (const name of ['GENERATE.md', 'REVIEW.md',...(existsSync(join(folder,'PROFILE.md'))?['PROFILE.md']:[])]) {
    const value = readFileSync(join(folder, name), 'utf8');
    if (!value.trim()) throw Error(`Empty persona file: ${name}`);
    files[name] = createHash('sha256').update(value).digest('hex');
  }
  return { edition: metadata.edition, label: metadata.label ?? `阮阮${metadata.edition}`, files, folder };
}
if (action !== 'status') {
  if (!/^V[1-9]\d*$/.test(action)) throw Error('Usage: node scripts/persona-version.mjs V1|V2|status');
  const target = inspect(join(directory, 'versions', action));
  if (target.edition !== action) throw Error('Edition does not match its folder');
  try { if (!lstatSync(active).isSymbolicLink()) throw Error('Refusing to replace a non-symlink prompt bundle'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = join(directory, `.prompt-bundle-${randomUUID()}`);
  try { symlinkSync(join('versions', action), temporary, 'dir'); renameSync(temporary, active); }
  finally { rmSync(temporary, { force: true }); }
}
console.log(JSON.stringify({ ...inspect(realpathSync(active)), effective: 'next turn; running jobs retain their captured prompt pair' }, null, 2));
