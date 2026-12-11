import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('..', import.meta.url));
function fixture(t, customDirectories = false) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'altcli-setup-'))); // Git reports canonical paths
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, 'clone with spaces'); const testHome = join(scratch, 'test-home'); const bin = join(scratch, 'bin');
  mkdirSync(join(root, 'web'), { recursive: true }); mkdirSync(testHome); mkdirSync(bin);
  for (const name of ['scripts', 'skills', 'hooks']) cpSync(join(source, name), join(root, name), { recursive: true });
  cpSync(join(source, 'web', '.env.example'), join(root, 'web', '.env.example'));
  // Only npm is stubbed: no network/dependency installation. Skill and hook installers run for real.
  writeFileSync(join(bin, 'npm'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.SETUP_TEST_CALLS, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
process.exit(Number(process.env.SETUP_TEST_NPM_EXIT ?? 0));
`, { mode: 0o755 });
  const claude = join(testHome, customDirectories ? 'custom-claude' : '.claude');
  const codex = join(testHome, customDirectories ? 'custom-codex' : '.codex');
  // Isolate every child installer from the user's actual CLI configuration.
  const env = { ...process.env, HOME: testHome, PATH: `${bin}:${process.env.PATH}`, SETUP_TEST_CALLS: join(scratch, 'npm-calls.jsonl'), SETUP_TEST_NPM_EXIT: '0' };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  if (customDirectories) { env.CLAUDE_CONFIG_DIR = claude; env.CODEX_HOME = codex; }
  const run = (extra = {}, checkout = root) => spawnSync(process.execPath, [join(checkout, 'scripts', 'setup.mjs')], { cwd: scratch, env: { ...env, ...extra }, encoding: 'utf8' });
  return { root, claude, codex, env, run, scratch };
}
/** Commits the fixture clone as a repository's main checkout and adds one linked task worktree beside it. */
function worktreeOf(f) {
  const linked = join(f.scratch, 'task worktree');
  const git = (...args) => { const result = spawnSync('git', ['-C', f.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); };
  git('init', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'fixture'); git('worktree', 'add', '-q', '-b', 'task', linked);
  return linked;
}
for (const custom of [false, true]) test(`one setup command installs and verifies hooks/skills, preserving config on repeat (${custom ? 'custom' : 'default'} CLI directories)`, (t) => {
  const f = fixture(t, custom);
  mkdirSync(f.claude); mkdirSync(f.codex);
  writeFileSync(join(f.claude, 'settings.json'), '{"theme":"dark"}\n');
  writeFileSync(join(f.codex, 'config.toml'), 'model = "fixture-model"\n');
  const first = f.run(); assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /Setup complete/);
  assert.deepEqual(JSON.parse(readFileSync(f.env.SETUP_TEST_CALLS, 'utf8').trim()), { cwd: realpathSync(f.root), args: ['--prefix', 'web', 'ci'] });
  const settings = readFileSync(join(f.claude, 'settings.json'), 'utf8'); const config = readFileSync(join(f.codex, 'config.toml'), 'utf8');
  assert.equal(JSON.parse(settings).theme, 'dark'); assert.match(settings, /altcli-turn-complete/);
  assert.match(config, /fixture-model/); assert.match(config, /altcli-turn-complete/);
  const native = JSON.parse(readFileSync(join(f.codex, 'hooks.json'), 'utf8'));
  assert.match(native.hooks.UserPromptSubmit[0].hooks[0].command, /codex-start$/);
  assert.equal(native.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact|fork');
  assert.equal(native.hooks.Interrupt[0].hooks[0].timeout, 3);
  assert.equal(JSON.parse(settings).hooks.SessionStart[0].matcher, 'startup|resume|clear|compact|fork');
  for (const directory of [f.claude, f.codex]) {
    assert.equal(readdirSync(directory).filter((name) => name.includes('altcli-backup')).length, 1);
    for (const skill of ['review-handoff', 'commit-handoff', 'plan-handoff']) assert.equal(realpathSync(join(directory, 'skills', skill)), realpathSync(join(f.root, 'skills', skill)));
  }
  const target = join(f.root, 'web', '.env.local'); const content = readFileSync(target, 'utf8');
  const token = content.match(/^ALTCLI_TOKEN=([a-f0-9]{64})$/m)?.[1]; assert.ok(token, 'A random token is stored in the local environment file.');
  assert.ok(!first.stdout.includes(token) && !first.stderr.includes(token), 'Setup must not print its token.');
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.match(content, /^ALTCLI_ENABLE_TERMINAL=true$/m); assert.match(content, /^ALTCLI_ENABLE_AGENT_LAUNCH=true$/m);
  const edited = `${content}\n# User setting retained\n`; writeFileSync(target, edited);
  const again = f.run(); assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /nothing was overwritten/);
  assert.ok(readFileSync(target, 'utf8') === edited, 'Rerunning setup must preserve local configuration and token.');
  assert.equal(readFileSync(join(f.claude, 'settings.json'), 'utf8'), settings); assert.equal(readFileSync(join(f.codex, 'config.toml'), 'utf8'), config);
  assert.deepEqual(JSON.parse(readFileSync(join(f.codex, 'hooks.json'), 'utf8')), native);
  for (const directory of [f.claude, f.codex]) assert.equal(readdirSync(directory).filter((name) => name.includes('altcli-backup')).length, 1);
});
test('the generated template includes deployment switches and omits migrated host preferences', () => {
  const flags = [...new Set(readFileSync(join(source, 'web', 'src', 'server', 'config.ts'), 'utf8').match(/env\.ALTCLI_ENABLE_[A-Z_]+/g).map((m) => m.slice(4)))];
  const template = readFileSync(join(source, 'web', '.env.example'), 'utf8');
  const migrated = ['ALTCLI_ENABLE_AUTO_RECOVERY', 'ALTCLI_ENABLE_LEGACY_RELAY'];
  for (const flag of ['ALTCLI_ENABLE_INPUT', 'ALTCLI_ENABLE_TERMINAL', 'ALTCLI_ENABLE_AGENT_LAUNCH', ...migrated]) assert.ok(flags.includes(flag), flag);
  for (const flag of migrated) assert.doesNotMatch(template, new RegExp(`^${flag}=`, 'm'));
  for (const flag of flags.filter(name => !migrated.includes(name))) assert.match(template, new RegExp(`^${flag}=(true|false)$`, 'm'), `${flag} is missing from web/.env.example`);
});
test('setup stops on dependency installation failure before editing CLI or local configuration', (t) => {
  const f = fixture(t); const result = f.run({ SETUP_TEST_NPM_EXIT: '17' });
  assert.equal(result.status, 17); assert.doesNotMatch(result.stdout, /Setup complete/);
  for (const path of [f.claude, f.codex, join(f.root, 'web', '.env.local')]) assert.equal(existsSync(path), false);
});
test('setup surfaces unsupported hook configuration without claiming completion', (t) => {
  const f = fixture(t); mkdirSync(f.codex); writeFileSync(join(f.codex, 'config.toml'), 'notify = ["""unsupported"""]\n');
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /unsupported/i); assert.doesNotMatch(result.stdout, /Setup complete/);
  assert.equal(existsSync(f.claude), false); assert.equal(existsSync(join(f.root, 'web', '.env.local')), false);
  assert.equal(readFileSync(join(f.codex, 'config.toml'), 'utf8'), 'notify = ["""unsupported"""]\n');
});
test('setup preserves conflicting real skill directories and reports failure', (t) => {
  const f = fixture(t); const existing = join(f.claude, 'skills', 'plan-handoff'); mkdirSync(existing, { recursive: true });
  writeFileSync(join(existing, 'SKILL.md'), 'User-owned skill\n');
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /exists and is not a symlink/); assert.doesNotMatch(result.stdout, /Setup complete/);
  assert.equal(readFileSync(join(existing, 'SKILL.md'), 'utf8'), 'User-owned skill\n');
});
test('installers point at the main checkout: a linked worktree can verify the installation but never own it', (t) => {
  const f = fixture(t); const main = f.root; const linked = worktreeOf(f); mkdirSync(f.claude);
  const run = (checkout, script, ...args) => spawnSync(process.execPath, [join(checkout, 'scripts', script), ...args], { cwd: f.scratch, env: f.env, encoding: 'utf8' });
  for (const script of ['install-hooks.mjs', 'install-skills.mjs']) {
    const refused = run(linked, script); assert.equal(refused.status, 1); assert.ok(refused.stderr.includes(`Run this from ${main}.`), refused.stderr);
    assert.notEqual(run(linked, script, '--check').status, 0, 'The main checkout is not installed yet.');
  }
  assert.equal(existsSync(join(f.claude, 'settings.json')), false); assert.equal(existsSync(join(f.claude, 'skills')), false);
  for (const script of ['install-hooks.mjs', 'install-skills.mjs']) { const installed = run(main, script); assert.equal(installed.status, 0, installed.stderr); }
  const settings = readFileSync(join(f.claude, 'settings.json'), 'utf8');
  assert.ok(settings.includes(join(main, 'hooks', 'altcli-turn-complete.sh')) && !settings.includes(linked), settings);
  for (const skill of ['review-handoff', 'commit-handoff', 'plan-handoff']) assert.equal(realpathSync(join(f.claude, 'skills', skill)), realpathSync(join(main, 'skills', skill)));
  // The same check passes from the linked worktree now: nothing nudges a worktree session into reinstalling from itself.
  for (const script of ['install-hooks.mjs', 'install-skills.mjs']) { const verified = run(linked, script, '--check'); assert.equal(verified.status, 0, verified.stderr); }
});
test('setup in a linked worktree installs dependencies, verifies the main installation and copies its token instead of minting one', (t) => {
  const f = fixture(t); const linked = worktreeOf(f); mkdirSync(f.claude);
  const calls = () => readFileSync(f.env.SETUP_TEST_CALLS, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const early = f.run({}, linked); assert.notEqual(early.status, 0); assert.doesNotMatch(early.stdout, /Setup complete/);
  assert.match(early.stdout, /verifying that installation instead of reinstalling/); assert.match(early.stderr, /needs installation/);
  assert.deepEqual(calls(), [{ cwd: linked, args: ['--prefix', 'web', 'ci'] }]); // dependencies land in the worktree
  assert.equal(existsSync(join(linked, 'web', '.env.local')), false); assert.equal(existsSync(join(f.claude, 'settings.json')), false);
  const main = f.run(); assert.equal(main.status, 0, main.stderr); const token = readFileSync(join(f.root, 'web', '.env.local'), 'utf8');
  const settings = readFileSync(join(f.claude, 'settings.json'), 'utf8'); const backups = readdirSync(f.claude).filter((name) => name.includes('altcli-backup'));
  // A worktree set up before hooks moved to the main checkout kept its own minted token; that must not pass as complete.
  const stale = token.replace(/^ALTCLI_TOKEN=.*$/m, `ALTCLI_TOKEN=${'f'.repeat(64)}`); writeFileSync(join(linked, 'web', '.env.local'), stale);
  const mismatch = f.run({}, linked); assert.notEqual(mismatch.status, 0); assert.match(mismatch.stderr, /different ALTCLI_TOKEN/); assert.doesNotMatch(mismatch.stdout, /Setup complete/);
  assert.equal(readFileSync(join(linked, 'web', '.env.local'), 'utf8'), stale, 'User configuration is preserved, not overwritten.');
  rmSync(join(linked, 'web', '.env.local'));
  const first = f.run({}, linked); assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /Copied the main checkout/); assert.match(first.stdout, /Setup complete for this worktree/);
  assert.equal(readFileSync(join(linked, 'web', '.env.local'), 'utf8'), token); assert.equal(statSync(join(linked, 'web', '.env.local')).mode & 0o777, 0o600);
  assert.ok(!first.stdout.includes(token.match(/^ALTCLI_TOKEN=([a-f0-9]{64})$/m)[1]), 'Setup must not print the token.');
  assert.equal(readFileSync(join(f.claude, 'settings.json'), 'utf8'), settings); assert.deepEqual(readdirSync(f.claude).filter((name) => name.includes('altcli-backup')), backups);
  assert.ok(!settings.includes(linked), 'The worktree never enters the host configuration.');
  const again = f.run({}, linked); assert.equal(again.status, 0, again.stderr); assert.match(again.stdout, /nothing was overwritten/);
});
test('the development launcher shares the configured store and socket across checkouts and ports', (t) => {
  const f = fixture(t); const linked = worktreeOf(f); const token = 'b'.repeat(64);
  writeFileSync(join(f.scratch, 'bin', 'npm'), `#!/usr/bin/env node
const names = ['ALTCLI_TOKEN', 'ALTCLI_DATA_DIR', 'ALTCLI_TMUX_SOCKET', 'ALTCLI_ENV', 'ALTCLI_URL', 'ALTCLI_ALLOWED_ORIGINS'];
console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), env: Object.fromEntries(names.map((name) => [name, process.env[name]])) }));
`, { mode: 0o755 });
  // The store and tmux endpoint stay shared; HTTP and new agents' hooks follow the selected port.
  const main = { ALTCLI_DATA_DIR: join(f.scratch, 'main-store'), ALTCLI_TMUX_SOCKET: join(f.scratch, 'main.sock'), ALTCLI_URL: 'http://127.0.0.1:8787', ALTCLI_ALLOWED_ORIGINS: 'http://127.0.0.1:8787' };
  const settings = join(f.root, 'web', '.env.local');
  writeFileSync(settings, Object.entries({ ALTCLI_TOKEN: token, ...main }).map(([key, value]) => `${key}=${value}\n`).join(''));
  delete f.env.ALTCLI_DATA_DIR; delete f.env.ALTCLI_TMUX_SOCKET;
  const run = (checkout, args = [], extra = {}) => spawnSync(join(checkout, 'scripts', 'run-server.sh'), args, { cwd: f.scratch, env: { ...f.env,
    ALTCLI_URL: main.ALTCLI_URL, ALTCLI_ALLOWED_ORIGINS: main.ALTCLI_ALLOWED_ORIGINS, ALTCLI_TOKEN: 'c'.repeat(64), ...extra }, encoding: 'utf8' });
  const launched = (checkout, args = [], extra = {}) => { const result = run(checkout, args, extra); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{'))); };
  const unprepared = run(linked); assert.equal(unprepared.status, 1); assert.ok(unprepared.stderr.includes(`Run node scripts/setup.mjs in ${linked} once`), unprepared.stderr);
  for (const checkout of [f.root, linked]) mkdirSync(join(checkout, 'web', 'node_modules'));
  for (const [checkout, port, ...args] of [[f.root, 8788], [f.root, 9000, '--port', '9000'], [linked, 8788]]) {
    const { cwd, args: command, env } = launched(checkout, args);
    assert.equal(cwd, checkout); assert.deepEqual(command, ['--prefix', 'web', 'run', 'dev', '--', '--port', String(port)]);
    // The linked worktree has no settings of its own, so its server and hooks share the main checkout's token file, which
    // is the hook's default and therefore not passed on.
    assert.deepEqual(env, { ALTCLI_TOKEN: token, ALTCLI_DATA_DIR: main.ALTCLI_DATA_DIR, ALTCLI_TMUX_SOCKET: main.ALTCLI_TMUX_SOCKET,
      ALTCLI_URL: `http://127.0.0.1:${port}`, ALTCLI_ALLOWED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port}` });
  }
  // Agents saved by a backend started with npm record neither hook setting; recovery requires the same values here.
  const usual = launched(f.root, ['--port', '8787'], { ALTCLI_ENV: join(f.scratch, 'stale.env') }).env;
  assert.equal(usual.ALTCLI_URL, undefined); assert.equal(usual.ALTCLI_ENV, undefined);
  const own = join(linked, 'web', '.env.local'); writeFileSync(own, `ALTCLI_TOKEN=${token}\n`);
  assert.equal(launched(linked).env.ALTCLI_ENV, own); rmSync(own);
  const overrides = { ALTCLI_DATA_DIR: join(f.scratch, 'configured-store'), ALTCLI_TMUX_SOCKET: join(f.scratch, 'configured.sock') };
  const overridden = launched(linked, [], overrides).env;
  assert.equal(overridden.ALTCLI_DATA_DIR, overrides.ALTCLI_DATA_DIR);
  assert.equal(overridden.ALTCLI_TMUX_SOCKET, overrides.ALTCLI_TMUX_SOCKET);
  writeFileSync(settings, `ALTCLI_TOKEN=${token}\n`);
  for (const checkout of [f.root, linked]) {
    const defaults = launched(checkout).env;
    assert.equal(defaults.ALTCLI_DATA_DIR, undefined, 'Use the application default store when unconfigured.');
    assert.equal(defaults.ALTCLI_TMUX_SOCKET, undefined, 'Use the default tmux server when unconfigured.');
  }
  assert.equal(existsSync(join(f.env.HOME, '.local', 'share', 'altcli-dev')), false);
  for (const port of ['0', '65536', '80a']) { const refused = run(f.root, ['--port', port]); assert.equal(refused.status, 1); assert.match(refused.stderr, /Port must be an integer/); }
});
test('production builds before starting and preserves shared configuration and HTTPS access', (t) => {
  const f = fixture(t); const linked = worktreeOf(f); const token = 'd'.repeat(64);
  const settings = join(f.root, 'web', '.env.local');
  const main = { ALTCLI_TOKEN: token, ALTCLI_DATA_DIR: join(f.scratch, 'store'), ALTCLI_TMUX_SOCKET: join(f.scratch, 'tmux.sock'),
    ALTCLI_ALLOWED_ORIGINS: 'https://host.example:9443,http://127.0.0.1:8787' };
  writeFileSync(settings, Object.entries(main).map(([key, value]) => `${key}=${value}\n`).join(''));
  mkdirSync(join(linked, 'web', 'node_modules'));
  for (const key of Object.keys(main)) delete f.env[key];
  writeFileSync(join(f.scratch, 'bin', 'npm'), `#!/usr/bin/env node
const names = ['NODE_ENV', 'ALTCLI_TOKEN', 'ALTCLI_DATA_DIR', 'ALTCLI_TMUX_SOCKET', 'ALTCLI_ENV', 'ALTCLI_URL', 'ALTCLI_ALLOWED_ORIGINS'];
console.log(JSON.stringify({cwd:process.cwd(), args:process.argv.slice(2), env:Object.fromEntries(names.map(name => [name, process.env[name]]))}));
`, { mode: 0o755 });
  for (const [port, args] of [[8787, []], [9000, ['--port', '9000']]]) {
    const result = spawnSync(join(linked, 'scripts', 'run-server.sh'), ['--production', ...args], {
      cwd: f.scratch, env: { ...f.env, NODE_ENV: 'development' }, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    assert.deepEqual(calls.map(call => call.args), [['--prefix', 'web', 'run', 'build'], ['--prefix', 'web', 'start', '--', '--port', String(port)]]);
    for (const call of calls) {
      assert.equal(call.cwd, linked);
      assert.deepEqual(call.env, { ...main, NODE_ENV: 'production', ...(port === 8787 ? {} : { ALTCLI_URL: `http://127.0.0.1:${port}` }),
        ALTCLI_ALLOWED_ORIGINS: [...new Set([...main.ALTCLI_ALLOWED_ORIGINS.split(','), `http://127.0.0.1:${port}`, `http://localhost:${port}`])].join(',') });
    }
  }
});
