import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enroll, enrollInFile, emptyRegister, listEmployees} from '../src/org.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'org-'));
const add = (reg, id, extra = {}) => enroll(reg, {id, name: id.toUpperCase(), ...extra}).register;

test('enroll applies defaults, audit entry and keeps other keys', () => {
  const base = {...emptyRegister(), positions: {x: 1}};
  const {register, employee} = enroll(base, {id: 'ceo', name: ' CEO '});
  assert.deepEqual(employee, {id: 'ceo', name: 'CEO', manager: 'owner', department: 'Unassigned', role: 'Employee', kind: 'line'});
  assert.deepEqual(register.positions, {x: 1});
  const a = register.audit.at(-1);
  assert.equal(a.type, 'personnel.changed'); assert.equal(a.actor, 'owner'); assert.deepEqual(a.data, employee);
  assert.match(a.id, /^[0-9a-f-]{36}$/); assert.ok(!Number.isNaN(Date.parse(a.at)));
  assert.deepEqual(base.employees, {}, 'input not mutated');
});

test('enroll rules: reserved, id pattern, manager, kind, cycles, direct reports', () => {
  let reg = add(emptyRegister(), 'ceo');
  reg = add(reg, 'cto', {manager: 'ceo'});
  assert.throws(() => enroll(reg, {id: 'owner', name: 'x'}), /reserved/);
  assert.throws(() => enroll(reg, {id: '__proto__', name: 'x'}), /not allowed/);
  assert.throws(() => enroll(reg, {id: 'Bad_Id', name: 'x'}), /lowercase/);
  assert.throws(() => enroll(reg, {id: 'dev', name: 'x', manager: 'nobody'}), /not an employee/);
  assert.throws(() => enroll(reg, {id: 'dev', name: 'x', kind: 'boss'}), /Kind/);
  assert.throws(() => enroll(reg, {id: 'ceo', name: 'x', manager: 'cto'}), /cycle/);
  assert.throws(() => enroll(reg, {id: 'ceo', name: 'x', kind: 'staff'}), /direct reports/);
  const staff = add(reg, 'aud', {kind: 'staff'});
  assert.throws(() => enroll(staff, {id: 'dev', name: 'x', manager: 'aud'}), /not a line/);
  assert.throws(() => enroll({...reg, organization: {}}, {id: 'dev', name: 'x'}), /catalog/);
});

test('existing ids are read as-is; re-enroll keeps omitted fields and replaces name', () => {
  const reg = {...emptyRegister(), employees: {'Old_Id': {id: 'Old_Id', name: 'A', manager: 'owner', department: 'Ops', role: 'Lead', kind: 'line', extra: 1}}};
  const {register, employee} = enroll(reg, {id: 'Old_Id', name: 'New Name'});
  assert.deepEqual(employee, {id: 'Old_Id', name: 'New Name', manager: 'owner', department: 'Ops', role: 'Lead', kind: 'line'});
  assert.equal(register.audit.length, 1);
  const moved = enroll(register, {id: 'Old_Id', name: 'N', role: 'Head'}).employee;
  assert.equal(moved.department, 'Ops'); assert.equal(moved.role, 'Head');
  assert.equal(listEmployees(register)[0].id, 'Old_Id');
});

test('file enroll writes atomically, preserves keys, and takes the lock sidecar', () => {
  const d = dir(), path = join(d, 'state.json');
  writeFileSync(path, JSON.stringify({...emptyRegister(), orders: [{id: 'o'}], hosts: [1], keep: 'me'}));
  enrollInFile(path, {id: 'ceo', name: 'CEO'});
  const out = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(out.keep, 'me'); assert.deepEqual(out.orders, [{id: 'o'}]); assert.equal(out.employees.ceo.name, 'CEO');
  assert.deepEqual(readdirSync(d), ['state.json'], 'no lock or temp file left');
  assert.throws(() => enrollInFile(join(d, 'missing.json'), {id: 'a', name: 'A'}), /not found/);
  assert.equal(enrollInFile(join(d, 'new.json'), {id: 'a', name: 'A'}, {create: true}).id, 'a');
});

test('a held lock blocks enroll until it times out, and a failed enroll leaves nothing behind', () => {
  const d = dir(), path = join(d, 'state.json');
  writeFileSync(path, JSON.stringify(emptyRegister()));
  writeFileSync(path + '.lock', '{}');
  assert.throws(() => enrollInFile(path, {id: 'a', name: 'A'}, {lockTimeoutMs: 150}), /inspect .*state\.json\.lock/);
  assert.ok(existsSync(path + '.lock'), 'foreign lock is not removed');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).employees, {});
  const free = join(dir(), 's.json');
  writeFileSync(free, JSON.stringify(emptyRegister()));
  assert.throws(() => enrollInFile(free, {id: 'a', name: 'A', manager: 'ghost'}));
  assert.ok(!existsSync(free + '.lock'), 'lock released after failure');
});
