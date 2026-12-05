import { createHash } from 'node:crypto';
import type { ChildRun } from '../child-runner.js';
import { withHostLock } from '../host-lock.js';
import { shellQuote } from '../shell-quote.js';

export const sendInTurn = <T>(target: string, work: () => T | Promise<T>, onWait?: (reason: string | null) => unknown) => {
  let waited = false;
  return withHostLock(`mainworks-image-send-${createHash('sha256').update(target).digest('hex')}`, async () => { if (waited) await onWait?.(null); return work(); },
    { holder: `a warm image send to ${target}`, onWait: holder => { waited = true; return onWait?.(`Sending the warm image to ${target} waits for ${holder} to finish`); } });
};

// Compress with fast gzip and count bytes only after stdout accepted them; backpressure stops the progress clock too.
const imageProgress = 'mainworks-image-bytes';
const imageMeter = `const { createGzip } = require('node:zlib');
let last = 0;
const gz = createGzip({ level: 1 });
process.stdin.on('error', error => gz.destroy(error));
process.stdin.pipe(gz);
// The reader's exit (an ssh that never reached its host) is this meter's one-line failure, never an unhandled 'error' crash.
process.stdout.on('error', () => {});
(async () => {
  for await (const chunk of gz) {
    await new Promise((resolve, reject) => process.stdout.write(chunk, error => error ? reject(error) : resolve()));
    if (Date.now() - last >= 1000) { process.stderr.write('${imageProgress}\\n'); last = Date.now(); }
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });`;

export async function sendImagePipe(run: ChildRun, pipe: (meteredSource: string) => string, source: string, timeoutMs: number, signal?: AbortSignal) {
  const abort = new AbortController();
  let stalled = false, pending = '';
  const expire = () => { stalled = true; abort.abort(); };
  let timer = setTimeout(expire, 5 * 60_000);
  try {
    const output = await run('sh', ['-c', pipe(`${source} | ${shellQuote(process.execPath)} -e ${shellQuote(imageMeter)}`)], {
      timeoutMs, group: true, signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      onStderr: chunk => {
        pending += chunk;
        const lines = pending.split('\n'); pending = lines.pop()!;
        if (lines.includes(imageProgress)) { clearTimeout(timer); timer = setTimeout(expire, 5 * 60_000); }
      },
    });
    if (stalled) throw new Error('image send made no byte progress for 5 min');
    return output;
  } catch (error) {
    if (stalled) throw new Error('image send made no byte progress for 5 min');
    throw error;
  } finally { clearTimeout(timer); }
}
