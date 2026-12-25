/**
 * A small in-memory stand-in for the parts of the chrome.* API that Tab Napper
 * uses. It exists so the real background script can be imported and driven from
 * Node tests: seeding idle timers, sweeping, discarding, backing off.
 */

export function createChromeMock() {
  const state = {
    tabs: [],
    session: {},
    sync: {},
    discarded: [],
    badgeText: null,
    badgeColor: null,
    title: null,
    alarms: new Map(),
    menus: new Map(),
    listeners: {},
    dirtyTabs: new Set(),
    refuseDiscard: new Set(),
    noContentScript: new Set(),
    memory: { capacity: 16 * 1024 ** 3, availableCapacity: 4 * 1024 ** 3 },
    discardDelayMs: 0,
  };

  const addListener = (bucket, registry, name) => (fn) => {
    registry[bucket] = registry[bucket] || {};
    registry[bucket][name] = registry[bucket][name] || [];
    registry[bucket][name].push(fn);
  };

  const emit = (bucket, name, ...args) => {
    const list = state.listeners[bucket]?.[name] || [];
    return Promise.all(list.map((fn) => fn(...args)));
  };

  const chrome = {
    storage: {
      session: {
        async get(key) {
          if (key === null) return { ...state.session };
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) if (k in state.session) out[k] = state.session[k];
          return out;
        },
        async set(values) {
          Object.assign(state.session, structuredClone(values));
        },
      },
      sync: {
        async get(key) {
          if (key === null) return structuredClone(state.sync);
          const keys = Array.isArray(key) ? key : [key];
          const out = {};
          for (const k of keys) if (k in state.sync) out[k] = state.sync[k];
          return out;
        },
        async set(values) {
          Object.assign(state.sync, structuredClone(values));
        },
      },
    },

    tabs: {
      async query() {
        return state.tabs.map((tab) => ({ ...tab }));
      },
      async get(id) {
        const tab = state.tabs.find((item) => item.id === id);
        if (!tab) throw new Error(`No tab with id ${id}`);
        return { ...tab };
      },
      async discard(id) {
        const tab = state.tabs.find((item) => item.id === id);
        if (!tab) throw new Error('no such tab');
        if (tab.active) throw new Error('Cannot discard the active tab');
        if (state.refuseDiscard.has(id)) return; // Chrome silently refuses

        // Chrome resolves discard() before the flag is visible on the tab.
        const apply = () => {
          tab.discarded = true;
          state.discarded.push(id);
        };
        if (state.discardDelayMs > 0) setTimeout(apply, state.discardDelayMs);
        else apply();
      },
      async sendMessage(id, message) {
        if (state.noContentScript.has(id)) throw new Error('Receiving end does not exist');
        if (message?.type === 'tn:probe') return { dirty: state.dirtyTabs.has(id) };
        return undefined;
      },
      onActivated: { addListener: addListener('tabs', state.listeners, 'onActivated') },
      onCreated: { addListener: addListener('tabs', state.listeners, 'onCreated') },
      onUpdated: { addListener: addListener('tabs', state.listeners, 'onUpdated') },
      onRemoved: { addListener: addListener('tabs', state.listeners, 'onRemoved') },
    },

    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: { addListener: addListener('windows', state.listeners, 'onFocusChanged') },
      async update() {},
    },

    alarms: {
      async get(name) {
        return state.alarms.get(name) ?? null;
      },
      async create(name, info) {
        state.alarms.set(name, { name, ...info });
      },
      onAlarm: { addListener: addListener('alarms', state.listeners, 'onAlarm') },
    },

    action: {
      async setBadgeText({ text }) {
        state.badgeText = text;
      },
      async setBadgeBackgroundColor({ color }) {
        state.badgeColor = color;
      },
      async setBadgeTextColor({ color }) {
        state.badgeTextColor = color;
      },
      async setTitle({ title }) {
        state.title = title;
      },
    },

    contextMenus: {
      onShown: { addListener: addListener('menus', state.listeners, 'onShown') },
      onClicked: { addListener: addListener('menus', state.listeners, 'onClicked') },
      async removeAll() {
        state.menus.clear();
      },
      async create(props) {
        state.menus.set(props.id, props);
      },
      update(id, props, callback) {
        const menu = state.menus.get(id);
        if (menu) state.menus.set(id, { ...menu, ...props });
        if (callback) callback();
      },
    },

    commands: {
      onCommand: { addListener: addListener('commands', state.listeners, 'onCommand') },
    },

    scripting: {
      async executeScript() {},
    },

    system: {
      memory: {
        async getInfo() {
          return { ...state.memory };
        },
      },
    },

    runtime: {
      onInstalled: { addListener: addListener('runtime', state.listeners, 'onInstalled') },
      onStartup: { addListener: addListener('runtime', state.listeners, 'onStartup') },
      onMessage: { addListener: addListener('runtime', state.listeners, 'onMessage') },
      getManifest: () => ({ version: '1.0.0' }),
      async sendMessage() {
        return undefined;
      },
      openOptionsPage() {},
    },

    state,
    emit,
  };

  state.chrome = chrome;
  return chrome;
}

export function makeTab(overrides = {}) {
  return {
    id: 0,
    windowId: 1,
    index: 0,
    title: 'Tab',
    url: 'https://example.com/',
    status: 'complete',
    active: false,
    pinned: false,
    audible: false,
    discarded: false,
    autoDiscardable: true,
    groupId: -1,
    incognito: false,
    ...overrides,
  };
}
