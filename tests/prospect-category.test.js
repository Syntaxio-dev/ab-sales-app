// v1.21: prospect category (A+ .. D), "what they are" and "what to offer"; any rep may change the category, also on somebody else's prospect.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import * as pr from '../src/core/prospect.js';
import { MemoryPersist } from '../src/data/persist.js';
import { Store, ValidationError } from '../src/data/store.js';
import { aesKey, randomBytes } from '../src/security/crypto.js';
import { SyncEngine } from '../src/sync/engine.js';
import { createHttp } from '../src/sync/http.js';
import { cleanProspect } from '../src/sync/merge.js';
import { FakeOffice } from './helpers/fake-office.js';

const BASE = 'https://office.example/api/sales/v1';
let office;
let key;

async function phone(code = 'REP001') {
  const store = await Store.open(new MemoryPersist(), key);
  await store.saveProfile({ name: `Rep ${code}`, employeeCode: code });
  const http = createHttp({ base: BASE, fetchFn: (...args) => office.fetch(...args) });
  const engine = new SyncEngine({ store, http, appVersion: '1.21', deviceModel: 'Test phone', autoDelayMs: 15 });
  await engine.connect({ login: code, password: 'secret-pass-1' });
  return { store, engine };
}

const company = (extra = {}) => ({
  name: 'Amol Pharmaceuticals', territory: 'Sitapura', address: 'E1-362, Sitapura', source: 'directory', notes: '',
  category: 'A+', industry: 'Pharma', pitch: 'Stability chamber, dissolution tester', people: [{ name: 'Office', phone: '0141 2771132' }], ...extra,
});

beforeEach(async () => {
  office = new FakeOffice();
  office.addRep('REP001');
  office.addRep('REP002');
  key = await aesKey(randomBytes(32));
});

test('categories: order, labels, search over industry and pitch', () => {
  assert.deepEqual(pr.CATEGORIES.map((c) => c.value), ['A+', 'A', 'B', 'C', 'D']);
  assert.ok(pr.categoryRank('A+') < pr.categoryRank('A') && pr.categoryRank('D') < pr.categoryRank(null));
  assert.equal(pr.categoryLabel('B'), 'B · QC lab likely');
  assert.equal(pr.categoryLabel('Z'), 'Not rated');
  assert.equal(pr.isCategory('a'), false); // the values travel as they are: exactly 'A+' .. 'D'
  const p = { name: 'X', territory: 'Y', address: '', notes: '', industry: 'Food / dairy', pitch: 'Milk analyser', people: [] };
  assert.ok(pr.matches(p, 'dairy'));
  assert.ok(pr.matches(p, 'milk analyser'));
});

test('the store keeps category, industry and pitch, refuses a bad category, and keeps them when an edit leaves them out', async () => {
  const { store } = await phone();
  const saved = await store.saveProspect(company());
  assert.equal(saved.category, 'A+');
  assert.equal(saved.industry, 'Pharma');
  assert.equal(saved.pitch, 'Stability chamber, dissolution tester');

  await assert.rejects(store.saveProspect(company({ name: 'Other', category: 'E' })), ValidationError);
  await assert.rejects(store.saveProspect(company({ name: 'Other', industry: 'x'.repeat(101) })), ValidationError);

  const { category, industry, pitch, ...rest } = company({ id: saved.id, notes: 'Called once' });
  const edited = await store.saveProspect(rest);
  assert.equal(edited.category, 'A+');
  assert.equal(edited.industry, 'Pharma');

  const cleared = await store.saveProspect({ ...company({ id: saved.id }), category: null });
  assert.equal(cleared.category, null);
});

test('an old record without the new fields reads as not rated', async () => {
  const persist = new MemoryPersist();
  const store = await Store.open(persist, key);
  await store.saveProfile({ name: 'Rep', employeeCode: 'REP001' });
  const p = await store.saveProspect(company());
  // what an app older than 1.21 wrote: no category, industry or pitch keys
  const { category, industry, pitch, ...old } = p;
  await store.putFromServer('prospect', { ...old, created_by_code: 'REP001' });
  const again = await Store.open(persist, key); // read back from storage: the defaults fill the missing keys
  const read = again.prospectById(p.id);
  assert.equal(read.category, null);
  assert.equal(read.industry, '');
  assert.equal(read.pitch, '');
});

test('the category travels to the office and to the other reps', async () => {
  const a = await phone('REP001');
  const b = await phone('REP002');
  const p = await a.store.saveProspect(company());
  await a.engine.syncNow();
  await b.engine.syncNow();

  const seen = b.store.prospectById(p.id);
  assert.equal(seen.category, 'A+');
  assert.equal(seen.industry, 'Pharma');
  assert.equal(seen.pitch, 'Stability chamber, dissolution tester');
  assert.equal(office.rows.prospects.get(p.id).data.category, 'A+');
});

test('any rep may change the category of somebody else\'s prospect; the office takes only the category', async () => {
  const a = await phone('REP001');
  const b = await phone('REP002');
  const p = await a.store.saveProspect(company());
  await a.engine.syncNow();
  await b.engine.syncNow();

  // REP002 cannot change the details ...
  await assert.rejects(b.store.saveProspect(company({ id: p.id, name: 'Renamed' })), /Only the rep who added/);
  // ... but can change the category
  await b.store.setProspectCategory(p.id, 'B');
  await b.engine.syncNow();
  const row = office.rows.prospects.get(p.id).data;
  assert.equal(row.category, 'B');
  assert.equal(row.name, 'Amol Pharmaceuticals');
  assert.equal(b.store.prospectById(p.id).synced, true);

  await a.engine.syncNow();
  assert.equal(a.store.prospectById(p.id).category, 'B');
  assert.equal(a.store.prospectById(p.id).name, 'Amol Pharmaceuticals');
});

test('a prospect imported by the office: read only for the reps, category still changeable, details intact', async () => {
  const id = office.importProspect({ name: 'D.D. Pharmaceuticals', territory: 'Sitapura', category: 'A+', industry: 'Pharma', pitch: 'HPLC, KF titrator', people: [{ name: 'Office', position: '', phone: '+911412771147', email: '', linkedin: '' }] });
  const a = await phone('REP001');
  await a.engine.syncNow();

  const p = a.store.prospectById(id);
  assert.equal(p.created_by_code, ''); // added by the office
  assert.equal(a.store.canEdit(p), false);
  assert.equal(a.store.addedBy(p), 'the office');
  assert.equal(p.pitch, 'HPLC, KF titrator');

  await assert.rejects(a.store.setProspectCategory(id, 'E'), ValidationError);
  await a.store.setProspectCategory(id, 'A');
  await a.engine.syncNow();
  assert.equal(office.rows.prospects.get(id).data.category, 'A');
  assert.equal(office.rows.prospects.get(id).data.people.length, 1);
  assert.equal(office.rows.prospects.get(id).owner, 0);
});

test('an office before v1.21 never wipes the category kept on the phone', async () => {
  office.ignoresCategory = true;
  const a = await phone('REP001');
  const p = await a.store.saveProspect(company());
  await a.engine.syncNow();
  assert.equal(office.rows.prospects.get(p.id).data.category, undefined);

  await a.store.saveProspect({ ...company({ id: p.id, notes: 'changed' }) });
  await a.engine.syncNow();
  assert.equal(a.store.prospectById(p.id).category, 'A+');
  assert.equal(a.store.prospectById(p.id).industry, 'Pharma');
});

test('cleanProspect: only a known category, the texts cut to size', () => {
  const base = { uuid: crypto.randomUUID(), name: 'Acme', territory: 'VKI', updated_at: new Date().toISOString(), people: [] };
  assert.equal(cleanProspect({ ...base, category: 'A+' }).category, 'A+');
  assert.equal(cleanProspect({ ...base, category: 'a+' }).category, null);
  assert.equal(cleanProspect({ ...base, category: '<b>' }).category, null);
  assert.equal(cleanProspect(base).category, null);
  assert.equal(cleanProspect({ ...base, industry: 'x'.repeat(500) }).industry.length, pr.MAX_INDUSTRY);
  assert.equal(cleanProspect({ ...base, pitch: 'y'.repeat(900) }).pitch.length, pr.MAX_PITCH);
});
