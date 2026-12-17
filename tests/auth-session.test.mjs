import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const AUTH_URL = 'https://tierramor-api.jabdelnour95.workers.dev';
const authSource = await readFile(new URL('../js/modules/auth.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function token(exp) {
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `x.${payload}.x`;
}

async function loadAuth({ fetchImpl, stored = {} } = {}) {
  const state = { currentUser: null, accessToken: null, refreshToken: null };
  const values = new Map(Object.entries(stored));
  const elements = new Map();
  const getElement = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', disabled: false, style: {}, classList: { add() {}, remove() {} } });
    return elements.get(id);
  };
  const shows = [];
  globalThis.__authTestRuntime = {
    state,
    stopRec: () => {},
    show: id => shows.push(id),
    fetch: fetchImpl,
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
    document: {
      getElementById: getElement,
      querySelector: selector => getElement(selector === '.screen.active' ? 'active-screen' : 'login-button'),
    },
  };
  // Exercise the real auth source while replacing only its browser-only imports.
  // A unique data URL keeps each test's module state isolated without VM flags.
  const source = `const { state, stopRec, show, fetch, localStorage, document } = globalThis.__authTestRuntime;\n${authSource
    .replace(/^import .* from '\.\/(?:state|audio|navigation)\.js';\r?\n/gm, '')}`;
  const auth = await import(`data:text/javascript;base64,${Buffer.from(`${source}\n// ${Math.random()}`).toString('base64')}`);
  getElement('lu');
  getElement('lp');
  return { auth, state, values, elements, shows };
}

function oldSession() {
  const expired = token(Math.floor(Date.now() / 1000) - 120);
  const user = { id: 'old-user', email: 'old@tierramor.org' };
  return { tm_access: expired, tm_refresh: 'old-refresh', tm_user: JSON.stringify(user) };
}

test('logout during a deferred refresh cannot restore the old session or dispatch queued POST', async () => {
  const refresh = deferred();
  const calls = [];
  const app = await loadAuth({ stored: oldSession(), fetchImpl: (url, options) => {
    calls.push({ url, options });
    return url.endsWith('/refresh') ? refresh.promise : Promise.resolve(response(200, {}));
  } });

  app.auth.restoreSession();
  const queuedPost = app.auth.authenticatedFetch('/api/harvests', { method: 'POST', body: '{}' });
  app.auth.logout();
  refresh.resolve(response(200, { access_token: token(Date.now() / 1000 + 3600), refresh_token: 'rotated', user: { id: 'old-user' } }));

  await assert.rejects(queuedPost, /sesión cambió/i);
  await Promise.resolve();
  assert.equal(app.state.currentUser, null);
  assert.equal(app.values.has('tm_access'), false);
  assert.equal(calls.filter(call => call.url === '/api/harvests').length, 0);
});

test('a rejected old refresh cannot log out a newly logged-in account', async () => {
  const refresh = deferred();
  const calls = [];
  const app = await loadAuth({ stored: oldSession(), fetchImpl: (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/refresh')) return refresh.promise;
    if (url.endsWith('/login')) return Promise.resolve(response(200, { access_token: token(Date.now() / 1000 + 3600), refresh_token: 'new-refresh', user: { id: 'new-user', email: 'new@tierramor.org' } }));
    throw new Error(`Unexpected URL ${url}`);
  } });

  app.auth.restoreSession();
  app.elements.get('lu').value = 'new@tierramor.org';
  app.elements.get('lp').value = 'password';
  await app.auth.doLogin();
  refresh.resolve(response(401, { error: { message: 'expired' } }));
  await Promise.resolve();

  assert.equal(app.state.currentUser.id, 'new-user');
  assert.equal(app.values.get('tm_refresh'), 'new-refresh');
  assert.equal(app.shows.at(-1), 'home');
});

test('a successful old refresh cannot overwrite a newly logged-in account', async () => {
  const refresh = deferred();
  const app = await loadAuth({ stored: oldSession(), fetchImpl: url => {
    if (url.endsWith('/refresh')) return refresh.promise;
    if (url.endsWith('/login')) return Promise.resolve(response(200, { access_token: token(Date.now() / 1000 + 3600), refresh_token: 'new-refresh', user: { id: 'new-user' } }));
    throw new Error(`Unexpected URL ${url}`);
  } });

  app.auth.restoreSession();
  app.elements.get('lu').value = 'new@tierramor.org';
  app.elements.get('lp').value = 'password';
  await app.auth.doLogin();
  refresh.resolve(response(200, { access_token: token(Date.now() / 1000 + 3600), refresh_token: 'old-rotated', user: { id: 'old-user' } }));
  await Promise.resolve();

  assert.equal(app.state.currentUser.id, 'new-user');
  assert.equal(app.values.get('tm_refresh'), 'new-refresh');
});

test('logout during a rejected refresh remains logged out', async () => {
  const refresh = deferred();
  const app = await loadAuth({ stored: oldSession(), fetchImpl: url => {
    if (url.endsWith('/refresh')) return refresh.promise;
    throw new Error(`Unexpected URL ${url}`);
  } });

  app.auth.restoreSession();
  app.auth.logout();
  refresh.reject(new Error('offline'));
  await Promise.resolve();

  assert.equal(app.state.currentUser, null);
  assert.equal(app.values.has('tm_access'), false);
  assert.equal(app.shows.at(-1), 'ls');
});

test('simultaneous callers share one refresh and receive its fresh token', async () => {
  const refresh = deferred();
  const calls = [];
  const app = await loadAuth({ stored: oldSession(), fetchImpl: (url, options) => {
    calls.push({ url, options });
    return url.endsWith('/refresh') ? refresh.promise : Promise.resolve(response(200, { ok: true }));
  } });

  app.auth.restoreSession();
  const first = app.auth.authenticatedFetch('/one');
  const second = app.auth.authenticatedFetch('/two');
  assert.equal(calls.filter(call => call.url.endsWith('/refresh')).length, 1);
  const fresh = token(Math.floor(Date.now() / 1000) + 3600);
  refresh.resolve(response(200, { access_token: fresh, refresh_token: 'rotated', user: { id: 'old-user' } }));
  await Promise.all([first, second]);

  const protectedCalls = calls.filter(call => call.url === '/one' || call.url === '/two');
  assert.equal(protectedCalls.length, 2);
  assert.deepEqual(protectedCalls.map(call => call.options.headers.get('Authorization')), [`Bearer ${fresh}`, `Bearer ${fresh}`]);
});

test('a mutation is sent once after normal refresh and is never replayed', async () => {
  const calls = [];
  const fresh = token(Math.floor(Date.now() / 1000) + 3600);
  const app = await loadAuth({ stored: oldSession(), fetchImpl: (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/refresh')) return Promise.resolve(response(200, { access_token: fresh, refresh_token: 'rotated', user: { id: 'old-user' } }));
    return Promise.resolve(response(401, { error: 'server failure' }));
  } });

  app.auth.restoreSession();
  await app.auth.authenticatedFetch('/api/harvests', { method: 'POST', body: '{}' });
  const posts = calls.filter(call => call.url === '/api/harvests');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.headers.get('Authorization'), `Bearer ${fresh}`);
});

test('missing refresh token fails without making a refresh request', async () => {
  const calls = [];
  const app = await loadAuth({ fetchImpl: (url, options) => { calls.push({ url, options }); throw new Error('should not fetch'); } });
  app.state.accessToken = token(Math.floor(Date.now() / 1000) - 120);
  app.state.currentUser = { id: 'old-user' };

  await assert.rejects(app.auth.authenticatedFetch('/api/harvests'), /sesión venció/i);
  assert.equal(calls.length, 0);
});

test('a refresh network failure keeps the current session and draft-capable screen state intact', async () => {
  const app = await loadAuth({ fetchImpl: async () => { throw new Error('offline'); } });
  const expired = token(Math.floor(Date.now() / 1000) - 120);
  app.state.accessToken = expired;
  app.state.refreshToken = 'old-refresh';
  app.state.currentUser = { id: 'old-user' };

  await assert.rejects(app.auth.authenticatedFetch('/api/harvests', { method: 'POST', body: '{}' }), /conexión/i);
  assert.equal(app.state.currentUser.id, 'old-user');
  assert.equal(app.state.accessToken, expired);
  assert.deepEqual(app.shows, []);
});

for (const sameUser of [true, false]) {
  test(`re-login ${sameUser ? 'resumes the same user form' : 'does not expose the previous user form'}`, async () => {
    const app = await loadAuth({ fetchImpl: async url => {
      if (url.endsWith('/refresh')) return response(401, { error: { message: 'Tu sesión venció' } });
      if (url.endsWith('/login')) return response(200, {
        access_token: token(Math.floor(Date.now() / 1000) + 3600), refresh_token: 'new-refresh',
        user: { id: sameUser ? 'old-user' : 'new-user' },
      });
      throw new Error('A queued mutation must not run after renewal failed');
    } });
    app.state.currentUser = { id: 'old-user' };
    app.state.accessToken = token(1);
    app.state.refreshToken = 'expired-refresh';
    app.state.activeTaskAssignment = { id: 'task-a' };
    app.elements.set('active-screen', { id: 'fs' });
    app.elements.set('f-quantity', { value: '8' });

    await assert.rejects(app.auth.authenticatedFetch('/api/harvests', { method: 'POST' }), /venció/i);
    assert.equal(app.shows.at(-1), 'ls');
    await app.auth.doLogin();
    assert.equal(app.shows.at(-1), sameUser ? 'fs' : 'home');
    assert.equal(app.elements.get('f-quantity').value, '8', 'reauthentication must not erase form fields');
    assert.equal(app.state.activeTaskAssignment?.id || null, sameUser ? 'task-a' : null);
  });
}
