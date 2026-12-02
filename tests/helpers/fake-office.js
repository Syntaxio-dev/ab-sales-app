// A stand-in for the website's Sales API, with the same rules as the real one (see docs/sales-api.md in the website project):
// private records (expenses, meetings, calls) belong to one rep, the client pool (clients + the people at them) and the position
// list are shared, locked reviews, soft deletes, "newest change wins", cursors, bill photos. It is only used by tests.

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const error = (status, code, message, errors = {}) => json(status, { code, message, errors });

const KINDS = ['expenses', 'clients', 'contacts', 'meetings', 'routes', 'enquiries', 'calls', 'reports', 'product_requests', 'scripts', 'prospects', 'prospect_notes', 'bug_reports', 'todos', 'memos', 'tasks'];
const NOT_PULLED = new Set(['product_requests', 'bug_reports']); // a rep's request for a guide note only goes to the office
const STATUSES = ['qualification', 'need_analysis', 'proposal', 'negotiation', 'won', 'lost'];
const SHARED = new Set(['clients', 'contacts', 'prospects', 'prospect_notes']);
const DELETABLE = ['expenses', 'clients', 'contacts', 'meetings', 'routes', 'enquiries', 'scripts', 'prospects', 'todos', 'memos'];
const LOGS = new Set(['calls', 'product_requests', 'prospect_notes', 'bug_reports']); // sent once, never changed
const OUTCOMES = ['no_answer', 'call_back', 'interested', 'meeting_fixed', 'not_interested', 'wrong_number', 'do_not_call', 'converted'];
const REP_TASK_STATUSES = ['in_progress', 'done', 'blocked'];
const BUG_AREAS = ['expenses', 'clients', 'prospects', 'leads', 'meetings', 'guide', 'calls', 'sync', 'other'];
const MEETING_STATUSES = ['planned', 'done', 'missed', 'moved'];
const MEETING_FIELDS = ['status', 'scheduled_at', 'ended_at', 'route_uuid', 'result', 'moved_from', 'time_manual'];
const SOURCES = ['call', 'walkin', 'whatsapp', 'reference'];
const LEAD_STATUSES = ['new', 'price_sent', 'better_option', 'call_not_picking', 'want_less_price', 'interested', 'waiting', 'not_interested', 'deal_done', 'deal_lost'];
const LEAD_FIELDS = ['lead_status', 'lead_remark', 'last_followup_at'];
const PRESETS = ['Owner / Director', 'Purchase Manager', 'Procurement Head', 'Lab Head', 'Quality (QC) Head', 'Production Head', 'Store Manager', 'Accounts', 'Other'];

export class FakeOffice {
  constructor() {
    this.users = new Map();      // login (upper case) -> { password, name, code, active, userId }
    this.tokens = new Map();     // token -> userId
    this.rows = Object.fromEntries(KINDS.map((k) => [k, new Map()]));   // uuid -> { owner, data, rev, deleted, assignedTo? }
    this.positions = [...PRESETS];
    this.products = [];          // the product guide the manager wrote (raw, as the API sends it)
    this.brands = null;          // the brand guide (v1.18); null = an office older than that (sends no `brands` key)
    this.productsVersion = 'v0000000000000001';
    this.taskFiles = new Map();  // `${task uuid}:${file id}` -> base64 (the files of the manager's tasks)
    this.bills = new Map();      // expense uuid -> base64
    this.selfies = new Map();    // meeting uuid -> base64 (the check-in selfie)
    this.restrictPool = false;   // true = the office of v1.10: a rep sees only their own clients and people plus the clients opened for them (`open(clientUuid, userId)`)
    this.opened = new Map();     // client uuid -> Set of user ids the manager opened it for
    this.ignoresLocation = false; // true = an office that does not know client locations and check-ins: it keeps none of those fields
    this.rev = 0;
    this.offline = false;
    this.calls = [];
    this.onPush = null;          // (body) => void, runs while a push is "on its way"
    this.failPushWith = null;    // e.g. 500
    this.limit = 1000;
    this.ignoresPlanning = false; // true = an office that has no planned meetings and routes yet: it keeps none of those fields
    this.ignoresSource = false;  // true = an office that does not know "came through" yet: it keeps no such field and sends none
    this.ignoresLead = false;    // true = an office from before v1.15: it keeps no lead status / remark / last contact and sends none
  }

  addRep(code, password = 'secret-pass-1', name = `Rep ${code}`) {
    const userId = this.users.size + 1;
    this.users.set(code.toUpperCase(), { password, name, code: code.toUpperCase(), active: true, userId });
    return userId;
  }

  userById(id) {
    return [...this.users.values()].find((x) => x.userId === id) ?? null;
  }

  // what the website's manager does in the admin panel
  review(uuid, status, reason = null) {
    const row = this.rows.expenses.get(uuid);
    row.data = { ...row.data, status, reject_reason: reason, reviewed_at: new Date().toISOString() };
    row.rev = ++this.rev;
  }

  // the manager imports a prospect on the website (v1.21): added by the office, so no rep owns it (owner 0 = nobody's)
  importProspect(input = {}) {
    const uuid = input.uuid ?? crypto.randomUUID();
    const now = new Date().toISOString();
    this.rows.prospects.set(uuid, {
      owner: 0, assignedTo: 0, deleted: false, rev: ++this.rev,
      data: { uuid, name: 'Kaysons Pharma', territory: 'Jhotwara', address: '', source: 'directory', notes: '', category: 'A', industry: 'Pharma', pitch: 'Stability chamber', people: [], updated_at: now, ...input },
    });
    return uuid;
  }

  // the manager gives a rep a task (with files): { title, description, send_to_email, due_at, priority, files: [{ name, mime, text }] }
  giveTask(code, input = {}) {
    const user = this.users.get(code.toUpperCase());
    const uuid = input.uuid ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const files = (input.files ?? []).map((f, i) => ({ id: String(this.rev + i + 1), name: f.name, mime: f.mime ?? 'application/pdf', size: f.base64 ? Buffer.from(f.base64, 'base64').length : Buffer.byteLength(f.text ?? 'file') }));
    (input.files ?? []).forEach((f, i) => this.taskFiles.set(uuid + ':' + files[i].id, f.base64 ?? Buffer.from(f.text ?? 'file').toString('base64')));

    this.rows.tasks.set(uuid, {
      owner: user.userId, deleted: false, rev: ++this.rev,
      data: {
        uuid, title: input.title ?? 'Quotation for Greenlam', description: input.description ?? 'Two furnaces, see the specs.', send_to_email: input.send_to_email ?? 'buyer@greenlam.example',
        due_at: input.due_at ?? null, priority: input.priority ?? 'normal', status: 'new', rep_note: '', rep_updated_at: null, assigned_by_name: 'Manager', version: 1,
        files, created_at: now, updated_at: now,
      },
    });
    return uuid;
  }

  // the manager changes a task in the admin (cancel, reopen, edit): a new version
  editTask(uuid, patch) {
    const row = this.rows.tasks.get(uuid);
    row.data = { ...row.data, ...patch, version: row.data.version + 1, updated_at: new Date().toISOString() };
    row.rev = ++this.rev;
  }

  // the manager edits the product guide in the admin: any change is a new version stamp
  setProducts(products) {
    this.products = products;
    this.productsVersion = `v${String(++this.rev).padStart(15, '0')}`;
  }

  // the manager edits the brand guide: it travels with the product guide and has the same version stamp
  setBrands(brands) {
    this.brands = brands;
    this.productsVersion = `v${String(++this.rev).padStart(15, '0')}`;
  }

  // the manager gives a client to a rep (an admin edit is a newer version for the phones)
  assign(uuid, code) {
    const row = this.rows.clients.get(uuid);
    row.assignedTo = this.users.get(code.toUpperCase()).userId;
    row.data = { ...row.data, updated_at: new Date(Date.now() + 1000).toISOString() };
    row.rev = ++this.rev;
  }

  switchOff(code) {
    this.users.get(code.toUpperCase()).active = false;
    for (const [token, id] of this.tokens) if (id === this.users.get(code.toUpperCase()).userId) this.tokens.delete(token);
  }

  count(kind, owner = null) {
    return [...this.rows[kind].values()].filter((r) => !r.deleted && (owner === null || r.owner === owner)).length;
  }

  fetch = async (url, init = {}) => {
    if (this.offline) throw new TypeError('network down');

    const u = new URL(url);
    const path = u.pathname.replace('/api/sales/v1', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : {};
    const auth = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1];
    this.calls.push({ method, path, body, query: Object.fromEntries(u.searchParams), headers: init.headers, init });

    if (path === '/auth/login' && method === 'POST') return this.login(body);

    const userId = this.tokens.get(auth);
    if (!userId) return error(401, 'UNAUTHENTICATED', 'Please sign in again.');
    const user = this.userById(userId);
    if (!user.active) return error(403, 'ACCOUNT_INACTIVE', 'Your account is switched off.');

    if (path === '/auth/logout') { this.tokens.delete(auth); return json(200, { message: 'Signed out.' }); }
    if (path === '/sync/push' && method === 'POST') return this.push(userId, body);
    if (path === '/sync/pull') return this.pull(userId, u.searchParams.get('since'));
    if (path === '/uploads/bill' && method === 'POST') return this.upload(userId, body);
    if (path === '/uploads/selfie' && method === 'POST') return this.uploadSelfie(userId, body);
    if (path === '/tools/resolve-map-link' && method === 'POST') return this.resolveMapLink(body);
    if (path === '/products' && method === 'GET') {
      return u.searchParams.get('version') === this.productsVersion
        ? json(200, { version: this.productsVersion, unchanged: true })
        : json(200, { version: this.productsVersion, unchanged: false, products: this.products, ...(this.brands ? { brands: this.brands } : {}) });
    }

    const taskFile = /^\/tasks\/([^/]+)\/files\/(\d+)$/.exec(path);
    if (taskFile) {
      const row = this.rows.tasks.get(taskFile[1]);
      const data = this.taskFiles.get(taskFile[1] + ':' + taskFile[2]);
      return row && row.owner === userId && row.data.status !== 'cancelled' && data ? json(200, { name: 'file', mime: 'application/octet-stream', data_base64: data }) : error(404, 'NOT_FOUND', 'This file is not available.');
    }

    const selfie = /^\/meetings\/([^/]+)\/selfie$/.exec(path);
    if (selfie) {
      const row = this.rows.meetings.get(selfie[1]);
      return row && row.owner === userId && this.selfies.has(selfie[1]) ? json(200, { mime: 'image/jpeg', data_base64: this.selfies.get(selfie[1]) }) : error(404, 'NOT_FOUND', 'No selfie.');
    }

    const bill = /^\/expenses\/([^/]+)\/bill$/.exec(path);
    if (bill) {
      const row = this.rows.expenses.get(bill[1]);
      return row && row.owner === userId && this.bills.has(bill[1]) ? json(200, { mime: 'image/jpeg', data_base64: this.bills.get(bill[1]) }) : error(404, 'NOT_FOUND', 'No bill photo.');
    }

    return error(404, 'NOT_FOUND', 'Not found.');
  };

  login({ login, password }) {
    const user = this.users.get(String(login).toUpperCase());
    if (!user || user.password !== password) return error(401, 'INVALID_CREDENTIALS', 'Employee code / phone or password is wrong.');
    if (!user.active) return error(403, 'ACCOUNT_INACTIVE', 'Your account is switched off.');

    for (const [token, id] of this.tokens) if (id === user.userId) this.tokens.delete(token);
    const token = `token-${user.userId}-${Math.random().toString(36).slice(2)}`;
    this.tokens.set(token, user.userId);

    return json(200, { token, token_type: 'Bearer', expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), account: { name: user.name, employee_code: user.code, phone: null } });
  }

  // the numbers saved in the pool (clients and people), the same spelling the phones send
  poolNumbers(exceptUuid = null) {
    const numbers = new Map();
    for (const kind of ['clients', 'contacts']) {
      for (const row of this.rows[kind].values()) {
        if (row.data.uuid !== exceptUuid && row.data.phone) numbers.set(row.data.phone, row.data.name);
      }
    }
    return numbers;
  }

  // the numbers of the people at the prospects (the same spelling the phones send)
  prospectNumbers(exceptUuid = null) {
    const numbers = new Map();
    for (const row of this.rows.prospects.values()) {
      if (row.deleted || row.data.uuid === exceptUuid) continue;
      for (const p of row.data.people ?? []) if (p.phone) numbers.set(p.phone, p.name + ' (' + row.data.name + ')');
    }
    return numbers;
  }

  validate(kind, r) {
    if (typeof r?.uuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(r.uuid)) return 'The id is not valid.';
    if (Date.parse(r.updated_at) > Date.now() + 10 * 60_000) return "This phone's clock is ahead of the office's. Set the right date and time on the phone.";
    if (['clients', 'contacts'].includes(kind) && r.phone) {
      const owner = this.poolNumbers(r.uuid).get(r.phone);
      if (owner) return `This number is already saved under ${owner}.`;
    }
    if (['meetings', 'enquiries'].includes(kind) && r.next_followup_at && Date.parse(r.next_followup_at) > Date.now() + 2 * 365 * 86_400_000) return 'The follow-up is too far ahead.';
    if (kind === 'calls' && !this.poolNumbers().has(r.number)) return 'This number is not a saved client number.';
    if (kind === 'expenses') {
      if (!['travel', 'food', 'lodging', 'fuel', 'other'].includes(r.category)) return 'Pick a category.';
      if (!Number.isInteger(r.amount_paise) || r.amount_paise < 1 || r.amount_paise > 100_000_000) return 'The amount is not valid.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.expense_date ?? '')) return 'The date is not valid.';
    }
    if (kind === 'clients' && String(r.name ?? '').trim().length < 2) return 'The name is too short.';
    if (kind === 'contacts') {
      if (String(r.name ?? '').trim().length < 2) return 'The name is too short.';
      if (r.client_uuid != null && (typeof r.client_uuid !== 'string' || !/^[0-9a-f-]{36}$/i.test(r.client_uuid))) return 'The client id is not valid.'; // null = no company
    }
    if (kind === 'scripts' && (String(r.body ?? '').trim().length < 3 || String(r.product_name ?? '').trim().length < 2)) return 'The script is too short.';
    if (kind === 'meetings' && !String(r.client_name ?? '').trim()) return 'The client name is required.';
    if (kind === 'meetings' && !this.ignoresPlanning && r.status !== undefined && !MEETING_STATUSES.includes(r.status)) return 'The status is not valid.';
    if (kind === 'routes' && (!/^\d{4}-\d{2}-\d{2}$/.test(r.date ?? '') || !Array.isArray(r.stops_order) || r.stops_order.length < 1 || r.stops_order.length > 10)) return 'The route is not valid.';
    if (kind === 'meetings' && r.contact_uuids !== undefined && (!Array.isArray(r.contact_uuids) || r.contact_uuids.length > 20)) return 'The people are not valid.';
    if (kind === 'enquiries') {
      if (String(r.client_name ?? '').trim().length < 2) return 'The client name is too short.';
      if (!STATUSES.includes(r.status)) return 'The status is not valid.';
      if (!this.ignoresSource && r.source != null && !SOURCES.includes(r.source)) return 'The way it came through is not valid.';
      if (!this.ignoresLead && r.lead_status != null && !LEAD_STATUSES.includes(r.lead_status)) return 'The lead status is not valid.';
      if (!this.ignoresLead && r.lead_remark != null && String(r.lead_remark).length > 300) return 'The remark is too long.';
      if (!Array.isArray(r.items) || r.items.length < 1 || r.items.length > 10) return 'An enquiry needs 1 to 10 products.';
      if (r.items.some((i) => String(i?.product ?? '').trim().length < 2 || !Number.isInteger(i?.quantity) || i.quantity < 1)) return 'A product is not valid.';
      if (!Array.isArray(r.timeline ?? []) || (r.timeline ?? []).length > 100) return 'The notes are not valid.';
    }
    if (kind === 'prospects') {
      if (String(r.name ?? '').trim().length < 2 || String(r.territory ?? '').trim().length < 2) return 'The company and the territory are required.';
      if (!Array.isArray(r.people ?? []) || (r.people ?? []).length > 10) return 'The people are not valid.';
      if (!this.ignoresCategory && r.category !== undefined && r.category !== null && !['A+', 'A', 'B', 'C', 'D'].includes(r.category)) return 'The category is not valid.';
      if (!this.ignoresCategory && (String(r.industry ?? '').length > 100 || String(r.pitch ?? '').length > 300)) return 'What they are / what to offer is too long.';
      const seen = new Set();
      for (const p of r.people ?? []) {
        if (String(p?.name ?? '').trim().length < 2) return 'A person needs a name.';
        if (p.linkedin && !/^https:\/\/([a-z0-9-]+\.)?linkedin\.com\//i.test(p.linkedin)) return 'The LinkedIn address is not valid.';
        if (p.phone) {
          if (seen.has(p.phone)) return 'Two people have the same number.';
          seen.add(p.phone);
          const taken = this.prospectNumbers(r.uuid).get(p.phone) ?? this.poolNumbers().get(p.phone);
          if (taken) return 'This number is already saved under ' + taken + '.';
        }
      }
      const twin = [...this.rows.prospects.values()].find((x) => !x.deleted && x.data.uuid !== r.uuid && x.data.name.trim().toLowerCase() === r.name.trim().toLowerCase() && x.data.territory.trim().toLowerCase() === r.territory.trim().toLowerCase());
      if (twin) return 'This company is already saved in this territory.';
    }
    if (kind === 'prospect_notes') {
      if (!OUTCOMES.includes(r.outcome)) return 'The outcome is not valid.';
      if (String(r.remark ?? '').length > 300) return 'The remark is too long.';
      const prospect = this.rows.prospects.get(r.prospect_uuid);
      if (!prospect || prospect.deleted) return 'This prospect is not known.';
    }
    if (kind === 'todos' && (String(r.title ?? '').trim().length < 2 || String(r.title).length > 200)) return 'The to-do is not valid.';
    if (kind === 'memos' && (String(r.body ?? '').trim().length < 1 || String(r.body).length > 5000)) return 'The note is not valid.';
    if (kind === 'tasks') {
      if (!REP_TASK_STATUSES.includes(r.status)) return 'The status is not valid.';
      if (r.status === 'blocked' && !String(r.rep_note ?? '').trim()) return 'Tell the manager why you cannot do it.';
      if (String(r.rep_note ?? '').length > 500) return 'The note is too long.';
    }
    if (kind === 'bug_reports') {
      if (!BUG_AREAS.includes(r.area)) return 'The place is not valid.';
      if (String(r.body ?? '').trim().length < 10 || String(r.body).length > 1000) return 'The report is too short or too long.';
    }
    if (kind === 'reports') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.report_date ?? '')) return 'The day is not valid.';
      if (String(r.notes ?? '').length > 2000) return 'The notes are too long.';
    }
    if (kind === 'calls') {
      if (!['incoming', 'outgoing', 'missed'].includes(r.direction)) return 'The direction is not valid.';
      if (!/^\+[0-9]{8,15}$/.test(r.number ?? '')) return 'The number is not valid.';
      if (!Number.isInteger(r.duration_seconds) || r.duration_seconds < 0 || r.duration_seconds > 86_400) return 'The duration is not valid.';
    }
    return null;
  }

  addPosition(name) {
    const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (clean.length < 2 || clean.length > 60 || !/^[\p{L}\p{N} &/().,'-]+$/u.test(clean)) return { name: clean, status: 'rejected', code: 'INVALID', message: 'A position is 2 to 60 letters or digits.' };
    if (this.positions.some((p) => p.toLowerCase() === clean.toLowerCase())) return { name: clean, status: 'duplicate' };
    this.positions.push(clean);
    return { name: clean, status: 'accepted' };
  }

  push(userId, body) {
    if (this.failPushWith) return error(this.failPushWith, 'SERVER_ERROR', 'Server error.');
    this.onPush?.(body);

    const results = { ...Object.fromEntries(KINDS.map((k) => [k, []])), positions: [], deleted: Object.fromEntries(DELETABLE.map((k) => [k, []])) };

    for (const kind of KINDS) {
      if (kind === 'routes' && this.ignoresPlanning) continue; // an office without routes does not know the key: no answer for it
      for (const [index, r] of (body[kind] ?? []).entries()) {
        const bad = this.validate(kind, r);
        if (bad) { results[kind].push({ uuid: r?.uuid ?? null, index, status: 'rejected', code: 'INVALID', message: bad }); continue; }

        if (kind === 'tasks') {
          const task = this.rows.tasks.get(r.uuid);
          if (!task || task.owner !== userId) { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'NOT_ALLOWED', message: 'This task is not yours.' }); continue; }
          if (task.deleted || task.data.status === 'cancelled') { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'LOCKED', message: 'The manager cancelled this task.' }); continue; }
          if (task.data.rep_updated_at && Date.parse(task.data.rep_updated_at) >= Date.parse(r.rep_updated_at)) { results[kind].push({ uuid: r.uuid, index, status: 'duplicate' }); continue; }

          task.data = { ...task.data, status: r.status, rep_note: r.rep_note ?? '', rep_updated_at: r.rep_updated_at, version: task.data.version + 1, updated_at: new Date().toISOString() };
          task.rev = ++this.rev;
          results[kind].push({ uuid: r.uuid, index, status: 'accepted' });
          continue;
        }

        const row = this.rows[kind].get(r.uuid);
        const shared = SHARED.has(kind);
        if (row && !shared && row.owner !== userId) { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'UUID_TAKEN', message: 'This id cannot be used.' }); continue; }
        if (row?.deleted) { results[kind].push({ uuid: r.uuid, index, status: 'duplicate' }); continue; }
        // v1.21: ANY rep may change the category of a prospect; from a rep who did not add it the office takes only the category
        // v1.22: ANY rep adds people; from a rep who did not add the prospect the office also takes the people THAT REP added (their own code), and
        // keeps everybody else's as they are, so nobody removes or changes a person another rep (or the office) put there
        const hasCodes = (r.people ?? []).some((p) => 'added_by_code' in p);
        if (kind === 'prospects' && row && row.owner !== userId && ('category' in r || hasCodes) && !this.ignoresCategory) {
          if (Date.parse(row.data.updated_at) >= Date.parse(r.updated_at)) { results[kind].push({ uuid: r.uuid, index, status: 'duplicate' }); continue; }
          const me = this.userById(userId).code;
          const isMine = (p) => String(p.added_by_code ?? '').toUpperCase() === me;
          const people = hasCodes ? [...(row.data.people ?? []).filter((p) => !isMine(p)), ...r.people.filter(isMine)] : row.data.people;
          if (people.length > 10) { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'INVALID', message: 'A prospect holds at most 10 people.' }); continue; }
          row.data = { ...row.data, ...('category' in r ? { category: r.category ?? null } : {}), people, updated_at: r.updated_at };
          row.rev = ++this.rev;
          results[kind].push({ uuid: r.uuid, index, status: 'accepted' });
          continue;
        }
        // the pool is shared to read; only the rep who added a client or a person changes it
        if (row && shared && row.owner !== userId) { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'NOT_ALLOWED', message: 'Only the person who added it can change this.' }); continue; }
        if (row && LOGS.has(kind)) { results[kind].push({ uuid: r.uuid, index, status: 'duplicate' }); continue; }
        if (kind === 'product_requests' && !(String(r.body ?? '').trim().length >= 3 && String(r.product_name ?? '').trim().length >= 2)) {
          results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'INVALID', message: 'The request is too short.' });
          continue;
        }
        if (!row && kind === 'reports' && [...this.rows.reports.values()].some((x) => x.owner === userId && x.data.report_date === r.report_date)) {
          results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'INVALID', message: 'A report for this day was already sent.' });
          continue;
        }
        if (row && Date.parse(row.data.updated_at) >= Date.parse(r.updated_at)) { results[kind].push({ uuid: r.uuid, index, status: 'duplicate' }); continue; }
        if (row && kind === 'expenses' && row.data.status !== 'pending') { results[kind].push({ uuid: r.uuid, index, status: 'rejected', code: 'LOCKED', message: 'Already reviewed.' }); continue; }

        const old = row?.data ?? {};
        const data = { ...r, has_bill: r.has_bill === true && this.bills.has(r.uuid) };
        if (kind === 'enquiries' && this.ignoresSource) delete data.source;
        if (kind === 'enquiries' && this.ignoresLead) for (const f of LEAD_FIELDS) delete data[f];
        // a phone that sends none of the lead keys (older than v1.15) never wipes what the office holds
        if (kind === 'enquiries' && !this.ignoresLead) for (const f of LEAD_FIELDS) if (!(f in r) && f in old) data[f] = old[f];
        if (this.ignoresLocation && kind === 'clients') for (const f of ['lat', 'lng', 'location_accuracy_m', 'location_at']) delete data[f];
        if (this.ignoresLocation && kind === 'meetings') for (const f of ['checkin_at', 'checkin_lat', 'checkin_lng', 'checkin_accuracy_m', 'has_selfie']) delete data[f];
        if (kind === 'meetings' && this.ignoresPlanning) for (const f of MEETING_FIELDS) delete data[f];
        if (kind === 'prospects' && this.ignoresCategory) for (const f of ['category', 'industry', 'pitch']) delete data[f]; // an office before v1.21
        if (kind === 'expenses') Object.assign(data, { status: old.status ?? 'pending', reviewed_at: old.reviewed_at ?? null, reject_reason: old.reject_reason ?? null });
        this.rows[kind].set(r.uuid, { owner: row?.owner ?? userId, assignedTo: row?.assignedTo ?? userId, data, rev: ++this.rev, deleted: false });
        results[kind].push({ uuid: r.uuid, index, status: 'accepted' });

        if (kind === 'contacts' && r.position) this.addPosition(r.position);
      }
    }

    for (const name of body.positions ?? []) results.positions.push({ uuid: null, index: results.positions.length, ...this.addPosition(name) });

    for (const kind of DELETABLE) {
      for (const uuid of body.deleted?.[kind] ?? []) {
        const row = this.rows[kind].get(uuid);
        if (!row || row.deleted) { results.deleted[kind].push({ uuid, index: 0, status: 'accepted' }); continue; }
        if (row.owner !== userId) {
          results.deleted[kind].push(SHARED.has(kind) ? { uuid, index: 0, status: 'rejected', code: 'NOT_ALLOWED', message: 'Only the person who added it can delete this.' } : { uuid, index: 0, status: 'accepted' });
          continue;
        }
        if (kind === 'expenses' && row.data.status !== 'pending') { results.deleted[kind].push({ uuid, index: 0, status: 'rejected', code: 'LOCKED', message: 'Already reviewed.' }); continue; }
        row.deleted = true;
        row.rev = ++this.rev;
        if (kind === 'clients') {
          for (const person of this.rows.contacts.values()) if (person.data.client_uuid === uuid && !person.deleted) { person.deleted = true; person.rev = ++this.rev; }
        }
        results.deleted[kind].push({ uuid, index: 0, status: 'accepted' });
      }
    }

    return json(200, { results, server_time: new Date().toISOString() });
  }

  shape(kind, row) {
    const out = { ...row.data, deleted: row.deleted };
    if (kind === 'expenses') out.has_bill = this.bills.has(row.data.uuid);
    if (kind === 'meetings' && row.data.checkin_at) {
      out.has_selfie = this.selfies.has(row.data.uuid);
      const client = this.rows.clients.get(row.data.client_uuid)?.data;
      out.checkin_distance_m = client && client.lat != null ? haversine(client, { lat: row.data.checkin_lat, lng: row.data.checkin_lng }) : null; // the office works it out itself
    }
    if (kind === 'clients' || kind === 'contacts' || kind === 'prospects' || kind === 'prospect_notes') {
      const added = this.userById(row.owner);
      Object.assign(out, { created_by_code: added?.code ?? null, created_by_name: added?.name ?? null });
    }
    if (kind === 'prospects') out.people = (out.people ?? []).map((p) => ({ ...p, added_by_code: p.added_by_code ?? '', added_by_name: [...this.users.values()].find((u) => u.code === String(p.added_by_code ?? '').toUpperCase())?.name ?? '' }));
    if (kind === 'clients') {
      const works = this.userById(row.assignedTo);
      Object.assign(out, { assigned_to_code: works?.code ?? null, assigned_to_name: works?.name ?? null });
    }
    return out;
  }

  pull(userId, since) {
    const out = { has_more: false };
    const from = since ? Number(since) : 0;
    let capped = null;

    for (const kind of KINDS.filter((k) => !NOT_PULLED.has(k) && !(k === 'routes' && this.ignoresPlanning))) {
      const rows = [...this.rows[kind].values()].filter((r) => (SHARED.has(kind) ? this.canSee(kind, r, userId) : r.owner === userId) && r.rev >= from && !(kind === 'prospect_notes' && this.rows.prospects.get(r.data.prospect_uuid)?.deleted)).sort((a, b) => a.rev - b.rev);
      const page = rows.slice(0, this.limit);
      if (rows.length > this.limit) { capped = Math.min(capped ?? Infinity, page.at(-1).rev); out.has_more = true; }
      out[kind] = page.map((r) => this.shape(kind, r));
    }

    out.positions = [...this.positions];
    if (this.restrictPool) out.scope = this.scope(userId);
    out.cursor = String(capped ?? this.rev);
    out.server_time = new Date().toISOString();
    return json(200, out);
  }

  // The office opens a Google Maps link and reads the place (here: a short link always means the same shop in Jaipur).
  resolveMapLink({ text }) {
    this.mapLinkAsked = (this.mapLinkAsked ?? 0) + 1;
    if (/maps\.app\.goo\.gl\/ok/.test(String(text))) return json(200, { lat: 26.9124, lng: 75.7873, name: 'Agarwal Brothers' });
    return error(404, 'NOT_FOUND', 'Could not find the place in this link.');
  }

  open(clientUuid, userId) {
    if (!this.opened.has(clientUuid)) this.opened.set(clientUuid, new Set());
    this.opened.get(clientUuid).add(userId);
  }

  close(clientUuid, userId) {
    this.opened.get(clientUuid)?.delete(userId);
  }

  clientSeen(row, userId) {
    return row.owner === userId || row.assignedTo === userId || Boolean(this.opened.get(row.data.uuid)?.has(userId));
  }

  canSee(kind, row, userId) {
    if (!this.restrictPool) return true;
    if (kind === 'clients') return this.clientSeen(row, userId);
    if (kind === 'contacts') {
      const client = row.data.client_uuid ? this.rows.clients.get(row.data.client_uuid) : null;
      return (row.owner === userId || Boolean(client && this.clientSeen(client, userId)));
    }
    return true;
  }

  scope(userId) {
    const ids = (kind) => [...this.rows[kind].values()].filter((r) => !r.deleted && this.canSee(kind, r, userId)).map((r) => r.data.uuid).sort().join(',');
    return `${ids('clients')}|${ids('contacts')}`;
  }

  uploadSelfie(userId, { meeting_uuid: uuid, data_base64: data }) {
    const row = this.rows.meetings.get(uuid);
    if (!row || row.owner !== userId) return error(404, 'NOT_FOUND', 'This meeting is not on the server yet.');
    if (!/^[A-Za-z0-9+/=]+$/.test(data ?? '')) return error(422, 'INVALID', 'Not a picture.');

    this.selfies.set(uuid, data);
    row.rev = ++this.rev;
    return json(200, { status: 'stored' });
  }

  upload(userId, { expense_uuid: uuid, data_base64: data }) {
    const row = this.rows.expenses.get(uuid);
    if (!row || row.owner !== userId) return error(404, 'NOT_FOUND', 'This expense is not on the server yet.');
    if (row.data.status !== 'pending') return error(409, 'LOCKED', 'Already reviewed.');
    if (!/^[A-Za-z0-9+/=]+$/.test(data ?? '')) return error(422, 'INVALID', 'Not a picture.');

    this.bills.set(uuid, data);
    row.rev = ++this.rev;
    return json(200, { status: 'stored' });
  }
}

function haversine(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const x = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(x)));
}
