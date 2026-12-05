import test from 'node:test';
import assert from 'node:assert/strict';
import { challengeReason } from '../src/connectors/http-transport.js';

test('challengeReason shows the error and the description a server gave, and nothing else', () => {
  assert.equal(
    challengeReason('Bearer error="invalid_token", error_description="JWT could not be decoded", resource_metadata="https://x.test/m"'),
    'invalid_token: JWT could not be decoded',
  );
  assert.equal(challengeReason('Bearer realm="x", resource_metadata="https://x.test/m"'), '');
  assert.equal(challengeReason(null), '');
  assert.equal(challengeReason('Bearer error=invalid_token').length > 0, true);
  assert.equal(challengeReason(`Bearer error_description="${'a'.repeat(500)}"`).length, 200);
});

test('challengeReason reads spaces around the equals sign and escaped quotes', () => {
  assert.equal(
    challengeReason('Bearer error = "invalid_token" , error_description = "say \\"no\\" now"'),
    'invalid_token: say "no" now',
  );
  assert.equal(challengeReason('Bearer error_description="only this"'), 'only this');
});

test('challengeReason scrubs each value before it is cut', () => {
  const secret = 'tok-' + 'z'.repeat(300);
  const out = challengeReason(`Bearer error_description="rejected ${secret}"`, (text) => text.split(secret).join('[redacted]'));
  assert.equal(out, 'rejected [redacted]');
});

test('challengeReason finds a secret that is split across the two values', () => {
  const secret = ['abc', 'def-ghi'].join(': ');
  const out = challengeReason('Bearer error="abc", error_description="def-ghi"', (text) => text.split(secret).join('[redacted]'));
  assert.equal(out, '[redacted]');
});

test('challengeReason scrubs again after control characters became spaces', () => {
  const secret = ['two', 'words'].join(' ');
  const out = challengeReason('Bearer error_description=\"two\twords\"', (text) => text.split(secret).join('[redacted]'));
  assert.equal(out, '[redacted]');
});
