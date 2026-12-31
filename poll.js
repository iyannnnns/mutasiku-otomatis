import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const KARUHUN_KEY = process.env.KARUHUN_API_KEY;
const MCP_URL = 'https://kqris.web.id/mcp';

const KIOS_SECRET = process.env.KIOSMITU_SECRET_KEY;
const KIOS_PUBLIC = process.env.KIOSMITU_PUBLIC_KEY;
const KIOS_BASE = process.env.KIOSMITU_BASE_URL;
const KIOS_BELI = process.env.KIOSMITU_ENDPOINT_BELI || 'api/beli2';
const KIOS_SYNC = process.env.KIOSMITU_ENDPOINT_SYNC || 'sync-data';

const LUNAS = ['paid', 'lunas', 'settlement', 'success', 'completed'];
const BATAL = ['expired', 'cancelled', 'canceled', 'failed', 'gagal'];

async function cekStatus(token) {
  try {
    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${KARUHUN_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'check_payment', arguments: { token } }
      })
    });
    const json = await res.json();
    const text = json?.result?.content?.[0]?.text;
    const data = text ? JSON.parse(text) : json?.result;
    return String(data?.status || data?.payment_status || data?.state || 'unknown').toLowerCase();
  } catch (e) {
    console.log('  Gagal cek Karuhun: ' + e.message);
    return 'unknown';
  }
}

async function kiosRequest(endpoint, method, payload) {
  const nonce = String(Math.floor(Date.now() / 1000));
  const headers = {
    'Authorization': `Bearer ${KIOS_SECRET}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'X-Nonce': nonce,
    'X-Nonce-Hash': crypto.createHash('sha256').update(nonce + ':' + KIOS_PUBLIC).digest('hex')
  };
  const url = KIOS_BASE.replace(/\/+$/, '') + '/' + endpoint.replace(/^\/+/, '');
  const res = await fetch(url, { method, headers, body: JSON.stringify(payload || {}) });
  const text = await res.text();
  if (text.includes('Just a moment')) {
    throw Object.assign(new Error('Diblokir Cloudflare'), { blokir: true });
  }
  try { return JSON.parse(text); }
  catch { return { status: false, message: 'Invalid JSON (HTTP ' + res.status + ')' }; }
}

let denomIndexCache = null;

async function getDenomIndex() {
  if (denomIndexCache) return denomIndexCache;
  const res = await kiosRequest(KIOS_SYNC, 'POST', {});
  const denoms = res?.data?.denoms || [];
  if (!denoms.length) throw new Error('Sync denom gagal: ' + res?.message);
  const index = {};
  for (const d of denoms) {
    if (!d.id) continue;
    if (d.mitu_code) index[String(d.mitu_code).toLowerCase()] = d.id;
    if (d.itemku_code) index[String(d.itemku_code).toLowerCase()] = d.id;
    if (d.name && d.game_id) index[`${String(d.name).toLowerCase()}|game:${d.game_id}`] = d.id;
  }
  return (denomIndexCache = index);
}

async function resolveDenomId(code, gameId) {
  const needle = String(code).trim().toLowerCase();
  const idx = await getDenomIndex();
  return idx[needle]
    || idx[`${needle}|game:${gameId}`]
    || Object.values(idx).find(id => String(id) === needle)
    || null;
}

async function kirimKeKiosMitu(order) {
  let denomId;
  try {
    const code = order.sku || order.product;
    if (!code) throw new Error('SKU kosong');
    denomId = await resolveDenomId(code, order.game_id);
    if (!denomId) throw new Error('Denom tidak ditemukan: ' + code);
  } catch (e) {
    return { belumDikirim: true, blokir: e.blokir, message: e.message };
  }
  const payload = { denom_id: denomId, quantity: 1, target_id: order.customer_contact, ref_id: order.id };
  if (order.server_id) payload.server_id = order.server_id;
  return kiosRequest(KIOS_BELI, 'POST', payload);
}

async function update(table, values, column, value) {
  const { error } = await supabase.from(table).update(values).eq(column, value);
  if (error) console.error('  DB Error:', error.message);
  return !error;
}

async function ambil(table, status) {
  const { data, error } = await supabase.from(table).select('*').ilike('status', status);
  if (error) console.error('DB Error:', error.message);
  return data || [];
}

// PROSES 1: CEK PEMBAYARAN
async function pollPayments() {
  const orders = await ambil('orders', 'pending');
  console.log('Total PENDING:', orders.length);

  for (const order of orders) {
    if (!order.transaction_id) {
      console.log(order.id, 'Skip: transaction_id kosong');
      continue;
    }
    const status = await cekStatus(order.transaction_id);
    console.log(order.id, 'Status Karuhun:', status);

    if (LUNAS.includes(status)) {
      await update('orders', { status: 'PAID', paid_at: new Date().toISOString() }, 'id', order.id);
    } else if (BATAL.includes(status)) {
      await update('orders', { status: 'EXPIRED' }, 'id', order.id);
    }
  }
}

// PROSES 2: KIRIM KE KIOSMITU
async function processPaidOrders() {
  const orders = await ambil('orders', 'paid');
  console.log('Total PAID:', orders.length);

  for (const order of orders) {
    // Tandai dulu agar tidak terkirim dua kali
    const { data: tanda, error } = await supabase.from('orders')
      .update({ status: 'PROCESSING' })
      .eq('id', order.id).eq('status', order.status)
      .select();
    if (error) { console.error('  DB Error:', error.message); continue; }
    if (!tanda.length) continue;

    let status = 'CEK_MANUAL';
    let blokir = false;
    try {
      const r = await kirimKeKiosMitu(order);
      if (r.status === true || r.status === 'success') status = 'PROCESSED';
      else if (r.belumDikirim) status = 'PAID';
      blokir = r.blokir;
      console.log(order.id, status, r.message || '');
    } catch (e) {
      if (e.blokir) { status = 'PAID'; blokir = true; }
      console.log(order.id, status, e.message);
    }
    await update('orders', { status }, 'id', order.id);
    if (blokir) break;
  }
}

// PROSES 3: CEK AKTIVASI MITRA
async function pollAktivasi() {
  const list = await ambil('transaksi_aktivasi', 'pending');
  console.log('Total aktivasi PENDING:', list.length);

  for (const trx of list) {
    if (!trx.transaction_id) continue;
    const status = await cekStatus(trx.transaction_id);
    console.log(trx.id, 'Status Karuhun:', status);

    if (LUNAS.includes(status)) {
      const now = new Date().toISOString();
      const ok = await update('mitra', { status_aktivasi: 'ACTIVE', aktivasi_dibayar_at: now }, 'user_id', trx.mitra_id)
        && await update('users', { status: 'active' }, 'user_id', trx.mitra_id);
      if (ok) await update('transaksi_aktivasi', { status: 'PAID', paid_at: now }, 'id', trx.id);
    } else if (BATAL.includes(status)) {
      await update('transaksi_aktivasi', { status: 'EXPIRED' }, 'id', trx.id);
    }
  }
}

async function main() {
  await pollPayments();
  await processPaidOrders();
  await pollAktivasi();
  console.log('Selesai.');
}

main().catch(console.error);
