import test from 'node:test';
import assert from 'node:assert/strict';

import { cleanPath, executionEnv, isSensitiveProjectPath, validateCommand } from '../backend/src/services/agentRuntime.js';
import { isPrivateAddress } from '../backend/src/services/webSearch.js';
import { enforceVerifiedTls } from '../backend/src/db/pool.js';

test('project paths stay inside the workspace', () => {
  assert.equal(cleanPath('src/components/App.jsx'), 'src/components/App.jsx');
  assert.equal(cleanPath('./src/components/App.jsx'), 'src/components/App.jsx');
  assert.equal(cleanPath('.env'), '.env');
  assert.equal(cleanPath('.', { allowRoot: true }), '.');

  for (const candidate of [
    '../secrets.txt',
    '..\\..\\secrets.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'src//App.jsx',
    'src/../App.jsx',
    'src/ bad\nname.jsx',
    'src/ App.jsx',
  ]) {
    assert.throws(() => cleanPath(candidate), { code: 'INVALID_PROJECT_PATH' });
  }
});

test('credential files are excluded from AI and sandbox tools', () => {
  for (const candidate of ['.env', '.env.production', 'config/.env.local', '.npmrc', '.netrc', 'id_rsa', 'keys/server.pem', 'certs/private.key', '.ssh/id_ed25519']) {
    assert.equal(isSensitiveProjectPath(candidate), true, candidate);
  }
  for (const candidate of ['.env.example', '.env.sample', '.env.template', 'src/config.js', 'README.md']) {
    assert.equal(isSensitiveProjectPath(candidate), false, candidate);
  }
});

test('only allowlisted executables and shell-free arguments are accepted', () => {
  assert.equal(validateCommand('node --version'), 'node --version');
  assert.equal(validateCommand('npm run build'), 'npm run build');

  assert.throws(() => validateCommand('/usr/bin/node --version'), { code: 'COMMAND_PATH_NOT_ALLOWED' });
  assert.throws(() => validateCommand('./node --version'), { code: 'COMMAND_PATH_NOT_ALLOWED' });
  assert.throws(() => validateCommand('bash -c "echo unsafe"'), { code: 'COMMAND_NOT_ALLOWED' });
  assert.throws(() => validateCommand('node --version && whoami'), { code: 'SHELL_OPERATOR_BLOCKED' });
  assert.throws(() => validateCommand('rm -rf /'), { code: 'COMMAND_BLOCKED' });
});

test('child processes receive no API, database, signing or OAuth credentials', () => {
  const names = ['GROQ_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'PGPASSWORD', 'JWT_SECRET', 'GOOGLE_CLIENT_SECRET', 'VERCEL_TOKEN'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  const previousPath = process.env.PATH;
  try {
    names.forEach((name) => { process.env[name] = 'test-secret-value'; });
    process.env.PATH = '/usr/bin';
    const env = executionEnv();
    for (const name of names) assert.equal(Object.hasOwn(env, name), false, name);
    assert.equal(env.PATH, '/usr/bin');
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test('legacy shell override cannot disable command restrictions', () => {
  const previous = process.env.PRISM_ALLOW_SHELL_COMMANDS;
  process.env.PRISM_ALLOW_SHELL_COMMANDS = 'true';
  try {
    assert.throws(() => validateCommand('bash -c "echo unsafe"'), { code: 'COMMAND_NOT_ALLOWED' });
    assert.throws(() => validateCommand('node --version; whoami'), { code: 'SHELL_OPERATOR_BLOCKED' });
  } finally {
    if (previous === undefined) delete process.env.PRISM_ALLOW_SHELL_COMMANDS;
    else process.env.PRISM_ALLOW_SHELL_COMMANDS = previous;
  }
});

test('production database URLs always verify the TLS certificate and hostname', () => {
  const input = 'postgresql://prism:secret@db.example.com/app?sslmode=require&ssl=0&channel_binding=require';
  const secured = new URL(enforceVerifiedTls(input));
  assert.equal(secured.searchParams.get('sslmode'), 'verify-full');
  assert.equal(secured.searchParams.get('uselibpqcompat'), 'true');
  assert.equal(secured.searchParams.has('ssl'), false);
  assert.equal(secured.searchParams.get('channel_binding'), 'require');
  assert.equal(secured.password, 'secret');
});

test('web page fetching rejects private, reserved and non-routable addresses', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '203.0.113.10',
    '224.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:192.168.1.1',
    '2001:db8::1',
    '2001:1::1',
    '2002::1',
    '3fff::1',
  ];

  for (const address of blocked) assert.equal(isPrivateAddress(address), true, address);
  assert.equal(isPrivateAddress('1.1.1.1'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
  assert.equal(isPrivateAddress('2001:4860:4860::8888'), false);
});
