// Personnel register: our own small implementation of the shared register file format.
// Reads and writes the same JSON file other Orca tools use, and keeps every key it does not touch.
import {closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {basename, dirname, join} from 'node:path';

export const KINDS = ['line', 'staff', 'advisor'];
export const NEW_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = ['__proto__', 'constructor', 'prototype'];
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function text(value, label, max, {optional = false, fallback} = {}) {
  if (value === undefined && optional) return fallback;
  if (typeof value !== 'string' || !value.trim()) throw Error(`${label} must be a non-empty string`);
  const t = value.trim();
  if (t.length > max) throw Error(`${label} must be at most ${max} characters`);
  return t;
}

function checkId(id, label, {allowOwner = false} = {}) {
  const t = text(id, label, 200);
  if (t !== id) throw Error(`${label} must not have surrounding spaces`);
  if (RESERVED.includes(t)) throw Error(`${label} "${t}" is not allowed`);
  if (t === 'owner' && !allowOwner) throw Error(`${label} "owner" is reserved`);
  return t;
}

export function readRegister(path) {
  const register = JSON.parse(readFileSync(path, 'utf8'));
  return checkRegister(register);
}

export function checkRegister(register) {
  if (!register || typeof register !== 'object' || Array.isArray(register)) throw Error('Register must be a JSON object');
  if (register.version !== 1) throw Error('Register version must be 1');
  if (!register.employees || typeof register.employees !== 'object' || Array.isArray(register.employees)) throw Error('Register employees must be an object');
  return register;
}

export const emptyRegister = () => ({version: 1, employees: {}, orders: [], audit: [], hosts: []});

// Pure: returns {register, employee} without touching the input. Rules follow the shared register format.
export function enroll(register, {id, name, manager, kind, department, role} = {}, {now = new Date(), actor = 'owner'} = {}) {
  checkRegister(register);
  if (actor !== 'owner') throw Error('Only the owner may change personnel');
  if (register.organization !== undefined) throw Error('This register has a department catalog, which this tool does not edit; change it with Orca Corp');
  checkId(id, 'Employee id');
  const existing = own(register.employees, id) ? register.employees[id] : undefined;
  if (!existing && !NEW_ID.test(id)) throw Error('New employee ids use lowercase letters, digits and hyphens, start with a letter or digit, and are at most 64 characters');
  const mgr = manager ?? existing?.manager ?? 'owner';
  const knd = kind ?? existing?.kind ?? 'line';
  const dept = text(department ?? existing?.department ?? 'Unassigned', 'Department', 100);
  const rl = text(role ?? existing?.role ?? 'Employee', 'Role', 100);
  const nm = text(name, 'Name', 200);
  checkId(mgr, 'Manager id', {allowOwner: true});
  const employees = register.employees;
  if (mgr !== 'owner') {
    if (!own(employees, mgr)) throw Error(`Manager "${mgr}" is not an employee`);
  }
  if (!KINDS.includes(knd)) throw Error(`Kind must be one of: ${KINDS.join(', ')}`);
  if (mgr !== 'owner' && employees[mgr].kind !== 'line') throw Error(`Manager "${mgr}" is not a line employee`);
  const seen = new Set([id]);
  for (let at = mgr; at !== 'owner';) {
    if (seen.has(at)) throw Error(`Reporting cycle through "${at}"`);
    seen.add(at);
    if (!own(employees, at)) throw Error(`Manager chain reaches missing employee "${at}"`);
    at = employees[at].manager;
  }
  if (knd !== 'line') {
    const reports = Object.values(employees).filter(e => e.manager === id && e.id !== id).map(e => e.id);
    if (reports.length) throw Error(`"${id}" has direct reports (${reports.join(', ')}); reassign them before making this employee ${knd}`);
  }
  const employee = {id, name: nm, manager: mgr, department: dept, role: rl, kind: knd};
  const next = {...register, employees: {...employees, [id]: employee},
    audit: [...(Array.isArray(register.audit) ? register.audit : []), {id: randomUUID(), at: now.toISOString(), actor: 'owner', type: 'personnel.changed', data: employee}]};
  return {register: next, employee};
}

// The register's canonical path: symlinks resolved; a missing file resolves its directory.
function canonical(path) {
  let st = null;
  try { st = lstatSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st?.isSymbolicLink()) {
    try { return realpathSync(path); } catch { throw Error('Register is a dangling symlink; refusing'); }
  }
  if (st) return realpathSync(path);
  return join(realpathSync(dirname(path)), basename(path));
}

function snapshot(path) {
  let st;
  try { st = statSync(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!st.isFile() || st.nlink !== 1) throw Error('Register must be a regular file with a single hard link');
  return {bytes: readFileSync(path), mode: st.mode & 0o777};
}

export function withLock(lockPath, {timeoutMs = 5000, intervalMs = 25, label = 'register'} = {}, work) {
  const start = Date.now();
  let fd;
  for (;;) {
    try { fd = openSync(lockPath, 'wx', 0o600); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - start >= timeoutMs) throw Error(`Could not lock the ${label}: inspect ${lockPath} and the process that owns it`);
      sleep(intervalMs);
    }
  }
  try {
    writeSync(fd, JSON.stringify({pid: process.pid, at: new Date().toISOString()}) + '\n');
    closeSync(fd); fd = undefined;
    return work();
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(lockPath, {force: true});
  }
}

// Enroll against the register file under its lock sidecar; the write is a temp file renamed into place.
export function enrollInFile(path, input, options = {}) {
  const file = canonical(path);
  return withLock(file + '.lock', {timeoutMs: options.lockTimeoutMs ?? 5000}, () => {
    const before = snapshot(file);
    if (!before && !options.create) throw Error(`Register not found: ${file}`);
    const current = before ? JSON.parse(before.bytes.toString('utf8')) : emptyRegister();
    const {register, employee} = enroll(current, input, options);
    const tmp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(register, null, 2) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      const after = snapshot(file);
      if (Boolean(before) !== Boolean(after) || (before && !before.bytes.equals(after.bytes))) throw Error('The register changed outside the lock; stop other writers and repeat the command');
      renameSync(tmp, file);
    } finally { if (existsSync(tmp)) rmSync(tmp, {force: true}); }
    return employee;
  });
}

export function listEmployees(register) {
  return Object.values(checkRegister(register).employees).map(({id, name, manager, kind, department, role}) => ({id, name, manager, kind, department, role}));
}
