import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Outbox } from '../../src/remote/outbox.ts';
import { serveWorker } from '../../src/remote/worker.ts';
import { fixtureProvider } from './rpc-provider.ts';

// Kill exactly at a persistence boundary, not on a timer racing the fixture model.
const [, , dir, cut] = process.argv;
const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
runtime.registerProvider('fixture', fixtureProvider([], () => 'finished task'));
const grouped = cut === 'grouped' || cut === 'held';
if (grouped) writeFileSync(join(dir, 'context.json'), JSON.stringify({ view: '', settings: { groupReports: true } }));
const { children } = await serveWorker(dir, dir, new ModelRegistry(runtime), console.error);
const crash = () => process.platform === 'win32' ? process.exit(86) : process.kill(process.pid, 'SIGKILL');
if (cut === 'held') {
  const hold = Outbox.prototype.hold;
  Outbox.prototype.hold = function (...args) { hold.apply(this, args); crash(); };
}
const record = Outbox.prototype.record;
Outbox.prototype.record = function (...args) {
  if (cut === 'before') crash();
  record.apply(this, args);
  crash();
};
if (cut === 'handoff') {
  await children.adopt({ id: 'window', pid: process.pid, task: 'window', cwd: dir, model: 'fixture', thinking: 'off' }, { announce: false });
  await children.endRemote('window', 'complete', { text: 'finished task', undelivered: ['missed steer'] });
} else {
  const task = { task: 'task', model: 'fixture/fixture' };
  const ids = await children.spawn(grouped ? [task, task] : [task], dir);
  await Promise.all(ids.map(id => children.live(id)?.completion));
}
throw new Error('Worker did not reach the requested crash point');
