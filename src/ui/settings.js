import logoUrl from '../../assets/ab-logo.png';
import * as rules from '../core/rules.js';
import { ValidationError } from '../data/store.js';
import { pinInput } from './auth.js';
import { h, icon } from './dom.js';
import { allJson, clientsCsv, expensesCsv, meetingsCsv } from './export.js';
import { confirmDialog, dialog, openPage, toast } from './kit.js';
import { askTurnOff, askTurnOn } from './calls.js';
import { askRemindersOff, askRemindersOn } from './reminders.js';
import { openBugReport } from './bug-report.js';
import { officeSettings } from './office.js';
import { getChoice, setChoice } from './theme.js';

const row = (iconName, title, sub, onclick, { danger = false } = {}) =>
  h('button', { class: 'item', onclick },
    h('span', { class: 'tile-icon', style: danger ? { color: 'var(--al-ink)' } : null }, icon(iconName, 20)),
    h('span', { class: 'grow' },
      h('span', { class: 'title', style: danger ? { color: 'var(--al-ink)' } : null }, title),
      sub ? h('span', { class: 'sub' }, sub) : null));

const group = (label, ...children) => h('div', { class: 'group' }, h('p', { class: 'eyebrow' }, label), ...children);

// System / Light / Dark. The choice is applied at once and remembered (see ui/theme.js).
function appearance() {
  const options = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']];
  const el = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Appearance' });

  const draw = () => {
    const current = getChoice();
    el.replaceChildren(...options.map(([value, label]) => h('button', {
      type: 'button', role: 'radio', 'aria-checked': String(value === current),
      onclick() {
        setChoice(value);
        draw();
      },
    }, label)));
  };
  draw();

  return group('Appearance', el, h('p', { class: 'muted small', style: { marginTop: '8px' } }, 'System follows your phone\'s light or dark setting.'));
}

// The last block of Settings: the app, who made it, and which version this is.
function aboutCard() {
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

  return h('div', { class: 'card pad about' },
    h('img', { class: 'logo-img about-logo', src: logoUrl, alt: 'Agarwal Brothers' }),
    h('p', { class: 'about-name' }, 'Agarwal Brothers Sales'),
    h('p', { class: 'muted small' }, 'Developed by Ayush Sharma'),
    h('p', { class: 'muted small' }, `Version ${version}`));
}

export function openSettings(app) {
  const profile = app.store.profile;
  const cleanups = [];

  async function exportFile(name, build, mime) {
    const ok = await confirmDialog({
      title: 'Share this file?',
      text: 'The file is NOT locked with your PIN. Anyone who gets it can read it. Share it only with your manager or office.',
      yes: 'Share',
      danger: false,
    });
    if (!ok) return;

    try {
      await app.platform.shareFile(name, build(app.store), mime);
    } catch {
      toast('The file could not be shared.');
    }
  }

  async function changePin() {
    const oldPin = pinInput('Old PIN');
    const newPin = pinInput('New PIN');
    const again = pinInput('New PIN again');
    const error = h('p', { class: 'err', role: 'alert' });

    await dialog({
      title: 'Change PIN',
      content: h('div', { class: 'stack' }, oldPin, newPin, again, error),
      buttons: [
        { label: 'Cancel', value: false },
        {
          label: 'Change',
          primary: true,
          async onclick(event, finish) {
            const problem = rules.pin(newPin.value) ?? (newPin.value !== again.value ? 'The two new PINs are not the same.' : null);
            if (problem) return void (error.textContent = problem);

            event.target.disabled = true;
            try {
              if (await app.changePin(oldPin.value, newPin.value)) {
                toast('PIN changed.');
                finish(true);
              } else {
                error.textContent = 'The old PIN is wrong.';
                event.target.disabled = false;
              }
            } catch (e) {
              error.textContent = e instanceof ValidationError ? e.message : 'Could not change the PIN.';
              event.target.disabled = false;
            }
          },
        },
      ],
    });
  }

  async function erase() {
    const typed = h('input', { class: 'input', type: 'text', autocomplete: 'off', autocapitalize: 'characters', placeholder: 'ERASE', 'aria-label': 'Type ERASE to confirm' });
    const yes = await dialog({
      title: 'Erase all data?',
      content: h('div', { class: 'stack' },
        h('p', { class: 'muted' }, 'All expenses, bill photos, clients and meetings on this phone will be deleted for ever. Export first if you need them.'),
        typed),
      buttons: [
        { label: 'Cancel', value: false },
        {
          label: 'Erase',
          danger: true,
          onclick(event, finish) {
            if (typed.value.trim() === 'ERASE') finish(true);
            else toast('Type the word ERASE to confirm.');
          },
        },
      ],
    });

    if (yes) await app.eraseEverything();
  }

  // On / off for matching the call history with the clients (the Calls tab explains it)
  function callMatchingCard() {
    const card = h('div', { class: 'card' });

    const draw = async () => {
      const state = await app.callMatchingState();
      card.replaceChildren(row('phone', 'Call matching', state === 'on' ? 'On: client calls show on the Calls card on Home.' : state === 'denied' ? 'Android did not allow it. Tap to try again.' : 'Off: your call history is not read.', async () => {
        if (state === 'on') await askTurnOff(app);
        else await askTurnOn(app);
        draw();
      }));
    };

    draw();
    return card;
  }

  // On / off for the follow-up reminders of the Leads tab (the phone shows a notice at the time the rep set)
  function reminderCard() {
    const card = h('div', { class: 'card' });

    const draw = async () => {
      const state = await app.reminderState();
      const text = state === 'on' ? 'On: follow-ups, meetings (1 hour before), daily report (5:30 pm), expense decisions.' : state === 'denied' ? 'Android did not allow notifications. Tap to try again.' : 'Off: no reminder notices.';
      card.replaceChildren(row('alarm', 'Reminders', text, async () => {
        if (state === 'on') await askRemindersOff(app);
        else await askRemindersOn(app);
        draw();
      }));
    };

    draw();
    return card;
  }

  openPage({
    title: 'Settings',
    onClose: () => cleanups.forEach((fn) => fn()),
    body: h('div', null,
      profile ? h('div', { class: 'card' }, h('div', { class: 'item', style: { border: 0, cursor: 'default' } },
        h('span', { class: 'avatar' }, profile.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('')),
        h('span', { class: 'grow' }, h('span', { class: 'title' }, profile.name), h('span', { class: 'sub' }, `Employee code ${profile.employee_code}`)))) : null,

      appearance(),

      group('Office', officeSettings(app, (fn) => cleanups.push(fn))),

      app.platform.callLog?.available ? group('Calls', callMatchingCard()) : null,

      app.platform.reminders?.available ? group('Reminders', reminderCard()) : null,

      group('Help', h('div', { class: 'card' },
        row('alert', 'Report a bug', 'Something not working? Tell the office.', () => openBugReport(app)))),

      group('Export', h('div', { class: 'card' },
        row('share', 'Expenses (CSV)', null, () => exportFile('expenses.csv', expensesCsv, 'text/csv')),
        row('share', 'Clients (CSV)', null, () => exportFile('clients.csv', clientsCsv, 'text/csv')),
        row('share', 'Meetings (CSV)', null, () => exportFile('meetings.csv', meetingsCsv, 'text/csv')),
        row('share', 'Everything (JSON)', 'For the office system. Bill photos are not included.', () => exportFile('ab-sales-export.json', allJson, 'application/json')))),

      group('Security', h('div', { class: 'card' },
        row('key', 'Change PIN', null, changePin),
        row('lock', 'Lock now', null, () => app.lock()))),

      group('Privacy', h('div', { class: 'card pad muted small' },
        'This app saves your expenses, bill photos, clients and meetings on this phone only, encrypted and locked with your PIN. ',
        'It does not read your messages or contacts. Your location is read only at the moment you tap a button to check in at a client, and never in the background. Your call history is read only if you turn on call matching, and then only calls with numbers saved in your clients are kept. If you turn on reminders, the phone itself shows short notices (a follow-up due, a meeting in one hour, the 5:30 pm daily report, an expense decision); a notice never names a client. Only after you connect to the office, it sends your expenses, bill photos, clients, prospects, meetings and bug reports to the office over a secure connection, and nothing else. A bug report holds only what you type, the place you pick and the app version. ',
        'The app locks itself after a minute in the background, and hides its screen in the recent-apps list.')),

      group('Danger zone', h('div', { class: 'card' }, row('trash', 'Erase all data', 'Deletes everything on this phone and starts again.', erase, { danger: true }))),

      aboutCard()),
  });
}
