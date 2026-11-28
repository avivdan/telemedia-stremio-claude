// Entry point run by nodejs-mobile inside the Android TV app.
//
// argv[2] = absolute path to config.json in the app's private files dir.
// config.json: { apiId, apiHash, session?, port?, stremioConnected?,
//                stremioUrl?, stremioAddonId?, stremioAuthKey?, stremioNeedKey? }
//
// Flow:
//   1. Start a control server on 127.0.0.1:7001 that the Kotlin UI polls
//      (GET /status, POST /password, POST /logout, POST /exit).
//   2. No apiId/apiHash      → with a bundled starter key: QR login with it,
//                              then fetch the user's own keys and log in
//                              under them (starter-login.js). Otherwise, or
//                              if that fails, state "need_config": phone
//                              setup page on :7002 (setup-server.js) gets the
//                              user's own keys from my.telegram.org, or the
//                              UI's manual form saves them and restarts us.
//   3. No session            → QR login (scan with Telegram on phone),
//                              save session to config.json.
//   4. Session present       → verify it (revoked → back to QR login), set
//                              env vars, load the addon (dist/src/index.js),
//                              state "running" once /manifest.json answers.
//   5. In parallel: Stremio pairing QR (stremio-link.js) adds the addon to the
//      user's Stremio account. stremioConnected=true in config.json once that
//      succeeds or Stremio is seen requesting a catalog/meta/stream. The
//      pairing's key is kept (stremioAuthKey); with it, every start puts the
//      current manifest into the account (new catalogs show up by themselves).

'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const stremioLink = require('./stremio-link');
const setupServer = require('./setup-server');
const starterLogin = require('./starter-login');

// The PC app (pc-app/) runs this file too, passing both through the environment.
const CONTROL_PORT = Number(process.env.TELEMEDIA_CONTROL_PORT) || 7001;
const cfgPath = process.env.TELEMEDIA_CONFIG_PATH || process.argv[2];

let status = { state: 'starting' };
let passwordResolver = null;
// Pairing with the user's Stremio account (see stremio-link.js), reported
// alongside the main state so the UI can show both QR codes at once.
let stremioStatus = { state: 'idle' };
let resolveAddonReady;
const addonReady = new Promise((r) => { resolveAddonReady = r; });

// Build-time settings (bundle-node.mjs): addon env defaults and, optionally,
// the starter key used only for first-run setup (starter-login.js). The addon
// itself always runs on the user's own API ID/hash (config.json).
function readDefaults() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'defaults.json'), 'utf8'));
  } catch {
    return {};
  }
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

function writeConfig(cfg) {
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function setStatus(next) {
  status = next;
  console.log('[bootstrap] state=' + next.state);
}

// ---------------------------------------------------------------------------
// Control server — local only, the UI process talks to us through it.
// ---------------------------------------------------------------------------
function startControlServer() {
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && req.url === '/status') {
      return send(200, { ...status, stremio: stremioStatus });
    }

    if (req.method === 'POST' && req.url === '/password') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (!passwordResolver) return send(409, { error: 'no password requested' });
        const resolve = passwordResolver;
        passwordResolver = null;
        setStatus({ state: 'logging_in' });
        resolve(body);
        send(200, { ok: true });
      });
      return;
    }

    // "Log out of Telegram" in the UI, which restarts us afterwards.
    if (req.method === 'POST' && req.url === '/logout') {
      logOutOfTelegram().finally(() => send(200, { ok: true }));
      return;
    }

    // UI asks us to die; the foreground service gets restarted by the UI.
    if (req.method === 'POST' && req.url === '/exit') {
      send(200, { ok: true });
      setTimeout(() => process.exit(0), 200);
      return;
    }

    send(404, { error: 'not found' });
  });
  server.listen(CONTROL_PORT, '127.0.0.1');
}

// Ends the session at Telegram too (so it leaves the phone's Devices list)
// and forgets the API keys with it: they come from that account's
// my.telegram.org app. The next login, maybe another account, then gets its
// own keys (automatically with a starter key, otherwise typed again).
// The kept Stremio key goes too; the addon stays in the Stremio account.
async function logOutOfTelegram() {
  const cfg = readConfig();
  if (cfg.stremioAuthKey) {
    await stremioLink.logout(cfg.stremioAuthKey);
    const { stremioAuthKey, ...rest } = readConfig();
    writeConfig(rest);
  }
  if (cfg.session && cfg.apiId && cfg.apiHash) {
    const { TelegramClient, Api } = require('telegram');
    const { StringSession } = require('telegram/sessions');
    const client = new TelegramClient(new StringSession(cfg.session), Number(cfg.apiId), cfg.apiHash, {
      connectionRetries: 1,
    });
    const timeout = new Promise((resolve) => setTimeout(resolve, 8000));
    try {
      await Promise.race([client.connect().then(() => client.invoke(new Api.auth.LogOut())), timeout]);
    } catch (err) {
      console.log('[bootstrap] logout: ' + (err.errorMessage || err.message));
    } finally {
      await client.destroy().catch(() => {});
    }
  }
  const { session, apiId, apiHash, ...rest } = readConfig();
  writeConfig(rest);
  console.log('[bootstrap] logged out of Telegram, keys forgotten');
}

// Two-step verification password, typed on the TV (POST /password).
function askPassword(hint) {
  setStatus({ state: 'need_password', hint: hint || '' });
  return new Promise((resolve) => { passwordResolver = resolve; });
}

// ---------------------------------------------------------------------------
// QR login — TV shows tg://login?token=..., user scans it in Telegram on
// their phone (Settings → Devices → Link Desktop Device).
// ---------------------------------------------------------------------------
async function qrLogin(cfg) {
  const { TelegramClient } = require('telegram');
  const { StringSession } = require('telegram/sessions');

  const apiId = Number(cfg.apiId);
  const client = new TelegramClient(new StringSession(''), apiId, cfg.apiHash, {
    connectionRetries: 5,
  });
  await client.connect();

  await client.signInUserWithQrCode(
    { apiId, apiHash: cfg.apiHash },
    {
      qrCode: async ({ token, expires }) => {
        setStatus({
          state: 'qr',
          qrUrl: 'tg://login?token=' + token.toString('base64url'),
          expires,
        });
      },
      password: askPassword,
      onError: async (err) => {
        setStatus({ state: 'error', error: err.message });
        return true; // stop; UI offers a restart
      },
    },
  );

  const session = client.session.save();
  await client.destroy(); // disconnect() would leave its ping loop running
  return session;
}

// A saved session can be revoked (logged out from phone, expired). Detect
// that up front so we fall back to QR login instead of crash-looping.
const DEAD_SESSION = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/;

async function sessionIsValid(cfg) {
  const { TelegramClient } = require('telegram');
  const { StringSession } = require('telegram/sessions');
  const client = new TelegramClient(new StringSession(cfg.session), Number(cfg.apiId), cfg.apiHash, {
    connectionRetries: 5,
  });
  try {
    await client.connect();
    await client.getMe();
    return true;
  } catch (err) {
    if (DEAD_SESSION.test(String(err && (err.errorMessage || err.message)))) return false;
    throw err;
  } finally {
    await client.destroy().catch(() => {});
  }
}

function waitForAddon(port) {
  const deadline = Date.now() + 60_000;
  const probe = () => {
    http
      .get({ host: '127.0.0.1', port, path: '/manifest.json', timeout: 2000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) {
          const manifestUrl = `http://127.0.0.1:${port}/manifest.json`;
          setStatus({
            state: 'running',
            manifestUrl,
            stremioConnected: !!readConfig().stremioConnected,
          });
          resolveAddonReady({ manifestUrl });
        } else retry();
      })
      .on('error', retry);
  };
  const retry = () => {
    if (status.state !== 'starting_addon') return; // addon already failed
    if (Date.now() > deadline) return setStatus({ state: 'error', error: 'addon did not start (see logs)' });
    setTimeout(probe, 500);
  };
  probe();
}

// ---------------------------------------------------------------------------
// Start the actual addon with config mapped to the env vars src/config.ts reads.
// ---------------------------------------------------------------------------
function startAddon(cfg) {
  const port = String(cfg.port);
  const base = 'http://127.0.0.1:' + port;
  // Addon settings bundled at build time (catalog country, chat ids, ...).
  for (const [k, v] of Object.entries(readDefaults().env || {})) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
  process.env.TELEGRAM_API_ID = String(cfg.apiId);
  process.env.TELEGRAM_API_HASH = cfg.apiHash;
  process.env.TELEGRAM_SESSION = cfg.session;
  process.env.ADDON_HOST = '127.0.0.1';
  process.env.ADDON_PORT = port;
  process.env.TELEMEDIA_ADDON_ID = addonId(cfg.port);
  process.env.PUBLIC_BASE_URL = base;
  process.env.STREAM_BASE_URL = base;
  // Low-RAM TV boxes: keep the read-ahead small.
  process.env.STREAM_PREFETCH_KB = process.env.STREAM_PREFETCH_KB || '1024';

  // src/index.ts calls process.exit(1) on fatal errors. Keep the process
  // (and the control server) alive so the UI can show the error instead of
  // the service crash-looping. Clean exits (POST /exit) still go through.
  const realExit = process.exit.bind(process);
  process.exit = (code) => {
    if (code) {
      setStatus({ state: 'error', error: `addon failed to start (exit ${code}), see logs` });
      return undefined;
    }
    return realExit(code);
  };

  setStatus({ state: 'starting_addon' });
  const addon = require(path.join(__dirname, 'dist', 'src', 'index.js'));
  watchStremio(addon);
  waitForAddon(Number(port));
}

// Remember (once) that Stremio on this device actually uses the addon, so the
// UI stops asking the user to add it. Stremio syncs installed addons per
// account, so this usually flips without any action on a second TV.
function watchStremio(addon) {
  const cfg = readConfig();
  // stremioNeedKey: keep pairing even though Stremio already uses the addon.
  if (!addon.addonEvents || cfg.stremioConnected || cfg.stremioNeedKey) return;
  addon.addonEvents.once('stremio-request', () => {
    markStremioConnected();
    console.log('[bootstrap] Stremio is using the addon');
  });
}

function defaultManifestUrl(port) {
  return `http://127.0.0.1:${port}/manifest.json`;
}

// Also remembers the URL and id Stremio knows the addon by (see main()), and
// the pairing's session key when there is one.
function markStremioConnected(authKey) {
  const stored = readConfig();
  if (!stored.stremioConnected || authKey) {
    const { stremioNeedKey, ...rest } = stored;
    writeConfig({
      ...rest,
      stremioConnected: true,
      stremioUrl: defaultManifestUrl(stored.port),
      stremioAddonId: addonId(stored.port),
      ...(authKey && { stremioAuthKey: authKey }),
    });
  }
  if (status.state === 'running') setStatus({ ...status, stremioConnected: true });
}

// With a kept key: bring the account's copy of the manifest up to date. Retries
// on network trouble; a key Stremio rejects is dropped and pairing starts over.
async function syncStremio() {
  const { manifestUrl } = await addonReady;
  for (let wait = 60_000; ; wait = Math.min(wait * 2, 30 * 60_000)) {
    const key = readConfig().stremioAuthKey;
    if (!key) return;
    try {
      const result = await stremioLink.syncAddon(key, manifestUrl);
      console.log('[bootstrap] Stremio entry ' + (result === 'installed' ? 'updated' : 'up to date'));
      return;
    } catch (err) {
      if (stremioLink.isDeadSession(err)) {
        console.log('[bootstrap] Stremio key no longer valid, pairing again');
        const { stremioAuthKey, ...rest } = readConfig();
        writeConfig({ ...rest, stremioConnected: false, stremioNeedKey: true });
        if (status.state === 'running') setStatus({ ...status, stremioConnected: false });
        startStremioPairing();
        return;
      }
      console.log('[bootstrap] Stremio update failed, retrying: ' + err.message);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// Runs in parallel with Telegram login, so both QR codes can be scanned in one go.
function startStremioPairing() {
  stremioLink
    .run({
      isConnected: () => {
        const c = readConfig();
        return !!c.stremioAuthKey || (!!c.stremioConnected && !c.stremioNeedKey);
      },
      keepsKey: true,
      whenAddonReady: () => addonReady,
      markConnected: markStremioConnected,
      onStatus: (s) => {
        stremioStatus = s;
        console.log('[bootstrap] stremio=' + s.state);
      },
    })
    .catch((err) => {
      stremioStatus = { state: 'error', error: String(err && err.message ? err.message : err) };
    });
}

// The addon's port: 7000 unless another app holds it (some TVs run an AirPlay
// receiver on 7000). Kept in config.json, because Stremio saves the addon URL
// with the port in it.
const DEFAULT_PORT = 7000;
const PORT_CHOICES = [DEFAULT_PORT, 7010, 7020, 7030, 7040, 7050, 7060, 7070, 7080, 7090];

// The addon's id in Stremio. A Stremio account holds one entry per id, and
// TVs on the same account may use different ports: each port gets its own id,
// so pairing one TV doesn't overwrite another TV's entry.
const DEFAULT_ADDON_ID = 'community.telemedia';
function addonId(port) {
  return port === DEFAULT_PORT ? DEFAULT_ADDON_ID : `${DEFAULT_ADDON_ID}.port${port}`;
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

async function choosePort(saved) {
  for (const port of [saved, ...PORT_CHOICES]) {
    if (port && (await portIsFree(port))) return port;
  }
  throw new Error(`no free port for the addon (tried ${PORT_CHOICES.join(', ')})`);
}

async function main() {
  startControlServer();
  const cfg = readConfig();
  let setupFailure = null;

  // Before Stremio pairing starts: a new port means a new addon URL, so the
  // Stremio account has to be paired again.
  const port = await choosePort(cfg.port);
  if (port !== cfg.port) {
    if (port !== (cfg.port || DEFAULT_PORT)) {
      console.log(`[bootstrap] port ${cfg.port || DEFAULT_PORT} is taken, the addon uses ${port}`);
    }
    writeConfig({ ...readConfig(), port });
    cfg.port = port;
  }
  // Paired under another URL or id (older versions always used port 7000 and
  // the default id): pair the Stremio account again.
  const pairedAs = `${cfg.stremioUrl || defaultManifestUrl(DEFAULT_PORT)} ${cfg.stremioAddonId || DEFAULT_ADDON_ID}`;
  if (cfg.stremioConnected && pairedAs !== `${defaultManifestUrl(port)} ${addonId(port)}`) {
    console.log('[bootstrap] addon address changed, pairing Stremio again');
    writeConfig({ ...readConfig(), stremioConnected: false });
  }
  // Paired by a version that didn't keep the key: pair once more, so this and
  // later updates reach the Stremio account without the phone.
  const now = readConfig();
  if (now.stremioConnected && !now.stremioAuthKey && !now.stremioNeedKey) {
    console.log('[bootstrap] no Stremio key kept yet, pairing once more');
    writeConfig({ ...now, stremioConnected: false, stremioNeedKey: true });
  }
  startStremioPairing();
  syncStremio().catch((err) => console.log('[bootstrap] Stremio update: ' + err.message));

  const starter = starterLogin.unscramble(readDefaults().starter);
  if ((!cfg.apiId || !cfg.apiHash) && starter) {
    try {
      const keys = await starterLogin.run({
        starter,
        onQr: (qrUrl, expires) => setStatus({ state: 'qr', qrUrl, expires }),
        askPassword,
        onStep: (step) => setStatus({ state: 'auto_setup', setupStep: step }),
      });
      const stored = readConfig();
      delete stored.session;
      writeConfig({ ...stored, ...keys });
      console.log('[bootstrap] own API keys saved' + (keys.session ? ' with session' : ''));
      Object.assign(cfg, keys);
    } catch (err) {
      // Fall through to the phone setup page.
      console.log('[bootstrap] automatic setup failed: ' + (err && err.message));
      setupFailure = String(err && err.message ? err.message : err);
    }
  }

  if (!cfg.apiId || !cfg.apiHash) {
    // Wait for the phone setup page (or the UI's manual form, which restarts us).
    setStatus(setupFailure
      ? { state: 'need_config', setupStep: 'error', setupError: setupFailure }
      : { state: 'need_config' });
    const keys = await setupServer.run({
      onStep: (step, detail) => setStatus({ state: 'need_config', setupStep: step, setupError: detail }),
    });
    const stored = readConfig();
    delete stored.session; // a session belongs to the api id that created it
    writeConfig({ ...stored, apiId: keys.apiId, apiHash: keys.apiHash });
    console.log('[bootstrap] API keys saved from phone setup');
    Object.assign(cfg, keys);
  }

  if (cfg.session) {
    setStatus({ state: 'logging_in' });
    if (!(await sessionIsValid(cfg))) {
      console.log('[bootstrap] saved session is no longer valid, switching to QR login');
      delete cfg.session;
      const stored = readConfig();
      delete stored.session;
      writeConfig(stored);
    }
  }

  if (!cfg.session) {
    setStatus({ state: 'logging_in' });
    cfg.session = await qrLogin(cfg);
    writeConfig({ ...readConfig(), session: cfg.session });
  }

  startAddon(cfg);
}

main().catch((err) => {
  console.error('[bootstrap] fatal', err);
  setStatus({ state: 'error', error: String(err && err.message ? err.message : err) });
});
