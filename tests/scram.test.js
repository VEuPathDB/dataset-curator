import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { scramSha256Verifier } from '../shared/scripts/lib/scram.js';

test('verifier reproduces the RFC 7677 server signature', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
  const v = scramSha256Verifier('pencil', { salt, iterations: 4096 });
  const [, rest] = v.split('$4096:');
  const [saltB64, keys] = rest.split('$');
  assert.equal(saltB64, 'W22ZaJ0SNY7soEsUEjb6gQ==');
  const serverKey = Buffer.from(keys.split(':')[1], 'base64');
  const authMessage = 'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,'
    + 's=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  assert.equal(createHmac('sha256', serverKey).update(authMessage).digest('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
});

test('verifier never contains the password and uses a fresh salt by default', () => {
  const a = scramSha256Verifier('s3cretpw');
  const b = scramSha256Verifier('s3cretpw');
  assert.match(a, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.ok(!a.includes('s3cretpw'));
  assert.notEqual(a, b);
});

test('verifier StoredKey matches the RFC 7677 client proof', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
  const v = scramSha256Verifier('pencil', { salt, iterations: 4096 });
  const storedKey = Buffer.from(v.split('$')[2].split(':')[0], 'base64');
  const authMessage = 'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,'
    + 's=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
  const clientProof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
  const clientKey = Buffer.from(clientProof.map((byte, i) => byte ^ clientSignature[i]));
  assert.deepEqual(createHash('sha256').update(clientKey).digest(), storedKey);
});
