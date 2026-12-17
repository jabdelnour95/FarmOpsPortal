import { state } from './state.js';
import { authenticatedFetch } from './auth.js';
import { show } from './navigation.js';
import { openHarvestForOrder } from './food.js';
import { ORDER_STATUS_LABEL, escapeHtml, formatDate, isActiveOrder, nextMonday, orderLines } from './kitchen-utils.mjs';

const API = 'https://tierramor-api.jabdelnour95.workers.dev';

let _from = 'home';
let _orders = [];
let _lists = [];
let _requestKey = null;
let _requestSignature = '';

async function _api(path, method = 'GET', body = null) {
  const res = await authenticatedFetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.accessToken}` },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Error ${res.status}`);
  return data;
}

const _role = () => state.currentUser?.profile?.role;
const _canOrder = () => _role() === 'kitchen' || _role() === 'admin';
const _canHarvest = () => _role() === 'field_worker' || _role() === 'admin';

export async function openKitchen(from = _from) {
  _from = from;
  show('kitchen-screen');
  document.getElementById('kitchen-back').onclick = () => show(_from);
  document.getElementById('kitchen-new').style.display = _canOrder() ? '' : 'none';
  const el = document.getElementById('kitchen-orders');
  el.innerHTML = `<div class="doc-note">Cargando pedidos...</div>`;
  try {
    _orders = await _api('/api/food/kitchen-orders');
    _renderOrders();
  } catch (e) {
    el.innerHTML = `<div class="doc-note">No se pudieron cargar los pedidos: ${escapeHtml(e.message)}
      <button class="btn-sub" onclick="openKitchen()">Reintentar</button></div>`;
  }
}

function _orderCard(order) {
  const lines = orderLines(order).map(line => `
    <div style="display:flex;justify-content:space-between;gap:.6rem;padding:.3rem 0;font-size:.85rem;font-family:sans-serif;color:var(--brown);">
      <span>${escapeHtml(line.crop)}</span>
      <span style="text-align:right;">${line.requested} ${escapeHtml(line.unit)}${line.harvested ? ` · cosechado ${line.harvested}` : ''}</span>
    </div>`).join('');
  const extras = (order.harvests || []).filter(h => !h.kitchen_order_item_id)
    .map(h => `<div style="font-size:.75rem;font-family:sans-serif;color:var(--tm);">Extra: ${escapeHtml(h.crops?.name)} ${Number(h.real_quantity)} ${escapeHtml(h.unit)}</div>`).join('');
  const buttons = [];
  if (_canHarvest() && isActiveOrder(order)) {
    buttons.push(`<button class="btn-sub" onclick="openHarvestForOrder('${order.id}')">Registrar cosecha</button>`);
    if (order.status === 'pendiente') buttons.push(`<button class="add-row-btn" onclick="setKitchenOrderStatus('${order.id}','en_cosecha')">Avisar que ya se está cosechando</button>`);
  }
  if (_canOrder() && order.status === 'pendiente') {
    buttons.push(`<button class="add-row-btn" onclick="setKitchenOrderStatus('${order.id}','cancelada')">Cancelar pedido</button>`);
  }
  return `<div style="background:white;border:1px solid rgba(84,66,54,.1);border-radius:12px;padding:.85rem .95rem;margin-bottom:.7rem;">
    <div style="display:flex;justify-content:space-between;gap:.6rem;margin-bottom:.4rem;font-family:sans-serif;">
      <strong style="color:var(--brown);font-size:.9rem;">Entrega ${formatDate(order.delivery_date)}</strong>
      <span style="color:var(--clay);font-size:.78rem;">${ORDER_STATUS_LABEL[order.status] || escapeHtml(order.status)}</span>
    </div>
    ${lines}${extras}
    ${order.notes ? `<div class="doc-note">${escapeHtml(order.notes)}</div>` : ''}
    ${buttons.join('')}
  </div>`;
}

function _renderOrders() {
  const byDate = (a, b) => String(a.delivery_date).localeCompare(String(b.delivery_date));
  const open = _orders.filter(isActiveOrder).sort(byDate);
  const rest = _orders.filter(o => !isActiveOrder(o)).slice(0, 10);
  document.getElementById('kitchen-orders').innerHTML = `
    <div class="glbl">Pedidos por atender</div>
    ${open.map(_orderCard).join('') || '<div class="doc-note">No hay pedidos pendientes.</div>'}
    ${rest.length ? `<div class="glbl" style="margin-top:1rem;">Anteriores</div>${rest.map(_orderCard).join('')}` : ''}`;
}

export async function setKitchenOrderStatus(id, status) {
  if (status === 'cancelada' && !window.confirm('¿Cancelar este pedido?')) return;
  try {
    await _api(`/api/food/kitchen-orders/${id}/status`, 'PATCH', { status });
  } catch (e) {
    window.alert(e.message);
  }
  openKitchen();
}

export async function openKitchenOrderForm() {
  _requestKey = null;
  _requestSignature = '';
  document.getElementById('ft').textContent = 'Hacer pedido';
  document.getElementById('fs-back').onclick = () => openKitchen();
  const body = document.getElementById('fbody');
  body.innerHTML = `<div class="doc-note">Cargando disponibilidad...</div>`;
  show('fs');
  try {
    _lists = (await _api('/api/food/availability'))
      .filter(list => list.status === 'published')
      .sort((a, b) => b.week_ref.localeCompare(a.week_ref));
  } catch (e) {
    body.innerHTML = `<div class="doc-note">No se pudo cargar: ${escapeHtml(e.message)}</div>`;
    return;
  }
  if (!_lists.length) {
    body.innerHTML = `<div class="doc-note">Todavía no hay una lista de disponibilidad abierta.</div>`;
    return;
  }
  body.innerHTML = `
    <div class="fg"><label>Lista de disponibilidad</label>
      <select id="ko-list" onchange="renderKitchenOrderItems()">
        ${_lists.map(l => `<option value="${l.id}">Recorrido del ${formatDate(l.survey_date)}</option>`).join('')}
      </select></div>
    <div class="fg"><label>Fecha de entrega</label><input type="date" id="ko-date" value="${nextMonday()}"></div>
    <div class="fg"><label>¿Cuánto necesitás?</label><div id="ko-items"></div></div>
    <div class="fg"><label>Nota (opcional)</label><textarea id="ko-notes"></textarea></div>
    <button class="btn-sub" id="ko-send" onclick="submitKitchenOrder()">Enviar pedido</button>
    <div class="doc-note" id="ko-error" style="display:none;"></div>`;
  renderKitchenOrderItems();
}

export function renderKitchenOrderItems() {
  const list = _lists.find(l => l.id === document.getElementById('ko-list').value);
  const items = (list?.weekly_availability_items || []).filter(i => i.active !== false)
    .sort((a, b) => (a.crops?.name || '').localeCompare(b.crops?.name || ''));
  document.getElementById('ko-items').innerHTML = items.map(item => `
    <div style="display:flex;align-items:center;gap:.6rem;background:white;border:1px solid rgba(84,66,54,.1);border-radius:10px;padding:.6rem .8rem;margin-bottom:.5rem;">
      <div style="flex:1;font-family:sans-serif;">
        <div style="font-size:.95rem;color:var(--brown);">${escapeHtml(item.crops?.name)}</div>
        <div style="font-size:.72rem;color:var(--tm);">${escapeHtml(item.productive_areas?.name)} · hay ${Number(item.estimated_quantity)} ${escapeHtml(item.unit)}</div>
      </div>
      <input type="number" inputmode="decimal" min="0" step="any" data-item="${item.id}" aria-label="Cantidad de ${escapeHtml(item.crops?.name)}" style="width:5.5rem;font-size:1rem;">
      <span style="font-size:.8rem;font-family:sans-serif;color:var(--tm);min-width:3rem;">${escapeHtml(item.unit)}</span>
    </div>`).join('');
}

export async function submitKitchenOrder() {
  const btn = document.getElementById('ko-send');
  const errEl = document.getElementById('ko-error');
  errEl.style.display = 'none';
  const payload = {
    availability_id: document.getElementById('ko-list').value,
    delivery_date: document.getElementById('ko-date').value,
    notes: document.getElementById('ko-notes').value.trim() || null,
    items: [...document.querySelectorAll('#ko-items input[data-item]')]
      .filter(input => Number(input.value) > 0)
      .map(input => ({ availability_item_id: input.dataset.item, requested_quantity: Number(input.value) })),
  };
  btn.disabled = true;
  try {
    if (!payload.delivery_date) throw new Error('Elegí la fecha de entrega.');
    if (!payload.items.length) throw new Error('Escribí la cantidad de al menos un cultivo.');
    // Reintentar el mismo pedido reutiliza la clave, así no se duplica.
    const signature = JSON.stringify(payload);
    if (signature !== _requestSignature) {
      _requestSignature = signature;
      _requestKey = crypto.randomUUID();
    }
    await _api('/api/food/kitchen-orders', 'POST', { ...payload, request_key: _requestKey });
    openKitchen();
  } catch (e) {
    errEl.textContent = e.message;
    errEl.style.display = 'block';
    btn.disabled = false;
  }
}
