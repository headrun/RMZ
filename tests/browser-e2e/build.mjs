import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildPortal, selectPortals } from '../../tools/headrun/next/build.mjs';

const root = '.local/waves/browser-e2e/next';
await mkdir(root, { recursive: true });
for (const slug of selectPortals(process.argv.slice(2))) {
  const path = join(root, slug + '.json');
  const prior = JSON.parse(await readFile(path, 'utf8').catch(() => 'null'));
  const scratch = await mkdtemp(join(root, slug + '-'));
  try {
    const cwd = await buildPortal(slug, scratch);
    // The running copy is not another workspace package. A duplicate package
    // name would collide with the source portal during a concurrent Jest scan.
    const manifest = join(cwd, 'package.json');
    const config = JSON.parse(await readFile(manifest, 'utf8'));
    delete config.name;
    await writeFile(manifest, JSON.stringify(config));
    await writeFile(path + '.tmp', JSON.stringify({ cwd, scratch }));
    await rename(path + '.tmp', path);
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
  if (prior && prior.scratch !== scratch && new RegExp('^\\.local/waves/browser-e2e/next/' + slug + '-[a-zA-Z0-9]{6}$').test(prior.scratch)) {
    await rm(prior.scratch, { recursive: true, force: true });
  }
}
