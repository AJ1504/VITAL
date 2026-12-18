// vital ○ — native bridge for the Capacitor (iOS / Android) build.
//
// The app (index.html) was written against Web Bluetooth + localStorage.
// This file runs BEFORE the app script and:
//   1. Provides navigator.bluetooth backed by @capacitor-community/bluetooth-le
//      (real CoreBluetooth / Android BLE — no Bluefy, no browser).
//   2. Mirrors every localStorage write into @capacitor/preferences
//      (UserDefaults / SharedPreferences) so the OS can't silently purge data
//      the way it can purge WebView storage, and restores it on launch.
//   3. Exposes VitalNative.exportData() / deleteAllData() for Settings.
// Nothing here talks to a server. All data stays on the device.

import { Capacitor } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { Preferences } from '@capacitor/preferences';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

const NATIVE = Capacitor.isNativePlatform();
let activeDevice = null; // current BLE ring (native only)
window.VITAL_NATIVE = NATIVE;
if (NATIVE) document.documentElement.classList.add('native', 'native-' + Capacitor.getPlatform());

/* ─────────────────────────── 1. Durable storage ─────────────────────────── */

const PREFIX = 'ls:'; // namespace inside Preferences
const ls = window.localStorage;
const _set = Storage.prototype.setItem;
const _remove = Storage.prototype.removeItem;
const _clear = Storage.prototype.clear;

if (NATIVE) {
  Storage.prototype.setItem = function (k, v) {
    _set.call(this, k, v);
    if (this === ls) Preferences.set({ key: PREFIX + k, value: String(v) }).catch(() => {});
  };
  Storage.prototype.removeItem = function (k) {
    _remove.call(this, k);
    if (this === ls) Preferences.remove({ key: PREFIX + k }).catch(() => {});
  };
  Storage.prototype.clear = function () {
    _clear.call(this);
    if (this === ls) clearMirror();
  };

  // Restore: if the WebView store was wiped but the native copy exists,
  // copy it back and reload once. Also back-fill the native copy from any
  // existing WebView data (first launch after this update).
  (async () => {
    try {
      const { keys } = await Preferences.keys();
      const mirrored = keys.filter((k) => k.startsWith(PREFIX));
      if (ls.length === 0 && mirrored.length > 0) {
        for (const k of mirrored) {
          const { value } = await Preferences.get({ key: k });
          if (value !== null) _set.call(ls, k.slice(PREFIX.length), value);
        }
        if (!sessionStorage.getItem('vital_restored')) {
          sessionStorage.setItem('vital_restored', '1');
          location.reload();
        }
        return;
      }
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (!mirrored.includes(PREFIX + k)) {
          await Preferences.set({ key: PREFIX + k, value: ls.getItem(k) });
        }
      }
    } catch (e) {
      console.warn('vital: storage mirror init failed', e);
    }
  })();
}

async function clearMirror() {
  const { keys } = await Preferences.keys();
  await Promise.all(keys.filter((k) => k.startsWith(PREFIX)).map((key) => Preferences.remove({ key })));
}

function snapshot() {
  const out = {};
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (!k.startsWith('vital')) continue;
    let v = ls.getItem(k);
    try { v = JSON.parse(v); } catch (e) { /* keep string */ }
    out[k] = v;
  }
  return out;
}

window.VitalNative = {
  isNative: NATIVE,
  platform: Capacitor.getPlatform(),

  // Export all on-device data as a JSON file the user can save or send.
  async exportData() {
    const json = JSON.stringify({ app: 'vital', exportedAt: new Date().toISOString(), data: snapshot() }, null, 2);
    const name = 'vital-export-' + new Date().toISOString().slice(0, 10) + '.json';
    if (!NATIVE) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      a.download = name;
      a.click();
      return;
    }
    const res = await Filesystem.writeFile({ path: name, data: json, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: 'vital data export', url: res.uri });
  },

  // Erase everything: WebView storage, native mirror, BLE link.
  async deleteAllData() {
    try { if (activeDevice) await BleClient.disconnect(activeDevice.id); } catch (e) {}
    _clear.call(ls);
    try { sessionStorage.clear(); } catch (e) {}
    if (NATIVE) await clearMirror();
    try {
      const { files } = await Filesystem.readdir({ path: '', directory: Directory.Cache });
      await Promise.all(files.filter((f) => f.name.startsWith('vital-export')).map((f) =>
        Filesystem.deleteFile({ path: f.name, directory: Directory.Cache })));
    } catch (e) {}
  },

  async openBluetoothSettings() {
    try { await BleClient.openBluetoothSettings(); } catch (e) { try { await BleClient.openAppSettings(); } catch (_) {} }
  },
};

/* ─────────────────────────── 2. Web Bluetooth shim ──────────────────────── */

if (NATIVE) {
  const ALIASES = {
    heart_rate: 0x180d, battery_service: 0x180f, device_information: 0x180a,
    heart_rate_measurement: 0x2a37, battery_level: 0x2a19, body_sensor_location: 0x2a38,
  };
  const uuid = (u) => {
    if (typeof u === 'number') return toUUID(u);
    if (ALIASES[u]) return toUUID(ALIASES[u]);
    u = String(u).toLowerCase();
    if (/^[0-9a-f]{4}$/.test(u)) return toUUID(parseInt(u, 16));
    return u;
  };
  const toUUID = (n) => '0000' + n.toString(16).padStart(4, '0') + '-0000-1000-8000-00805f9b34fb';
  const toDataView = (v) => {
    if (v instanceof DataView) return v;
    if (v instanceof ArrayBuffer) return new DataView(v);
    if (ArrayBuffer.isView(v)) return new DataView(v.buffer, v.byteOffset, v.byteLength);
    if (Array.isArray(v)) return new DataView(Uint8Array.from(v).buffer);
    throw new TypeError('vital shim: unsupported BLE value');
  };
  const domErr = (msg, name = 'NetworkError') => { const e = new Error(msg); e.name = name; return e; };

  let initPromise = null;
  const ensureInit = () => (initPromise ||= BleClient.initialize({ androidNeverForLocation: true }));

  class Characteristic extends EventTarget {
    constructor(service, c) {
      super();
      this.service = service;
      this.uuid = c.uuid.toLowerCase();
      this.properties = { ...c.properties };
      this.value = null;
      this._notifying = false;
    }
    get _ids() { return [this.service.device.id, this.service.uuid, this.uuid]; }
    async readValue() {
      this.value = await BleClient.read(...this._ids);
      return this.value;
    }
    async writeValueWithResponse(v) { await BleClient.write(...this._ids, toDataView(v)); }
    async writeValueWithoutResponse(v) {
      if (this.properties.writeWithoutResponse) await BleClient.writeWithoutResponse(...this._ids, toDataView(v));
      else await BleClient.write(...this._ids, toDataView(v));
    }
    async writeValue(v) {
      if (this.properties.write) await BleClient.write(...this._ids, toDataView(v));
      else await BleClient.writeWithoutResponse(...this._ids, toDataView(v));
    }
    async startNotifications() {
      if (this._notifying) {
        // Re-subscribe cleanly (the app does this on reconnect).
        try { await BleClient.stopNotifications(...this._ids); } catch (e) {}
      }
      await BleClient.startNotifications(...this._ids, (dv) => {
        this.value = dv;
        this.dispatchEvent(new Event('characteristicvaluechanged'));
      });
      this._notifying = true;
      return this;
    }
    async stopNotifications() {
      this._notifying = false;
      await BleClient.stopNotifications(...this._ids);
      return this;
    }
  }

  class Service {
    constructor(device, s) {
      this.device = device;
      this.uuid = s.uuid.toLowerCase();
      this.isPrimary = true;
      this._raw = s;
      this._chars = new Map();
    }
    _wrap(c) {
      const id = c.uuid.toLowerCase();
      if (!this._chars.has(id)) this._chars.set(id, new Characteristic(this, c));
      return this._chars.get(id);
    }
    async getCharacteristic(u) {
      const id = uuid(u);
      const c = this._raw.characteristics.find((x) => x.uuid.toLowerCase() === id);
      if (!c) throw domErr('No Characteristics matching UUID ' + id + ' found in Service.', 'NotFoundError');
      return this._wrap(c);
    }
    async getCharacteristics(u) {
      const list = u ? this._raw.characteristics.filter((x) => x.uuid.toLowerCase() === uuid(u)) : this._raw.characteristics;
      return list.map((c) => this._wrap(c));
    }
  }

  class Gatt {
    constructor(device) { this.device = device; this.connected = false; this._services = null; }
    async connect() {
      await ensureInit();
      await BleClient.connect(this.device.id, () => {
        this.connected = false;
        this._services = null;
        this.device.dispatchEvent(new Event('gattserverdisconnected'));
      });
      this.connected = true;
      this._services = null;
      return this;
    }
    disconnect() {
      this.connected = false;
      BleClient.disconnect(this.device.id).catch(() => {});
    }
    async _load() {
      if (!this.connected) throw domErr('GATT Server is disconnected.');
      if (!this._services) {
        const raw = await BleClient.getServices(this.device.id);
        this._services = raw.map((s) => new Service(this.device, s));
      }
      return this._services;
    }
    async getPrimaryService(u) {
      const id = uuid(u);
      const s = (await this._load()).find((x) => x.uuid === id);
      if (!s) throw domErr('No Services matching UUID ' + id + ' found in Device.', 'NotFoundError');
      return s;
    }
    async getPrimaryServices(u) {
      const all = await this._load();
      return u ? all.filter((x) => x.uuid === uuid(u)) : all;
    }
  }

  class Device extends EventTarget {
    constructor(d) {
      super();
      this.id = d.deviceId;
      this.name = d.name || 'Ring';
      this.gatt = new Gatt(this);
    }
  }

  window.__vitalActiveDevice = () => activeDevice;

  const bluetooth = {
    async getAvailability() {
      try { await ensureInit(); return await BleClient.isEnabled(); } catch (e) { return false; }
    },
    async requestDevice(opts = {}) {
      await ensureInit();
      if (!(await BleClient.isEnabled())) {
        if (Capacitor.getPlatform() === 'android') {
          try { await BleClient.requestEnable(); } catch (e) {}
        }
        if (!(await BleClient.isEnabled())) {
          throw domErr('Bluetooth is turned off. Turn it on in Settings and try again.', 'NotFoundError');
        }
      }
      const req = { optionalServices: (opts.optionalServices || []).map(uuid) };
      if (opts.filters && !opts.acceptAllDevices) {
        const f = opts.filters[0] || {};
        if (f.services) req.services = f.services.map(uuid);
        if (f.namePrefix) req.namePrefix = f.namePrefix;
        if (f.name) req.name = f.name;
      }
      let d;
      try {
        d = await BleClient.requestDevice(req);
      } catch (e) {
        throw domErr(e && e.message ? e.message : 'User cancelled the requestDevice() chooser.', 'NotFoundError');
      }
      activeDevice = new Device(d);
      return activeDevice;
    },
    addEventListener() {}, removeEventListener() {},
  };

  Object.defineProperty(navigator, 'bluetooth', { value: bluetooth, configurable: true });
}
