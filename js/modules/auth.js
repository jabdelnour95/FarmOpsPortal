import { state } from './state.js';
import { stopRec } from './audio.js';
import { show } from './navigation.js';

const WORKER_URL = 'https://tierramor-api.jabdelnour95.workers.dev';
const REFRESH_SKEW_SECONDS = 60;
let refreshInFlight = null;
// Every login, restore, and logout starts a new session generation.  A refresh
// belongs to the generation that created it and must not mutate a later one.
let sessionGeneration = 0;
let reauthTarget = null;

export async function doLogin() {
  const email    = document.getElementById('lu').value.trim();
  const password = document.getElementById('lp').value;
  const errEl    = document.getElementById('lerr');
  const btn      = document.querySelector('.btn-login');

  errEl.textContent = '';
  btn.disabled      = true;
  btn.textContent   = 'Ingresando...';

  try {
    const res  = await fetch(`${WORKER_URL}/api/auth/login`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ email, password }),
    });
    const data = await res.json();

    if (!res.ok) {
      errEl.textContent = 'Correo o contraseña incorrectos.';
      return;
    }

    const destination = reauthTarget?.userId === _sessionIdentity(data.user)
      ? reauthTarget.screenId : 'home';
    if (destination === 'home') state.activeTaskAssignment = null;
    reauthTarget = null;
    _applySession(data.access_token, data.refresh_token, data.user);
    show(destination);
  } catch (err) {
    console.error('[auth] doLogin error:', err);
    errEl.textContent = 'Error de conexión. Intentá de nuevo.';
  } finally {
    btn.disabled    = false;
    btn.textContent = 'Ingresar';
  }
}

export function logout() {
  reauthTarget = null;
  _invalidateSession();
  state.activeTaskAssignment = null;
  state.currentUser  = null;
  state.accessToken  = null;
  state.refreshToken = null;
  _clearStorage();
  document.getElementById('lu').value = '';
  document.getElementById('lp').value = '';
  stopRec();
  show('ls');
}

function _tokenExpiresSoon(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return !payload.exp || payload.exp <= Math.floor(Date.now() / 1000) + REFRESH_SKEW_SECONDS;
  } catch {
    return true;
  }
}

function _endExpiredSession() {
  // The current DOM retains unsaved fields; resume it only for the same user.
  const screenId = document.querySelector('.screen.active')?.id;
  reauthTarget = screenId && !['ls', 'home'].includes(screenId)
    ? { userId: _sessionIdentity(state.currentUser), screenId } : null;
  _invalidateSession();
  state.currentUser = null;
  state.accessToken = null;
  state.refreshToken = null;
  _clearStorage();
  stopRec();
  show('ls');
}

async function _refreshSession() {
  const generation = sessionGeneration;
  const refreshToken = state.refreshToken || localStorage.getItem('tm_refresh');
  if (!refreshToken) {
    _endExpiredSession();
    throw new Error('Tu sesión venció. Ingresá de nuevo.');
  }
  const identity = _sessionIdentity(state.currentUser);

  if (refreshInFlight?.generation === generation && refreshInFlight.refreshToken === refreshToken) {
    return refreshInFlight.promise;
  }

  const flight = {
    generation,
    refreshToken,
    promise: null,
  };
  flight.promise = (async () => {
    let res;
    let data;
    try {
      res = await fetch(`${WORKER_URL}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      data = await res.json();
    } catch (err) {
      // A temporary network failure must leave the current form and session intact.
      if (!_isCurrentSession(generation, refreshToken, identity)) throw _sessionChangedError();
      throw new Error('No se pudo renovar la sesión. Revisá tu conexión e intentá de nuevo.');
    }

    if (!_isCurrentSession(generation, refreshToken, identity)) throw _sessionChangedError();

    if (!res.ok || !data?.access_token || !data.user) {
      // Only an explicit expired/invalid token ends the still-current session.
      if (res.status === 401 || res.status === 403) _endExpiredSession();
      throw new Error(data?.error?.message || (res.status === 401 || res.status === 403
        ? 'Tu sesión venció. Ingresá de nuevo.'
        : 'No se pudo renovar la sesión. Intentá de nuevo.'));
    }
    _applySession(data.access_token, data.refresh_token, data.user, { newGeneration: false });
    return data.access_token;
  })();
  refreshInFlight = flight;

  try {
    return await flight.promise;
  } finally {
    // Do not erase a newer generation's shared refresh.
    if (refreshInFlight === flight) refreshInFlight = null;
  }
}

// Centraliza el token para todos los módulos. Renueva antes de la llamada, pero
// nunca reintenta una mutación: sin claves de idempotencia no es seguro repetirla.
export async function authenticatedFetch(url, options = {}) {
  const generation = sessionGeneration;
  const identity = _sessionIdentity(state.currentUser);
  let token = state.accessToken || localStorage.getItem('tm_access');
  if (!token || _tokenExpiresSoon(token)) token = await _refreshSession();

  // Awaiting refresh yields to login/logout.  Never dispatch a queued operation
  // under a token that belonged to the old account.
  if (generation !== sessionGeneration || identity !== _sessionIdentity(state.currentUser)) {
    throw _sessionChangedError();
  }

  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...options, headers });
}

export function restoreSession() {
  const token   = localStorage.getItem('tm_access');
  const userRaw = localStorage.getItem('tm_user');
  if (!token || !userRaw) return;

  try {
    const parts   = token.split('.');
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
      const user = JSON.parse(userRaw);
      _applySession(token, localStorage.getItem('tm_refresh'), user);
      _refreshSession().then(() => show('home')).catch(() => {});
      return;
    }
  } catch {
    _clearStorage();
    return;
  }

  const user = JSON.parse(userRaw);
  _applySession(token, localStorage.getItem('tm_refresh'), user);
  _tokenExpiresSoon(token)
    ? _refreshSession().then(() => show('home')).catch(() => {})
    : show('home');
}

function _applySession(accessToken, refreshToken, user, { newGeneration = true } = {}) {
  if (newGeneration) _invalidateSession();
  state.accessToken  = accessToken;
  state.refreshToken = refreshToken;
  state.currentUser  = user;
  localStorage.setItem('tm_access', accessToken);
  if (refreshToken) localStorage.setItem('tm_refresh', refreshToken);
  localStorage.setItem('tm_user', JSON.stringify(user));
}

function _invalidateSession() {
  sessionGeneration += 1;
}

function _sessionIdentity(user) {
  return user?.id || user?.profile?.id || user?.email || null;
}

function _isCurrentSession(generation, refreshToken, identity) {
  return generation === sessionGeneration
    && refreshToken === (state.refreshToken || localStorage.getItem('tm_refresh'))
    && identity === _sessionIdentity(state.currentUser);
}

function _sessionChangedError() {
  return new Error('La sesión cambió. Volvé a intentar la acción.');
}

function _clearStorage() {
  localStorage.removeItem('tm_access');
  localStorage.removeItem('tm_refresh');
  localStorage.removeItem('tm_user');
}

// ─── CAMBIO DE CONTRASEÑA (self-service) ───────────────────────────────────

export function openPasswordModal() {
  const modal = document.getElementById('pwd-modal');
  if (!modal) return;
  document.getElementById('pwd-new').value = '';
  document.getElementById('pwd-confirm').value = '';
  document.getElementById('pwd-err').style.display = 'none';
  const btn = document.getElementById('pwd-save-btn');
  btn.disabled = false;
  btn.textContent = 'Guardar';
  modal.classList.add('show');
}

export function closePasswordModal() {
  document.getElementById('pwd-modal')?.classList.remove('show');
}

export async function submitPasswordChange() {
  const errEl = document.getElementById('pwd-err');
  const btn   = document.getElementById('pwd-save-btn');
  const pwd1  = document.getElementById('pwd-new').value;
  const pwd2  = document.getElementById('pwd-confirm').value;

  errEl.style.display = 'none';

  if (pwd1.length < 6) {
    errEl.textContent = 'La contraseña debe tener al menos 6 caracteres.';
    errEl.style.display = 'block';
    return;
  }
  if (pwd1 !== pwd2) {
    errEl.textContent = 'Las contraseñas no coinciden.';
    errEl.style.display = 'block';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Guardando...';

  try {
    const res = await authenticatedFetch(`${WORKER_URL}/api/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ new_password: pwd1 }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || 'Error al cambiar la contraseña.');

    btn.textContent = 'Guardado ✓';
    setTimeout(closePasswordModal, 900);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.style.display = 'block';
    btn.disabled = false;
    btn.textContent = 'Guardar';
  }
}
