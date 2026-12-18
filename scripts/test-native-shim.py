"""
End-to-end test of the store build WITHOUT a phone.
Loads www/ in Chrome with Capacitor's real Android native-bridge.js and a fake
native layer that pretends to be a Colmi ring + Preferences store. Checks:
  consent gate, BLE connect via the shim, live HR from ring packets,
  storage mirroring, export, and delete-all.
Run: python3 scripts/test-native-shim.py   (after `npm run build`)
"""
import http.server, threading, functools, json, sys, pathlib
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
WWW = ROOT / "www"
BRIDGE = (ROOT / "node_modules/@capacitor/android/capacitor/src/main/assets/native-bridge.js").read_text()

FAKE = r"""
(() => {
  const SVC='6e40fff0-b5a3-f393-e0a9-e50e24dcca9e', RX='6e400002-b5a3-f393-e0a9-e50e24dcca9e', TX='6e400003-b5a3-f393-e0a9-e50e24dcca9e';
  const listeners = {};            // eventName -> callbackId
  window.__prefs = {};             // fake Preferences store
  window.__writes = [];
  const reply = (call, data, extra={}) => setTimeout(() => window.Capacitor.fromNative(Object.assign(
      {callbackId: call.callbackId, pluginId: call.pluginId, methodName: call.methodName, success: true, data}, extra)), 5);
  const emit = (event, data) => { const id = listeners[event]; if (id) window.Capacitor.fromNative({callbackId:id, pluginId:'BluetoothLe', methodName:'addListener', success:true, data, save:true}); };
  const pkt = (bytes) => { const p = new Array(16).fill(0); bytes.forEach((b,i)=>p[i]=b); p[15]=p.slice(0,15).reduce((a,b)=>a+b,0)&255; return p.map(b=>b.toString(16).padStart(2,'0')).join(''); };
  window.androidBridge = { postMessage(json) {
    const c = JSON.parse(json), o = c.options || {};
    (window.__calls = window.__calls || []).push(c.pluginId + '.' + c.methodName);
    if (c.methodName === 'addListener') { listeners[o.eventName] = c.callbackId; return; }
    if (c.methodName === 'removeListener') return;
    if (c.pluginId === 'Preferences') {
      if (c.methodName === 'keys') return reply(c, {keys: Object.keys(__prefs)});
      if (c.methodName === 'get') return reply(c, {value: o.key in __prefs ? __prefs[o.key] : null});
      if (c.methodName === 'set') { __prefs[o.key] = o.value; return reply(c, {}); }
      if (c.methodName === 'remove') { delete __prefs[o.key]; return reply(c, {}); }
      if (c.methodName === 'clear') { window.__prefs = {}; return reply(c, {}); }
    }
    if (c.pluginId === 'BluetoothLe') {
      switch (c.methodName) {
        case 'isEnabled': return reply(c, {value: true});
        case 'requestDevice': return reply(c, {deviceId: 'AA:BB:CC:DD:EE:FF', name: 'R02_TEST'});
        case 'getServices': return reply(c, {services: [{uuid: SVC, characteristics: [
            {uuid: RX, properties: {write:true, writeWithoutResponse:true, notify:false, read:false}, descriptors: []},
            {uuid: TX, properties: {notify:true, write:false, writeWithoutResponse:false, read:false}, descriptors: []}]}]});
        case 'write': case 'writeWithoutResponse': {
          __writes.push(o.value);
          const bytes = o.value.match(/../g).map(h=>parseInt(h,16));
          if (bytes[0] === 0x69 && bytes[1] === 0x01)   // start/continue realtime HR → ring answers 72 bpm
            setTimeout(() => emit(`notification|${o.deviceId}|${SVC}|${TX}`, {value: pkt([0x69, 0x01, 0x00, 72])}), 20);
          if (bytes[0] === 0x69 && bytes[1] === 0x03)   // SpO2 → 97 %
            setTimeout(() => emit(`notification|${o.deviceId}|${SVC}|${TX}`, {value: pkt([0x69, 0x03, 0x00, 97])}), 20);
          return reply(c, {});
        }
        default: return reply(c, {});
      }
    }
    if (c.pluginId === 'Filesystem' && c.methodName === 'writeFile') return reply(c, {uri: 'file:///cache/' + o.path});
    if (c.pluginId === 'Filesystem' && c.methodName === 'readdir') return reply(c, {files: []});
    if (c.pluginId === 'Share') { window.__shared = o; return reply(c, {}); }
    reply(c, {});
  }};
})();
"""
HEADERS = r"""
(() => {
window.Capacitor = window.Capacitor || {};
const P = (n, ms) => ({name: n, methods: ms.map(m => ({name: m, rtype: m === 'addListener' ? 'callback' : 'promise'}))});
window.Capacitor.PluginHeaders = [
  P('BluetoothLe', ['initialize','isEnabled','requestEnable','requestDevice','connect','disconnect','getServices','read','write','writeWithoutResponse','startNotifications','stopNotifications','openBluetoothSettings','openAppSettings','addListener','removeListener','removeAllListeners']),
  P('Preferences', ['get','set','remove','clear','keys','configure','migrate','removeOld']),
  P('Filesystem', ['writeFile','readdir','deleteFile','addListener','removeAllListeners']),
  P('Share', ['share','canShare']),
];
})();
"""

def main():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = functools.partial(Quiet, directory=str(WWW))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}/index.html"
    fails, errors = [], []
    def check(name, ok):
        print(("PASS " if ok else "FAIL ") + name); (None if ok else fails.append(name))

    with sync_playwright() as p:
        b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        page = b.new_page(viewport={"width": 390, "height": 844})
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda d: (print("  dialog:", d.message[:120]), d.accept()))
        page.on("console", lambda m: m.type in ("error","warning") and print("  console:", m.text[:160]))
        page.add_init_script(FAKE + HEADERS + BRIDGE + HEADERS)
        page.goto(url); page.wait_for_timeout(1200)

        check("shim installed (native mode)", page.evaluate("window.VITAL_NATIVE === true && !!navigator.bluetooth"))
        check("consent gate shown", page.is_visible("#consent"))
        check("continue disabled until both boxes", page.is_disabled("#consent-btn"))
        page.check("#consent-age"); page.check("#consent-terms")
        page.click("#consent-btn"); page.wait_for_timeout(300)
        check("consent accepted + hidden", not page.is_visible("#consent") and "vital_legal_consent" in page.evaluate("Object.keys(localStorage).join()"))
        page.wait_for_timeout(300)
        check("consent mirrored to native Preferences", "ls:vital_legal_consent" in page.evaluate("Object.keys(__prefs)"))
        check("AI coach hidden in native build", page.evaluate("getComputedStyle(document.getElementById('coach-card')).display") == "none")
        check("no Google Fonts / external requests in HTML", "fonts.googleapis" not in page.content())

        page.evaluate("localStorage.setItem('vital_ble_setup_seen','1')")
        page.evaluate("void connectRing()")
        try: page.wait_for_function("VS.hr === 72", timeout=15000)
        except Exception as e: print("  calls:", page.evaluate("__calls.slice(-15).join(' ')")); print("  diag:", page.evaluate("(document.getElementById('ble-diag')||{}).textContent")[:800])
        check("ring connected through native BLE shim", page.evaluate("VS.bleConnected === true"))
        check("live HR 72 parsed from ring packet", page.evaluate("VS.hr") == 72)
        check("app wrote Colmi commands via native write", page.evaluate("__writes.length") > 0)
        page.wait_for_timeout(19000)  # keepalive asks for SpO2 every ~18 s
        check("SpO2 97 parsed", page.evaluate("VS.spo2") == 97)

        page.evaluate("saveToStorage()"); page.wait_for_timeout(300)
        check("health history mirrored to Preferences", any(k.startswith("ls:vital_v3") for k in page.evaluate("Object.keys(__prefs)")))

        # WebView storage wiped by the OS → restored from native copy on next launch
        snap = page.evaluate("JSON.stringify(__prefs)")
        page2 = b.new_page()
        page2.on("pageerror", lambda e: errors.append("p2: " + str(e)))
        page2.add_init_script(FAKE + f"window.__prefs = {snap};" + HEADERS + BRIDGE + HEADERS)
        page2.goto(url.replace("127.0.0.1", "localhost")); page2.wait_for_timeout(2500)
        check("data restored after WebView wipe", page2.evaluate("!!localStorage.getItem('vital_legal_consent')") and not page2.is_visible("#consent"))
        page2.close()

        page.evaluate("VitalNative.exportData()"); page.wait_for_timeout(500)
        check("export opens share sheet with file", "vital-export" in (page.evaluate("window.__shared && window.__shared.url") or ""))

        page.evaluate("openLegal('privacy')"); page.wait_for_timeout(500)
        check("privacy policy opens in app", "Privacy Policy" in page.frame_locator("#legal-frame").locator("h1").inner_text())
        page.evaluate("closeLegal()")

        page.evaluate("VitalNative.deleteAllData()"); page.wait_for_timeout(500)
        check("delete-all wipes native mirror", page.evaluate("Object.keys(__prefs).length") == 0)
        check("delete-all wipes WebView storage", page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('vital')).length") == 0)
        page.evaluate("localStorage.setItem('vital_legal_consent', '{}')")
        page.evaluate("vitalDeleteAllData()"); page.wait_for_timeout(2500)
        check("consent asked again after wipe", page.is_visible("#consent"))
        page.screenshot(path="/tmp/vital-consent.png")
        b.close()
    srv.shutdown()
    real_errors = [e for e in errors if "ResizeObserver" not in e]
    check("no uncaught page errors", not real_errors)
    for e in real_errors: print("  error:", e)
    sys.exit(1 if fails else 0)

if __name__ == "__main__":
    main()
