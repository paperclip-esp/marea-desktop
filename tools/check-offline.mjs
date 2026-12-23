// Checks «sin conexión de verdad» (Marea 0.26.2 and later) INSIDE the app, on Linux (WebKitGTK), through
// tauri-driver and WebKitWebDriver. See NOTES.md, "Offline" and "Testing locally".
//
// Needs: the app built (`npx tauri build --debug --no-bundle`), `tauri-driver` (cargo install tauri-driver) and
// WebKitWebDriver (package webkit2gtk-driver), Xvfb on DISPLAY, and Marea's development copy at MAREA (default
// http://localhost:8090/dev/, ana@example.com / supersecreta1) served by Apache, which this script stops and starts
// to take the server away. Run it inside `dbus-run-session`. It starts from an empty app profile.
//
//   DISPLAY=:99 dbus-run-session -- node tools/check-offline.mjs
//
// BEFORE=<another build of the app> also opens that build without a network first, to see what it does there
// (0.4.1 and earlier: their own offline screen, never the stored copy).
//
// What it checks, in order:
//   1. Online: the engine has a service worker, Marea registers it, its application ends up stored and the app
//      remembers it (settings.json). «Sin conexión» is turned on in Marea's settings. A second window of the same
//      Marea sees the same storage.
//   2. The app is quit and the server stopped: the app opens Marea from the stored copy (not its own offline
//      screen); what was read is there; a note written now waits in Marea's queue.
//   3. Quit again (the queue must survive) and the server back: the note reaches the server, once.
//   4. The stored copy is thrown away behind the app's back and the server stopped: the app tries, and comes back to
//      its own offline screen (never a blank page or the engine's error page).
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const BIN = resolve(process.env.BIN || 'src-tauri/target/debug/marea-desktop');
const MAREA = process.env.MAREA || 'http://localhost:8090/dev/';
const SHOTS = resolve(process.env.SHOTS || '/tmp/offline-shots');
const ID = 'es.paperclip.marea';
const DATA = join(homedir(), '.local/share', ID);
const SETTINGS = join(DATA, 'settings.json');
const DRIVER = 'http://127.0.0.1:4444';
const ORIGIN = new URL(MAREA).origin;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`);
}
const apache = (what) => execSync(`apachectl -k ${what}`, { stdio: 'ignore' });
const serverUp = async () => {
  try {
    return (await fetch(MAREA + 'api.php?a=boot')).ok;
  } catch {
    return false;
  }
};
async function setServer(up) {
  apache(up ? 'start' : 'stop');
  for (let i = 0; i < 40 && (await serverUp()) !== up; i++) await sleep(250);
  if ((await serverUp()) !== up) throw new Error('Apache did not ' + (up ? 'start' : 'stop'));
}

// ── WebDriver, by hand (no client library) ──
async function wd(method, path, body) {
  const res = await fetch(DRIVER + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.value || json).slice(0, 300)}`);
  return json.value;
}
let session = null;
async function launch(application = BIN) {
  const value = await wd('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application } } } });
  session = value.sessionId;
}
async function quit() {
  if (session) await wd('DELETE', `/session/${session}`).catch(() => {});
  session = null;
  await sleep(1500);
}
const url = () => wd('GET', `/session/${session}/url`);
/** Runs `body` (an async function body) in the page and returns its result. */
const run = (body, ...args) =>
  wd('POST', `/session/${session}/execute/async`, {
    script: `const done = arguments[arguments.length - 1]; (async (...a) => { ${body} })(...Array.from(arguments).slice(0, -1)).then((v) => done({ v }), (e) => done({ e: String(e) }));`,
    args,
  }).then((r) => {
    if (r && r.e) throw new Error(r.e);
    return r && r.v;
  });
async function waitFor(what, test, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await test();
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await sleep(500);
  }
  throw new Error(`${what}: not in ${ms / 1000} s (${JSON.stringify(last)})`);
}
async function shot(name) {
  mkdirSync(SHOTS, { recursive: true });
  const png = await wd('GET', `/session/${session}/screenshot`);
  writeFileSync(join(SHOTS, name + '.png'), Buffer.from(png, 'base64'));
}
const onMarea = async () => (await url()).startsWith(ORIGIN);
const settings = () => (existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf8')) : {});
// IndexedDB `marea-offline`: how many entries in each store
const countStores = () =>
  run(`return await new Promise((resolve) => {
    const open = indexedDB.open('marea-offline');
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result, out = {}, names = Array.from(db.objectStoreNames);
      if (!names.length) { resolve(out); return; }
      const tx = db.transaction(names, 'readonly');
      names.forEach((n) => { const r = tx.objectStore(n).count(); r.onsuccess = () => { out[n] = r.result; }; });
      tx.oncomplete = () => resolve(out);
    };
  });`);

const driver = spawn('tauri-driver', ['--port', '4444'], { stdio: ['ignore', 'ignore', 'inherit'] });
try {
  await sleep(1500);
  if (!(await serverUp())) await setServer(true);
  rmSync(DATA, { recursive: true, force: true });
  rmSync(join(homedir(), '.cache', ID), { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  writeFileSync(SETTINGS, JSON.stringify({ server: MAREA }));

  // 1 · Online
  await launch();
  await waitFor('Marea opens', onMarea);
  await waitFor('the sign-in form', () => run(`return !!document.querySelector('input[type=email]')`));
  await run(`
    const set = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('input[type=email]', 'ana@example.com'); set('input[type=password]', 'supersecreta1');
    [...document.querySelectorAll('button.primary')].find((b) => /Entrar/.test(b.textContent)).click();`);
  await waitFor('signed in', () => run(`return !!document.querySelector('.shell')`));
  check('the engine has navigator.serviceWorker', await run(`return 'serviceWorker' in navigator && 'caches' in window`));
  const worker = await waitFor('the worker controls the page', () => run(`return navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : ''`), 60000).catch((e) => e.message);
  check('Marea registers its service worker', /sw\.js/.test(String(worker)), String(worker).replace(ORIGIN, ''));
  const remembered = await waitFor('the app remembers the stored copy', () => settings().stored_app?.stored === true, 180000).then(() => true, () => false);
  check('the application gets stored and the app knows it', remembered, JSON.stringify(settings().stored_app));
  const estimate = await run(`return navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null`);
  const persisted = await run(`return navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null`);
  console.log(`     space: ${estimate ? Math.round(estimate.usage / 1024) + ' KB used of ' + Math.round(estimate.quota / 1048576) + ' MB' : 'no estimate()'} · persisted: ${persisted}`);
  // «Sin conexión» on, in Marea's settings, and something read so it is stored
  await run(`location.hash = '#/settings/offline'`);
  await waitFor('the offline switch', () => run(`return !!document.querySelector('input[role=switch]')`));
  await run(`const s = document.querySelector('input[role=switch]'); if (!s.checked) s.click();`);
  await waitFor('offline is on', () => run(`return !!localStorage.getItem('marea.offline')`));
  await run(`location.hash = '#/notes'`);
  await waitFor('the notes page', () => run(`return !!document.querySelector('.nt-quick')`));
  const readOnline = await waitFor('something stored to read', async () => ((await countStores())?.read || 0) > 0, 90000).then(countStores, () => null);
  check('what is read gets stored on this computer', (readOnline?.read || 0) > 0, JSON.stringify(readOnline));
  await shot('1-online');
  // Two windows of the same Marea at once (Marea opens its own addresses in new windows): they share what is stored
  const main = await wd('GET', `/session/${session}/window`);
  await run(`window.open(location.href.split('#')[0] + '#/notes', '_blank'); return true`);
  const handles = await waitFor('a second window', async () => {
    const all = await wd('GET', `/session/${session}/window/handles`);
    return all.length > 1 ? all : null;
  }, 10000).catch(() => null);
  if (handles) {
    await wd('POST', `/session/${session}/window`, { handle: handles.find((h) => h !== main) });
    const second = await waitFor('Marea in the second window', () => run(`return document.querySelector('.shell') ? { offline: localStorage.getItem('marea.offline'), locks: !!navigator.locks, channel: typeof BroadcastChannel } : null`), 30000).catch((e) => e.message);
    check('a second window shares what is stored', !!(second && second.offline), JSON.stringify(second));
    await wd('DELETE', `/session/${session}/window`).catch(() => {});
    await wd('POST', `/session/${session}/window`, { handle: main });
  } else {
    console.log('     no second window opened (window.open)');
  }
  await quit();

  // 2 · No server: the app opens the stored copy
  await setServer(false);
  if (process.env.BEFORE) {
    await launch(resolve(process.env.BEFORE));
    await sleep(15000);
    console.log(`     ${process.env.BEFORE} without a network shows: ${await url()}`);
    await shot('2-before');
    await quit();
  }
  await launch();
  const opened = await waitFor('Marea opens without a network', async () => (await onMarea()) && run(`return !!document.querySelector('.shell')`), 30000).then(() => true, () => false);
  check('without a network the app opens Marea, not its own offline screen', opened, await url());
  if (opened) {
    const stores = await countStores();
    check('what was read is still there after quitting the app', (stores?.read || 0) > 0, JSON.stringify(stores));
    await run(`location.hash = '#/notes'`);
    await waitFor('the notes page', () => run(`return !!document.querySelector('.nt-quick')`));
    await run(`
      const t = document.querySelector('.nt-q-title'); t.focus(); t.value = 'Nota sin red'; t.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.nt-quick').requestSubmit();`);
    const queued = await waitFor('the note waits in the queue', async () => ((await countStores())?.queue || 0) > 0, 15000).then(() => true, () => false);
    check('a change made offline waits in Marea\'s queue', queued, JSON.stringify(await countStores()));
    await shot('2-offline');
  } else {
    await shot('2-offline-failed');
  }
  await quit();

  // 3 · Server back: the queue survived quitting and is sent
  const before = Number(execSync(`mariadb -uola -polapass -h127.0.0.1 oladev -N -e "SELECT COUNT(*) FROM marea_client_ops"`).toString().trim());
  await setServer(true);
  await launch();
  await waitFor('Marea online', async () => (await onMarea()) && run(`return !!document.querySelector('.shell')`), 30000);
  const sent = await waitFor('the queue is sent', async () => ((await countStores())?.queue ?? 1) === 0, 60000).then(() => true, () => false);
  const after = Number(execSync(`mariadb -uola -polapass -h127.0.0.1 oladev -N -e "SELECT COUNT(*) FROM marea_client_ops"`).toString().trim());
  check('the change made offline reaches the server, once', sent && after === before + 1, `ops ${before} → ${after}`);

  // 4 · The stored copy is gone (the engine threw it away) but the app still believes in it
  await run(`
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    for (const k of await caches.keys()) await caches.delete(k);`);
  await quit();
  const flag = settings();
  flag.stored_app = { origin: ORIGIN, stored: true };
  writeFileSync(SETTINGS, JSON.stringify(flag));
  await setServer(false);
  const started = Date.now();
  await launch();
  await sleep(2500);
  await shot('4-trying');
  const back = await waitFor('back to the app\'s offline screen', async () => {
    const u = await url();
    return !u.startsWith(ORIGIN) && run(`const v = document.querySelector('[data-view="offline"]'); return !!v && !v.hidden`);
  }, 30000).then(() => true, () => false);
  check('with no stored copy, the app comes back to its own offline screen', back, `${await url()} after ${Math.round((Date.now() - started) / 100) / 10} s`);
  check('and it stops trying that copy', settings().stored_app?.stored === false, JSON.stringify(settings().stored_app));
  await shot('4-no-copy');
  await quit();
} catch (e) {
  check('the run', false, e.message);
  if (session) await shot('error').catch(() => {});
  await quit();
} finally {
  if (!(await serverUp())) await setServer(true).catch(() => {});
  driver.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);
