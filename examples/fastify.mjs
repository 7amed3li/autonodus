// Fastify example. Install fastify yourself; autonodus has zero dependencies
// and no dedicated Fastify plugin. The middleware works on raw Node
// request/response objects, which Fastify exposes as request.raw/reply.raw.
// Not run against a real Fastify install in this repository: wiring pattern
// only, syntax-checked. Start in shadow mode and verify on your traffic.
import Fastify from 'fastify';
import { createHealer } from 'autonodus';

const healer = createHealer({
  shadowMode: true, // observe and log would-be decisions, apply nothing
  memoryBudgetMB: 512, // from your container / old-space limit
});

const fakeDbQuery = async () => ({ rows: [{ id: 1, title: 'fresh' }] });
const query = healer.wrapDependency(fakeDbQuery);
const cache = { rows: [{ id: 1, title: 'stale but served' }] };

const app = Fastify();

// onRequest runs before routing/body parsing. When autonodus blocks a
// request (breaker/throttle, active mode only) it ends reply.raw itself and
// never calls done, so Fastify must not also try to send. In shadow mode it
// always calls done and touches nothing.
app.addHook('onRequest', (request, reply, done) => {
  healer.tracerMiddleware(request.raw, reply.raw, () => {
    healer.healerMiddleware(request.raw, reply.raw, done);
  });
});

app.get('/items', async (request) => {
  // Cache-only flag lands on the raw request. Honor it or it does nothing.
  if (request.raw.autonodus?.cacheOnly) {
    return { source: 'cache', ...cache };
  }
  const data = await query();
  return { source: 'db', ...data };
});

app.get('/autonodus/shadow', async () => healer.shadowDecisions());

await app.listen({ port: 3000 });
console.log('listening on 3000 (autonodus shadow mode)');
