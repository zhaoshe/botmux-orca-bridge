import { appendFileSync } from 'node:fs';
import { OperationLock } from '../../dist/state/operation-lock.js';

const [dir, key, logPath, holdMsRaw, barrierDir, barrierCountRaw] = process.argv.slice(2);
const holdMs = Number(holdMsRaw ?? 20);
const barrierCount = Number(barrierCountRaw ?? 12);
const append = (line) => appendFileSync(logPath, `${line}\n`);

try {
  if (barrierDir) {
    const { writeFileSync, readdirSync } = await import('node:fs');
    writeFileSync(`${barrierDir}/${process.pid}.ready`, '1');
    const deadline = Date.now() + 5000;
    while (readdirSync(barrierDir).filter((name) => name.endsWith('.ready')).length < barrierCount && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  const lock = new OperationLock(dir, key, `child-${process.pid}`);
  const release = await lock.acquire(Date.now() + 10_000);
  append(`enter ${process.pid}`);
  await new Promise((resolve) => setTimeout(resolve, holdMs));
  append(`exit ${process.pid}`);
  release();
  process.stdout.write(`ok ${process.pid}\n`);
} catch (error) {
  append(`error ${process.pid} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
