// Owner keys and mandates: Ed25519 signatures made with node:crypto only.
// Files match the shared envelope format: {mandate, signature} with a versioned domain prefix.
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync} from 'node:fs';
import {createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify} from 'node:crypto';
import {join} from 'node:path';
import {withLock} from './org.mjs';

export const MANDATE_PREFIX = 'orca-corp/mandate/v1\n';
export const REVOCATION_PREFIX = 'orca-corp/mandate-revocation/v1\n';
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO = /^id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RESERVED = ['__proto__', 'constructor', 'prototype', 'owner'];
const MANDATE_FIELDS = ['id', 'issuer', 'manager', 'assignees', 'allowedWork', 'maxSubOrders', 'issuedAt', 'expiresAt', 'allowedRepositories'];
const REVOCATION_FIELDS = ['mandateId', 'issuer', 'issuedAt', 'reason'];
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (plain(value)) {
    return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
export const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

// Keys ---------------------------------------------------------------------------------------

// Writes <dir>/owner.pem (0600) and <dir>/owner.pub.pem (0644). Never overwrites. The passphrase is read
// from CORP_KEY_PASSPHRASE only; without it the private key is unencrypted.
export function keygen(dir, env = process.env) {
  const privatePath = join(dir, 'owner.pem'), publicPath = join(dir, 'owner.pub.pem');
  if (existsSync(privatePath) || existsSync(publicPath)) throw Error('Key files already exist in ' + dir + '; refusing to overwrite');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const passphrase = env.CORP_KEY_PASSPHRASE;
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const priv = privateKey.export(passphrase
    ? {type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase}
    : {type: 'pkcs8', format: 'pem'});
  writeFileSync(privatePath, priv, {flag: 'wx', mode: 0o600});
  chmodSync(privatePath, 0o600);
  writeFileSync(publicPath, publicKey.export({type: 'spki', format: 'pem'}), {flag: 'wx', mode: 0o644});
  return {privateKeyPath: privatePath, publicKeyPath: publicPath, encrypted: Boolean(passphrase)};
}

function loadPrivate(path, env = process.env) {
  const st = statSync(path);
  if (st.mode & 0o077) throw Error('Private key file must not be readable by group or others (chmod 600)');
  const pem = readFileSync(path, 'utf8');
  let key;
  try { key = createPrivateKey({key: pem, format: 'pem', passphrase: env.CORP_KEY_PASSPHRASE}); }
  catch { throw Error(pem.includes('ENCRYPTED') ? 'Cannot unlock the private key; set CORP_KEY_PASSPHRASE to the right passphrase' : 'Cannot read the private key'); }
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Owner key must be Ed25519');
  return key;
}

function loadPublic(pem) {
  let key;
  try { key = createPublicKey(pem); } catch { throw Error('Cannot read the owner public key'); }
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Owner key must be Ed25519');
  return key;
}

// Field rules ---------------------------------------------------------------------------------

function exactly(obj, allowed, label) {
  if (!plain(obj)) throw Error(`${label} must be an object`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw Error(`${label} has an unknown field: ${k}`);
}
function str(v, label, max) {
  if (typeof v !== 'string' || !v.trim()) throw Error(`${label} must be a non-empty string`);
  if (v.trim().length > max) throw Error(`${label} must be at most ${max} characters`);
}
const orderId = (v, label) => { if (typeof v !== 'string' || !ID.test(v)) throw Error(`${label} must be lowercase letters, digits and hyphens (max 64)`); };
function employeeId(v, label) {
  str(v, label, 200);
  if (RESERVED.includes(v)) throw Error(`${label} "${v}" is not allowed`);
}
const date = (v, label) => { if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw Error(`${label} must be a date`); };

export function validateMandate(m) {
  exactly(m, MANDATE_FIELDS, 'Mandate');
  orderId(m.id, 'Mandate id');
  if (m.issuer !== 'owner') throw Error('Mandate issuer must be owner');
  employeeId(m.manager, 'Mandate manager');
  if (!Array.isArray(m.assignees) || !m.assignees.length) throw Error('Mandate assignees must be a non-empty list');
  m.assignees.forEach(a => employeeId(a, 'Assignee'));
  if (new Set(m.assignees).size !== m.assignees.length) throw Error('Mandate assignees must not repeat');
  if (!plain(m.allowedWork) || !Object.keys(m.allowedWork).length) throw Error('Mandate allowedWork must be a non-empty object');
  for (const [fn, loads] of Object.entries(m.allowedWork)) {
    str(fn, 'Function name', 40);
    if (!Array.isArray(loads) || !loads.length) throw Error(`allowedWork.${fn} must be a non-empty list`);
    loads.forEach(w => str(w, 'Workload', 40));
    if (new Set(loads).size !== loads.length) throw Error(`allowedWork.${fn} must not repeat`);
  }
  if (!Number.isSafeInteger(m.maxSubOrders) || m.maxSubOrders < 0) throw Error('maxSubOrders must be a whole number, 0 or more');
  date(m.issuedAt, 'issuedAt'); date(m.expiresAt, 'expiresAt');
  if (!(Date.parse(m.expiresAt) > Date.parse(m.issuedAt))) throw Error('expiresAt must be after issuedAt');
  if (m.allowedRepositories !== undefined) {
    const r = m.allowedRepositories;
    if (!Array.isArray(r) || !r.length || r.some(x => typeof x !== 'string' || !REPO.test(x)) || new Set(r).size !== r.length) {
      throw Error('allowedRepositories must be a non-empty list of unique id:<uuid> values');
    }
  }
  return m;
}

export function validateRevocation(r) {
  exactly(r, REVOCATION_FIELDS, 'Revocation');
  for (const k of REVOCATION_FIELDS) if (r[k] === undefined) throw Error(`Revocation is missing ${k}`);
  orderId(r.mandateId, 'mandateId');
  if (r.issuer !== 'owner') throw Error('Revocation issuer must be owner');
  date(r.issuedAt, 'issuedAt');
  str(r.reason, 'reason', 500);
  return r;
}

// Envelopes -----------------------------------------------------------------------------------

function signEnvelope(key, prefix, field, payload) {
  const signature = sign(null, Buffer.from(prefix + canonicalJson(payload), 'utf8'), key).toString('base64');
  return {[field]: payload, signature};
}
function verifyEnvelope(envelope, publicKeyPem, prefix, field) {
  exactly(envelope, [field, 'signature'], 'Envelope');
  if (!plain(envelope[field]) || typeof envelope.signature !== 'string') throw Error(`Envelope needs ${field} and a signature`);
  const key = loadPublic(publicKeyPem);
  const sig = Buffer.from(envelope.signature, 'base64');
  if (sig.length !== 64 || !verify(null, Buffer.from(prefix + canonicalJson(envelope[field]), 'utf8'), key, sig)) throw Error('Signature does not match');
  return envelope[field];
}

export function signMandate(draft, privateKeyPath, env = process.env) {
  validateMandate(draft);
  return signEnvelope(loadPrivate(privateKeyPath, env), MANDATE_PREFIX, 'mandate', draft);
}
export function verifyMandate(envelope, publicKeyPem) {
  return validateMandate(verifyEnvelope(envelope, publicKeyPem, MANDATE_PREFIX, 'mandate'));
}
export function signRevocation(doc, privateKeyPath, env = process.env) {
  validateRevocation(doc);
  return signEnvelope(loadPrivate(privateKeyPath, env), REVOCATION_PREFIX, 'revocation', doc);
}
export function verifyRevocation(envelope, publicKeyPem) {
  return validateRevocation(verifyEnvelope(envelope, publicKeyPem, REVOCATION_PREFIX, 'revocation'));
}

// Revocation markers --------------------------------------------------------------------------

export const markerPath = (stateDir, id) => join(stateDir, `.mandate-revoked-${id}.json`);

// True only when the marker exists, verifies against the owner key, and names this mandate.
export function isRevoked(stateDir, mandateId, publicKeyPem) {
  try {
    const doc = verifyRevocation(JSON.parse(readFileSync(markerPath(stateDir, mandateId), 'utf8')), publicKeyPem);
    return doc.mandateId === mandateId;
  } catch { return false; }
}

export function revokeMandate(stateDir, envelope, publicKeyPem, {now = new Date()} = {}) {
  const doc = verifyRevocation(envelope, publicKeyPem);
  if (Date.parse(doc.issuedAt) > now.getTime()) throw Error('Revocation is dated in the future');
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  return withLock(join(stateDir, '.state-lock'), {timeoutMs: 3000, intervalMs: 20, label: 'state directory'}, () => {
    const path = markerPath(stateDir, doc.mandateId);
    if (existsSync(path)) {
      let stored;
      try { stored = verifyRevocation(JSON.parse(readFileSync(path, 'utf8')), publicKeyPem); } catch { throw Error('An existing revocation marker does not verify; inspect ' + path); }
      if (digest(stored) !== digest(doc)) throw Error(`Mandate ${doc.mandateId} is already revoked with a different record`);
      return stored;
    }
    writeFileSync(path, JSON.stringify(envelope, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    return doc;
  });
}
