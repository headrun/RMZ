// Separate tsx process preserves the same ESM graph used by the platform and
// prevents Playwright's test transformer from compiling service code as CJS.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { withStack } from './stack.ts';

assert(process.send && process.env.NODE_ENV === 'test');
const closed = once(process, 'disconnect');
void withStack(Number(process.argv[2]), process.argv[3] === 'members', async stack => {
  if (!process.connected) return;
  const { code, db, url, scenario, finance, organiser, publications, deliveries, privacyInvitation, ...initial } = stack;
  const socket = db.inspect('postgres').options.host;
  process.on('message', async ({ id, slug, email, kind, entity, outcome, action }) => {
    try {
      let result: unknown;
      if (action === 'deliveries') result = await deliveries();
      else if (action === 'privacyInvitation') result = await privacyInvitation();
      else if (action === 'publications') result = await publications();
      else if (action === 'organiser') result = await organiser();
      else if (action) result = await finance(action, entity);
      else if (kind) result = scenario(kind, entity, outcome);
      else result = code(slug, email);
      if (process.connected) process.send!({ id, result });
    } catch (error) {
      if (process.connected) process.send!({ id, error: error instanceof Error ? error.message : 'Scenario failed' });
    }
  });
  process.send!({ initial, socket });
  await closed;
});
