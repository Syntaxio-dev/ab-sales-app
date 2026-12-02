// v1.22: any rep adds people to any prospect (also one the office imported); a rep changes or removes only the people they added; the
// rep who added the prospect changes any of them; what the office holds from other reps is never touched by somebody else's save.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { MemoryPersist } from '../src/data/persist.js';
import { Store } from '../src/data/store.js';
import { aesKey, randomBytes } from '../src/security/crypto.js';
import { SyncEngine } from '../src/sync/engine.js';
import { createHttp } from '../src/sync/http.js';
import { cleanProspect } from '../src/sync/merge.js';
import { FakeOffice } from './helpers/fake-office.js';

const BASE = 'https://office.example/api/sales/v1';
let office;
let key;

async function phone(code) {
  const store = await Store.open(new MemoryPersist(), key);
  await store.saveProfile({ name: `Rep ${code}`, employeeCode: code });
  const http = createHttp({ base: BASE, fetchFn: (...args) => office.fetch(...args) });
  const engine = new SyncEngine({ store, http, appVersion: '1.22', deviceModel: 'Test phone', autoDelayMs: 15 });
  await engine.connect({ login: code, password: 'secret-pass-1' });
  return { store, engine };
}

beforeEach(async () => {
  office = new FakeOffice();
  for (const code of ['REP001', 'REP002', 'REP003']) office.addRep(code);
  key = await aesKey(randomBytes(32));
});

const names = (store, id) => store.prospectById(id).people.map((p) => p.name);

test('a rep adds a person to a prospect the office imported, and it reaches the office and the other reps; the office person stays', async () => {
  const id = office.importProspect({ people: [{ name: 'Office Person', position: '', phone: '+911412771147', email: '', linkedin: '' }] });
  const a = await phone('REP001');
  const b = await phone('REP002');
  await a.engine.syncNow();
  await b.engine.syncNow();

  const p = a.store.prospectById(id);
  assert.equal(a.store.canEdit(p), false, 'the details are still the office\'s');
  await a.store.saveProspectPeople(id, [...p.people, { name: 'Asha Verma', position: 'Purchase head', phone: '9876543210' }]);
  assert.equal(a.store.prospectById(id).people.at(-1).added_by_code, 'REP001');
  await a.engine.syncNow();

  assert.deepEqual(office.rows.prospects.get(id).data.people.map((x) => x.name), ['Office Person', 'Asha Verma']);
  assert.equal(office.rows.prospects.get(id).owner, 0, 'the prospect itself is still the office\'s');

  await b.engine.syncNow();
  assert.deepEqual(names(b.store, id), ['Office Person', 'Asha Verma']);
  assert.equal(b.store.prospectById(id).people[1].added_by_name, 'Rep REP001');
});

test('a rep changes or removes only the people they added; the one who added the prospect changes any', async () => {
  const owner = await phone('REP001');
  const other = await phone('REP002');
  const prospect = await owner.store.saveProspect({ name: 'Amol Pharma', territory: 'Sitapura', people: [{ name: 'Own Person', phone: '9811111111' }] });
  await owner.engine.syncNow();
  await other.engine.syncNow();

  await other.store.saveProspectPeople(prospect.id, [...other.store.prospectById(prospect.id).people, { name: 'Second Rep Person', phone: '9822222222' }]);
  await other.engine.syncNow();
  await owner.engine.syncNow();
  assert.deepEqual(names(owner.store, prospect.id), ['Own Person', 'Second Rep Person']);

  const seenByOther = other.store.prospectById(prospect.id);
  assert.equal(other.store.canChangePerson(seenByOther, seenByOther.people[0]), false, 'not the owner\'s person');
  assert.equal(other.store.canChangePerson(seenByOther, seenByOther.people[1]), true, 'but their own');

  // trying to remove the owner's person from the screen's list: the store keeps it
  await other.store.saveProspectPeople(prospect.id, seenByOther.people.filter((x) => x.name !== 'Own Person'));
  assert.deepEqual(names(other.store, prospect.id), ['Own Person', 'Second Rep Person']);

  // and a bad phone that sends it anyway cannot remove it at the office either
  const row = office.rows.prospects.get(prospect.id);
  const before = row.data.people.length;
  await other.engine.syncNow();
  assert.equal(office.rows.prospects.get(prospect.id).data.people.length, before);

  // the one who added the prospect may remove anybody's
  const mine = owner.store.prospectById(prospect.id);
  assert.equal(owner.store.canChangePerson(mine, mine.people[1]), true);
  await owner.store.saveProspectPeople(prospect.id, mine.people.filter((x) => x.name !== 'Second Rep Person'));
  await owner.engine.syncNow();
  assert.deepEqual(office.rows.prospects.get(prospect.id).data.people.map((x) => x.name), ['Own Person']);

  // a rep removes their own
  await other.engine.syncNow();
  assert.deepEqual(names(other.store, prospect.id), ['Own Person']);
});

test('two reps add people to the same prospect and both are kept', async () => {
  const id = office.importProspect({ people: [] });
  const a = await phone('REP001');
  const b = await phone('REP002');
  await a.engine.syncNow();
  await b.engine.syncNow();

  await a.store.saveProspectPeople(id, [{ name: 'From Rep One', phone: '9833333333' }]);
  await b.store.saveProspectPeople(id, [{ name: 'From Rep Two', phone: '9844444444' }]);
  await a.engine.syncNow();
  await b.engine.syncNow();

  assert.deepEqual(office.rows.prospects.get(id).data.people.map((x) => x.name).sort(), ['From Rep One', 'From Rep Two']);
});

test('the rules of a person: ten at most, one number once in the pool', async () => {
  const id = office.importProspect({ people: [{ name: 'Office Person', phone: '+911412771147' }] });
  office.importProspect({ name: 'Other Company', territory: 'Bagru', people: [{ name: 'Held Elsewhere', phone: '+919855555555' }] });
  const a = await phone('REP001');
  await a.engine.syncNow();

  await assert.rejects(a.store.saveProspectPeople(id, [...a.store.prospectById(id).people, { name: 'Copy', phone: '9855555555' }]), /already saved under Held Elsewhere/);
  await assert.rejects(a.store.saveProspectPeople(id, [...a.store.prospectById(id).people, { name: 'Twice', phone: '01412771147' }]), /same number/);
  const many = Array.from({ length: 11 }, (_, i) => ({ name: `Person ${i}`, phone: `98${String(i).padStart(8, '1')}` }));
  await assert.rejects(a.store.saveProspectPeople(id, many), /At most 10/);
});

test('who added a person survives the office, and an old office or old record reads as "came with the prospect"', () => {
  const wire = {
    uuid: crypto.randomUUID(), name: 'Bagru Textiles', territory: 'Bagru', updated_at: new Date().toISOString(),
    people: [{ name: 'Asha Verma', added_by_code: 'rep002', added_by_name: 'Asha' }, { name: 'Old Person' }],
  };
  const clean = cleanProspect(wire);
  assert.equal(clean.people[0].added_by_code, 'REP002');
  assert.equal(clean.people[1].added_by_code, '');
});
