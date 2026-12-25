# autonodus examples

The core package has zero dependencies. These examples use frameworks you
install yourself; they are not dependencies of autonodus.

Honesty note: the JavaScript examples are syntax-checked (`npm run check`)
and the NestJS example is TypeScript and is not syntax-checked here. The
Express wiring was smoke-tested locally against a real Express 5.3.0
install (shadow pass-through, tracer request id, `wrapDependency`, one
200 response); that is a smoke test, not an integration test suite. The
Fastify and NestJS examples were **not** run against real installs; their
glue was only exercised against stub raw request/response objects. Treat
all three as wiring patterns to verify in your own app, starting in
shadow mode. There is no dedicated Fastify plugin; the Fastify example
uses the raw Node objects Fastify exposes.

Every example starts in `shadowMode: true`: autonodus observes and logs
would-be decisions and applies nothing. Read `healer.shadowDecisions()`
on your own traffic before removing shadow mode. Instrument dependencies
with `wrapDependency`; without it, dependency detection falls back to a
request-outcome proxy that missed store faults in our shadow trial v1.

- `express.mjs`: Express app, cache-only flag honored by the handler.
- `fastify.mjs`: Fastify `onRequest` hook on `request.raw` / `reply.raw`.
- `nest.ts`: NestJS (TypeScript) on the Express platform, `app.use(...)` wiring.
