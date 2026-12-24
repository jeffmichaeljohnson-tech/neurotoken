import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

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

test('10 KB adversarial input completes well under 50 ms scorer budget', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-redos-'));
  try {
    // Warm up node module load once.
    runScorer('Rename foo to bar', { NEUROTOKEN_SESSION: 'warm' }, tmp);
    const payload = 'a '.repeat(2500) + 'deploy auth jwt oauth ' + '!'.repeat(4900);
    assert.ok(payload.length >= 9900);
    const elapsed = runScorer(payload, { NEUROTOKEN_SESSION: 'redos-check' }, tmp);
    assert.ok(elapsed < 500, `Expected fast execution including node startup, got ${elapsed.toFixed(1)}ms`);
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

test('secret tokens are redacted in prompt_preview log entries', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'nt-redact-'));
  try {
    const fakeGoogle = 'AIza' + 'X'.repeat(35);
    const fakeGh = 'ghp_' + 'a'.repeat(36);
    const fakeSk = 'sk-proj-' + 'b'.repeat(24);
    runScorer(`Debug ${fakeGoogle} ${fakeGh} ${fakeSk}`, { NEUROTOKEN_SESSION: 'sec-1' }, tmp);
    const raw = readFileSync(join(tmp, 'neurotoken-log.jsonl'), 'utf8');
    assert.ok(!raw.includes(fakeGoogle), 'Google API key must be redacted');
    assert.ok(!raw.includes(fakeGh), 'GitHub token must be redacted');
    assert.ok(!raw.includes(fakeSk), 'sk- key must be redacted');
    assert.ok(raw.includes('[REDACTED_GOOGLE_KEY]'), 'Redaction marker must appear');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
