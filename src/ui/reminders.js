import { h, icon } from './dom.js';
import { confirmDialog, toast } from './kit.js';

// Follow-up reminders on the phone (Leads). The rep is told in plain words what happens before Android asks for its permission.

export async function askRemindersOn(app) {
  const ok = await confirmDialog({
    title: 'Turn on reminders?',
    text: 'Your phone shows a short notice for a follow-up that is due, one hour before a planned meeting, at 5:30 pm to send today\'s report, and when the office approves or rejects an expense. Notices never name a client. Android will ask for permission next.',
    yes: 'Continue',
    danger: false,
  });
  if (!ok) return null;

  const state = await app.enableReminders();
  toast(state === 'on' ? 'Reminders are on.' : 'Android did not allow notifications. You can allow them in the phone settings.');
  return state;
}

export async function askRemindersOff(app) {
  const ok = await confirmDialog({ title: 'Turn off reminders?', text: 'The phone stops reminding you (follow-ups, meetings, the daily report, expense decisions). Your data stays in the app.', yes: 'Turn off', danger: false });
  if (!ok) return null;

  await app.disableReminders();
  return 'off';
}

// A card for the top of the Leads tab while the rep has not decided yet. Fills `box` (nothing when there is nothing to say).
export async function fillReminderPrompt(app, box) {
  const state = await app.reminderState();
  if (state !== 'unset' && state !== 'denied') return box.replaceChildren();

  box.replaceChildren(h('div', { class: 'card pad lead-prompt' },
    h('p', { class: 'muted small grow' }, state === 'denied'
      ? 'Notifications are blocked. Allow them in the phone settings (Apps, AB Sales, Notifications) to get reminders.'
      : 'Get a notice for follow-ups, meetings (1 hour before), the daily report (5:30 pm) and expense decisions.'),
    state === 'unset' ? h('button', { class: 'btn primary small-btn', onclick: async () => { await askRemindersOn(app); await fillReminderPrompt(app, box); } }, icon('alarm', 16), 'Turn on') : null));
}
