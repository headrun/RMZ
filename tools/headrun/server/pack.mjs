import { build } from 'esbuild';
import { mkdir, writeFile, copyFile, mkdtemp, readFile, cp, readdir } from 'node:fs/promises';
import { globSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const kind = process.argv[2];
if (!['server', 'installer', 'upgrade'].includes(kind)) throw new Error('Use server, installer or upgrade');
const stage = '.local/waves/headrun';
await mkdir(stage, { recursive: true });
const target = await mkdtemp(join(stage, kind + '-'));
const bundle = async (input, filename) => {
  await build({ entryPoints: [input], outfile: join(target, filename), platform: 'node',
    target: 'node24', bundle: true, format: 'esm', external: ['pg-native'], tsconfig: 'tsconfig.pilot.json',
    banner: { js: "import { createRequire as requireModule } from 'node:module';import { fileURLToPath as pathFromUrl } from 'node:url';import {dirname as folderOf} from 'node:path';const require = requireModule(import.meta.url), __filename=pathFromUrl(import.meta.url), __dirname=folderOf(__filename);" },
  });
};
async function include(path, out = path) {
  await mkdir(join(target, dirname(out)), { recursive: true });
  await copyFile(path, join(target, out));
}
const entry = kind === 'server' ? 'portal.mjs' : kind === 'upgrade'
  ? 'tools/headrun/database/upgrade-job.mjs' : 'tools/headrun/database/job.mjs';
if (kind === 'upgrade') {
  // The additive upgrade image contains neither the installer nor the portal.
  await include('tools/headrun/auth/schema.sql');
  await bundle('tools/headrun/database/upgrade-job.ts', entry);
} else if (kind === 'installer') {
  for (const file of globSync(['specs/platform/platform.json', 'tools/headrun/auth/schema.sql',
    'packages/db-core/migrations/*.sql', 'specs/services/*/001.sql', 'services/*/migrations/*.sql'])) await include(file);
  await bundle('tools/headrun/database/job.ts', entry);
} else {
  await bundle('tools/headrun/server/start.ts', entry);
  await build({ entryPoints: ['tools/headrun/entry/client.ts'], outfile: join(target, 'entry/login.js'),
    bundle: true, minify: true, platform: 'browser', target: 'es2022' });
  await include('packages/mobile-design-system/src/editorial/campus.png', 'entry/campus.jpg');
  for (const slug of ['customer','security','parking-valet','front-office','facilities','delivery-runner','admin','tenant','partner','visitor']) {
    await include(join(stage, 'manifests', slug + '.json'), join('manifests', slug + '.json'));
    await cp(join(stage, 'site', slug), join(target, 'site', slug), { recursive: true, errorOnExist: true });
  }
  if ((await readdir(join(target, 'site'))).length !== 10) throw Error('Expected ten complete portals');
}
await writeFile(join(target, 'Dockerfile'), [
  'FROM node:24.10.0-bookworm-slim', 'WORKDIR /app', 'ENV NODE_ENV=production',
  'COPY --chown=node:node . /app', 'USER node', 'CMD ["node", "' + entry + '"]', '',
].join('\n'));
const output = target + '.tar.gz';
execFileSync('tar', ['-czf', output, '-C', target, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
const contents = await readFile(output);
console.log(JSON.stringify({ kind, target, output, bytes: contents.length,
  sha256: createHash('sha256').update(contents).digest('hex') }));
