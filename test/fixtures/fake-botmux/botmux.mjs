#!/usr/bin/env node
// Deterministic stand-in for the public `botmux interaction-context` CLI.
// State lives in one JSON file so separate provider processes share a world
// and every call is recorded for contract assertions.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

const worldPath = process.env.FAKE_BOTMUX_WORLD;
if (!worldPath) {
  process.stderr.write('botmux interaction-context: FAKE_BOTMUX_WORLD is not set\n');
  process.exit(1);
}

const args = process.argv.slice(2);

function loadWorld() {
  const empty = { contexts: {}, calls: [] };
  try {
    return { ...empty, ...JSON.parse(readFileSync(worldPath, 'utf8')) };
  } catch {
    return empty;
  }
}

function saveWorld(world) {
  const temp = `${worldPath}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(world, null, 2));
  renameSync(temp, worldPath);
}

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function emit(body, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(body)}\n`);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function acquireLock() {
  const lockDir = `${worldPath}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(lockDir).mtimeMs > 10_000;
      } catch {
        stale = true;
      }
      if (stale) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

function releaseLock() {
  rmSync(`${worldPath}.lock`, { recursive: true, force: true });
}

acquireLock();
try {
  const world = loadWorld();
  world.calls.push({ args });
  if (world.calls.length > 500) world.calls.splice(0, world.calls.length - 500);
  run(world);
} finally {
  releaseLock();
}

function run(world) {
  const fail = (error) => {
    saveWorld(world);
    emit({ ok: false, error }, 1);
    return;
  };
  if (args[0] !== 'interaction-context') {
    saveWorld(world);
    process.stderr.write(`botmux: unknown command ${args.join(' ')}\n`);
    process.exitCode = 1;
    return;
  }
  const larkAppId = flag('--bot') ?? '';
  const sessionId = flag('--session') ?? '';
  const actorFlag = flag('--actor');
  const entry = world.contexts[sessionId];
  if (entry?.error) return fail(entry.error);
  if (!entry) return fail('active_session_not_found');
  if (entry.larkAppId !== larkAppId) return fail('receiver_mismatch');
  if (entry.unsupported === true) return fail('interaction_origin_unavailable');
  if (entry.inactive === true) return fail('active_session_not_found');
  const ownerOpenId = entry.ownerOpenId ?? null;
  const actorOpenId = actorFlag ?? ownerOpenId;
  if (!actorOpenId) return fail('interaction_actor_required');
  const canTalk = entry.canTalkByActor?.[actorOpenId] ?? entry.canTalk ?? true;
  const rootMessageId = entry.scope === 'thread' ? entry.rootMessageId ?? null : null;
  saveWorld(world);
  emit({
    ok: true,
    schemaVersion: 1,
    context: {
      larkAppId,
      sessionId,
      status: 'active',
      chatId: entry.chatId,
      rootMessageId,
      scope: entry.scope,
      chatType: entry.chatType,
      ownerOpenId,
      actorOpenId,
      canTalk,
      observedAt: new Date().toISOString(),
    },
  });
}
