import { fromBase64, toBase64 } from '../security/crypto.js';
import { CLEANERS, cleanGuide, decide, keepPendingBill, keepPendingCheckin } from './merge.js';
import { SyncError } from './http.js';

// Keeps the phone and the office in step. The rules that make it safe to run again and again, at any time, on any network:
//  - the phone is the source of the rep's records (it writes first, offline is fine); the office decides only the status
//    of an expense, and that decision always wins on the phone;
//  - every record carries its own UUID, so sending twice never makes two (the office answers "duplicate");
//  - a record is marked "sent" only after the office accepted exactly that version; edits made while a push was on its
//    way stay "not sent" and go in the next round;
//  - a delete is remembered until the office has heard of it;
//  - nothing the office sends is trusted blindly (see merge.js);
//  - one sync at a time; a change during a sync starts one more right after it.

const PUSH_ROUNDS = 10;
const PULL_PAGES = 30;
const BILLS_PER_RUN = 15;

// The order matters: a client is sent before the people at it. Calls are a log: they are sent, never deleted.
export const KINDS = [
  { kind: 'expense', wire: 'expenses' },
  { kind: 'client', wire: 'clients' },
  { kind: 'contact', wire: 'contacts' },
  { kind: 'meeting', wire: 'meetings' },
  { kind: 'route', wire: 'routes', optional: true }, // only sent when there is something: an office that has no routes yet never sees the key
  { kind: 'enquiry', wire: 'enquiries' },
  { kind: 'call', wire: 'calls', log: true },
  { kind: 'report', wire: 'reports', log: true },
  { kind: 'note', wire: 'product_requests', log: true }, // a rep asks for a note in the product guide: only ever sent
  { kind: 'script', wire: 'scripts' }, // the rep's own pitch for a product: private, comes back on a new phone
  // v1.19 (all three "optional": an office that does not know them yet never sees the keys). A prospect is sent before the calls to it.
  { kind: 'prospect', wire: 'prospects', optional: true }, // the shared prospecting pool
  { kind: 'prospectnote', wire: 'prospect_notes', log: true, optional: true }, // a call to a prospect: sent once, never changed or deleted
  { kind: 'bug', wire: 'bug_reports', log: true, optional: true }, // a rep's bug report: only ever sent
  // v1.20: the rep's private to-do list and notes (come back on a new phone), and the tasks of the manager (they come down; only status and note go up)
  { kind: 'todo', wire: 'todos', optional: true },
  { kind: 'memo', wire: 'memos', optional: true },
  { kind: 'task', wire: 'tasks', log: true, optional: true },
];
const TASK_FILES_PER_RUN = 6;

const wireOf = {
  expense: (r) => ({
    uuid: r.id, category: r.category, amount_paise: r.amount_paise, expense_date: r.expense_date, note: r.note, work_area: r.work_area, bill_type: r.bill_type,
    has_bill: r.has_bill, updated_at: r.updated_at,
  }),
  client: (r) => ({
    uuid: r.id, name: r.name, company: r.company, phone: r.phone, city: r.city, notes: r.notes, updated_at: r.updated_at,
    lat: r.lat, lng: r.lng, location_accuracy_m: r.location_accuracy_m, location_at: r.location_at,
  }),
  contact: (r) => ({ uuid: r.id, client_uuid: r.client_id, name: r.name, position: r.position, phone: r.phone, email: r.email, notes: r.notes, updated_at: r.updated_at }),
  meeting: (r) => ({
    uuid: r.id, client_uuid: r.client_id, client_name: r.client_name, contact_uuids: r.contact_ids, meeting_at: r.meeting_at, purpose: r.purpose,
    discussion: r.discussion, outcome: r.outcome, next_followup_at: r.next_followup_at, updated_at: r.updated_at,
    // planning fields: only for a meeting that was planned (an old-style meeting, and an office that does not know them, never see them)
    // the check-in (spot + selfie flag): only when there is one; the selfie itself is uploaded after the record
    ...(r.checkin_at ? {
      checkin_at: r.checkin_at, checkin_lat: r.checkin_lat, checkin_lng: r.checkin_lng, checkin_accuracy_m: r.checkin_accuracy_m, has_selfie: r.has_selfie,
    } : {}),
    ...(r.prospect_id ? { prospect_uuid: r.prospect_id } : {}), // a visit planned to a prospect (v1.19); never sent for any other meeting
    ...(r.status !== 'done' || r.scheduled_at ? {
      status: r.status, scheduled_at: r.scheduled_at, ended_at: r.ended_at, route_uuid: r.route_id, result: r.result, moved_from: r.moved_from, time_manual: r.time_manual,
    } : {}),
  }),
  route: (r) => ({
    uuid: r.id, date: r.date, title: r.title, area: r.area, start_time: r.start_time, overnight: r.overnight, stops_order: r.stops_order, updated_at: r.updated_at,
  }),
  enquiry: (r) => ({
    uuid: r.id, client_uuid: r.client_id, client_name: r.client_name, contact_uuid: r.contact_id, contact_name: r.contact_name, status: r.status,
    items: r.items, opened_at: r.opened_at, next_followup_at: r.next_followup_at, closed_at: r.closed_at, timeline: r.timeline, updated_at: r.updated_at,
    source: r.source ?? null, // null is sent too: that is how a cleared "came through" reaches the office (an office that does not know the field ignores it)
    // the follow-up layer (v1.15), sent the same way: null / '' travel too, an office that does not know the fields ignores them
    lead_status: r.lead_status ?? null, lead_remark: r.lead_remark || null, last_followup_at: r.last_followup_at ?? null,
  }),
  report: (r) => ({
    uuid: r.id, report_date: r.report_date, notes: r.notes, tomorrow_plan: r.tomorrow_plan, issues: r.issues, figures: r.figures,
    submitted_at: r.submitted_at, updated_at: r.updated_at,
  }),
  note: (r) => ({ uuid: r.id, product_uuid: r.product_id, product_name: r.product_name, body: r.body, updated_at: r.updated_at }),
  script: (r) => ({ uuid: r.id, product_uuid: r.product_id, product_name: r.product_name, title: r.title, body: r.body, updated_at: r.updated_at }),
  prospect: (r) => ({
    uuid: r.id, name: r.name, territory: r.territory, address: r.address, source: r.source ?? null, notes: r.notes, updated_at: r.updated_at,
    category: r.category ?? null, industry: r.industry ?? '', pitch: r.pitch ?? '', // v1.21 (an office before it ignores the keys)
    people: r.people.map((p) => ({ name: p.name, position: p.position, phone: p.phone, email: p.email, linkedin: p.linkedin, added_by_code: p.added_by_code ?? '' })), // added_by_code: v1.22
  }),
  prospectnote: (r) => ({ uuid: r.id, prospect_uuid: r.prospect_id, outcome: r.outcome, remark: r.remark, next_followup_at: r.next_followup_at, updated_at: r.updated_at, created_at: r.created_at }),
  bug: (r) => ({ uuid: r.id, area: r.area, body: r.body, app_version: r.app_version, updated_at: r.updated_at }),
  todo: (r) => ({ uuid: r.id, title: r.title, done: r.done, done_at: r.done_at, due_date: r.due_date, updated_at: r.updated_at }),
  memo: (r) => ({ uuid: r.id, title: r.title, body: r.body, updated_at: r.updated_at }),
  task: (r) => ({ uuid: r.id, status: r.status, rep_note: r.rep_note, rep_updated_at: r.rep_updated_at, updated_at: r.updated_at }), // nothing else of a task is ever sent
  call: (r) => ({
    uuid: r.id, direction: r.direction, number: r.number, client_uuid: r.client_id, contact_uuid: r.contact_id, client_name: r.client_name,
    contact_name: r.contact_name, started_at: r.started_at, duration_seconds: r.duration_seconds, updated_at: r.updated_at,
  }),
};

export class SyncEngine {
  #store;
  #http;
  #listeners = new Set();
  #busy = false;
  #again = false;
  #timer = null;
  #stopUser = null;
  #stopped = false;
  #lastRun = null;
  #idle = Promise.resolve();
  #idleDone = null;

  constructor({ store, http, appVersion = '', deviceModel = '', clock = () => new Date(), autoDelayMs = 4000 }) {
    this.autoDelayMs = autoDelayMs;
    this.#store = store;
    this.#http = http;
    this.appVersion = appVersion;
    this.deviceModel = deviceModel;
    this.clock = clock;
  }

  // ---- what the screens read ------------------------------------------------------------

  /** { linked, connected, needsSignIn, busy, account, lastSyncAt, lastError, pending, refused } */
  get status() {
    const s = this.#store.syncState ?? {};

    return {
      linked: Boolean(s.linked),
      connected: Boolean(s.token),
      needsSignIn: Boolean(s.linked && !s.token),
      busy: this.#busy,
      account: s.account ?? null,
      lastSyncAt: s.last_sync_at ?? null,
      lastError: s.last_error ?? null,
      pending: this.#store.unsyncedCount,
      refused: this.#store.refused,
    };
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit() {
    for (const listener of [...this.#listeners]) listener(this.status);
  }

  // ---- life ------------------------------------------------------------------------------

  /** Starts watching the person's changes: a save or a delete schedules a sync a few seconds later. */
  start() {
    this.#stopped = false;
    this.#stopUser = this.#store.onUserChange(() => this.schedule());
  }

  // Resolves when no sync is running (a sync that was already on its way finishes first: it writes nothing once stop() was called).
  whenIdle() {
    return this.#idle;
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#stopUser?.();
    this.#listeners.clear();
  }

  schedule(delay = this.autoDelayMs) {
    if (this.#stopped || !this.status.connected) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.syncNow(), delay);
  }

  // ---- connect / sign out --------------------------------------------------------------------

  /**
   * Signs in to the office. Returns the account { name, employee_code, phone }. Throws SyncError (wrong password ...).
   * `confirm(account)` may ask the person before anything is saved; answering no signs the new token out again and
   * throws SyncError('CANCELLED').
   */
  async connect({ login, password, confirm = null }) {
    const answer = await this.#http.post('/auth/login', { login, password, app_version: this.appVersion, device_model: this.deviceModel });

    if (confirm && !(await confirm(answer.account))) {
      try {
        await this.#http.post('/auth/logout', {}, { token: answer.token });
      } catch {
        // offline again: the token simply expires on the server
      }
      throw new SyncError('CANCELLED', 'Cancelled.');
    }

    const before = this.#store.syncState;
    const sameAccount = before?.account?.employee_code && before.account.employee_code === answer.account?.employee_code;

    await this.#store.saveSyncState({
      linked: true,
      token: answer.token,
      expires_at: answer.expires_at ?? null,
      account: answer.account,
      cursor: sameAccount ? (before.cursor ?? null) : null, // another account starts from the beginning
      last_error: null,
    });
    this.#emit();

    return answer.account;
  }

  /** Signs out of the office (the phone's own data stays). The office is told on a best-effort basis. */
  async signOut() {
    const token = this.#store.syncState?.token;

    if (token) {
      try {
        await this.#http.post('/auth/logout', {}, { token });
      } catch {
        // offline: the token simply expires on the server
      }
    }

    await this.#store.saveSyncState({ token: null, last_error: null });
    this.#emit();
  }

  // ---- one sync ------------------------------------------------------------------------------

  async syncNow() {
    if (this.#stopped || !this.status.connected) return this.#lastRun;
    if (this.#busy) {
      this.#again = true;
      return this.#lastRun;
    }

    this.#busy = true;
    this.#idle = new Promise((resolve) => (this.#idleDone = resolve));
    clearTimeout(this.#timer);
    this.#emit();

    const summary = { pushed: 0, refused: 0, pulled: 0, billsUp: 0, billsDown: 0, fullPull: false };

    try {
      await this.#push(summary);
      await this.#uploadBills(summary);
      await this.#uploadSelfies(summary);
      await this.#pull(summary);
      await this.#pullGuide();
      await this.#downloadBills(summary);
      await this.#downloadSelfies(summary);
      await this.#downloadTaskFiles(summary);

      await this.#store.saveSyncState({ last_sync_at: this.clock().toISOString(), last_error: null });
    } catch (error) {
      await this.#fail(error);
    } finally {
      this.#busy = false;
      this.#lastRun = summary;
      this.#idleDone?.();
      this.#emit();

      if (this.#again && !this.#stopped) {
        this.#again = false;
        this.schedule(1000);
      }
    }

    return summary;
  }

  // What went wrong, in words a rep understands. The token is dropped only when the office says it is no good.
  async #fail(error) {
    const code = error instanceof SyncError ? error.code : 'UNKNOWN';
    let patch;

    if (code === 'UNAUTHENTICATED') patch = { token: null, last_error: 'Please sign in to the office again.' };
    else if (code === 'ACCOUNT_INACTIVE') patch = { token: null, last_error: 'Your account is switched off. Please contact your manager.' };
    else if (code === 'TOO_MANY_REQUESTS') patch = { last_error: 'The office is busy. It will try again in a minute.' };
    else if (code === 'OFFLINE') patch = { last_error: 'Could not reach the office. It will try again later.' };
    else patch = { last_error: error instanceof SyncError ? error.message : 'Sync stopped because of an unexpected problem.' };

    try {
      await this.#store.saveSyncState(patch);
    } catch {
      // the app was locked while the sync ran: nothing to record
    }
  }

  // ---- push ------------------------------------------------------------------------------------

  async #push(summary) {
    const limit = 300;

    for (let round = 0; round < PUSH_ROUNDS; round++) {
      const sent = {};
      const body = { app_version: this.appVersion, device_model: this.deviceModel, deleted: {} };
      let any = false;

      for (const { kind, wire, log, optional } of KINDS) {
        sent[kind] = this.#store.dirty(kind).slice(0, limit);
        const gone = log ? [] : this.#store.tombstones.filter((t) => t.kind === kind).slice(0, limit);
        sent[`${kind}:deleted`] = gone;
        if (!optional || sent[kind].length) body[wire] = sent[kind].map(wireOf[kind]);
        if (!log && (!optional || gone.length)) body.deleted[wire] = gone.map((t) => t.id);
        any ||= sent[kind].length > 0 || gone.length > 0;
      }

      // new positions typed on this phone join the shared list
      const positions = this.#store.pendingPositions.slice(0, 50);
      if (positions.length) body.positions = positions;
      any ||= positions.length > 0;
      if (!any) return;

      const answer = await this.#http.post('/sync/push', body, { token: this.#token() });
      let progressed = 0;

      if (positions.length) {
        // accepted, duplicate or refused: either way the office has answered, so it is not sent again
        await this.#store.clearPendingPositions(positions);
        progressed++;
      }

      for (const { kind, wire } of KINDS) {
        const results = new Map((answer.results?.[wire] ?? []).map((r) => [r.uuid, r]));

        for (const record of sent[kind]) {
          const result = results.get(record.id);

          if (result?.status === 'accepted' || result?.status === 'duplicate') {
            await this.#store.markSynced(kind, record.id, record.updated_at);
            summary.pushed++;
            progressed++;
          } else if (result?.status === 'rejected' && ['LOCKED', 'NOT_ALLOWED'].includes(result.code)) {
            // the office already decided on it, or it is somebody else's record: take the office's version
            await this.#store.markSynced(kind, record.id, record.updated_at);
            summary.fullPull = true;
            progressed++;
          } else if (result?.status === 'rejected' && ['INVALID', 'UUID_TAKEN'].includes(result.code)) {
            await this.#store.markRefused(kind, record.id, record.updated_at, result.message);
            summary.refused++;
            progressed++;
          }
          // anything else (SERVER_ERROR, no answer): stays "not sent" and is tried in the next sync
        }

        const deletes = new Map((answer.results?.deleted?.[wire] ?? []).map((r) => [r.uuid, r]));

        for (const tomb of sent[`${kind}:deleted`]) {
          const result = deletes.get(tomb.id);

          if (result?.status === 'accepted' || (result?.status === 'rejected' && ['LOCKED', 'INVALID', 'NOT_ALLOWED'].includes(result.code))) {
            await this.#store.clearTombstone(kind, tomb.id);
            if (['LOCKED', 'NOT_ALLOWED'].includes(result.code)) summary.fullPull = true; // the office keeps it: bring it back
            progressed++;
          }
        }
      }

      if (!progressed) return; // nothing changed this round: do not loop on a problem
    }
  }

  // ---- bill photos ---------------------------------------------------------------------------------

  async #uploadBills(summary) {
    const waiting = this.#store.expenses.filter((e) => e.has_bill && !e.bill_synced && e.synced).slice(0, BILLS_PER_RUN);

    for (const expense of waiting) {
      const bytes = await this.#store.billFor(expense.id);
      if (!bytes) {
        await this.#store.markBillSynced(expense.id); // the photo is gone from the phone: nothing to send
        continue;
      }

      try {
        await this.#http.post('/uploads/bill', { expense_uuid: expense.id, data_base64: toBase64(bytes) }, { token: this.#token() });
        await this.#store.markBillSynced(expense.id);
        summary.billsUp++;
      } catch (error) {
        if (error instanceof SyncError && ['LOCKED', 'INVALID', 'PAYLOAD_TOO_LARGE', 'VALIDATION_FAILED'].includes(error.code)) {
          await this.#store.markBillSynced(expense.id); // the office will never take it: stop trying
        } else if (!(error instanceof SyncError && error.code === 'NOT_FOUND')) {
          throw error; // offline, expired token ...: the whole sync reports it
        }
      }
    }
  }

  // The selfie of a check-in goes after its meeting (the office must know the meeting first), like a bill photo.
  async #uploadSelfies(summary) {
    const waiting = this.#store.meetings.filter((m) => m.has_selfie && !m.selfie_synced && m.synced).slice(0, BILLS_PER_RUN);

    for (const meeting of waiting) {
      const bytes = await this.#store.selfieFor(meeting.id);
      if (!bytes) {
        await this.#store.markSelfieSynced(meeting.id);
        continue;
      }

      try {
        await this.#http.post('/uploads/selfie', { meeting_uuid: meeting.id, data_base64: toBase64(bytes) }, { token: this.#token() });
        await this.#store.markSelfieSynced(meeting.id);
        summary.billsUp++;
      } catch (error) {
        if (error instanceof SyncError && ['LOCKED', 'INVALID', 'PAYLOAD_TOO_LARGE', 'VALIDATION_FAILED', 'NOT_FOUND'].includes(error.code)) {
          await this.#store.markSelfieSynced(meeting.id); // the office will never take it (or does not know selfies yet): stop trying
        } else {
          throw error;
        }
      }
    }
  }

  async #downloadSelfies(summary) {
    const missing = this.#store.meetings.filter((m) => m.has_selfie && m.selfie_synced).slice(0, 200);
    let n = 0;

    for (const meeting of missing) {
      if (n >= BILLS_PER_RUN) break;
      if (await this.#store.hasSelfieData(meeting.id)) continue;
      n++;

      try {
        const answer = await this.#http.get(`/meetings/${meeting.id}/selfie`, { token: this.#token() });
        await this.#store.saveSelfieFromServer(meeting.id, fromBase64(String(answer.data_base64 ?? '')));
        summary.billsDown++;
      } catch (error) {
        if (!(error instanceof SyncError && ['NOT_FOUND', 'INVALID'].includes(error.code))) throw error;
      }
    }
  }

  // The files of the manager's tasks (a quotation request comes with the specs, a picture, a sheet): fetched once, kept encrypted on the phone.
  async #downloadTaskFiles(summary) {
    let n = 0;

    for (const task of this.#store.tasks) {
      if (task.status === 'cancelled') continue;

      for (const file of task.files) {
        if (n >= TASK_FILES_PER_RUN) return;
        if (await this.#store.hasTaskFile(task.id, file.id)) continue;
        n++;

        try {
          const answer = await this.#http.get('/tasks/' + task.id + '/files/' + file.id, { token: this.#token() });
          await this.#store.saveTaskFileFromServer(task.id, file.id, fromBase64(String(answer.data_base64 ?? '')));
          summary.billsDown++;
        } catch (error) {
          if (!(error instanceof SyncError && ['NOT_FOUND', 'INVALID'].includes(error.code))) throw error;
        }
      }
    }
  }

  async #downloadBills(summary) {
    const missing = [];
    for (const expense of this.#store.expenses) {
      if (expense.has_bill && expense.bill_synced && !(await this.#store.hasBillData(expense.id))) missing.push(expense);
      if (missing.length >= BILLS_PER_RUN) break;
    }

    for (const expense of missing) {
      try {
        const answer = await this.#http.get(`/expenses/${expense.id}/bill`, { token: this.#token() });
        await this.#store.saveBillFromServer(expense.id, fromBase64(String(answer.data_base64 ?? '')));
        summary.billsDown++;
      } catch (error) {
        // a photo the phone could not get is not fatal: the expense stays readable without it
        if (!(error instanceof SyncError && ['NOT_FOUND', 'INVALID'].includes(error.code))) throw error;
      }
    }
  }

  // ---- pull ---------------------------------------------------------------------------------------

  async #pull(summary, again = false) {
    // A phone that was updated from a version without the shared client pool holds a cursor that is later than the pool's older rows:
    // it asks for everything once ("pool_v2"), then goes on from the cursor.
    const full = summary.fullPull || !this.#store.syncState?.pool_v2;
    let since = full ? null : (this.#store.syncState?.cursor ?? null);
    // A full pull is the whole list of what this rep may see: whatever else is stored (a client the manager closed for them) is dropped.
    const seen = full ? { client: new Set(), contact: new Set() } : null;

    for (let page = 0; page < PULL_PAGES; page++) {
      const answer = await this.#http.get('/sync/pull', { token: this.#token(), query: since ? { since } : {} });
      if (this.#stopped) return; // signed out or switched while the answer was on its way: it belongs to nobody now
      const deleting = new Set(this.#store.tombstones.map((t) => `${t.kind}:${t.id}`));

      for (const { kind, wire } of KINDS) {
        for (const incoming of answer[wire] ?? []) {
          if (seen?.[kind] && typeof incoming?.uuid === 'string') seen[kind].add(incoming.uuid);
          if (await this.#merge(kind, incoming, deleting)) summary.pulled++;
        }
      }

      if (Array.isArray(answer.positions)) await this.#store.setPositionsFromServer(answer.positions);

      since = typeof answer.cursor === 'string' ? answer.cursor : since;
      await this.#store.saveSyncState({ cursor: since });

      if (answer.has_more !== true) {
        if (!this.#store.syncState?.pool_v2) await this.#store.saveSyncState({ pool_v2: true });

        if (seen) {
          for (const kind of ['client', 'contact']) await this.#store.pruneAbsent(kind, seen[kind]);
        }

        // The office tells which clients and people this rep may see (a fingerprint). When it changed since the last time (access given or taken
        // away), fetch the whole list once so what is no longer open is dropped. An office that sends none is left alone.
        if (typeof answer.scope === 'string') {
          const changed = answer.scope !== this.#store.syncState?.scope;
          await this.#store.saveSyncState({ scope: answer.scope });
          if (changed && !seen && !again) {
            summary.fullPull = true;
            await this.#pull(summary, true);
          }
        }
        return;
      }
    }
  }

  // The product guide: the phone says which version it holds, the office answers "unchanged" or sends the whole list.
  async #pullGuide() {
    try {
      const known = this.#store.guideVersion;
      const answer = await this.#http.get('/products', { token: this.#token(), query: known ? { version: known } : {} });
      if (this.#stopped || answer?.unchanged === true) return;

      const guide = cleanGuide(answer);
      if (guide) await this.#store.setGuideFromServer(guide);
    } catch (error) {
      // an office that has no guide yet must not make every sync look broken
      if (!(error instanceof SyncError && error.code === 'NOT_FOUND')) throw error;
    }
  }

  async #merge(kind, incoming, deleting) {
    const id = typeof incoming?.uuid === 'string' ? incoming.uuid : null;
    if (this.#stopped || !id || deleting.has(`${kind}:${id}`)) return false; // the person deleted it and the office has not heard yet

    const local = this.#store.getRecord(kind, id);

    if (incoming.deleted === true) {
      if (local && local.synced) {
        await this.#store.removeFromServer(kind, id);
        return true;
      }
      return false;
    }

    let cleaned = CLEANERS[kind](incoming);
    if (!cleaned) return false;

    const action = decide(kind, local, cleaned);
    if (action === 'keep') return false;

    // a task: the office's version wins, but a status the rep set that is not sent yet is kept (and still goes up)
    if (kind === 'task' && local && !local.synced) {
      cleaned = { ...cleaned, status: local.status, rep_note: local.rep_note, rep_updated_at: local.rep_updated_at, updated_at: local.updated_at };
      await this.#store.putFromServer('task', cleaned, null, true);
      return true;
    }
    if (kind === 'expense') cleaned = keepPendingBill(local, cleaned);
    if (kind === 'meeting') cleaned = keepPendingCheckin(local, cleaned);
    // an office from before v1.19 sends no prospect link: it must not wipe the one the rep planned
    if (kind === 'meeting' && !('prospect_uuid' in incoming) && local?.prospect_id) cleaned = { ...cleaned, prospect_id: local.prospect_id };
    // an office that does not know exact locations sends no such key: it must not wipe the spot the rep gave
    if (kind === 'client' && !('lat' in incoming) && local?.lat !== null && local?.lat !== undefined) cleaned = { ...cleaned, lat: local.lat, lng: local.lng, location_accuracy_m: local.location_accuracy_m, location_at: local.location_at, location_source: local.location_source };
    // an office that does not know "came through" yet sends no such key: it must not wipe what the rep chose (null sent on purpose does)
    if (kind === 'enquiry' && !('source' in incoming) && local?.source) cleaned = { ...cleaned, source: local.source };
    // the same for the follow-up layer: an office from before v1.15 sends none of these keys and must not wipe the rep's status, remark or last contact
    if (kind === 'enquiry' && !('lead_status' in incoming) && local) cleaned = { ...cleaned, lead_status: local.lead_status ?? null, lead_remark: local.lead_remark ?? '', last_followup_at: local.last_followup_at ?? null };
    // an office from before v1.21 sends no category: it must not wipe the category, industry and pitch kept on the phone
    if (kind === 'prospect' && !('category' in incoming) && local) cleaned = { ...cleaned, category: local.category ?? null, industry: local.industry ?? '', pitch: local.pitch ?? '' };
    await this.#store.putFromServer(kind, cleaned);
    return true;
  }

  // A link copied from Google Maps -> the exact place. The office opens the link (only Google Maps addresses) and reads it.
  // -> { lat, lng, name } or throws SyncError (OFFLINE when the office cannot be reached, NOT_FOUND when the link has no place).
  async resolveMapLink(text) {
    const answer = await this.#http.post('/tools/resolve-map-link', { text: String(text ?? '').slice(0, 1500) }, { token: this.#token() });
    const lat = Number(answer?.lat);
    const lng = Number(answer?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new SyncError('NOT_FOUND', 'No place in this link.');

    return { lat, lng, name: typeof answer?.name === 'string' ? answer.name.slice(0, 120) : null };
  }

  #token() {
    const token = this.#store.syncState?.token;
    if (!token) throw new SyncError('UNAUTHENTICATED', 'Please sign in to the office again.');
    return token;
  }
}
