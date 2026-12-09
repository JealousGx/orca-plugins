import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, chmodSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {keygen, canonicalJson, signMandate, verifyMandate, signRevocation, verifyRevocation, revokeMandate, isRevoked, markerPath} from '../src/mandates.mjs';
import {readMandates} from '../src/company.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'mandate-'));
const draft = (over = {}) => ({id: 'mandate-ceo-w50', issuer: 'owner', manager: 'ceo', assignees: ['cto', 'cmo'],
  allowedWork: {coding: ['implement'], research: ['web']}, maxSubOrders: 10, issuedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-08T00:00:00Z', ...over});
const keys = () => { const d = dir(); const k = keygen(join(d, 'keys'), {}); return {...k, pem: readFileSync(k.publicKeyPath, 'utf8'), d}; };

test('canonical json sorts keys, drops undefined, no whitespace', () => {
  assert.equal(canonicalJson({b: [2, {z: 1, a: undefined, y: 'x'}], a: null}), '{"a":null,"b":[2,{"y":"x","z":1}]}');
});

test('keygen modes, never overwrites, encrypts with the passphrase env', () => {
  const d = dir(), k = keygen(d, {});
  assert.equal(statSync(k.privateKeyPath).mode & 0o777, 0o600);
  assert.equal(statSync(k.publicKeyPath).mode & 0o777, 0o644);
  assert.match(readFileSync(k.privateKeyPath, 'utf8'), /BEGIN PRIVATE KEY/);
  assert.throws(() => keygen(d, {}), /refusing to overwrite/);
  const e = keygen(join(d, 'enc'), {CORP_KEY_PASSPHRASE: 'pw'});
  assert.equal(e.encrypted, true);
  assert.match(readFileSync(e.privateKeyPath, 'utf8'), /BEGIN ENCRYPTED PRIVATE KEY/);
  assert.match(readFileSync(e.publicKeyPath, 'utf8'), /BEGIN PUBLIC KEY/);
});

test('sign then verify round trip; encrypted key needs its passphrase', () => {
  const k = keys();
  const env = signMandate(draft(), k.privateKeyPath);
  assert.deepEqual(Object.keys(env), ['mandate', 'signature']);
  assert.equal(env.signature.length, 88);
  assert.equal(verifyMandate(env, k.pem).id, 'mandate-ceo-w50');
  const e = keygen(join(dir(), 'k'), {CORP_KEY_PASSPHRASE: 'pw'});
  assert.throws(() => signMandate(draft(), e.privateKeyPath, {}), /CORP_KEY_PASSPHRASE/);
  const signed = signMandate(draft(), e.privateKeyPath, {CORP_KEY_PASSPHRASE: 'pw'});
  assert.equal(verifyMandate(signed, readFileSync(e.publicKeyPath, 'utf8')).manager, 'ceo');
});

test('tampering, wrong key, unknown fields and bad drafts fail', () => {
  const k = keys(), other = keys();
  const env = signMandate(draft(), k.privateKeyPath);
  assert.throws(() => verifyMandate({...env, mandate: {...env.mandate, maxSubOrders: 99}}, k.pem), /Signature/);
  assert.throws(() => verifyMandate(env, other.pem), /Signature/);
  assert.throws(() => verifyMandate({...env, extra: 1}, k.pem), /unknown field/);
  assert.throws(() => signMandate(draft({extra: 1}), k.privateKeyPath), /unknown field/);
  assert.throws(() => signMandate(draft({issuer: 'ceo'}), k.privateKeyPath), /issuer/);
  assert.throws(() => signMandate(draft({expiresAt: '2026-12-01T00:00:00Z'}), k.privateKeyPath), /after issuedAt/);
  assert.throws(() => signMandate(draft({manager: 'owner'}), k.privateKeyPath), /not allowed/);
  assert.throws(() => signMandate(draft({assignees: ['a', 'a']}), k.privateKeyPath), /repeat/);
  assert.throws(() => verifyMandate({mandate: env.mandate, signature: 'AAAA'}, k.pem), /Signature/);
  // a mandate signature does not verify as a revocation (domain separation)
  assert.throws(() => verifyRevocation({revocation: env.mandate, signature: env.signature}, k.pem));
});

test('a private key readable by group or others is refused', () => {
  const k = keys();
  chmodSync(k.privateKeyPath, 0o640);
  assert.throws(() => signMandate(draft(), k.privateKeyPath), /group or others/);
});

test('revocation marker is idempotent, refuses a different record, and must verify', () => {
  const k = keys(), state = join(dir(), 'state');
  const rev = {mandateId: 'mandate-ceo-w50', issuer: 'owner', issuedAt: '2026-12-02T00:00:00Z', reason: 'rotated'};
  const env = signRevocation(rev, k.privateKeyPath);
  assert.equal(isRevoked(state, rev.mandateId, k.pem), false);
  assert.deepEqual(revokeMandate(state, env, k.pem), rev);
  assert.equal(statSync(markerPath(state, rev.mandateId)).mode & 0o777, 0o600);
  assert.deepEqual(revokeMandate(state, env, k.pem), rev, 'repeat is fine');
  assert.ok(!existsSync(join(state, '.state-lock')));
  assert.throws(() => revokeMandate(state, signRevocation({...rev, reason: 'other'}, k.privateKeyPath), k.pem), /different record/);
  assert.equal(isRevoked(state, rev.mandateId, k.pem), true);
  assert.equal(isRevoked(state, rev.mandateId, keys().pem), false, 'marker that does not verify does not count');
  assert.throws(() => revokeMandate(join(dir(), 's2'), signRevocation({...rev, issuedAt: '2999-01-01T00:00:00Z'}, k.privateKeyPath), k.pem), /future/);
});

test('HQ readMandates shows signed with a valid key, invalid with another, revoked only with a verified marker', async () => {
  const k = keys(), d = dir(), mandatesDir = join(d, 'mandates'), stateDir = join(d, 'state');
  mkdirSync(mandatesDir);
  writeFileSync(join(mandatesDir, 'ceo.json'), JSON.stringify(draft()));
  writeFileSync(join(mandatesDir, 'ceo.signed.json'), JSON.stringify(signMandate(draft(), k.privateKeyPath)));
  writeFileSync(join(mandatesDir, 'cto.json'), JSON.stringify(draft({id: 'mandate-cto', manager: 'cto'})));
  const bad = signMandate(draft({id: 'mandate-cto', manager: 'cto'}), keys().privateKeyPath);
  writeFileSync(join(mandatesDir, 'cto.signed.json'), JSON.stringify(bad));
  writeFileSync(join(mandatesDir, 'cmo.json'), JSON.stringify(draft({id: 'mandate-cmo', manager: 'cmo'})));
  const read = async () => Object.fromEntries((await readMandates({mandatesDir, publicKey: k.publicKeyPath, stateDir})).map(m => [m.id, m]));
  let m = await read();
  assert.equal(m['mandate-ceo-w50'].signature, 'signed');
  assert.equal(m['mandate-cto'].signature, 'invalid signature');
  assert.equal(m['mandate-cmo'].signature, 'unsigned');
  assert.equal(m['mandate-ceo-w50'].revoked, false);
  revokeMandate(stateDir, signRevocation({mandateId: 'mandate-ceo-w50', issuer: 'owner', issuedAt: '2026-12-02T00:00:00Z', reason: 'x'}, k.privateKeyPath), k.pem);
  writeFileSync(markerPath(stateDir, 'mandate-cmo'), '{"junk":true}');
  m = await read();
  assert.equal(m['mandate-ceo-w50'].revoked, true);
  assert.equal(m['mandate-cmo'].revoked, false);
});
