import { LocalStoragePersist } from '../data/persist.js';

// The browser preview. Only for looking at the screens: browser storage cannot give the protection a phone gives
// (the "device secret" sits in the same place as the data), so the app shows a warning banner here.

class LocalSecrets {
  constructor(prefix = 'absales:secret:') {
    this.prefix = prefix;
  }
  async get(key) {
    return localStorage.getItem(this.prefix + key);
  }
  async set(key, value) {
    localStorage.setItem(this.prefix + key, value);
  }
  async remove(key) {
    localStorage.removeItem(this.prefix + key);
  }
  async clear() {
    for (const name of Object.keys(localStorage)) if (name.startsWith(this.prefix)) localStorage.removeItem(name);
  }
}

export async function createWebPlatform() {
  return {
    native: false,
    secrets: new LocalSecrets(),
    persist: new LocalStoragePersist(),

    // The browser has no call history. For looking at the screens only, a test page may put sample rows in globalThis.__AB_FAKE_CALLS__.
    callLog: {
      available: true,
      async status() {
        return globalThis.__AB_FAKE_CALLS__ ? 'granted' : 'denied';
      },
      async request() {
        return globalThis.__AB_FAKE_CALLS__ ? 'granted' : 'denied';
      },
      async recent({ sinceMs, limit }) {
        return (globalThis.__AB_FAKE_CALLS__ ?? []).filter((c) => c.date > sinceMs).slice(0, limit);
      },
    },

    // The browser has no local notifications. For looking at the screens only, a test page may set
    // globalThis.__AB_FAKE_NOTIFY__ = { permission: 'granted' | 'denied' | 'prompt', scheduled: [] }; schedule() then fills .scheduled.
    reminders: {
      get available() {
        return Boolean(globalThis.__AB_FAKE_NOTIFY__);
      },
      async permission() {
        return globalThis.__AB_FAKE_NOTIFY__?.permission ?? 'denied';
      },
      async request() {
        const fake = globalThis.__AB_FAKE_NOTIFY__;
        if (fake && fake.permission === 'prompt') fake.permission = fake.allow === false ? 'denied' : 'granted';
        return fake?.permission === 'granted' ? 'granted' : 'denied';
      },
      async schedule(list) {
        if (globalThis.__AB_FAKE_NOTIFY__) globalThis.__AB_FAKE_NOTIFY__.scheduled = list;
      },
      async cancelAll() {
        if (globalThis.__AB_FAKE_NOTIFY__) globalThis.__AB_FAKE_NOTIFY__.scheduled = [];
      },
      async notifyNow(n) {
        const fake = globalThis.__AB_FAKE_NOTIFY__;
        if (fake) fake.shown = [...(fake.shown ?? []), n];
      },
      onTap() {},
    },

    // For looking at the screens only: a test page may set globalThis.__AB_FAKE_LOCATION__ = { lat, lng, accuracy_m } (or { error: 'DENIED' }).
    async locate() {
      const fake = globalThis.__AB_FAKE_LOCATION__;
      if (!fake || fake.error) throw Object.assign(new Error('Location is not available in the browser preview.'), { code: fake?.error ?? 'OFF' });
      return { lat: fake.lat, lng: fake.lng, accuracy_m: fake.accuracy_m ?? 10 };
    },

    pickPhoto(source) {
      return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/jpeg,image/png,image/webp';
        if (source === 'camera') input.capture = 'environment';
        if (source === 'selfie') input.capture = 'user';

        input.addEventListener('change', async () => {
          const file = input.files?.[0];
          resolve(file ? new Uint8Array(await file.arrayBuffer()) : null);
        });
        input.addEventListener('cancel', () => resolve(null));
        input.click();
      });
    },

    // browser: download a file that came from the office
    async shareBytes(name, bytes, mime) {
      const url = URL.createObjectURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },

    // browser: download the file
    async shareFile(name, text, mime) {
      const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },

    async cleanExports() {},

    onAppState(listener) {
      document.addEventListener('visibilitychange', () => listener(document.visibilityState === 'visible'));
    },

    onBackButton() {},
  };
}
