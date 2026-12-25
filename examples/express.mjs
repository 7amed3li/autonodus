// Express example. Install express yourself; autonodus has zero dependencies.
// Wiring smoke-tested locally against Express 5.3.0 (shadow pass-through).
// Start in shadow mode and verify on your traffic.
import express from 'express';
import { createHealer } from 'autonodus';

const healer = createHealer({
  shadowMode: true, // observe and log would-be decisions, apply nothing
  memoryBudgetMB: 512, // from your container / old-space limit
});

// Pretend database call, instrumented so dependency slowness/failure is
// measured explicitly instead of guessed from request outcomes.
const fakeDbQuery = async () => ({ rows: [{ id: 1, title: 'fresh' }] });
const query = healer.wrapDependency(fakeDbQuery);
const cache = { rows: [{ id: 1, title: 'stale but served' }] };

const app = express();
app.use(healer.tracerMiddleware);
app.use(healer.healerMiddleware);

app.get('/items', async (req, res) => {
  // Cache-only is a flag your handler must honor. Without this branch it
  // does nothing, and breaker shedding can make a slow dependency worse.
  if (req.autonodus?.cacheOnly) {
    return res.json({ source: 'cache', ...cache });
  }
  const data = await query();
  return res.json({ source: 'db', ...data });
});

app.get('/autonodus/shadow', (req, res) => {
  // Protect this route in a real deployment; it exposes decision logs.
  res.json(healer.shadowDecisions());
});

app.listen(3000, () => console.log('listening on 3000 (autonodus shadow mode)'));
