import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runChild, type ChildRun } from '../src/child-runner.js';
import { remoteShardSession, HostDroppedError, type ShardSshSession } from '../src/merge-writer/remote-shards.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { withEnv } from './helpers/env.js';

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await delay(10);
  assert.ok(check(), 'other host finishes while the first send is still stalled');
};

test('integration:image-send-per-host — a stalled transport cannot block another host, is killed after five minutes, and releases its lock for retry', async t => {
  const root = await temporaryDirectory('image-send-per-host');
  await writeFile(join(root, 'docker'), '#!/bin/sh\nprintf image-bytes\n', { mode: 0o755 });
  await writeFile(join(root, 'ssh'), `#!/bin/sh
if [ "$1" = stuck ]; then exec sleep 600; fi
cat > '${root}/received'
`, { mode: 0o755 });
  await withEnv({ MAINWORKS_LOCK_ROOT: root, HOME: root }, async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const abort = new AbortController(), sent = new Set<string>();
    let started = false, finished = false;
    const run: ChildRun = async (command, args, options) => {
      if (command === 'ssh') return args.at(-1)!.startsWith('prepare-run') ? sent.has(args[0]!) ? 'run /runs/1' : 'need-image' : '';
      assert.equal(command, 'sh');
      const target = args[1]!.includes("'stuck'") ? 'stuck' : 'good';
      if (target === 'stuck') started = true;
      const result = await runChild(command, args.map(arg => arg.replace('docker save', `sh '${root}/docker' save`).replace("'ssh'", `sh '${root}/ssh'`)), { ...options, group: true, env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, signal: options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal });
      sent.add(target);
      return result;
    };
    const transport = { session: async <T>(target: string, use: (words: string[]) => T) => use([target]), close: async () => {} } as ShardSshSession;
    const session = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'graphyard-warm:test', signal: abort.signal });
    const stuck = session.ready('stuck').then(() => null, error => { finished = true; return error; });
    let good: Promise<string> | undefined;
    try {
      await waitFor(() => started);
      good = session.ready('good');
      let ready = false;
      void good.then(() => { ready = true; }, () => {});
      await waitFor(() => ready);
      assert.equal(await readFile(join(root, 'received'), 'utf8'), 'image-bytes');
      assert.equal(finished, false);
      // Allow the byte-forwarder's progress notification to arrive before advancing the clock.
      await delay(100);
      t.mock.timers.tick(299_999);
      assert.equal(finished, false, 'five minutes, not a shorter total-send timeout');
      t.mock.timers.tick(1);
      await waitFor(() => finished);
      const error = await stuck;
      assert.ok(error instanceof HostDroppedError);
      assert.match(error.reason, /no.*progress.*5 min/i);
      assert.equal(error.host, 'stuck');
      await writeFile(join(root, 'ssh'), `#!/bin/sh\ncat > '${root}/received'\n`, { mode: 0o755 });
      const retry = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'graphyard-warm:test' });
      try { assert.equal(await retry.ready('stuck'), '/runs/1'); } finally { await retry.close(); }
    } finally {
      abort.abort();
      t.mock.timers.reset();
      await stuck;
      await good?.catch(() => {});
      await session.close();
    }
  });
});

test('integration:image-send-per-host — only byte progress renews the five-minute idle window, not transport diagnostics', async t => {
  const root = await temporaryDirectory('image-progress-clock');
  await withEnv({ MAINWORKS_LOCK_ROOT: root, HOME: root }, async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let progress: ((chunk: string) => void) | undefined, aborted = false;
    const run: ChildRun = async (command, _args, options) => {
      if (command === 'ssh') return 'need-image';
      progress = options?.onStderr;
      return new Promise<string>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('transport ended')); }, { once: true });
      });
    };
    const transport = { session: async <T>(target: string, use: (words: string[]) => T) => use([target]), close: async () => {} } as ShardSshSession;
    const session = remoteShardSession({ root, sha: 'a'.repeat(40), image: 'trial', run, deadline: Date.now() + 900_000, transport, warm: async () => 'graphyard-warm:test' });
    const sending = session.ready('box');
    const rejected = assert.rejects(sending, /no byte progress for 5 min/);
    await waitFor(() => !!progress);
    t.mock.timers.tick(299_999);
    progress!('mainworks-image-'); progress!('bytes\n');
    t.mock.timers.tick(299_999);
    progress!('ssh diagnostic chatter\n');
    assert.equal(aborted, false, 'a progressing transfer may run longer than five minutes');
    t.mock.timers.tick(1);
    assert.equal(aborted, true, 'diagnostics are not byte progress');
    await rejected;
    await session.close();
    t.mock.timers.reset();
  });
});
