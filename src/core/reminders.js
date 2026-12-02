// Follow-up reminders (v1.15): which notifications the phone should have scheduled, worked out from the leads. Pure functions.
//
// PRIVACY: the text is always the same and names nobody. A notification can show on the lock screen (and the app itself hides its
// screen with FLAG_SECURE), so a client's name must never be in it. The rep opens the app (PIN) and sees which lead it is.
import { isOpen } from './enquiry.js';
import { statusOf } from './meeting.js';

export const MAX_REMINDERS = 60;          // the soonest ones; the plan is made again whenever the leads change or the app opens
export const REMINDER_TITLE = 'AB Sales';
export const REMINDER_BODY = 'A follow-up is due. Open the Leads tab.';

// A stable positive 31-bit number for a record id (Android notification ids are ints). FNV-1a.
export function reminderId(uuid) {
  let hash = 0x811c9dc5;
  for (const ch of String(uuid)) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2_147_483_647 || 1;
}

// -> [{ id, at (ms), title, body }], soonest first: one per open enquiry that has a reminder still ahead
export function planReminders(enquiries, now = Date.now()) {
  const seen = new Set();
  const plan = [];

  for (const e of [...enquiries].sort((a, b) => Date.parse(a.next_followup_at ?? 0) - Date.parse(b.next_followup_at ?? 0))) {
    if (!isOpen(e.status) || !e.next_followup_at) continue;

    const at = Date.parse(e.next_followup_at);
    if (!Number.isFinite(at) || at <= now) continue;

    const id = reminderId(e.id);
    if (seen.has(id)) continue; // two records can (very rarely) share a number: the later one is skipped, it is still in the Leads tab
    seen.add(id);
    plan.push({ id, at, title: REMINDER_TITLE, body: REMINDER_BODY, tab: 'enquiries' });
    if (plan.length >= MAX_REMINDERS) break;
  }
  return plan;
}

export const MEETING_LEAD_MS = 3_600_000; // a planned meeting is announced one hour before it starts
export const MAX_MEETING_REMINDERS = 20;
export const REPORT_AT = { hour: 17, minute: 30 };
export const REPORT_DAYS = 7;             // the next days that already have their report reminder; the plan is made again whenever the app opens

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// "Meeting in 1 hour, at 3:30 PM": the time only, never the client (lock screen).
export function planMeetingReminders(meetings, now = Date.now()) {
  const plan = [];
  for (const m of [...meetings].sort((a, b) => Date.parse(a.meeting_at ?? 0) - Date.parse(b.meeting_at ?? 0))) {
    if (statusOf(m) !== 'planned') continue;

    const start = Date.parse(m.meeting_at);
    if (!Number.isFinite(start) || start - MEETING_LEAD_MS <= now) continue;

    const time = new Date(start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    plan.push({ id: reminderId(`meeting:${m.id}`), at: start - MEETING_LEAD_MS, title: REMINDER_TITLE, body: `Meeting in 1 hour, at ${time}. Open the Meetings tab.`, tab: 'meetings' });
    if (plan.length >= MAX_MEETING_REMINDERS) break;
  }
  return plan;
}

// 5:30 pm every day for the next week, except a day whose report is already sent.
export function planReportReminders(reports, now = Date.now()) {
  const sent = new Set(reports.filter((r) => r.submitted_at).map((r) => r.report_date));
  const plan = [];
  for (let i = 0; i < REPORT_DAYS; i++) {
    const when = new Date(now);
    when.setDate(when.getDate() + i);
    when.setHours(REPORT_AT.hour, REPORT_AT.minute, 0, 0);

    const day = dayKey(when);
    if (when.getTime() <= now || sent.has(day)) continue;
    plan.push({ id: reminderId(`report:${day}`), at: when.getTime(), title: REMINDER_TITLE, body: "Time to send today's report. Don't forget to send it from the Home tab.", tab: 'home' });
  }
  return plan;
}

// everything the phone should hold: lead follow-ups, meetings in an hour, the daily report
export const planAll = (store, now = Date.now()) => [...planReminders(store.enquiries, now), ...planMeetingReminders(store.meetings, now), ...planReportReminders(store.reports, now)];

// Two plans that mean the same thing have the same key (so the phone is only told when something changed).
export const planKey = (plan) => plan.map((r) => `${r.id}@${r.at}`).join('|');
