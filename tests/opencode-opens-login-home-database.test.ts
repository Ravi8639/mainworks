import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5149 AC-1: a resumed OpenCode session carries the login home's opencode/opencode.db, which the
// login home's OpenCode 2.x wrote. The session image's opencode (the one on PATH in the image) must
// open it: 1.19.6 died at launch with "Database is not empty and has no session table".
// The fixture is a conversation database OpenCode 2.4.5 wrote for one `opencode run` in a repository
// whose root commit is the one rebuilt below; only its models.dev catalog cache (14 MB) was dropped.

const session = 'ses_db24ecdf0ffee4Ek1mmTBSxfsz';
const fixed = { GIT_AUTHOR_NAME: 'f', GIT_AUTHOR_EMAIL: 'f@example.com', GIT_COMMITTER_NAME: 'f', GIT_COMMITTER_EMAIL: 'f@example.com', GIT_AUTHOR_DATE: '2026-12-06T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-06T00:00:00Z' };

test('the image\'s opencode lists a session from a database the login home\'s OpenCode 2.x wrote', { timeout: 120_000 }, async () => {
  const root = await temporaryDirectory('opencode-2x-database'), work = join(root, 'w'), data = join(root, 'data');
  mkdirSync(join(data, 'opencode'), { recursive: true });
  mkdirSync(join(root, 'home'));
  mkdirSync(work);
  writeFileSync(join(data, 'opencode', 'opencode.db'), gunzipSync(readFileSync(new URL('./fixtures/opencode-2.4.5-conversation.db.gz', import.meta.url))));
  const env = { ...process.env, ...fixed, HOME: join(root, 'home'), XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state') };
  for (const args of [['init', '-q'], ['commit', '-q', '--allow-empty', '-m', 'conversation']]) assert.equal(spawnSync('git', args, { cwd: work, env }).status, 0);
  // As the launch recipe does (GY-3425), --standalone keeps 2.x off its background service; 1.x rejects the flag.
  const help = spawnSync('opencode', ['session', 'list', '--help'], { cwd: work, env, encoding: 'utf8' });
  const standalone = `${help.stdout}${help.stderr}`.includes('--standalone') ? ['--standalone'] : [];
  const listed = spawnSync('opencode', ['session', 'list', '--format', 'json', ...standalone], { cwd: work, env, encoding: 'utf8', timeout: 90_000 });
  assert.equal(listed.status, 0, `opencode session list failed: ${listed.stderr}${listed.stdout}`);
  assert.ok(listed.stdout.includes(session), `the 2.x session is listed: ${listed.stdout}`);
});
