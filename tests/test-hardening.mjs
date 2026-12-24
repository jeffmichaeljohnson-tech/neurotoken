import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  COMPLEXITY_SIGNALS, STAKES_SIGNALS,
  scoreDimension, structuralBonus, computeModifiers,
} from '../src/lib/neurotoken-signals.mjs';
import { normalize } from '../src/lib/normalize.mjs';

const SCORER = resolve('src/neurotoken-scorer.mjs');

function runScorer(prompt, extraEnv = {}, tmpDir) {
  const start = performance.now();
  execFileSync(process.execPath, [SCORER], {
    input: JSON.stringify({ prompt }),
    env: { ...process.env, TMPDIR: tmpDir, NEUROTOKEN_MODE: 'shadow', ...extraEnv },
    encoding: 'utf8',
    timeout: 5000,
  });
  return performance.now() - start;
}

test('in-process 10 KB adversarial input scores in under 50 ms', () => {
  const payload = 'a '.repeat(2500) + 'deploy auth jwt oauth ' + '!'.repeat(4900);
  assert.ok(payload.length >= 9900);
  // Warm up regex compilation once.
  normalize('warmup');
  const start = performance.now();
  const text = normalize(payload);
  scoreDimension(text, COMPLEXITY_SIGNALS);
  structuralBonus(text);
  scoreDimension(text, STAKES_SIGNALS);
  computeModifiers(text);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `Expected <50ms in-process score, got ${elapsed.toFixed(2)}ms`);
});

test('10 KB adversarial subprocess completes in under 500 ms including node startup', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-redos-'));
  try {
    runScorer('Rename foo to bar', { NEUROTOKEN_SESSION: 'warm' }, tmp);
    const payload = 'a '.repeat(2500) + 'deploy auth jwt oauth ' + '!'.repeat(4900);
    assert.ok(payload.length >= 9900);
    const elapsed = runScorer(payload, { NEUROTOKEN_SESSION: 'redos-check' }, tmp);
    assert.ok(elapsed < 500, `Expected <500ms including node startup, got ${elapsed.toFixed(1)}ms`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEUROTOKEN_SESSION isolates HWM files per session', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-hwm-'));
  try {
    runScorer('Deploy the auth schema migration to production', { NEUROTOKEN_SESSION: 'sess-alpha' }, tmp);
    runScorer('Rename getUser to fetchUser', { NEUROTOKEN_SESSION: 'sess-beta' }, tmp);
    const alphaPath = join(tmp, 'neurotoken-hwm-sess-alpha.json');
    const betaPath = join(tmp, 'neurotoken-hwm-sess-beta.json');
    assert.ok(existsSync(alphaPath), 'alpha HWM file must exist');
    assert.ok(existsSync(betaPath), 'beta HWM file must exist');
    const alpha = JSON.parse(readFileSync(alphaPath, 'utf8'));
    const beta = JSON.parse(readFileSync(betaPath, 'utf8'));
    assert.ok(alpha.score > beta.score, `Expected alpha (${alpha.score}) > beta (${beta.score})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('secret tokens, PEM bodies, JWTs, URL creds, and inline assignments are redacted', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-redact-'));
  try {
    const fakeGoogle = 'AIza' + 'X'.repeat(35);
    const fakeGh = 'ghp_' + 'a'.repeat(36);
    const fakeSk = 'sk-proj-' + 'b'.repeat(24);
    const fakeAws = 'AKIA' + '1234567890ABCDEF';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij123456';
    const fakePemBody = 'MIIEvQIBADANBgkqhkiG9w0';
    const fakePem = `-----BEGIN RSA PRIVATE KEY-----\n${fakePemBody}\n-----END RSA PRIVATE KEY-----`;
    const fakeUrlCred = 'https://admin:supersecretpw@example.com/api';
    const fakeAssign = 'api_key=myTopSecretValue123';
    for (const secretPrompt of [
      `Debug ${fakeGoogle} ${fakeGh} ${fakeSk}`,
      `Key ${fakePem}`,
      `Creds ${fakeAws} ${fakeJwt}`,
      `Url ${fakeUrlCred} ${fakeAssign}`,
    ]) {
      runScorer(secretPrompt, { NEUROTOKEN_SESSION: 'sec-1' }, tmp);
    }
    const raw = readFileSync(join(tmp, 'neurotoken-log.jsonl'), 'utf8');
    for (const leak of [fakeGoogle, fakeGh, fakeSk, fakeAws, fakeJwt, fakePemBody, 'supersecretpw', 'myTopSecretValue123']) {
      assert.ok(!raw.includes(leak), `Secret leaked in log: ${leak.slice(0, 12)}`);
    }
    assert.ok(raw.includes('[REDACTED_GOOGLE_KEY]'), 'Google redaction marker must appear');
    assert.ok(raw.includes('[REDACTED_PRIVATE_KEY]'), 'PEM redaction marker must appear');
    assert.ok(raw.includes('[REDACTED_AWS_KEY]'), 'AWS redaction marker must appear');
    assert.ok(raw.includes('[REDACTED_CREDENTIALS]'), 'URL creds redaction marker must appear');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('pre-existing 0644 log file is tightened to 0600', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-mode-'));
  try {
    const logPath = join(tmp, 'neurotoken-log.jsonl');
    writeFileSync(logPath, '', { mode: 0o644 });
    chmodSync(logPath, 0o644);
    runScorer('Rename foo to bar', { NEUROTOKEN_SESSION: 'mode-1' }, tmp);
    assert.equal(statSync(logPath).mode & 0o777, 0o600);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('symlinked log and HWM files in TMPDIR are not followed or clobbered', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-sym-'));
  try {
    const victimLog = join(tmp, 'victim-log.txt');
    const victimHwm = join(tmp, 'victim-hwm.txt');
    writeFileSync(victimLog, 'CANARY_LOG');
    writeFileSync(victimHwm, 'CANARY_HWM');
    symlinkSync(victimLog, join(tmp, 'neurotoken-log.jsonl'));
    symlinkSync(victimHwm, join(tmp, 'neurotoken-hwm-sym-1.json'));
    runScorer('Deploy auth migration', { NEUROTOKEN_SESSION: 'sym-1' }, tmp);
    assert.equal(readFileSync(victimLog, 'utf8'), 'CANARY_LOG');
    assert.equal(readFileSync(victimHwm, 'utf8'), 'CANARY_HWM');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
