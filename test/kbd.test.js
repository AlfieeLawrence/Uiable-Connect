'use strict';
// C5: keyboard-interactive routing — saved password only for password-looking prompts; OTP/Duo prompts go to the UI.
const test = require('node:test'), assert = require('node:assert');
const { routeKbd, isPwPrompt, testConnection, answerKbd } = require('../lib/core');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const SKIP = shAvailable() ? false : 'needs /bin/sh for the fixture SSH server';

test('routing rules', () => {
  assert.deepStrictEqual(routeKbd([{ prompt: 'Password: ', echo: false }], 'pw'), ['pw']);
  assert.deepStrictEqual(routeKbd([{ prompt: "box@host's password:", echo: false }], 'pw'), ['pw']);
  assert.strictEqual(routeKbd([{ prompt: 'Verification code: ', echo: false }], 'pw'), null);
  assert.strictEqual(routeKbd([{ prompt: 'Duo two-factor login. Passcode or option (1-3): ', echo: true }], 'pw'), null);
  assert.strictEqual(routeKbd([{ prompt: 'Password: ', echo: true }], 'pw'), null, 'echoed prompts are never auto-answered');
  assert.strictEqual(routeKbd([{ prompt: 'Password: ', echo: false }, { prompt: 'OTP: ', echo: false }], 'pw'), null, 'mixed -> ask the user');
  assert.strictEqual(routeKbd([{ prompt: 'Password: ', echo: false }], ''), null, 'no saved password -> ask');
  assert.deepStrictEqual(routeKbd([], 'pw'), [], 'empty info round');
  assert.ok(!isPwPrompt({ prompt: 'One-time password: ', echo: false }), 'one-time password is an OTP');
});

test('prompt handler times out with an empty answer', async () => {
  const got = await new Promise(r => answerKbd({ password: 'pw', promptTimeout: 50, onPrompt: () => new Promise(() => {}) }, { prompts: [{ prompt: 'Code: ', echo: false }] }, r));
  assert.deepStrictEqual(got, ['']);
  const none = await new Promise(r => answerKbd({}, { prompts: [{ prompt: 'Code: ', echo: false }] }, r)); assert.deepStrictEqual(none, [''], 'no UI -> empty answer');
  const mixed = await new Promise(r => answerKbd({ password: 'pw', onPrompt: q => q.prompts.map(() => '9') }, { prompts: [{ prompt: 'Password: ', echo: false }, { prompt: 'OTP: ', echo: false }] }, r));
  assert.deepStrictEqual(mixed, ['pw', '9']);
});

test('live: OTP prompt reaches onPrompt, the password prompt is answered automatically', { skip: SKIP }, async () => {
  const sshd = await startSshd({ kbd: [{ prompt: 'Password: ', echo: false, answer: 'pw' }, { prompt: 'Verification code: ', echo: false, answer: '123456' }] });
  try {
    const asked = [];
    const ok = await testConnection({ ...sshd.base, auth: 'password', password: 'pw', onPrompt: q => { asked.push(q); return q.prompts.map(() => '123456'); } });
    assert.ok(ok.ok); assert.strictEqual(asked.length, 1, 'mixed round asked once');
    assert.deepStrictEqual(asked[0].prompts.map(p => p.prompt), ['Verification code: '], 'only the code is asked; the saved password fills the password prompt'); assert.match(asked[0].instructions, /Answer/);
    await assert.rejects(testConnection({ ...sshd.base, auth: 'password', password: 'pw', onPrompt: () => null }), 'cancel -> sign-in fails');
  } finally { await sshd.close(); }
  const pwOnly = await startSshd({ kbd: [{ prompt: 'Password: ', echo: false, answer: 'pw' }] });
  try { let asked = 0; const ok = await testConnection({ ...pwOnly.base, auth: 'password', password: 'pw', onPrompt: () => { asked++; return ['x']; } });
    assert.ok(ok.ok); assert.strictEqual(asked, 0, 'pure password prompt never shown'); } finally { await pwOnly.close(); }
});

test('desktop, web and renderer all route prompts (kbd-prompt / kbd:answer)', () => {
  const fs = require('fs'), path = require('path'); const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['main.js', 'server/server.js']) { assert.match(rd(f), /kbd-prompt/); assert.match(rd(f), /'kbd:answer'/); assert.match(rd(f), /withPrompt\(store\.full\(id\), id\)/); }
  assert.match(rd('src/extras.js'), /ev === 'kbd-prompt'/);
});
