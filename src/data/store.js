import * as rules from '../core/rules.js';
import { normalizePhone } from '../core/phone.js';
import * as enquiryRules from '../core/enquiry.js';
import * as meetingRules from '../core/meeting.js';
import * as leadRules from '../core/lead.js';
import * as geo from '../core/geo.js';
import * as prospectRules from '../core/prospect.js';
import * as bugRules from '../core/bug.js';
import * as workRules from '../core/mywork.js';
import { CLIENT_TYPE_IDS, withBrandDefaults, withGuideDefaults } from '../core/guide.js';
import { PRESET_POSITIONS, cleanPosition, positionKey } from '../core/positions.js';
import { fromBase64, fromUtf8, open, seal, toBase64, utf8 } from '../security/crypto.js';

// All of the rep's data. Every record is encrypted (AES-256-GCM) before it reaches the disk, and its storage slot
// is part of what is authenticated, so a record moved to another slot is refused. While the app is unlocked the
// decrypted records live in memory (they are small); close() drops them again.
//
// Records carry a client-made UUID (a later sync can never create the same record twice), a `synced` flag, and times
// in UTC. Money is whole paise (an integer), never a float. Every save checks the rules again, so a bug in a screen
// cannot store a bad record.

export class ValidationError extends Error {}

const PREFIX = { expense: 'e:', client: 'c:', contact: 'p:', meeting: 'm:', route: 'o:', enquiry: 'q:', call: 'l:', report: 'r:', note: 'n:', script: 's:', prospect: 'x:', prospectnote: 'y:', bug: 'g:', todo: 'k:', memo: 'u:', task: 'w:', taskfile: 'd:', bill: 'b:', selfie: 'f:', tomb: 't:' };
const PROFILE_KEY = 'profile';
const SYNC_KEY = 'sync';
const PREFS_KEY = 'prefs';
const POSITIONS_KEY = 'positions';
const GUIDE_KEY = 'guide'; // the product guide (written by the manager; this phone only reads it)
const PROGRESS_KEY = 'guideprogress'; // the rep's own place in the guide: ticks, learned products, last client type (ids and booleans only)
// the order the records are sent in: a client before the people at it
const KINDS = ['expense', 'client', 'contact', 'meeting', 'route', 'enquiry', 'call', 'report', 'note', 'script', 'prospect', 'prospectnote', 'bug', 'todo', 'memo', 'task'];
const MAX_NOTES_KEPT = 60; // requests for a guide note that were sent are kept as a short history
const MAX_BUGS_KEPT = 30; // the same for bug reports
const MAX_BUGS_WAITING = 20; // reports not sent yet: more than this is a stuck sync or a mistake, not a bug list

// UPDATES KEEP THE DATA. Phones that already hold records get a newer app over the old one, so a newer version must be able
// to read every record an older version wrote. The rules (the same idea as Prysm's normalize()):
//  - never rename, remove or change the meaning of a stored field; only ADD fields;
//  - give every new field a default here, so an old record that lacks it still loads;
//  - tests/compat.test.js holds real v1.0 records and must keep passing unchanged.
const DEFAULTS = {
  expense: { note: '', bill_type: null, work_area: null, has_bill: false, bill_synced: false, status: 'pending', synced: false, sync_error: null, reviewed_at: null, reject_reason: null },
  // assigned_to_* and created_by_* are the office's: the phone shows them and never changes them
  client: { company: '', phone: '', city: '', notes: '', lat: null, lng: null, location_accuracy_m: null, location_at: null, location_source: null, assigned_to_code: null, assigned_to_name: null, created_by_code: null, created_by_name: null, synced: false, sync_error: null },
  contact: { client_id: null, position: '', phone: '', email: '', notes: '', created_by_code: null, created_by_name: null, synced: false, sync_error: null },
  // status 'done' = an old meeting (written after it happened); the other new fields are for planned meetings and routes
  meeting: { client_id: null, prospect_id: null, contact_ids: [], purpose: '', discussion: '', outcome: '', next_followup_at: null, status: 'done', scheduled_at: null, ended_at: null, route_id: null, result: null, moved_from: null, time_manual: false, checkin_at: null, checkin_lat: null, checkin_lng: null, checkin_accuracy_m: null, checkin_distance_m: null, has_selfie: false, selfie_synced: false, synced: false, sync_error: null },
  route: { rep_id: null, date: '', title: '', area: '', start_time: '09:00', overnight: false, stops_order: [], synced: false, sync_error: null },
  call: { direction: 'outgoing', number: '', client_id: null, contact_id: null, client_name: '', contact_name: '', duration_seconds: 0, synced: false, sync_error: null },
  // lead_status / lead_remark / last_followup_at: the follow-up layer (v1.15); null status = an enquiry from before it, read as "New lead"
  enquiry: { client_id: null, client_name: '', contact_id: null, contact_name: '', status: 'qualification', source: null, lead_status: null, lead_remark: '', last_followup_at: null, items: [], next_followup_at: null, closed_at: null, timeline: [], synced: false, sync_error: null },
  report: { notes: '', tomorrow_plan: '', issues: '', figures: {}, submitted_at: null, synced: false, sync_error: null },
  // a rep's request to the manager: "please add / correct this in the product guide"
  note: { product_id: null, product_name: '', body: '', synced: false, sync_error: null },
  // a rep's own pitch for a product (private to the rep, kept at the office so a new phone gets it back)
  script: { product_id: null, product_name: '', title: '', body: '', synced: false, sync_error: null },
  // prospecting (v1.19): a company that does not work with us yet; the people at it travel inside the record
  // v1.21: category (A+ .. D, null = not rated; any rep may change it), industry ("what they are") and pitch (what to offer)
  prospect: { name: '', territory: '', address: '', source: null, notes: '', category: null, industry: '', pitch: '', people: [], created_by_code: null, created_by_name: null, synced: false, sync_error: null },
  // one call to a prospect: what happened, what was said, when to call again. The newest one is the prospect's status. Anyone may add one.
  prospectnote: { prospect_id: null, outcome: 'no_answer', remark: '', next_followup_at: null, created_by_code: null, created_by_name: null, synced: false, sync_error: null },
  // a rep's bug report to the office (sent once, never changed)
  bug: { area: 'other', body: '', app_version: '', synced: false, sync_error: null },
  // v1.20: the rep's own to-do list and notes (private; kept at the office only so a new phone gets them back)
  todo: { title: '', done: false, done_at: null, due_date: null, synced: false, sync_error: null },
  memo: { title: '', body: '', synced: false, sync_error: null },
  // a task from the manager: everything but status / rep_note / rep_updated_at is the office's (it arrives, it is never sent back)
  task: { title: '', description: '', send_to_email: '', due_at: null, priority: 'normal', status: 'new', rep_note: '', rep_updated_at: null, assigned_by_name: '', version: 0, files: [], synced: true, sync_error: null },
};

const MAX_PEOPLE_PER_MEETING = 20;
const TWO_YEARS = 2 * 365 * 86_400_000; // the office refuses a follow-up further ahead than this

// Every method that changes data. They run ONE AT A TIME, in the order they were called: a save made while the sync is
// bookkeeping the same record can then never be overwritten by an older copy (two writes finishing in the wrong order).
const MUTATORS = [
  'saveProfile', 'saveExpense', 'deleteExpense', 'saveClient', 'deleteClient', 'saveContact', 'deleteContact', 'saveMeeting', 'deleteMeeting', 'saveRoute', 'deleteRoute',
  'saveEnquiry', 'saveLeadFollowup', 'deleteEnquiry', 'saveReport', 'saveCalls', 'savePrefs', 'addPosition', 'setPositionsFromServer', 'clearPendingPositions',
  'saveNote', 'saveTodo', 'setTodoDone', 'deleteTodo', 'saveMemo', 'deleteMemo', 'saveTaskUpdate', 'saveTaskFileFromServer', 'saveProspect', 'saveProspectPeople', 'setProspectCategory', 'deleteProspect', 'saveProspectNote', 'saveBug', 'setGuideFromServer', 'saveScript', 'deleteScript', 'tickGuideQuestion', 'resetGuideTicks', 'setGuideLearned', 'setGuideClientType',
  'saveSyncState', 'clearTombstone', 'markSynced', 'markRefused', 'markBillSynced', 'markSelfieSynced', 'saveSelfieFromServer',
  'putFromServer', 'removeFromServer', 'pruneAbsent', 'saveBillFromServer', 'wipeEverything',
];

const MAX_SCRIPT = 3000;
// Every stamp is at least 1 ms after the one before, so an edit made right after a save (or while the sync is sending that save) never gets the
// SAME updated_at: the sync tells "the record I sent" from "the record as it is now" by that time (markSynced), and a tie would lose the edit.
// (Found on 12 Nov 2026: on a fast CI machine two saves landed in one millisecond.)
let lastStamp = 0;
const nowIso = () => {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp).toISOString();
};
const isProgressId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 60;

// What is kept of the rep's place in the guide: ids and booleans only. Anything else in the slot is dropped when it is read.
function cleanProgress(raw) {
  const out = { learned: {}, ticks: {}, client_type: CLIENT_TYPE_IDS.includes(raw?.client_type) ? raw.client_type : null };
  for (const [id, yes] of Object.entries(raw?.learned ?? {})) if (isProgressId(id) && yes === true) out.learned[id] = true;
  for (const [id, list] of Object.entries(raw?.ticks ?? {})) {
    const clean = Array.isArray(list) ? [...new Set(list.filter((n) => Number.isInteger(n) && n >= 0 && n <= 99))] : [];
    if (isProgressId(id) && clean.length) out.ticks[id] = clean.sort((a, b) => a - b);
  }
  return out;
}
const NOT_YOURS = 'Only the rep who added this can change it. You can read it, and add your own people to it.';

const check = (...errors) => {
  const error = rules.firstError(...errors);
  if (error) throw new ValidationError(error);
};

export class Store {
  #persist;
  #key;
  #open = true;
  #listeners = new Set();
  #userListeners = new Set();
  #tombs = new Map();
  #sync = null;
  #expenses = new Map();
  #clients = new Map();
  #contacts = new Map();
  #meetings = new Map();
  #routes = new Map();
  #enquiries = new Map();
  #reports = new Map();
  #calls = new Map();
  #notes = new Map();
  #scripts = new Map();
  #prospects = new Map();
  #prospectNotes = new Map();
  #bugs = new Map();
  #todos = new Map();
  #memos = new Map();
  #tasks = new Map();
  #progress = { learned: {}, ticks: {}, client_type: null };
  #guide = { version: null, products: [], brands: [] };
  #profile = null;
  #prefs = {};
  #positions = { names: [], pending: [] };
  #phoneIndex = null; // number -> { client, contact }, rebuilt when clients or people change

  #queue = Promise.resolve();

  constructor(persist, key) {
    this.#persist = persist;
    this.#key = key;

    for (const name of MUTATORS) {
      const original = this[name];
      this[name] = (...args) => this.#exclusive(() => original.apply(this, args));
    }
  }

  #exclusive(work) {
    const run = this.#queue.then(work);
    this.#queue = run.then(() => undefined, () => undefined); // one failed save must not block the next one
    return run;
  }

  // Reads and decrypts everything. A record that cannot be read is skipped: one bad record never hides the others.
  static async open(persist, key) {
    const store = new Store(persist, key);

    for (const kind of KINDS) {
      const rows = await persist.entries(PREFIX[kind]);
      const records = await Promise.all(rows.map(([slot, text]) => store.#read(slot, text)));
      for (const record of records) {
        if (record?.id) store.#map(kind).set(record.id, { ...DEFAULTS[kind], ...(kind === 'enquiry' ? enquiryRules.normalizeEnquiry(record) : record) });
      }
    }
    store.#profile = await store.#read(PROFILE_KEY);
    store.#sync = await store.#read(SYNC_KEY);
    store.#prefs = (await store.#read(PREFS_KEY)) ?? {};

    const progress = await store.#read(PROGRESS_KEY);
    if (progress) store.#progress = cleanProgress(progress);

    const guide = await store.#read(GUIDE_KEY);
    if (guide && Array.isArray(guide.products)) {
      // A guide stored by an app older than 1.18 has no `brands` key: it may hold the office's newest stamp while the brands were
      // dropped, so its stamp is forgotten and the next sync fetches the whole guide once (with the brands).
      const hasBrands = Array.isArray(guide.brands);
      store.#guide = {
        version: hasBrands && typeof guide.version === 'string' ? guide.version : null,
        products: guide.products.filter((p) => p?.id).map(withGuideDefaults),
        brands: hasBrands ? guide.brands.filter((b) => b?.id && b?.name).map(withBrandDefaults) : [],
      };
    }

    const positions = await store.#read(POSITIONS_KEY);
    if (positions && Array.isArray(positions.names)) store.#positions = { names: positions.names.filter((n) => typeof n === 'string'), pending: (positions.pending ?? []).filter((n) => typeof n === 'string') };

    for (const [slot, text] of await persist.entries(PREFIX.tomb)) {
      const tomb = await store.#read(slot, text);
      if (tomb?.kind && tomb?.id) store.#tombs.set(`${tomb.kind}:${tomb.id}`, tomb);
    }

    return store;
  }

  async close() {
    this.#open = false;
    this.#key = null;
    this.#expenses.clear();
    this.#clients.clear();
    this.#contacts.clear();
    this.#meetings.clear();
    this.#routes.clear();
    this.#enquiries.clear();
    this.#reports.clear();
    this.#calls.clear();
    this.#notes.clear();
    this.#scripts.clear();
    this.#prospects.clear();
    this.#prospectNotes.clear();
    this.#bugs.clear();
    this.#todos.clear();
    this.#memos.clear();
    this.#tasks.clear();
    this.#progress = { learned: {}, ticks: {}, client_type: null };
    this.#guide = { version: null, products: [], brands: [] };
    this.#profile = null;
    this.#prefs = {};
    this.#positions = { names: [], pending: [] };
    this.#phoneIndex = null;
    this.#sync = null;
    this.#tombs.clear();
    this.#listeners.clear();
    this.#userListeners.clear();
  }

  // Calls `listener` after every change (the screens redraw); returns the function that stops it.
  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // Calls `listener` only after a change made by the person (a save or a delete), not after the sync's own bookkeeping.
  // This is what starts an automatic sync.
  onUserChange(listener) {
    this.#userListeners.add(listener);
    return () => this.#userListeners.delete(listener);
  }

  // ---- profile ---------------------------------------------------------------

  get profile() {
    return this.#profile ? { ...this.#profile } : null;
  }

  async saveProfile({ name, employeeCode }) {
    check(rules.required(name, { min: 2, max: 100, label: 'Name' }), rules.employeeCode(employeeCode));

    this.#profile = { name: name.trim(), employee_code: employeeCode.trim().toUpperCase() };
    await this.#write(PROFILE_KEY, this.#profile);
    this.#changed();
  }

  // ---- expenses --------------------------------------------------------------

  // Newest day first.
  get expenses() {
    return [...this.#expenses.values()].sort((a, b) => b.expense_date.localeCompare(a.expense_date) || b.created_at.localeCompare(a.created_at));
  }

  // input: { id?, category, amount_paise, expense_date: 'YYYY-MM-DD', note }
  // bill: Uint8Array of a new photo, or null. removeBill: delete the stored photo. With neither, the photo stays.
  async saveExpense(input, { bill = null, removeBill = false } = {}) {
    check(
      rules.expenseDate(input.expense_date),
      rules.CATEGORIES.includes(input.category) ? null : 'Pick a category.',
      rules.workArea(input.work_area),
      rules.billType(input.bill_type),
      rules.amountPaise(input.amount_paise),
      rules.optional(input.note, { max: rules.MAX_NOTE, label: 'Note' }),
      bill && !rules.imageKind(bill) ? 'Please use a JPG, PNG or WebP picture.' : null,
      bill && bill.length > rules.MAX_BILL_BYTES ? 'The picture is bigger than 5 MB.' : null,
    );

    // "Without bill" means there is no photo: one that was attached is dropped
    if (input.bill_type === 'without_bill') {
      bill = null;
      removeBill = true;
    }

    const id = input.id ?? crypto.randomUUID();
    const old = this.#expenses.get(id);

    // Once the office has decided, the expense is final on the phone too (the server refuses changes anyway).
    if (old && old.status !== 'pending') throw new ValidationError('The office already reviewed this expense, so it cannot be changed.');

    // "With bill" needs the photo: a new one, or the one already stored (and not being removed)
    const hadBill = (await this.#persist.get(PREFIX.bill + id)) !== null;
    if (input.bill_type === 'with_bill' && !bill && (removeBill || !hadBill)) throw new ValidationError('Take a photo of the bill. It is required when you choose "With bill".');

    if (bill) await this.#writeBytes(PREFIX.bill + id, bill);
    if (removeBill) await this.#persist.del(PREFIX.bill + id);
    const hasBill = (await this.#persist.get(PREFIX.bill + id)) !== null;

    // status is never taken from the caller: only the office changes it (later, through sync)
    const record = {
      id,
      category: input.category,
      amount_paise: input.amount_paise,
      expense_date: input.expense_date,
      note: String(input.note ?? '').trim(),
      bill_type: input.bill_type,
      work_area: input.work_area,
      has_bill: hasBill,
      // a new photo has to be uploaded; with no photo there is nothing to upload
      bill_synced: bill ? false : removeBill ? true : (old?.bill_synced ?? false),
      status: old?.status ?? 'pending',
      reviewed_at: old?.reviewed_at ?? null,
      reject_reason: old?.reject_reason ?? null,
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? nowIso(),
      updated_at: nowIso(),
    };

    await this.#write(PREFIX.expense + id, record);
    this.#expenses.set(id, record);
    this.#changed();
    return record;
  }

  async billFor(expenseId) {
    return this.#readBytes(PREFIX.bill + expenseId);
  }

  // Is the photo on the phone? (a cheap check: nothing is decrypted)
  async hasBillData(expenseId) {
    this.#assertOpen();
    return (await this.#persist.get(PREFIX.bill + expenseId)) !== null;
  }

  async deleteExpense(id) {
    const old = this.#expenses.get(id);
    if (old && old.status !== 'pending') throw new ValidationError('The office already reviewed this expense, so it cannot be deleted.');

    await this.#persist.del(PREFIX.expense + id);
    await this.#persist.del(PREFIX.bill + id);
    this.#expenses.delete(id);
    await this.#remember('expense', id);
    this.#changed();
  }

  // ---- clients ---------------------------------------------------------------

  get clients() {
    return [...this.#clients.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  clientById(id) {
    return (id && this.#clients.get(id)) || null;
  }

  // input: { id?, name, company, phone, city, notes }
  async saveClient(input) {
    check(
      rules.businessName(input.name, { label: 'Name' }),
      rules.businessName(input.company, { label: 'Company', requiredField: false }),
      rules.phone(input.phone),
      rules.place(input.city === undefined ? this.#clients.get(input.id)?.city : input.city, { label: 'Place', requiredField: true }),
      rules.optional(input.notes, { max: rules.MAX_NOTE, label: 'Notes' }),
    );

    const id = input.id ?? crypto.randomUUID();
    const old = this.#clients.get(id);
    const me = this.#profile;
    if (old && !this.canEdit(old)) throw new ValidationError(NOT_YOURS);

    // The exact spot (from Google Maps) is required. The rep who adds the client gives it; once the manager has set or corrected it on the
    // website (`location_source` 'office') it is the office's and a rep's edit cannot move it. A save that says nothing about it keeps the old one.
    const locked = old?.location_source === 'office';
    const given = !locked && (input.lat !== undefined || input.lng !== undefined);
    const spot = given
      ? { lat: input.lat, lng: input.lng, accuracy_m: input.location_accuracy_m ?? null }
      : { lat: old?.lat, lng: old?.lng, accuracy_m: old?.location_accuracy_m ?? null };
    check(geo.spotProblem(spot, { label: 'The exact location of the client' }));

    // one number, one place in the pool (the same rule as for a person)
    const phone = normalizePhone(input.phone);
    const taken = phone ? this.numberOwner(phone, { exceptClient: id }) : null;
    if (taken) throw new ValidationError(`This number is already saved under ${taken}.`);
    const record = {
      id,
      name: input.name.trim(),
      company: String(input.company ?? '').trim(),
      phone: normalizePhone(input.phone) ?? '',
      city: String(input.city === undefined ? (old?.city ?? '') : input.city).trim(),
      notes: String(input.notes ?? '').trim(),
      lat: geo.round6(spot.lat),
      lng: geo.round6(spot.lng),
      location_accuracy_m: spot.accuracy_m === null ? null : Math.round(spot.accuracy_m),
      location_at: given ? (input.location_at ?? nowIso()) : (old?.location_at ?? null),
      location_source: locked ? 'office' : given ? 'rep' : (old?.location_source ?? 'rep'),
      // who added it and who works it are the office's: kept as they were, and for a new client "me" (the office does the same)
      assigned_to_code: old ? old.assigned_to_code : (me?.employee_code ?? null),
      assigned_to_name: old ? old.assigned_to_name : (me?.name ?? null),
      created_by_code: old ? old.created_by_code : (me?.employee_code ?? null),
      created_by_name: old ? old.created_by_name : (me?.name ?? null),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? nowIso(),
      updated_at: nowIso(),
    };

    await this.#write(PREFIX.client + id, record);
    this.#clients.set(id, record);
    this.#phoneIndex = null;
    this.#changed();
    return record;
  }

  // Meetings and calls keep the client's name (a copy), so deleting a client loses nothing. The people at it go with it.
  async deleteClient(id) {
    for (const person of this.contactsOf(id)) await this.#removeContact(person.id);

    await this.#persist.del(PREFIX.client + id);
    this.#clients.delete(id);
    this.#phoneIndex = null;
    await this.#remember('client', id);
    this.#changed();
  }

  // May this phone's rep change or delete the client or person? Only the one who added it (the office checks again); records from
  // before the office link (created_by_code null) are the rep's own, records the office added have ''. Everybody else reads only.
  canEdit(record) {
    const code = record?.created_by_code;
    return code === null || code === undefined || code === this.#profile?.employee_code; // '' = added by the office: not the rep's
  }

  canDelete(record) {
    return this.canEdit(record);
  }

  // Who added it, for the screen: "You", the rep's name, or "the office".
  addedBy(record) {
    if (this.canEdit(record)) return 'You';
    return record?.created_by_name || record?.created_by_code || 'the office';
  }

  // ---- people at a client (the shared pool, like the clients) ---------------------------

  get contacts() {
    return [...this.#contacts.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  contactsOf(clientId) {
    return this.contacts.filter((c) => c.client_id === clientId);
  }

  contactById(id) {
    return (id && this.#contacts.get(id)) || null;
  }

  // People who do not work at a company (a customer who buys on their own).
  get loosePeople() {
    return this.contacts.filter((c) => !c.client_id);
  }

  // input: { id?, client_id (null = no company), name, position, phone, email, notes }
  async saveContact(input) {
    check(
      !input.client_id || this.#clients.has(input.client_id) ? null : 'Pick the company this person works at.',
      rules.personName(input.name, { max: 150 }),
      String(input.position ?? '').trim() ? rules.position(input.position) : null,
      rules.phone(input.phone),
      rules.email(input.email),
      rules.optional(input.notes, { max: rules.MAX_NOTE, label: 'Notes' }),
    );

    const id = input.id ?? crypto.randomUUID();
    const old = this.#contacts.get(id);
    if (old && !this.canEdit(old)) throw new ValidationError(NOT_YOURS);
    const phone = normalizePhone(input.phone) ?? '';

    // one number, one person: a number that is already saved in the pool (under somebody else) is refused
    const taken = phone ? this.numberOwner(phone, { exceptContact: id }) : null;
    if (taken) throw new ValidationError(`This number is already saved under ${taken}.`);

    const position = cleanPosition(input.position);
    const record = {
      id,
      client_id: input.client_id || null,
      name: input.name.trim(),
      position,
      phone,
      email: String(input.email ?? '').trim(),
      notes: String(input.notes ?? '').trim(),
      created_by_code: old ? old.created_by_code : (this.#profile?.employee_code ?? null),
      created_by_name: old ? old.created_by_name : (this.#profile?.name ?? null),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? nowIso(),
      updated_at: nowIso(),
    };

    await this.#write(PREFIX.contact + id, record);
    this.#contacts.set(id, record);
    this.#phoneIndex = null;
    if (position) await this.#learnPosition(position);
    this.#changed();
    return record;
  }

  async deleteContact(id) {
    await this.#removeContact(id);
    this.#changed();
  }

  async #removeContact(id) {
    await this.#persist.del(PREFIX.contact + id);
    this.#contacts.delete(id);
    this.#phoneIndex = null;
    await this.#remember('contact', id);
  }

  // Who has this number already? "Rohit Sharma (JK Cement)" / "JK Cement", or null. Used before a number is saved.
  numberOwner(normalized, { exceptContact = null, exceptClient = null } = {}) {
    for (const person of this.#contacts.values()) {
      if (person.id !== exceptContact && person.phone === normalized) {
        const company = this.#clients.get(person.client_id)?.name;
        return company ? `${person.name} (${company})` : person.name;
      }
    }
    for (const client of this.#clients.values()) {
      if (client.id !== exceptClient && client.phone === normalized) return client.name;
    }
    return null;
  }

  // Who is behind this number? -> { client, contact } or null. A call is matched with this (client = the pool's company, contact = the person;
  // a person without a company has client null).
  matchNumber(normalized) {
    if (!this.#phoneIndex) {
      const index = new Map();
      for (const client of this.#clients.values()) if (client.phone) index.set(client.phone, { client, contact: null });
      for (const person of this.#contacts.values()) {
        const client = person.client_id ? this.#clients.get(person.client_id) : null;
        if (person.phone && (client || !person.client_id)) index.set(person.phone, { client, contact: person }); // a person's own number beats the company's switchboard
      }
      this.#phoneIndex = index;
    }
    return this.#phoneIndex.get(normalized) ?? null;
  }

  // ---- positions (a shared dropdown list) ----------------------------------------------

  // The names for the dropdown: what the office sent, what this phone added and has not sent yet, and the built-in ones.
  get positions() {
    const seen = new Map();
    for (const name of [...PRESET_POSITIONS, ...this.#positions.names, ...this.#positions.pending]) {
      const key = positionKey(name);
      if (key && !seen.has(key)) seen.set(key, cleanPosition(name));
    }
    return [...seen.values()];
  }

  get pendingPositions() {
    return [...this.#positions.pending];
  }

  async addPosition(name) {
    check(rules.position(name));
    const clean = cleanPosition(name);
    await this.#learnPosition(clean);
    this.#changed();
    return clean;
  }

  // a new position goes to the office with the next sync
  async #learnPosition(name) {
    const key = positionKey(name);
    if ([...PRESET_POSITIONS, ...this.#positions.names, ...this.#positions.pending].some((n) => positionKey(n) === key)) return;

    this.#positions = { ...this.#positions, pending: [...this.#positions.pending, name] };
    await this.#write(POSITIONS_KEY, this.#positions);
  }

  async setPositionsFromServer(names) {
    const clean = [...new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && !rules.position(n)).map(cleanPosition))];
    const known = new Set(clean.map(positionKey));

    this.#positions = { names: clean, pending: this.#positions.pending.filter((n) => !known.has(positionKey(n))) };
    await this.#write(POSITIONS_KEY, this.#positions);
    this.#changed(false);
  }

  async clearPendingPositions(sent) {
    const gone = new Set(sent.map(positionKey));
    this.#positions = { names: [...this.#positions.names, ...this.#positions.pending.filter((n) => gone.has(positionKey(n)))], pending: this.#positions.pending.filter((n) => !gone.has(positionKey(n))) };
    await this.#write(POSITIONS_KEY, this.#positions);
  }

  // ---- enquiries: what a client asked for, where it stands, when to follow up ----------------------

  get enquiries() {
    return [...this.#enquiries.values()];
  }

  enquiryById(id) {
    return (id && this.#enquiries.get(id)) || null;
  }

  // The open enquiries that need the rep's action now (overdue, due today, or untouched), the most urgent first.
  actionableEnquiries(now = new Date()) {
    return this.enquiries.filter((e) => enquiryRules.needsAction(e, now)).sort((a, b) => enquiryRules.byUrgency(a, b, now));
  }

  /**
   * input: { id?, client_id, client_name, contact_id, contact_name, status, items: [{ product, brands, quantity, budget_paise }],
   *          next_followup_at (ISO|null), source ('call' | 'walkin' | 'whatsapp' | 'reference' | null; left out = keep what is stored), note }
   * A note, or a change of status, is added to the enquiry's timeline with the time. Closing (won / lost) clears the follow-up.
   */
  async saveEnquiry(input) {
    const items = (Array.isArray(input.items) ? input.items : []).map((i) => ({
      product: String(i?.product ?? '').trim(),
      brands: String(i?.brands ?? '').trim(),
      quantity: i?.quantity === undefined || i?.quantity === '' || i?.quantity === null ? 1 : Number(i.quantity),
      budget_paise: i?.budget_paise === undefined || i?.budget_paise === null || i?.budget_paise === '' ? null : Number(i.budget_paise),
    }));
    const note = String(input.note ?? '').trim();
    // a follow-up date that is not given: an edit keeps what is stored, a new enquiry gets the first reminder (tomorrow 10 am) so it is never born unremembered
    const before = input.id ? this.#enquiries.get(input.id) : undefined;
    const followupIso = input.next_followup_at !== undefined ? input.next_followup_at : before ? before.next_followup_at : leadRules.suggestedReminder('new')?.toISOString() ?? null;
    const followup = followupIso ? Date.parse(followupIso) : null;

    check(
      rules.required(input.client_name, { min: 2, max: 150, label: 'Client name' }),
      rules.optional(input.contact_name, { max: 150, label: 'Person' }),
      enquiryRules.isStatus(input.status) ? null : 'Pick a status.',
      input.source === undefined || input.source === null || enquiryRules.isSource(input.source) ? null : 'Pick how the enquiry came through, or leave it empty.',
      items.length < 1 ? 'Add at least one product.' : items.length > enquiryRules.MAX_ITEMS ? `At most ${enquiryRules.MAX_ITEMS} products in one enquiry.` : null,
      ...items.flatMap((i, n) => [
        rules.required(i.product, { min: 2, max: 150, label: `Product ${n + 1}` }),
        rules.optional(i.brands, { max: 150, label: `Brands of product ${n + 1}` }),
        Number.isInteger(i.quantity) && i.quantity >= 1 && i.quantity <= 100_000 ? null : `Quantity of product ${n + 1} must be a whole number from 1 to 100000.`,
        i.budget_paise === null || (Number.isInteger(i.budget_paise) && i.budget_paise >= 0 && i.budget_paise <= enquiryRules.MAX_BUDGET_PAISE) ? null : `The budget of product ${n + 1} is not valid.`,
      ]),
      rules.optional(note, { max: rules.MAX_TEXT * 2.5, label: 'Note' }),
      followup !== null && Number.isNaN(followup) ? 'Pick a valid follow-up time.' : null,
      followup !== null && followup > Date.now() + TWO_YEARS ? 'A follow-up can be at most 2 years ahead.' : null,
    );

    const id = input.id ?? crypto.randomUUID();
    const old = this.#enquiries.get(id);
    const now = nowIso();
    const closed = enquiryRules.CLOSED.includes(input.status);

    const timeline = [...(old?.timeline ?? [])];
    if (!old) timeline.push({ at: now, text: note || 'Enquiry opened', status: input.status });
    else if (input.status !== old.status) timeline.push({ at: now, text: note, status: input.status });
    else if (note) timeline.push({ at: now, text: note, status: null });

    const record = {
      id,
      client_id: input.client_id ?? null,
      client_name: input.client_name.trim(),
      contact_id: input.contact_id ?? null,
      contact_name: String(input.contact_name ?? '').trim(),
      status: input.status,
      source: input.source === undefined ? (old?.source ?? null) : input.source,
      ...this.#leadFields(old, input.status),
      items,
      opened_at: old?.opened_at ?? now,
      next_followup_at: closed || followup === null ? null : new Date(followup).toISOString(),
      closed_at: closed ? (old?.status === input.status && old.closed_at ? old.closed_at : now) : null,
      timeline: timeline.slice(-enquiryRules.MAX_TIMELINE),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? now,
      updated_at: now,
    };

    await this.#write(PREFIX.enquiry + id, record);
    this.#enquiries.set(id, record);
    this.#changed();
    return record;
  }

  // The follow-up layer of an enquiry saved through the enquiry form: a new one is a "New lead"; finishing it (Closed Won / Lost) is
  // "Deal done" / "Deal lost"; opening a finished one again is a "New lead"; the rest is kept as it is.
  #leadFields(old, stage) {
    let status = old ? (old.lead_status ?? null) : 'new';
    const finishing = stage === 'won' ? 'deal_done' : stage === 'lost' ? 'deal_lost' : null;
    if (finishing) status = finishing;
    else if (status === 'deal_done' || status === 'deal_lost') status = 'new';
    return { lead_status: status, lead_remark: old?.lead_remark ?? '', last_followup_at: old?.last_followup_at ?? null };
  }

  /**
   * One follow-up of a lead (an enquiry): input { id, lead_status, remark, next_followup_at (ISO), no_reminder }.
   * Deal done / Deal lost finish the enquiry (stage Closed Won / Closed Lost, no reminder). Any other status needs the next reminder
   * (or no_reminder: true, said on purpose) so a lead is never forgotten. The remark is what the client said; the timeline keeps each one.
   * (A queued method: it must not call another queued method, so it writes the record itself.)
   */
  async saveLeadFollowup(input) {
    const old = this.#enquiries.get(input.id);
    if (!old) throw new ValidationError('This enquiry is not on the phone any more.');

    const status = input.lead_status;
    const remark = String(input.remark ?? '').trim();
    const closes = leadRules.closesTo(status);
    const followup = closes || !input.next_followup_at ? null : Date.parse(input.next_followup_at);
    const finished = enquiryRules.CLOSED.includes(old.status);

    check(
      leadRules.isLeadStatus(status) ? null : 'Pick the follow-up status.',
      rules.optional(remark, { max: leadRules.MAX_REMARK, label: 'Remark' }),
      finished && !closes ? 'This enquiry is finished. Open it again before a new follow-up.' : null,
      !closes && followup === null && !input.no_reminder ? 'Set the next reminder, so this lead is not forgotten.' : null,
      followup !== null && Number.isNaN(followup) ? 'Pick a valid reminder time.' : null,
      followup !== null && followup < Date.now() - 60_000 ? 'Pick a reminder from now on.' : null,
      followup !== null && followup > Date.now() + TWO_YEARS ? 'A reminder can be at most 2 years ahead.' : null,
    );

    const now = nowIso();
    const stage = closes ?? old.status;
    const record = {
      ...old,
      status: stage,
      lead_status: status,
      lead_remark: remark,
      last_followup_at: now,
      next_followup_at: closes || followup === null ? null : new Date(followup).toISOString(),
      closed_at: closes ? (finished && old.closed_at ? old.closed_at : now) : null,
      timeline: [...old.timeline, { at: now, text: leadRules.leadLine(status, remark), status: stage }].slice(-enquiryRules.MAX_TIMELINE),
      synced: false,
      sync_error: null,
      updated_at: now,
    };

    await this.#write(PREFIX.enquiry + record.id, record);
    this.#enquiries.set(record.id, record);
    this.#changed();
    return record;
  }

  async deleteEnquiry(id) {
    await this.#persist.del(PREFIX.enquiry + id);
    this.#enquiries.delete(id);
    await this.#remember('enquiry', id);
    this.#changed();
  }

  // ---- daily reports: one per day, written by the rep ----------------------------------------------

  // Newest day first.
  get reports() {
    return [...this.#reports.values()].sort((a, b) => b.report_date.localeCompare(a.report_date));
  }

  reportFor(day) {
    return [...this.#reports.values()].find((r) => r.report_date === day) ?? null;
  }

  /**
   * input: { id (the same id every time for one day: see core/ids.js), report_date 'YYYY-MM-DD', notes, tomorrow_plan, issues,
   *          figures {calls, calls_missed, talk_seconds, meetings, enquiries_new, enquiries_worked, expenses_paise}, submit }
   */
  async saveReport(input) {
    const day = String(input.report_date ?? '');
    const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00`) : NaN;
    const figures = {};
    for (const key of ['calls', 'calls_missed', 'talk_seconds', 'meetings', 'enquiries_new', 'enquiries_worked', 'expenses_paise']) {
      const n = Number(input.figures?.[key] ?? 0);
      figures[key] = Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 1_000_000_000_000) : 0;
    }

    check(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id ?? '') ? null : 'The report has no valid id.',
      Number.isNaN(at) ? 'Pick the day of the report.' : null,
      at > Date.now() + 86_400_000 ? 'A report cannot be for a day that has not come.' : null,
      at < Date.now() - 31 * 86_400_000 ? 'A report can only be for the last 31 days.' : null,
      rules.optional(input.notes, { max: rules.MAX_LONG_TEXT, label: 'What happened' }),
      rules.optional(input.tomorrow_plan, { max: rules.MAX_NOTE, label: 'Plan for tomorrow' }),
      rules.optional(input.issues, { max: rules.MAX_NOTE, label: 'Needs help with' }),
    );

    const id = this.reportFor(day)?.id ?? input.id; // one report per day, whatever id was asked for
    const old = this.#reports.get(id);
    const now = nowIso();

    const record = {
      id,
      report_date: day,
      notes: String(input.notes ?? '').trim(),
      tomorrow_plan: String(input.tomorrow_plan ?? '').trim(),
      issues: String(input.issues ?? '').trim(),
      figures,
      submitted_at: input.submit ? (old?.submitted_at ?? now) : (old?.submitted_at ?? null),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? now,
      updated_at: now,
    };

    await this.#write(PREFIX.report + id, record);
    this.#reports.set(id, record);
    this.#changed();
    return record;
  }

  // ---- calls (matched to a number of the pool; the phone's other calls are never stored) -----------

  // Newest first.
  get calls() {
    return [...this.#calls.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
  }

  callsOf(clientId) {
    return this.calls.filter((c) => c.client_id === clientId);
  }

  hasCall(id) {
    return this.#calls.has(id);
  }

  // Saves calls the matcher found (src/calls/matcher.js). A call that is already known is skipped: importing twice is harmless.
  // Returns how many were new.
  async saveCalls(list) {
    let added = 0;

    for (const input of list) {
      check(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id ?? '') ? null : 'The call has no valid id.',
        ['incoming', 'outgoing', 'missed'].includes(input.direction) ? null : 'The call has no direction.',
        /^\+[0-9]{8,15}$/.test(input.number ?? '') ? null : 'The call has no valid number.',
        Number.isNaN(Date.parse(input.started_at)) ? 'The call has no time.' : null,
        Number.isInteger(input.duration_seconds) && input.duration_seconds >= 0 && input.duration_seconds <= 86_400 ? null : 'The call length is not valid.',
      );
      if (this.#calls.has(input.id)) continue;

      const record = {
        id: input.id,
        direction: input.direction,
        number: input.number,
        client_id: input.client_id ?? null,
        contact_id: input.contact_id ?? null,
        client_name: String(input.client_name ?? '').slice(0, 150),
        contact_name: String(input.contact_name ?? '').slice(0, 150),
        started_at: new Date(input.started_at).toISOString(),
        duration_seconds: input.duration_seconds,
        synced: false,
        sync_error: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      };

      await this.#write(PREFIX.call + record.id, record);
      this.#calls.set(record.id, record);
      added++;
    }

    if (added) this.#changed();
    return added;
  }

  // ---- settings of this phone (not shared) -----------------------------------------------

  get prefs() {
    return { ...this.#prefs };
  }

  async savePrefs(patch) {
    this.#prefs = { ...this.#prefs, ...patch };
    await this.#write(PREFS_KEY, this.#prefs);
    this.#changed(false);
  }

  // Switching to another rep: everything this phone holds is erased (the PIN stays). Only meant to be used once the office has the
  // records (or the person said they may go); the app checks that first.
  async wipeEverything() {
    for (const prefix of Object.values(PREFIX)) {
      for (const slot of await this.#persist.keys(prefix)) await this.#persist.del(slot);
    }
    for (const slot of [PROFILE_KEY, SYNC_KEY, PREFS_KEY, POSITIONS_KEY, GUIDE_KEY, PROGRESS_KEY]) await this.#persist.del(slot);

    this.#guide = { version: null, products: [], brands: [] };
    this.#progress = { learned: {}, ticks: {}, client_type: null };
    for (const kind of KINDS) this.#map(kind).clear();
    this.#tombs.clear();
    this.#profile = null;
    this.#sync = null;
    this.#prefs = {};
    this.#positions = { names: [], pending: [] };
    this.#phoneIndex = null;
    this.#changed(false);
  }

  // ---- product guide: the manager writes it, every rep reads it (offline) ---------------------------------

  get guideProducts() {
    return this.#guide.products;
  }

  get guideVersion() {
    return this.#guide.version;
  }

  productById(id) {
    return (id && this.#guide.products.find((p) => p.id === id)) || null;
  }

  // The brand guide (v1.18): what each brand we sell is best at, how to pitch and defend it. Read only, like the products.
  get guideBrands() {
    return this.#guide.brands;
  }

  // The list the office sent (already cleaned by src/sync/merge.js). It replaces the old one as a whole: a product the manager removed is gone.
  async setGuideFromServer({ version, products, brands }) {
    this.#guide = {
      version: typeof version === 'string' ? version : null,
      products: Array.isArray(products) ? products.map(withGuideDefaults) : [],
      brands: Array.isArray(brands) ? brands.map(withBrandDefaults) : [],
    };
    await this.#write(GUIDE_KEY, this.#guide);
    this.#changed(false);
  }

  // A rep asks the manager to add or correct something in the guide. Newest first.
  get notes() {
    return [...this.#notes.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  // input: { product_id (a product of the guide, or null), product_name, body }
  async saveNote(input) {
    const product = input.product_id ? this.productById(input.product_id) : null;
    const name = product ? product.name : String(input.product_name ?? '').trim();

    check(
      input.product_id && !product ? 'This product is not in the guide any more.' : null,
      product ? null : rules.businessName(name, { label: 'Product' }),
      rules.required(input.body, { min: 3, max: 500, label: 'Your request' }),
    );

    const id = crypto.randomUUID();
    const now = nowIso();
    const record = { id, product_id: product?.id ?? null, product_name: name.slice(0, 200), body: String(input.body).trim(), synced: false, sync_error: null, created_at: now, updated_at: now };

    await this.#write(PREFIX.note + id, record);
    this.#notes.set(id, record);

    // a short history: the oldest requests that were already sent are forgotten
    const sent = this.notes.filter((n) => n.synced);
    for (const old of sent.slice(MAX_NOTES_KEPT)) {
      await this.#persist.del(PREFIX.note + old.id);
      this.#notes.delete(old.id);
    }

    this.#changed();
    return record;
  }

  // ---- prospecting: companies that do not work with us yet (one pool for the whole team) -----------------------------

  get prospects() {
    return [...this.#prospects.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  prospectById(id) {
    return (id && this.#prospects.get(id)) || null;
  }

  // Every call note of a prospect, newest first.
  notesOf(prospectId) {
    return [...this.#prospectNotes.values()].filter((n) => n.prospect_id === prospectId).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  // The status of EVERY prospect in one pass (a list of thousands must not look through all the notes once per row): Map id -> status.
  prospectStatuses() {
    const byProspect = new Map();
    for (const note of this.#prospectNotes.values()) {
      const list = byProspect.get(note.prospect_id);
      if (list) list.push(note);
      else byProspect.set(note.prospect_id, [note]);
    }
    return new Map([...this.#prospects.keys()].map((id) => [id, prospectRules.statusOf(byProspect.get(id) ?? [])]));
  }

  // Where this prospect stands (the newest call note decides): { outcome, label, note }
  prospectStatus(prospectId) {
    return prospectRules.statusOf(this.notesOf(prospectId));
  }

  // Who has this number already, among the prospects and the clients? -> "Rohit (JK Cement)" / "a client: JK Cement", or null.
  // A prospect whose number is already a client's is refused: prospects are only for companies that do not work with us yet.
  prospectNumberOwner(normalized, { exceptProspect = null } = {}) {
    for (const prospect of this.#prospects.values()) {
      if (prospect.id === exceptProspect) continue;
      const person = prospect.people.find((p) => p.phone === normalized);
      if (person) return person.name + ' (' + prospect.name + ')';
    }
    const client = this.numberOwner(normalized);
    return client ? 'a client: ' + client : null;
  }

  // input: { id?, name, territory, address, source, notes, category?, industry?, pitch?, people: [{ name, position, phone, email, linkedin }] }
  // category / industry / pitch left out = keep what is stored.
  async saveProspect(input) {
    const known = prospectRules.territories([...this.#prospects.values()]).map((t) => t.name);
    const territory = prospectRules.canonicalTerritory(input.territory, known);
    const people = Array.isArray(input.people) ? input.people : [];

    check(
      rules.businessName(input.name, { label: 'Company' }),
      prospectRules.territoryProblem(territory),
      rules.optional(input.address, { max: prospectRules.MAX_ADDRESS, label: 'Address' }),
      input.source && !prospectRules.isSource(input.source) ? 'Pick where you found this company.' : null,
      rules.optional(input.notes, { max: rules.MAX_NOTE, label: 'Notes' }),
      input.category && !prospectRules.isCategory(input.category) ? 'Pick a category: A+, A, B, C or D.' : null,
      rules.optional(input.industry, { max: prospectRules.MAX_INDUSTRY, label: 'What they are' }),
      rules.optional(input.pitch, { max: prospectRules.MAX_PITCH, label: 'What to offer' }),
      prospectRules.peopleProblem(people),
    );

    const id = input.id ?? crypto.randomUUID();
    const old = this.#prospects.get(id);
    const keep = (key, fallback) => (input[key] !== undefined ? input[key] : (old?.[key] ?? fallback));
    if (old && !this.canEdit(old)) throw new ValidationError('Only the rep who added this prospect can change its details. You can add your own calls to it.');

    // one company once per territory, so two reps never work the same company
    const nameKey = prospectRules.territoryKey(input.name);
    const twin = [...this.#prospects.values()].find((p) => p.id !== id && prospectRules.territoryKey(p.name) === nameKey && prospectRules.territoryKey(p.territory) === prospectRules.territoryKey(territory));
    if (twin) throw new ValidationError(twin.name + ' is already saved in ' + twin.territory + '. Open it and add your call there.');

    const clean = people.map(prospectRules.cleanPerson).map((p) => this.#withAdder(p));
    for (const person of clean) {
      const taken = person.phone ? this.prospectNumberOwner(person.phone, { exceptProspect: id }) : null;
      if (taken) throw new ValidationError('The number of ' + person.name + ' is already saved under ' + taken + '.');
    }

    const record = {
      id,
      name: String(input.name).replace(/\s+/g, ' ').trim(),
      territory,
      address: String(input.address ?? '').trim(),
      source: input.source || null,
      notes: String(input.notes ?? '').trim(),
      category: keep('category', null) || null,
      industry: String(keep('industry', '') ?? '').replace(/\s+/g, ' ').trim(),
      pitch: String(keep('pitch', '') ?? '').trim(),
      people: clean,
      created_by_code: old ? old.created_by_code : (this.#profile?.employee_code ?? null),
      created_by_name: old ? old.created_by_name : (this.#profile?.name ?? null),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? nowIso(),
      updated_at: nowIso(),
    };

    await this.#write(PREFIX.prospect + id, record);
    this.#prospects.set(id, record);
    this.#changed();
    return record;
  }

  // A person nobody has claimed yet (a new one) is the rep's own.
  #withAdder(person) {
    return person.added_by_code === null ? { ...person, added_by_code: this.#profile?.employee_code ?? '', added_by_name: this.#profile?.name ?? '' } : person;
  }

  // May this rep change or remove this person of a prospect? The rep who added the prospect, anybody for the people they added themselves.
  // A person that came with the prospect or from the office ('') belongs to the prospect's adder and the manager.
  canChangePerson(prospect, person) {
    const code = String(person?.added_by_code ?? '').toUpperCase();
    const me = String(this.#profile?.employee_code ?? '').toUpperCase();
    return this.canEdit(prospect) || (code !== '' && code === me);
  }

  // The people of a prospect (owner's rule, v1.22): ANY rep adds people, also to somebody else's or the office's prospect; a rep changes or
  // removes only the people they added, and the one who added the prospect any of them. `people` is the whole list as the screen has it:
  // for a rep who may not change everything, only their own people are taken from it and the rest stays as it was. The office does the same.
  async saveProspectPeople(id, people) {
    const old = this.#prospects.get(id);
    if (!old) throw new ValidationError('This prospect is not in the pool any more.');

    const clean = people.map(prospectRules.cleanPerson).map((p) => this.#withAdder(p));
    const next = this.canEdit(old) ? clean : [...old.people.filter((p) => !this.canChangePerson(old, p)), ...clean.filter((p) => this.canChangePerson(old, p))];
    check(prospectRules.peopleProblem(next));
    for (const person of next) {
      const taken = person.phone ? this.prospectNumberOwner(person.phone, { exceptProspect: id }) : null;
      if (taken) throw new ValidationError('The number of ' + person.name + ' is already saved under ' + taken + '.');
    }

    const record = { ...old, people: next, synced: false, sync_error: null, updated_at: nowIso() };
    await this.#write(PREFIX.prospect + id, record);
    this.#prospects.set(id, record);
    this.#changed();
    return record;
  }

  // The category is the one detail ANY rep may change, also on somebody else's prospect (owner's choice, v1.21). Only the category
  // changes here; the office takes only the category from a rep who did not add the prospect and keeps the rest as it is.
  async setProspectCategory(id, category) {
    const old = this.#prospects.get(id);
    if (!old) throw new ValidationError('This prospect is not in the pool any more.');
    const value = category || null;
    check(value && !prospectRules.isCategory(value) ? 'Pick a category: A+, A, B, C or D.' : null);
    if ((old.category ?? null) === value) return old;

    const record = { ...old, category: value, synced: false, sync_error: null, updated_at: nowIso() };
    await this.#write(PREFIX.prospect + id, record);
    this.#prospects.set(id, record);
    this.#changed();
    return record;
  }

  // Only the rep who added it (the office checks again). Its call notes go with it.
  async deleteProspect(id) {
    const old = this.#prospects.get(id);
    if (!old) return;
    if (!this.canDelete(old)) throw new ValidationError('Only the rep who added this prospect, or your manager, can delete it.');

    await this.#persist.del(PREFIX.prospect + id);
    await this.#dropNotesOf(id);
    this.#prospects.delete(id);
    await this.#remember('prospect', id);
    this.#changed();
  }

  async #dropNotesOf(prospectId) {
    for (const note of this.notesOf(prospectId)) {
      await this.#persist.del(PREFIX.prospectnote + note.id);
      this.#prospectNotes.delete(note.id);
    }
  }

  // One call to a prospect. ANY rep may add one (the details stay with the rep who added the prospect). It is a log: never edited.
  // input: { prospect_id, outcome, remark, next_followup_at (ISO or null) }
  async saveProspectNote(input) {
    const prospect = this.#prospects.get(input.prospect_id);
    if (!prospect) throw new ValidationError('This prospect is not on the phone any more.');
    check(prospectRules.noteProblem(input));

    const id = crypto.randomUUID();
    const now = nowIso();
    const record = {
      id,
      prospect_id: prospect.id,
      outcome: input.outcome,
      remark: String(input.remark ?? '').trim(),
      next_followup_at: input.next_followup_at ? new Date(input.next_followup_at).toISOString() : null,
      created_by_code: this.#profile?.employee_code ?? null,
      created_by_name: this.#profile?.name ?? null,
      synced: false,
      sync_error: null,
      created_at: now,
      updated_at: now,
    };

    await this.#write(PREFIX.prospectnote + id, record);
    this.#prospectNotes.set(id, record);
    this.#changed();
    return record;
  }

  // ---- bug reports: a rep tells the office something went wrong -------------------------------------------------

  // Newest first.
  get bugs() {
    return [...this.#bugs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  // input: { area, body, app_version }
  async saveBug(input) {
    check(bugRules.bugProblem(input), rules.optional(input.app_version, { max: 30, label: 'Version' }));
    if (this.dirty('bug').length >= MAX_BUGS_WAITING) throw new ValidationError('Many reports are still waiting to be sent. Connect to the office first, then report again.');

    const id = crypto.randomUUID();
    const now = nowIso();
    const record = { id, area: input.area, body: String(input.body).trim(), app_version: String(input.app_version ?? '').trim(), synced: false, sync_error: null, created_at: now, updated_at: now };

    await this.#write(PREFIX.bug + id, record);
    this.#bugs.set(id, record);

    // a short history: the oldest reports that were already sent are forgotten
    for (const old of this.bugs.filter((b) => b.synced).slice(MAX_BUGS_KEPT)) {
      await this.#persist.del(PREFIX.bug + old.id);
      this.#bugs.delete(old.id);
    }

    this.#changed();
    return record;
  }

  // ---- to-do: the rep's own list (private) --------------------------------------------------------------------------------

  get todos() {
    return [...this.#todos.values()];
  }

  // input: { id?, title, due_date: 'YYYY-MM-DD' | null }
  async saveTodo(input) {
    check(workRules.todoProblem(input));
    const id = input.id ?? crypto.randomUUID();
    const old = this.#todos.get(id);
    if (!old && this.todos.filter((t) => !t.done).length >= workRules.MAX_OPEN_TODOS) throw new ValidationError('That is a lot of open to-dos. Finish or delete some first.');

    const now = nowIso();
    const record = {
      id, title: String(input.title).replace(/\s+/g, ' ').trim(), done: old?.done ?? false, done_at: old?.done_at ?? null, due_date: input.due_date || null,
      synced: false, sync_error: null, created_at: old?.created_at ?? now, updated_at: now,
    };
    await this.#write(PREFIX.todo + id, record);
    this.#todos.set(id, record);
    this.#changed();
    return record;
  }

  async setTodoDone(id, done) {
    const old = this.#todos.get(id);
    if (!old) return null;

    const now = nowIso();
    const record = { ...old, done: Boolean(done), done_at: done ? now : null, synced: false, sync_error: null, updated_at: now };
    await this.#write(PREFIX.todo + id, record);
    this.#todos.set(id, record);
    this.#changed();
    return record;
  }

  async deleteTodo(id) {
    await this.#persist.del(PREFIX.todo + id);
    this.#todos.delete(id);
    await this.#remember('todo', id);
    this.#changed();
  }

  // ---- notes: the rep's own (private) --------------------------------------------------------------------------------------

  // The newest change first.
  get memos() {
    return [...this.#memos.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  memoById(id) {
    return (id && this.#memos.get(id)) || null;
  }

  // input: { id?, title, body }
  async saveMemo(input) {
    check(workRules.memoProblem(input));
    const id = input.id ?? crypto.randomUUID();
    const old = this.#memos.get(id);
    if (!old && this.#memos.size >= workRules.MAX_MEMOS) throw new ValidationError('That is a lot of notes. Delete some first.');

    const now = nowIso();
    const record = { id, title: String(input.title ?? '').replace(/\s+/g, ' ').trim(), body: String(input.body).trim(), synced: false, sync_error: null, created_at: old?.created_at ?? now, updated_at: now };
    await this.#write(PREFIX.memo + id, record);
    this.#memos.set(id, record);
    this.#changed();
    return record;
  }

  async deleteMemo(id) {
    await this.#persist.del(PREFIX.memo + id);
    this.#memos.delete(id);
    await this.#remember('memo', id);
    this.#changed();
  }

  // ---- tasks from the manager ---------------------------------------------------------------------------------------------------

  get tasks() {
    return [...this.#tasks.values()];
  }

  taskById(id) {
    return (id && this.#tasks.get(id)) || null;
  }

  // The rep moves a task on: input { id, status ('in_progress' | 'done' | 'blocked'), note }. Only these two fields ever go back to the office.
  async saveTaskUpdate(input) {
    const old = this.#tasks.get(input.id);
    if (!old) throw new ValidationError('This task is not on the phone any more.');
    check(workRules.taskUpdateProblem(input, old));

    const now = nowIso();
    const record = { ...old, status: input.status, rep_note: String(input.note ?? '').trim(), rep_updated_at: now, synced: false, sync_error: null, updated_at: now };
    await this.#write(PREFIX.task + record.id, record);
    this.#tasks.set(record.id, record);
    this.#changed();
    return record;
  }

  // The bytes of a file of a task (encrypted like a bill photo): null when it was not downloaded yet.
  async taskFileFor(taskId, fileId) {
    return this.#readBytes(PREFIX.taskfile + taskId + ':' + fileId);
  }

  async hasTaskFile(taskId, fileId) {
    this.#assertOpen();
    return (await this.#persist.get(PREFIX.taskfile + taskId + ':' + fileId)) !== null;
  }

  async saveTaskFileFromServer(taskId, fileId, bytes) {
    const task = this.#tasks.get(taskId);
    if (!task || !task.files.some((f) => f.id === fileId)) return;
    await this.#writeBytes(PREFIX.taskfile + taskId + ':' + fileId, bytes);
    this.#changed(false);
  }

  // ---- my scripts: the rep's own pitch for a product ----------------------------------------------

  // Newest first.
  get scripts() {
    return [...this.#scripts.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  scriptById(id) {
    return (id && this.#scripts.get(id)) || null;
  }

  scriptsOf(productId) {
    return this.scripts.filter((s) => productId && s.product_id === productId);
  }

  // input: { id?, product_id (a product of the guide, or null), product_name (when it is not in the guide), title, body }
  async saveScript(input) {
    const product = input.product_id ? this.productById(input.product_id) : null;
    const name = product ? product.name : String(input.product_name ?? '').trim();

    check(
      input.product_id && !product ? 'This product is not in the guide any more.' : null,
      product ? null : rules.businessName(name, { label: 'Product' }),
      rules.optional(input.title, { max: 120, label: 'Title' }),
      rules.required(input.body, { min: 3, max: MAX_SCRIPT, label: 'Your script' }),
    );

    const id = input.id ?? crypto.randomUUID();
    const old = this.#scripts.get(id);
    const now = nowIso();
    const record = {
      id,
      product_id: product?.id ?? null,
      product_name: name.slice(0, 200),
      title: String(input.title ?? '').trim(),
      body: String(input.body).trim(),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? now,
      updated_at: now,
    };

    await this.#write(PREFIX.script + id, record);
    this.#scripts.set(id, record);
    this.#changed();
    return record;
  }

  async deleteScript(id) {
    await this.#persist.del(PREFIX.script + id);
    this.#scripts.delete(id);
    await this.#remember('script', id);
    this.#changed();
  }

  // ---- the rep's place in the guide (only ids and yes / no, never names or free text; stays on this phone) ----------------

  get guideProgress() {
    return { learned: { ...this.#progress.learned }, ticks: Object.fromEntries(Object.entries(this.#progress.ticks).map(([k, v]) => [k, [...v]])), client_type: this.#progress.client_type };
  }

  async #saveProgress() {
    await this.#write(PROGRESS_KEY, this.#progress);
    this.#changed(false);
  }

  // Tick or untick one question of a product's checklist (by its number in the list).
  async tickGuideQuestion(productId, index) {
    if (!isProgressId(productId) || !Number.isInteger(index) || index < 0 || index > 99) return;

    const now = new Set(this.#progress.ticks[productId] ?? []);
    if (now.has(index)) now.delete(index);
    else now.add(index);

    if (now.size) this.#progress.ticks[productId] = [...now].sort((a, b) => a - b);
    else delete this.#progress.ticks[productId];
    await this.#saveProgress();
  }

  async resetGuideTicks(productId) {
    if (!isProgressId(productId) || !this.#progress.ticks[productId]) return;
    delete this.#progress.ticks[productId];
    await this.#saveProgress();
  }

  async setGuideLearned(productId, learned) {
    if (!isProgressId(productId)) return;
    if (learned) this.#progress.learned[productId] = true;
    else delete this.#progress.learned[productId];
    await this.#saveProgress();
  }

  async setGuideClientType(type) {
    this.#progress.client_type = CLIENT_TYPE_IDS.includes(type) ? type : null;
    await this.#saveProgress();
  }

  // ---- meetings and routes ---------------------------------------------------

  // Newest meeting first.
  get meetings() {
    return [...this.#meetings.values()].sort((a, b) => b.meeting_at.localeCompare(a.meeting_at));
  }

  meetingById(id) {
    return (id && this.#meetings.get(id)) || null;
  }

  // The rep's routes, earliest day first. (The phone only ever holds the signed-in rep's own records; a route that names another rep is not shown.)
  get routes() {
    const mine = this.#profile?.employee_code ?? null;
    return [...this.#routes.values()]
      .filter((r) => !r.rep_id || !mine || r.rep_id === mine)
      .sort((a, b) => a.date.localeCompare(b.date) || a.start_time.localeCompare(b.start_time));
  }

  routeById(id) {
    return (id && this.#routes.get(id)) || null;
  }

  // The meetings of a route in the route's order.
  routeStops(routeId) {
    const route = this.#routes.get(routeId);
    return route ? meetingRules.stopsOf(route, [...this.#meetings.values()]) : [];
  }

  /**
   * input: { id?, client_id, client_name, contact_ids, meeting_at (ISO), purpose, discussion, outcome, next_followup_at (ISO|null),
   *          status ('planned' | 'done' | 'missed' | 'moved'; left out = keep what is stored, or 'done' for a new one),
   *          scheduled_at (ISO|null: the plan), ended_at, route_id, result, moved_from, time_manual }
   * A planned meeting can be today up to 90 days ahead (never on a day that has passed); one that happened can be written up to a day ahead.
   * A stop moved to another day leaves its route; the last stop leaving deletes the route.
   */
  async saveMeeting(input, { selfie = null } = {}) {
    const id = input.id ?? crypto.randomUUID();
    const old = this.#meetings.get(id);
    const keep = (name, fallback = null) => (input[name] === undefined ? (old?.[name] ?? fallback) : input[name]);

    const status = input.status ?? old?.status ?? 'done';
    const open = meetingRules.OPEN_STATUSES.includes(status);
    const at = Date.parse(input.meeting_at);
    const plannedRaw = keep('scheduled_at');
    const planned = plannedRaw ? Date.parse(plannedRaw) : null;
    const endedRaw = keep('ended_at');
    const ended = endedRaw ? Date.parse(endedRaw) : null;
    const movedRaw = keep('moved_from');
    const moved = movedRaw ? Date.parse(movedRaw) : null;
    const result = keep('result');
    const followup = input.next_followup_at ? Date.parse(input.next_followup_at) : null;

    // Check-in: the spot and the selfie taken at the client. input.checkin = { lat, lng, accuracy_m, at } (new or retaken); with none, the old one stays.
    const cin = input.checkin ?? null;
    const cinAt = cin ? Date.parse(cin.at ?? nowIso()) : null;
    const hasCheckin = Boolean(cin || old?.checkin_at);

    // a planned meeting has one time: the plan (meeting_at follows it, so the office and the old screens still sort by it)
    const when = open ? (planned ?? at) : at;
    const whenIso = Number.isNaN(when) ? null : new Date(when).toISOString();
    const plannedIso = open ? whenIso : (planned === null || Number.isNaN(planned) ? null : new Date(planned).toISOString());
    const changedTime = !old || old.meeting_at !== whenIso || meetingRules.isOpen(old) !== open;

    check(
      meetingRules.STATUSES.includes(status) ? null : 'Pick a valid status.',
      Number.isNaN(when) ? 'Pick the meeting time.' : null,
      planned !== null && Number.isNaN(planned) ? 'Pick the planned time.' : null,
      ended !== null && (Number.isNaN(ended) || ended < when) ? 'The end of the meeting must be after its start.' : null,
      moved !== null && Number.isNaN(moved) ? 'The time it was moved from is not valid.' : null,
      result === null || meetingRules.RESULTS.some((r) => r.value === result) ? null : 'Pick one of the results.',
      rules.required(input.client_name, { max: 150, label: 'Client name' }),
      rules.optional(input.purpose, { max: rules.MAX_TEXT, label: 'Purpose' }),
      rules.optional(input.discussion, { max: rules.MAX_LONG_TEXT, label: 'Discussion' }),
      rules.optional(input.outcome, { max: rules.MAX_TEXT, label: 'Outcome' }),
      !Number.isNaN(when) && changedTime ? (open ? meetingRules.plannedWindowProblem(new Date(when)) : status === 'done' ? meetingRules.loggedWindowProblem(new Date(when)) : null) : null,
      followup !== null && (Number.isNaN(followup) || followup < when) ? 'Follow-up must be after the meeting.' : null,
      followup !== null && followup > Date.now() + TWO_YEARS ? 'A follow-up can be at most 2 years ahead.' : null,
      cin ? geo.spotProblem(cin, { label: 'The check-in location' }) : null,
      cin && (Number.isNaN(cinAt) || cinAt > Date.now() + 5 * 60_000) ? 'The check-in time is not valid.' : null,
      cin && !selfie ? 'Take the selfie to check in.' : null,
      selfie && !rules.imageKind(selfie) ? 'Please use a JPG, PNG or WebP picture.' : null,
      selfie && selfie.length > rules.MAX_BILL_BYTES ? 'The picture is bigger than 5 MB.' : null,
      // a visit becomes "done" only with a check-in (an old meeting that is already done can still be edited, and an old-style record that names no status is a plain log)
      status === 'done' && !hasCheckin && (old ? old.status !== 'done' : input.status !== undefined) ? 'Check in at the client first: take a selfie at the place.' : null,
    );
    let client = null;
    if (cin) {
      client = input.client_id ? this.#clients.get(input.client_id) : null;
      await this.#writeBytes(PREFIX.selfie + id, selfie);
    }

    // the route: joining needs the same day and room; an old member whose day changed leaves quietly
    let routeId = keep('route_id');
    const day = meetingRules.dayKey(new Date(plannedIso ?? whenIso));
    if (routeId) {
      const route = this.#routes.get(routeId);
      const member = old?.route_id === routeId;

      if (!route && !member) check('This route does not exist any more.');
      if (route && route.date !== day) {
        check(member ? null : 'A route holds the stops of one day only.');
        routeId = null;
      }
      if (route && routeId && !member && !route.stops_order.includes(id)) {
        check(route.stops_order.length >= meetingRules.MAX_STOPS ? `A route holds at most ${meetingRules.MAX_STOPS} stops.` : null);
      }
    }

    const record = {
      id,
      client_id: input.client_id ?? null,
      // the visit is to a PROSPECT (a company that is not a client yet): client_id stays empty, client_name is its name
      prospect_id: typeof keep('prospect_id') === 'string' ? keep('prospect_id') : null,
      client_name: input.client_name.trim(),
      // the people met: only ids (the people themselves are in the pool), at most 20, no repeats
      contact_ids: [...new Set((input.contact_ids ?? []).filter((c) => typeof c === 'string'))].slice(0, MAX_PEOPLE_PER_MEETING),
      meeting_at: whenIso,
      purpose: String(input.purpose ?? '').trim(),
      discussion: String(input.discussion ?? '').trim(),
      outcome: String(input.outcome ?? '').trim(),
      next_followup_at: followup === null ? null : new Date(followup).toISOString(),
      status,
      scheduled_at: plannedIso,
      ended_at: ended === null ? null : new Date(ended).toISOString(),
      route_id: routeId ?? null,
      result: status === 'done' ? (result ?? null) : null,
      moved_from: moved === null ? null : new Date(moved).toISOString(),
      time_manual: keep('time_manual', false) === true,
      checkin_at: cin ? new Date(cinAt).toISOString() : (old?.checkin_at ?? null),
      checkin_lat: cin ? geo.round6(cin.lat) : (old?.checkin_lat ?? null),
      checkin_lng: cin ? geo.round6(cin.lng) : (old?.checkin_lng ?? null),
      checkin_accuracy_m: cin ? (cin.accuracy_m === null || cin.accuracy_m === undefined ? null : Math.round(cin.accuracy_m)) : (old?.checkin_accuracy_m ?? null),
      checkin_distance_m: cin ? (geo.hasLocation(client) ? geo.distanceM({ lat: client.lat, lng: client.lng }, cin) : null) : (old?.checkin_distance_m ?? null),
      has_selfie: cin ? true : (old?.has_selfie ?? false),
      selfie_synced: cin ? false : (old?.selfie_synced ?? false),
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? nowIso(),
      updated_at: nowIso(),
    };

    await this.#write(PREFIX.meeting + id, record);
    this.#meetings.set(id, record);

    if (old?.route_id && old.route_id !== record.route_id) await this.#leaveRoute(old.route_id, id);
    if (record.route_id) await this.#joinRoute(record.route_id, id);

    this.#changed();
    return record;
  }

  async deleteMeeting(id) {
    const old = this.#meetings.get(id);
    await this.#persist.del(PREFIX.meeting + id);
    await this.#persist.del(PREFIX.selfie + id);
    this.#meetings.delete(id);
    await this.#remember('meeting', id);
    if (old?.route_id) await this.#leaveRoute(old.route_id, id);
    this.#changed();
  }

  /**
   * input: { id?, title, area, start_time ("HH:MM"), overnight, stops_order: [meeting ids], times?: { meetingId: ISO } }
   * One to ten stops, all on the same day. The stops get the route's id; stops taken out of the order leave the route.
   * `times` moves the stops that have not happened yet (the spacing of a reordered route) in the same save.
   */
  async saveRoute(input) {
    const id = input.id ?? crypto.randomUUID();
    const old = this.#routes.get(id);
    const order = [...new Set((input.stops_order ?? []).filter((s) => typeof s === 'string'))];
    const stops = order.map((sid) => this.#meetings.get(sid));
    const timed = input.times ?? {};

    check(
      order.length < 1 ? 'A route needs at least one stop.' : order.length > meetingRules.MAX_STOPS ? `A route holds at most ${meetingRules.MAX_STOPS} stops.` : null,
      stops.some((s) => !s) ? 'A stop of this route is not on this phone.' : null,
    );

    const newTime = (stop) => (timed[stop.id] && meetingRules.isOpen(stop) ? new Date(timed[stop.id]).toISOString() : null);
    const dayOf = (stop) => meetingRules.dayKey(new Date(newTime(stop) ?? stop.scheduled_at ?? stop.meeting_at));
    const days = new Set(stops.map(dayOf));
    const area = String(input.area ?? old?.area ?? '').replace(/\s+/g, ' ').trim();
    const title = String(input.title ?? old?.title ?? meetingRules.routeTitleFor(area)).replace(/\s+/g, ' ').trim();
    const earliest = new Date(Math.min(...stops.map((s) => new Date(newTime(s) ?? meetingRules.timeOf(s)))));
    const startTime = input.start_time ?? old?.start_time ?? meetingRules.timeText(earliest);

    check(
      days.size > 1 ? 'All the stops of a route must be on the same day.' : null,
      stops.some((s) => s.route_id && s.route_id !== id && this.#routes.has(s.route_id)) ? 'A stop is already in another route.' : null,
      rules.businessName(title, { label: 'Route name', max: 60 }),
      rules.place(area, { label: 'Place', requiredField: false }),
      meetingRules.validStartTime(startTime) ? null : 'Pick a start time.',
      stops.some((s) => timed[s.id] && Number.isNaN(Date.parse(timed[s.id]))) ? 'A time of the route is not valid.' : null,
    );

    const now = nowIso();
    const route = {
      id,
      rep_id: this.#profile?.employee_code ?? null,
      date: [...days][0],
      title,
      area,
      start_time: startTime,
      overnight: input.overnight === undefined ? old?.overnight === true : input.overnight === true,
      stops_order: order,
      synced: false,
      sync_error: null,
      created_at: old?.created_at ?? now,
      updated_at: now,
    };

    await this.#write(PREFIX.route + id, route);
    this.#routes.set(id, route);

    for (const stop of stops) {
      const at = newTime(stop);
      if (stop.route_id === id && !at) continue;
      await this.#put('meeting', { ...stop, route_id: id, ...(at ? { meeting_at: at, scheduled_at: at } : {}), synced: false, sync_error: null, updated_at: now });
    }
    for (const member of [...this.#meetings.values()]) {
      if (member.route_id === id && !order.includes(member.id)) await this.#put('meeting', { ...member, route_id: null, synced: false, sync_error: null, updated_at: now });
    }

    this.#changed();
    return route;
  }

  // Deleting a route keeps its meetings: they become single meetings.
  async deleteRoute(id) {
    if (!this.#routes.has(id)) return;
    const now = nowIso();

    for (const member of [...this.#meetings.values()]) {
      if (member.route_id === id) await this.#put('meeting', { ...member, route_id: null, synced: false, sync_error: null, updated_at: now });
    }
    await this.#dropRoute(id);
    this.#changed();
  }

  async #dropRoute(id) {
    await this.#persist.del(PREFIX.route + id);
    this.#routes.delete(id);
    await this.#remember('route', id);
  }

  // A stop leaves a route; the last one leaving deletes the route.
  async #leaveRoute(routeId, meetingId) {
    const route = this.#routes.get(routeId);
    if (!route) return;

    const order = route.stops_order.filter((s) => s !== meetingId);
    if (!order.length) await this.#dropRoute(routeId);
    else await this.#put('route', { ...route, stops_order: order, synced: false, sync_error: null, updated_at: nowIso() });
  }

  async #joinRoute(routeId, meetingId) {
    const route = this.#routes.get(routeId);
    if (!route || route.stops_order.includes(meetingId)) return;

    await this.#put('route', { ...route, stops_order: [...route.stops_order, meetingId], synced: false, sync_error: null, updated_at: nowIso() });
  }

  // ---- sync (used by src/sync/engine.js) ---------------------------------------------------

  // What the office link remembers (encrypted like everything else): { linked, token, expires_at, account, cursor, last_sync_at, last_error }.
  get syncState() {
    return this.#sync ? { ...this.#sync } : null;
  }

  async saveSyncState(patch) {
    this.#sync = { ...(this.#sync ?? {}), ...patch };
    await this.#write(SYNC_KEY, this.#sync);
  }

  #map(kind) {
    return { expense: this.#expenses, client: this.#clients, contact: this.#contacts, meeting: this.#meetings, route: this.#routes, enquiry: this.#enquiries, call: this.#calls, report: this.#reports, note: this.#notes, script: this.#scripts, prospect: this.#prospects, prospectnote: this.#prospectNotes, bug: this.#bugs, todo: this.#todos, memo: this.#memos, task: this.#tasks }[kind];
  }

  getRecord(kind, id) {
    const record = this.#map(kind)?.get(id);
    return record ? { ...record } : null;
  }

  // Records that changed on this phone and still have to be sent (a record the office refused is not sent again until it is edited).
  dirty(kind) {
    return [...this.#map(kind).values()].filter((r) => !r.synced && !r.sync_error).map((r) => ({ ...r }));
  }

  // Deletes the office has not heard about yet: [{ kind, id, at }].
  get tombstones() {
    return [...this.#tombs.values()];
  }

  async clearTombstone(kind, id) {
    this.#tombs.delete(`${kind}:${id}`);
    await this.#persist.del(`${PREFIX.tomb}${kind}:${id}`);
  }

  // The office accepted this version of the record. If it was edited again while the push was on its way, it stays "not sent".
  async markSynced(kind, id, updatedAt) {
    const record = this.#map(kind).get(id);
    if (!record || record.updated_at !== updatedAt) return;

    await this.#put(kind, { ...record, synced: true, sync_error: null });
  }

  // The office refused this record (it breaks a rule there): keep it, say why, and stop sending it until it is edited.
  async markRefused(kind, id, updatedAt, message) {
    const record = this.#map(kind).get(id);
    if (!record || record.updated_at !== updatedAt) return;

    await this.#put(kind, { ...record, synced: false, sync_error: String(message ?? 'Not accepted by the office.').slice(0, 300) });
  }

  async markBillSynced(id) {
    const record = this.#expenses.get(id);
    if (record) await this.#put('expense', { ...record, bill_synced: true });
  }

  // A record that came FROM the office (already checked by src/sync/merge.js): stored as "sent".
  async putFromServer(kind, record, bill = null, unsynced = false) {
    await this.#put(kind, { ...DEFAULTS[kind], ...(kind === 'enquiry' ? enquiryRules.normalizeEnquiry(record) : record), synced: !unsynced, sync_error: null });
    if (bill) await this.#writeBytes(PREFIX.bill + record.id, bill);
  }

  async removeFromServer(kind, id) {
    await this.#dropRecord(kind, id);
    this.#changed(false);
  }

  // (not a queued method itself: pruneAbsent and removeFromServer both use it from inside the queue)
  async #dropRecord(kind, id) {
    await this.#persist.del(PREFIX[kind] + id);
    if (kind === 'expense') await this.#persist.del(PREFIX.bill + id);
    if (kind === 'meeting') await this.#persist.del(PREFIX.selfie + id);
    if (kind === 'prospect') await this.#dropNotesOf(id);
    if (kind === 'task') for (const file of this.#tasks.get(id)?.files ?? []) await this.#persist.del(PREFIX.taskfile + id + ':' + file.id);
    this.#map(kind).delete(id);
    if (kind === 'client' || kind === 'contact') this.#phoneIndex = null;
  }

  async selfieFor(meetingId) {
    return this.#readBytes(PREFIX.selfie + meetingId);
  }

  async hasSelfieData(meetingId) {
    this.#assertOpen();
    return (await this.#persist.get(PREFIX.selfie + meetingId)) !== null;
  }

  async markSelfieSynced(id) {
    const record = this.#meetings.get(id);
    if (record) await this.#put('meeting', { ...record, selfie_synced: true });
  }

  async saveSelfieFromServer(id, bytes) {
    const record = this.#meetings.get(id);
    if (!record) return;

    await this.#writeBytes(PREFIX.selfie + id, bytes);
    await this.#put('meeting', { ...record, has_selfie: true, selfie_synced: true });
  }

  // After a full pull: drop the clients / people the office did not send (they are no longer open to this rep). Records still waiting to be
  // sent stay.
  async pruneAbsent(kind, keep) {
    for (const record of [...this.#map(kind).values()]) {
      if (record.synced && !keep.has(record.id)) await this.#dropRecord(kind, record.id);
    }
    this.#changed(false);
  }

  async saveBillFromServer(id, bytes) {
    const record = this.#expenses.get(id);
    if (!record) return;

    await this.#writeBytes(PREFIX.bill + id, bytes);
    await this.#put('expense', { ...record, has_bill: true, bill_synced: true });
  }

  // ---- export ----------------------------------------------------------------

  // How many changes are still only on this phone: records not sent yet, and deletes the office has not heard of.
  get unsyncedCount() {
    return KINDS.reduce((sum, kind) => sum + this.dirty(kind).length, 0) + this.#tombs.size + this.#positions.pending.length;
  }

  // Records the office refused (they break one of its rules).
  get refused() {
    return KINDS.flatMap((kind) => [...this.#map(kind).values()].filter((r) => r.sync_error).map((r) => ({ kind, id: r.id, message: r.sync_error })));
  }

  // Everything as one JSON document (bill photos are not included). Field names are the ones the office server will use.
  exportAll() {
    const strip = (r) => ({ uuid: r.id, ...Object.fromEntries(Object.entries(r).filter(([k]) => !['id', 'bill_synced', 'sync_error'].includes(k))) });

    return {
      format: 'ab-sales-export',
      version: 1,
      exported_at: nowIso(),
      rep: this.profile,
      expenses: this.expenses.map(strip),
      clients: this.clients.map(strip),
      contacts: this.contacts.map(strip),
      meetings: this.meetings.map(strip),
      routes: this.routes.map(strip),
      enquiries: this.enquiries.map(strip),
      calls: this.calls.map(strip),
      reports: this.reports.map(strip),
      product_requests: this.notes.map(strip),
      scripts: this.scripts.map(strip),
    };
  }

  // ---- internals -------------------------------------------------------------

  // fromUser: false for the sync's own bookkeeping (screens still redraw, but no new sync is started by it)
  #changed(fromUser = true) {
    for (const listener of [...this.#listeners]) listener();
    if (fromUser) for (const listener of [...this.#userListeners]) listener();
  }

  async #put(kind, record) {
    await this.#write(PREFIX[kind] + record.id, record);
    this.#map(kind).set(record.id, record);
    if (kind === 'client' || kind === 'contact') this.#phoneIndex = null;
    this.#changed(false);
  }

  // A delete is remembered (until the office has heard of it) only once the phone is linked to an office account.
  async #remember(kind, id) {
    if (!this.#sync?.linked) return;

    const tomb = { kind, id, at: nowIso() };
    await this.#write(`${PREFIX.tomb}${kind}:${id}`, tomb);
    this.#tombs.set(`${kind}:${id}`, tomb);
  }

  #assertOpen() {
    if (!this.#open) throw new Error('The app is locked.');
  }

  async #write(slot, value) {
    await this.#writeBytes(slot, utf8(JSON.stringify(value)));
  }

  async #writeBytes(slot, bytes) {
    this.#assertOpen();
    await this.#persist.set(slot, toBase64(await seal(this.#key, bytes, slot)));
  }

  async #read(slot, text) {
    const bytes = await this.#readBytes(slot, text);
    if (!bytes) return null;

    try {
      return JSON.parse(fromUtf8(bytes));
    } catch {
      return null;
    }
  }

  async #readBytes(slot, given) {
    this.#assertOpen();
    const text = given ?? (await this.#persist.get(slot)); // `given`: the text open() already fetched in bulk
    if (text === null) return null;

    try {
      return await open(this.#key, fromBase64(text), slot);
    } catch {
      return null; // damaged, changed, or moved to another slot
    }
  }
}
