import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/worker.js';

const env = {
  SUPABASE_URL: 'https://database.invalid',
  SUPABASE_SERVICE_KEY: 'test-service-key',
  SUPABASE_JWT_SECRET: 'test-signing-key',
};
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

async function sessionToken(userId = 'user-a') {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256' })}.${encode({ sub: userId, exp: Math.floor(Date.now() / 1000) + 300 })}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SUPABASE_JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${Buffer.from(signature).toString('base64url')}`;
}

async function harness(t, profile, respond = () => json([])) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const call = { url, method: options.method || 'GET', body: options.body && JSON.parse(options.body) };
    if (url.pathname === '/rest/v1/profiles' && url.searchParams.has('select')
      && url.searchParams.get('select').startsWith('role,active,')) {
      return json(profile ? [{ ...profile, profile_departments: (profile.departments || []).map(department => ({ department })) }] : []);
    }
    calls.push(call);
    return respond(call);
  });
  const token = await sessionToken();
  return {
    calls,
    request: (path, method = 'GET', body) => worker.fetch(new Request(`https://api.invalid${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env),
  };
}

const production = { role: 'field_worker', active: true, departments: ['food_production'] };
const kitchen = { role: 'kitchen', active: true, departments: ['kitchen'] };
const admin = { role: 'admin', active: true, departments: [] };

test('Production can load all food-form catalogs, including shared bio products', async t => {
  const api = await harness(t, production);
  for (const catalog of ['beds', 'crops', 'areas', 'subareas', 'bio-finished-products']) {
    assert.equal((await api.request(`/api/catalogs/${catalog}`)).status, 200, catalog);
  }
  assert.equal((await api.request('/api/farm-workers')).status, 200);
});

test('shared bio catalog does not grant raw stock, bio writes or catalog writes', async t => {
  const api = await harness(t, production);
  for (const [path, method, body] of [
    ['/api/catalogs/bio-raw-materials', 'GET'],
    ['/api/inventory/bio-raw', 'GET'],
    ['/api/bio/batches', 'POST', { product_id: 'x' }],
    ['/api/catalogs/bio-finished-products/x', 'PATCH', { internal_price: 0 }],
    ['/api/catalogs/bio-finished-products', 'POST', { name: 'x' }],
  ]) assert.equal((await api.request(path, method, body)).status, 403, path);
  assert.equal(api.calls.length, 0, 'denied routes must not call data storage');
});

test('Production reads kitchen orders but cannot create one', async t => {
  const api = await harness(t, production);
  assert.equal((await api.request('/api/food/kitchen-orders')).status, 200);
  const count = api.calls.length;
  assert.equal((await api.request('/api/food/kitchen-orders', 'POST', { created_by: 'someone-else' })).status, 403);
  assert.equal(api.calls.length, count);
});

test('Kitchen reads only published availability and its own circuit', async t => {
  const api = await harness(t, kitchen);
  assert.equal((await api.request('/api/food/availability')).status, 200);
  const query = api.calls.at(-1).url.searchParams;
  assert.equal(query.get('status'), 'eq.published');
  assert.equal((await api.request('/api/food/availability/draft-a')).status, 200);
  assert.equal(api.calls.at(-1).url.searchParams.get('id'), 'eq.draft-a');
  assert.equal(api.calls.at(-1).url.searchParams.get('status'), 'eq.published');
  assert.equal((await api.request('/api/food/kitchen-orders')).status, 200);
  assert.equal((await api.request('/api/catalogs/crops')).status, 200);
  for (const path of ['/api/food/harvests', '/api/food/invoices', '/api/bio/batches', '/api/farm-workers', '/api/catalogs/bio-finished-products']) {
    assert.equal((await api.request(path)).status, 403, path);
  }
  assert.equal((await api.request('/api/food/availability/week-a/publish', 'PATCH', {})).status, 403);
});

test('Kitchen creates an order in one database call, with the author taken from the session', async t => {
  const api = await harness(t, kitchen, () => json({ id: 'order-a' }));
  const res = await api.request('/api/food/kitchen-orders', 'POST', {
    request_key: 'k', availability_id: 'av', delivery_date: '2026-12-21', created_by: 'someone-else',
    items: [{ availability_item_id: 'i', requested_quantity: 1 }],
  });
  assert.equal(res.status, 201);
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].url.pathname, '/rest/v1/rpc/create_kitchen_order');
  assert.equal(api.calls[0].body.p_user, 'user-a');
});

test('field workers create and edit availability and save harvests; Kitchen cannot', async t => {
  const field = await harness(t, production, () => json({ id: 'x' }));
  assert.equal((await field.request('/api/food/availability', 'POST', { items: [] })).status, 201);
  assert.equal((await field.request('/api/food/availability/av', 'PATCH', { items: [] })).status, 200);
  assert.equal((await field.request('/api/food/harvest-batch', 'POST', { rows: [] })).status, 201);
  assert.deepEqual(field.calls.map(call => call.url.pathname.split('/').at(-1)),
    ['save_availability', 'save_availability', 'create_harvest_batch']);
  assert.equal((await field.request('/api/food/availability/av', 'DELETE')).status, 403);
  t.mock.restoreAll();
  const cook = await harness(t, kitchen);
  for (const [path, method] of [['/api/food/availability', 'POST'], ['/api/food/availability/av', 'PATCH'], ['/api/food/harvest-batch', 'POST']]) {
    assert.equal((await cook.request(path, method, {})).status, 403, path);
  }
  assert.equal(cook.calls.length, 0);
});

test('order status changes are limited by role', async t => {
  const api = await harness(t, kitchen, () => json([{ id: 'o' }]));
  assert.equal((await api.request('/api/food/kitchen-orders/o/status', 'PATCH', { status: 'en_cosecha' })).status, 403);
  assert.equal((await api.request('/api/food/kitchen-orders/o/status', 'PATCH', { status: 'entregada' })).status, 403);
  assert.equal((await api.request('/api/food/kitchen-orders/o/status', 'PATCH', { status: 'cancelada' })).status, 200);
  assert.equal(api.calls.at(-1).url.searchParams.get('status'), 'eq.pendiente');
});

test('missing and inactive profiles cannot reach data routes', async t => {
  for (const profile of [null, { ...production, active: false }]) {
    const api = await harness(t, profile);
    assert.equal((await api.request('/api/catalogs/crops')).status, 401);
    assert.equal(api.calls.length, 0);
  }
});

test('a different field department cannot access Production records', async t => {
  const api = await harness(t, { role: 'field_worker', active: true, departments: ['biofactory'] });
  assert.equal((await api.request('/api/food/harvests')).status, 403);
  assert.equal(api.calls.length, 0);
});

test('task scopes cannot expose another person tasks to a field worker', async t => {
  const api = await harness(t, production);
  assert.equal((await api.request('/api/tasks?scope=all')).status, 200);
  assert.equal(api.calls[0].url.searchParams.get('assigned_to'), 'eq.user-a');
  assert.equal((await api.request('/api/tasks', 'POST', { title: 'Unauthorized' })).status, 403);
});

test('admin can explicitly list own tasks separately from the team', async t => {
  const api = await harness(t, admin);
  assert.equal((await api.request('/api/tasks?scope=mine')).status, 200);
  assert.equal(api.calls[0].url.searchParams.get('assigned_to'), 'eq.user-a');
});

test('food invoices are admin-readable and never directly writable', async t => {
  const api = await harness(t, admin);
  assert.equal((await api.request('/api/food/invoices')).status, 200);
  assert.equal((await api.request('/api/food/invoices', 'POST', { total_value: 1 })).status, 403);
});

test('Production cannot read or manufacture food invoices', async t => {
  const api = await harness(t, production);
  assert.equal((await api.request('/api/food/invoices')).status, 403);
  assert.equal((await api.request('/api/food/invoices', 'POST', { total_value: 1 })).status, 403);
  assert.equal(api.calls.length, 0);
});

test('admin can assign a Production task to an active admin', async t => {
  const api = await harness(t, admin, call => {
    if (call.url.pathname.endsWith('/profiles')) return json([{ id: 'user-a', role: 'admin', active: true, full_name: 'Admin' }]);
    if (call.url.pathname.endsWith('/assigned_tasks') && call.method === 'POST') return json(call.body.map(task => ({ ...task, id: 'task-a' })), 201);
    throw new Error(`Unexpected ${call.method} ${call.url.pathname}`);
  });
  const res = await api.request('/api/tasks', 'POST', {
    title: 'Registrar siembra', assigned_to: ['user-a'], due_date: '2026-12-01',
    module_key: 'alimentos', form_key: 'siembra', recurrence: 'none',
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json())[0].assigned_to, 'user-a');
});

test('admin completes own task but cannot complete another admin task', async t => {
  let assignedTo = 'user-a';
  const api = await harness(t, admin, call => {
    if (call.url.pathname.endsWith('/assigned_tasks') && call.method === 'GET') return json([
      { id: 'task-a', assigned_to: assignedTo, status: 'pending', record_resource: 'food.plantings', recurrence: 'none' },
    ]);
    if (call.url.pathname.endsWith('/assigned_tasks') && call.method === 'PATCH') return json([
      { id: 'task-a', assigned_to: assignedTo, ...call.body },
    ]);
    if (call.url.pathname.endsWith('/profiles')) return json([{ id: 'user-a', full_name: 'Admin' }]);
    throw new Error(`Unexpected ${call.method} ${call.url.pathname}`);
  });
  assert.equal((await api.request('/api/tasks/task-a/complete', 'PATCH', { completed_record_id: 'planting-a' })).status, 200);
  assignedTo = 'other-admin';
  const count = api.calls.filter(call => call.method === 'PATCH').length;
  assert.equal((await api.request('/api/tasks/task-a/complete', 'PATCH', { completed_record_id: 'planting-a' })).status, 403);
  assert.equal(api.calls.filter(call => call.method === 'PATCH').length, count);
});
