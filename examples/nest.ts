// NestJS example, TypeScript (Express platform). Install @nestjs/core,
// @nestjs/platform-express and reflect-metadata yourself; autonodus has
// zero dependencies. Not run against a real NestJS install in this
// repository: wiring pattern only, syntax-checked. Start in shadow mode
// and verify on your traffic. The Fastify platform would need the raw
// object hook from fastify.mjs instead of app.use.
import 'reflect-metadata';
import { Module, Controller, Get, Req } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createHealer } from 'autonodus';

const healer = createHealer({
  shadowMode: true, // observe and log would-be decisions, apply nothing
  memoryBudgetMB: 512, // from your container / old-space limit
});

const fakeDbQuery = async () => ({ rows: [{ id: 1, title: 'fresh' }] });
const query = healer.wrapDependency(fakeDbQuery);
const cache: { rows: { id: number; title: string }[] } = { rows: [{ id: 1, title: 'stale but served' }] };

@Controller()
class ItemsController {
  @Get('items')
  async items(@Req() req: any) {
    // Cache-only is a flag your handler must honor.
    if (req.autonodus?.cacheOnly) return { source: 'cache', ...cache };
    const data = await query();
    return { source: 'db', ...data };
  }

  @Get('autonodus/shadow')
  shadow() {
    return healer.shadowDecisions();
  }
}

@Module({ controllers: [ItemsController] })
class AppModule {}

const app = await NestFactory.create(AppModule);
app.use(healer.tracerMiddleware);
app.use(healer.healerMiddleware);
await app.listen(3000);
console.log('listening on 3000 (autonodus shadow mode)');
