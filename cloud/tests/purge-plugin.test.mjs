import test from 'node:test';
import assert from 'node:assert/strict';
import { novelGateway } from '../worker/novel-gateway.mjs';
test('plugin route uses original owner authentication and exposes no unauthenticated configuration', async () => {
  let called = false;
  const env = {
    DSH_EDGE_INSTANCE: {
      getByName: () => ({
        fetch: async (r) => {
          called = true;
          assert.equal(new URL(r.url).pathname, '/__novel_purge');
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const request = new Request('https://studio.invalid/api/novel-plugins/dsh-purge');
  const denied = await novelGateway(
    request,
    env,
    {},
    { fetch: async () => Response.json({ authenticated: false }) },
  );
  assert.equal(denied.status, 401);
  assert.equal(called, false);
  const allowed = await novelGateway(
    request,
    env,
    {},
    { fetch: async () => Response.json({ authenticated: true }) },
  );
  assert.equal(allowed.status, 410);
  assert.equal(called, false);
});
