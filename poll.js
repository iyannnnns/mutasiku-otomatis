import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const env = process.env;
const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
const KIOS_BASE = 'https://kiosmitu.com/api/v1';
const LUNAS = ['paid', 'lunas', 'settlement', 'success', 'completed'];
const BATAL = ['expired', 'cancelled', 'canceled', 'failed', 'gagal'];

// ===== KARUHUN =====
async function cekStatus(token) {
  try {
    const res = await fetch('https://kqris.web.id/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.KARUHUN_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'check_payment', arguments: { token } } })
    });
    const json = await res.json();
    const text = json?.result?.content?.[0]?.text;
    const data = text ? JSON.parse(text) : json?.result;
    return String(data?.status || data?.payment_status || data?.state || 'unknown').toLowerCase();
  } catch (e) {
    console.log('Gagal cek Karuhun:', e.message);
    return 'unknown';
  }
}

// ===== KIOSMITU =====
async function kiosPost(path, body) {
  const nonce = String(Math.floor(Date.now() / 1000));
  const hash = crypto.createHash('sha256')
    .update(`${nonce}:${env.KIOSMITU_PUBLIC_KEY}`).digest('hex');
  const res = await fetch(`${KIOS_BASE}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.KIOSMITU_SECRET_KEY}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Nonce': nonce,
      'X-Nonce-Hash': hash
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (text.includes('Just a moment')) {
    throw Object.assign(new Error('Diblokir Cloudflare'), { blokir: true });
  }
  if (res.status >= 500) throw new Error('Server error ' + res.status);
  return JSON.parse(text);
}

let denoms;

async function cariDenom(order) {
  const code = String(order.sku || order.product || '').trim().toLowerCase();
  if (!code) throw new Error('SKU kosong');
  if (/^\d+$/.test(code)) return Number(code); // angka = denom_id

  if (!denoms) {
    const res = await kiosPost('sync-data');
    if (!res?.data?.denoms) throw new Error('Sync gagal: ' + (res.message || res.error));
    denoms = res.data.denoms;
  }
  const sama = v => String(v ?? '').toLowerCase() === code;
  const d = denoms.find(x => sama(x.mitu_code) || sama(x.itemku_code)
    || (sama(x.name) && x.game_id == order.game_id));
  if (!d) throw new Error('Denom tidak ditemukan: ' + code);
  return d.id;
}

// ===== SUPABASE =====
async function update(table, values, column, value) {
  const { error } = await supabase.from(table).update(values).eq(column, value);
  if (error) console.log('DB Error:', error.message);
  return !error;
}

async function ambil(table, status) {
  const { data, error } = await supabase.from(table).select('*').ilike('status', status);
  if (error) console.log('DB Error:', error.message);
  console.log(`${table} ${status}:`, data?.length ?? 0);
  return data || [];
}

// ===== PROSES 1: CEK PEMBAYARAN =====
async function pollPayments() {
  for (const order of await ambil('orders', 'pending')) {
    if (!order.transaction_id) {
      console.log(order.id, 'transaction_id kosong');
      continue;
    }
    const status = await cekStatus(order.transaction_id);
    console.log(order.id, status);
    if (LUNAS.includes(status)) {
      await update('orders', { status: 'PAID', paid_at: new Date().toISOString() }, 'id', order.id);
    } else if (BATAL.includes(status)) {
      await update('orders', { status: 'EXPIRED' }, 'id', order.id);
    }
  }
}

// ===== PROSES 2: KIRIM ORDER =====
async function processPaidOrders() {
  for (const order of await ambil('orders', 'paid')) {
    const { data: tanda, error } = await supabase.from('orders')
      .update({ status: 'PROCESSING' })
      .eq('id', order.id).eq('status', order.status).select();
    if (error) console.log('DB Error:', error.message);
    if (!tanda?.length) continue;

    let status = 'PAID';
    let terkirim = false;
    let blokir = false;
    try {
      const payload = {
        denom_id: await cariDenom(order),
        quantity: 1,
        target_id: String(order.customer_contact),
        ref_id: String(order.id)
      };
      if (order.server_id) payload.server_id = String(order.server_id);

      terkirim = true;
      const r = await kiosPost('api/beli2', payload);
      if (r.status === 'success') status = 'PROCESSED';
      console.log(order.id, status, r.message || r.error, 'trxid:', r.trxid ?? '-');
    } catch (e) {
      blokir = e.blokir;
      if (terkirim && !blokir) status = 'CEK_MANUAL';
      console.log(order.id, status, e.message);
    }
    await update('orders', { status }, 'id', order.id);
    if (blokir) break;
  }
}

// ===== PROSES 3: AKTIVASI MITRA =====
async function pollAktivasi() {
  for (const trx of await ambil('transaksi_aktivasi', 'pending')) {
    if (!trx.transaction_id) continue;
    const status = await cekStatus(trx.transaction_id);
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

await pollPayments();
await processPaidOrders();
await pollAktivasi();
console.log('Selesai.');
