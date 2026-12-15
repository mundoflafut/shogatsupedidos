'use strict';
/**
 * Integração NEXORO PDV <-> site (Shogatsu Pedidos)
 *
 * O NEXORO (servidor do caixa) CONSULTA este site a cada poucos segundos — o PDV nunca precisa ser
 * acessível pela internet. Rotas (todas exigem o cabeçalho X-Sync-Key igual à variável SYNC_KEY do Render):
 *
 *   GET  /api/sync/pending   pedidos ainda não confirmados pelo PDV
 *   POST /api/sync/ack       o PDV confirma que gravou o pedido (e informa o número dele no PDV)
 *   POST /api/sync/status    o PDV muda o status (inclui cancelado + motivo) — o cliente vê no acompanhamento
 *   POST /api/sync/tracking  entregador / tempo de preparo (opcional)
 *   GET  /api/sync/reviews   avaliações (vazio por enquanto)
 *
 * Nada aqui apaga pedido, mexe em cardápio, em IP ou em rede. Só lê/atualiza data/orders.json.
 */
const crypto = require('crypto');

const FINAL = new Set(['entregue', 'cancelado']);
const RANK = { novo: 0, preparando: 1, saiu: 2, entregue: 3 };

// status do site -> status do NEXORO
const STATUS_OUT = { novo: 'recebido', preparando: 'em_preparo', saiu: 'saiu_para_entrega', entregue: 'entregue', cancelado: 'cancelado' };
// status do NEXORO -> status do site
const STATUS_IN = {
  recebido: 'novo', aceito: 'novo',
  em_producao: 'preparando', em_preparo: 'preparando', parcialmente_pronto: 'preparando', pronto: 'preparando',
  saiu_para_entrega: 'saiu',
  entregue: 'entregue', finalizado: 'entregue', fechado: 'entregue',
  cancelado: 'cancelado',
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

module.exports = function createNexoroSync(deps) {
  const { readJSON, writeJSON, ORDERS_FILE, readConfig, sendJSON, readBody, broadcast } = deps;

  function authorized(req) {
    const key = String(process.env.SYNC_KEY || '');
    if (key.length < 24) return { ok: false, code: 503, error: 'SYNC_KEY não configurada no servidor (mínimo 24 caracteres).' };
    if (!safeEqual(req.headers['x-sync-key'], key)) return { ok: false, code: 401, error: 'chave de sincronização inválida' };
    return { ok: true };
  }

  function slugFrom(query) {
    const first = String(query.slugs || '').split(',').map((s) => s.trim()).filter(Boolean)[0];
    return String(process.env.NEXORO_SLUG || first || 'shogatsu');
  }

  function toSyncOrder(o, slug, restaurantName) {
    const mode = o.mode === 'retirada' ? 'retirada' : 'delivery';
    const items = (Array.isArray(o.items) ? o.items : []).map((i) => ({
      name: i.name,
      quantity: Math.max(1, Number(i.qty) || 1),
      price: Number(i.price) || 0,
      station: Array.isArray(i.stations) && i.stations.length ? i.stations[0] : undefined,
    }));
    const trocoNum = Number(String(o.troco || '').replace(',', '.'));
    return {
      id: o.id,
      restaurantSlug: slug,
      restaurantName,
      shortCode: o.ticketNumber ? String(o.ticketNumber) : String(o.id).slice(-6),
      orderType: mode,
      status: STATUS_OUT[o.status] || 'recebido',
      items,
      serviceFee: 0,
      deliveryFee: mode === 'delivery' ? Number(o.fee) || 0 : 0,
      discount: Number(o.discount) || 0,
      couponCode: o.couponCode || undefined,
      paymentMethod: o.payMethod || undefined,
      // O cardápio online NÃO cobra online (exceto PIX confirmado): cartão/dinheiro são pagos NA ENTREGA.
      // O PDV só considera pago se vier paidOnline=true.
      paymentDetails: {
        origin: 'cardapio_online',
        paid: o.payMethod === 'pix' ? o.paid === true : false,
        paidOnline: o.payMethod === 'pix' && o.paid === true,
        cashChangeFor: Number.isFinite(trocoNum) && trocoNum > 0 ? trocoNum : undefined,
      },
      notes: o.obs || undefined,
      customerName: o.name,
      customerPhone: o.phone,
      deliveryAddress: mode === 'delivery' ? { street: o.address || '', neighborhood: o.hood || '' } : undefined,
      createdAt: o.createdAt,
      total: Number(o.total) || 0,
    };
  }

  async function pending(req, res, query) {
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
    const sinceMs = Date.parse(query.since || '') || 0;
    const cfg = readConfig().cfg || {};
    const slug = slugFrom(query);
    const orders = readJSON(ORDERS_FILE);
    // Só pedidos em andamento: pedido já entregue/cancelado no site antes do PDV buscar não entra (não polui o caixa nem o faturamento).
    const todo = orders.filter((o) => !(o.nexoro && o.nexoro.ackedAt) && !FINAL.has(o.status) && Date.parse(o.createdAt || '') >= sinceMs);
    todo.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return sendJSON(res, 200, {
      success: true,
      pendingTotal: todo.length,
      orders: todo.slice(0, limit).map((o) => toSyncOrder(o, slug, cfg.name || 'Shogatsu')),
    });
  }

  async function ack(req, res) {
    const body = await readBody(req);
    const acks = Array.isArray(body.acks) ? body.acks : [];
    const orders = readJSON(ORDERS_FILE);
    let marked = 0;
    let changed = false;
    for (const a of acks) {
      const o = orders.find((x) => x.id === String(a && a.id));
      if (!o) continue;
      if (!(o.nexoro && o.nexoro.ackedAt)) {
        o.nexoro = { ackedAt: new Date().toISOString(), localId: String((a && a.localId) || '') };
        marked++;
        changed = true;
      }
      // Número do pedido no PDV passa a ser o número exibido no site (painel e acompanhamento do cliente).
      const n = Math.floor(Number(a && a.pickupNumber));
      if (Number.isFinite(n) && n >= 1 && n <= 999999 && o.ticketNumber !== n) {
        o.ticketNumber = n;
        o.nexoro.pdvNumber = n;
        changed = true;
        try { broadcast('order-updated', o); } catch (e) { /* SSE é opcional */ }
      }
    }
    if (changed) writeJSON(ORDERS_FILE, orders);
    return sendJSON(res, 200, { success: true, marked });
  }

  async function status(req, res) {
    const body = await readBody(req);
    const updates = Array.isArray(body.updates) ? body.updates : [];
    const orders = readJSON(ORDERS_FILE);
    const results = [];
    let changed = false;
    for (const u of updates) {
      const id = String((u && u.id) || '');
      const o = orders.find((x) => x.id === id);
      if (!o) { results.push({ id, error: 'pedido não encontrado' }); continue; }
      const target = STATUS_IN[String(u.status || '')];
      // Retirada: "pronto" no PDV libera o botão "Recebi meu pedido" no app do cliente.
      if (String(u.status || '') === 'pronto' && o.mode === 'retirada' && !o.readyForPickup && !FINAL.has(o.status)) {
        o.readyForPickup = true; o.readyAt = new Date().toISOString(); changed = true;
        try { broadcast('order-updated', o); } catch (e) { /* SSE é opcional */ }
      }
      if (!target) { results.push({ id, error: 'status inválido' }); continue; }

      // número do pedido no PDV (se vier junto)
      const n = Math.floor(Number(u.pickupNumber));
      if (Number.isFinite(n) && n >= 1 && n <= 999999 && o.ticketNumber !== n) {
        o.ticketNumber = n;
        o.nexoro = { ...(o.nexoro || {}), pdvNumber: n };
        changed = true;
      }

      if (o.status === target) { results.push({ id, ok: true }); continue; }
      if (FINAL.has(o.status)) { results.push({ id, error: 'Transição inválida: pedido já ' + o.status }); continue; }
      if (target !== 'cancelado' && RANK[target] < RANK[o.status]) { results.push({ id, error: 'Transição inválida: não volta de ' + o.status + ' para ' + target }); continue; }

      o.status = target;
      if (target === 'cancelado') {
        const reason = String(u.reason || u.cancelReason || u.note || '').trim().slice(0, 200);
        o.cancelReason = reason || 'Cancelado pela loja';
        o.cancelledBy = 'loja';
        o.cancelledVia = 'nexoro';
      }
      if (target === 'entregue' && !o.deliveredAt) o.deliveredAt = new Date().toISOString();
      if (FINAL.has(target)) { o.courierLat = null; o.courierLng = null; o.courierLocationAt = null; }
      changed = true;
      try { broadcast('order-updated', o); } catch (e) { /* SSE é opcional */ }
      results.push({ id, ok: true });
    }
    if (changed) writeJSON(ORDERS_FILE, orders);
    return sendJSON(res, 200, { success: true, results });
  }

  async function tracking(req, res) {
    const body = await readBody(req);
    const updates = Array.isArray(body.updates) ? body.updates : [];
    const orders = readJSON(ORDERS_FILE);
    let changed = false;
    for (const u of updates) {
      const o = orders.find((x) => x.id === String((u && u.id) || ''));
      if (!o || FINAL.has(o.status)) continue;
      if (u.courierName !== undefined) {
        const name = String(u.courierName || '').slice(0, 60) || null;
        if (o.courierName !== name) { o.courierName = name; changed = true; }
      }
    }
    if (changed) writeJSON(ORDERS_FILE, orders);
    return sendJSON(res, 200, { success: true });
  }

  // Pedidos em que o cliente tocou em "Recebi" (retirada ou entrega) e o PDV ainda não foi avisado.
  function receivedList(res) {
    const orders = readJSON(ORDERS_FILE);
    const list = orders.filter((o) => o.receivedByCustomer && o.nexoro && o.nexoro.ackedAt && !o.nexoro.receivedAckedAt)
      .map((o) => ({ id: o.id, localId: (o.nexoro && o.nexoro.localId) || '', receivedAt: o.receivedAt || null, mode: o.mode || null }));
    return sendJSON(res, 200, { success: true, orders: list });
  }
  async function receivedAck(req, res) {
    const body = await readBody(req);
    const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(String));
    const orders = readJSON(ORDERS_FILE);
    let n = 0;
    for (const o of orders) {
      if (ids.has(o.id) && o.nexoro && !o.nexoro.receivedAckedAt) { o.nexoro.receivedAckedAt = new Date().toISOString(); n++; }
    }
    if (n) writeJSON(ORDERS_FILE, orders);
    return sendJSON(res, 200, { success: true, marked: n });
  }

  /** Retorna true se tratou a requisição. */
  async function handle(req, res, pathname, query) {
    if (!pathname.startsWith('/api/sync/')) return false;
    const auth = authorized(req);
    if (!auth.ok) { sendJSON(res, auth.code, { success: false, error: auth.error }); return true; }
    try {
      if (pathname === '/api/sync/pending' && req.method === 'GET') { await pending(req, res, query); return true; }
      if (pathname === '/api/sync/ack' && req.method === 'POST') { await ack(req, res); return true; }
      if (pathname === '/api/sync/status' && req.method === 'POST') { await status(req, res); return true; }
      if (pathname === '/api/sync/tracking' && req.method === 'POST') { await tracking(req, res); return true; }
      if (pathname === '/api/sync/received' && req.method === 'GET') { receivedList(res); return true; }
      if (pathname === '/api/sync/received-ack' && req.method === 'POST') { await receivedAck(req, res); return true; }
      if (pathname === '/api/sync/reviews' && req.method === 'GET') { sendJSON(res, 200, { success: true, reviews: [] }); return true; }
      if (pathname === '/api/sync/media' && req.method === 'GET') { sendJSON(res, 200, { success: true, names: [] }); return true; }
      sendJSON(res, 404, { success: false, error: 'rota de sincronização não existe' });
      return true;
    } catch (e) {
      console.error('⚠️  /api/sync:', e && e.stack || e);
      sendJSON(res, 500, { success: false, error: 'erro interno na sincronização' });
      return true;
    }
  }

  return { handle };
};
