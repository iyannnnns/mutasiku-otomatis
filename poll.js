import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

// ===== PROXY WEBSHARE =====
const PROXY_USER = 'azwczdqz';
const PROXY_PASS = 'q9p1t51a08xn';
const PROXY_HOST = 'p.webshare.io';
const PROXY_PORT = '80';

const PROXY_URL = `http://${PROXY_USER}:${PROXY_PASS}@${PROXY_HOST}:${PROXY_PORT}`;
const proxyAgent = new ProxyAgent(PROXY_URL);
console.log('Proxy aktif: http://***:***@' + PROXY_HOST + ':' + PROXY_PORT);

// ===== ENV =====
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  {
    global: {
      fetch: (url, options = {}) => undiciFetch(url, { ...options, dispatcher: proxyAgent })
    }
  }
);

const KARUHUN_KEY = process.env.KARUHUN_API_KEY;
const MCP_URL = 'https://kqris.web.id/mcp';

// ===== KIOSMITU =====
const KIOS_SECRET = process.env.KIOSMITU_SECRET_KEY;
const KIOS_PUBLIC = process.env.KIOSMITU_PUBLIC_KEY;
const KIOS_BASE   = 'https://kiosmitu.com/api/v1';
const KIOS_BELI   = process.env.KIOSMITU_ENDPOINT_BELI || 'api/beli2';
const KIOS_SYNC   = process.env.KIOSMITU_ENDPOINT_SYNC || 'sync-data';

async function callKaruhun(tool, args) {
  const res = await undiciFetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${KARUHUN_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: tool, arguments: args }
    }),
    dispatcher: proxyAgent
  });
  return await res.json();
}

async function kiosRequest(endpoint, method, payload, useSignature = false) {
  const headers = {
    'Authorization': `Bearer ${KIOS_SECRET}`,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
    'Content-Type': 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Referer': 'https://kiosmitu.com/',
    'Origin': 'https://kiosmitu.com'
  };
  if (useSignature) {
    const nonce = String(Math.floor(Date.now() / 1000));
    const nonceHash = crypto.createHash('sha256').update(nonce + ':' + KIOS_PUBLIC).digest('hex');
    headers['X-Nonce'] = nonce;
    headers['X-Nonce-Hash'] = nonceHash;
  }
  let url = KIOS_BASE.replace(/\/+$/, '') + '/' + endpoint.replace(/^\/+/, '');
  let opts = { method, headers, dispatcher: proxyAgent };
  if (method === 'GET' && payload && Object.keys(payload).length) {
    url += '?' + new URLSearchParams(payload).toString();
  } else if (method !== 'GET') {
    opts.body = JSON.stringify(payload || {});
  }

  console.log('  [DEBUG] ' + method + ' ' + url);

  const res = await undiciFetch(url, opts);
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { return { status: false, message: 'Invalid JSON', raw: text, http_code: res.status }; }
}

let denomIndexCache = null;

async function getDenomIndex() {
  if (denomIndexCache) return denomIndexCache;
  const res = await kiosRequest(KIOS_SYNC, 'POST', {}, true);
  const denoms = res?.data?.denoms || [];
  const index = {};
  for (const d of denoms) {
    if (!d.id) continue;
    if (d.mitu_code) index[String(d.mitu_code).toLowerCase()] = d.id;
    if (d.itemku_code) index[String(d.itemku_code).toLowerCase()] = d.id;
    if (d.name && d.game_id) index[`${String(d.name).toLowerCase()}|game:${d.game_id}`] = d.id;
  }
  denomIndexCache = index;
  return index;
}

async function resolveDenomId(serviceCode, gameId = null) {
  const code = String(serviceCode).trim();
  if (/^\d+$/.test(code)) return parseInt(code, 10);
  const idx = await getDenomIndex();
  const needle = code.toLowerCase();
  if (idx[needle]) return idx[needle];
  if (gameId && idx[`${needle}|game:${gameId}`]) return idx[`${needle}|game:${gameId}`];
  for (const [k, v] of Object.entries(idx)) {
    if (k.includes(needle) || needle.includes(k)) return v;
  }
  return null;
}

async function kirimKeKiosMitu(order) {
  const code = order.sku || order.product;
  const denomId = await resolveDenomId(code, order.game_id || null);
  if (!denomId) return { status: false, message: `Denom tidak ditemukan: ${code}` };

  const payload = {
    denom_id: denomId,
    quantity: 1,
    target_id: order.customer_contact,
    ref_id: order.id
  };
  if (order.server_id) payload.server_id = order.server_id;

  return await kiosRequest(KIOS_BELI, 'POST', payload, true);
}

// ============ PROSES 1: CEK PEMBAYARAN ============
async function pollPayments() {
  console.log('Cek pembayaran PENDING...');
  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .ilike('status', 'pending');
  if (error) return console.error('DB Error:', error);

  console.log('Total PENDING:', orders.length);

  for (const order of orders || []) {
    console.log('Cek ' + order.id + ' | trx=' + order.transaction_id + ' | Rp' + order.amount);

    if (!order.transaction_id) {
      console.log('  Skip: transaction_id kosong');
      continue;
    }

    const result = await callKaruhun('check_payment', {
      token: order.transaction_id
    });

    let paymentStatus = 'unknown';
    try {
      if (result && result.result && result.result.content && result.result.content[0] && result.result.content[0].text) {
        const inner = JSON.parse(result.result.content[0].text);
        paymentStatus = (inner.status || inner.payment_status || inner.state || 'unknown').toLowerCase();
      } else if (result && result.result && result.result.status) {
        paymentStatus = String(result.result.status).toLowerCase();
      }
    } catch (e) {
      console.log('  Parse error: ' + e.message);
    }

    console.log('  Status Karuhun: ' + paymentStatus);

    if (['paid', 'lunas', 'settlement', 'success', 'completed'].indexOf(paymentStatus) !== -1) {
      console.log('  LUNAS! Update Supabase -> PAID');
      await supabase
        .from('orders')
        .update({ status: 'PAID', paid_at: new Date().toISOString() })
        .eq('id', order.id);
    } else if (['expired', 'cancelled', 'canceled', 'failed', 'gagal'].indexOf(paymentStatus) !== -1) {
      console.log('  EXPIRED! Update Supabase -> EXPIRED');
      await supabase
        .from('orders')
        .update({ status: 'EXPIRED' })
        .eq('id', order.id);
    }
  }
}

// ============ PROSES 2: KIRIM KE KIOSMITU ============
async function processPaidOrders() {
  console.log('Proses order PAID -> KiosMitu...');
  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .ilike('status', 'paid');
  if (error) return console.error('DB Error:', error);

  console.log('Total PAID:', orders.length);

  for (const order of orders || []) {
    const code = order.sku || order.product;
    console.log('Kirim ' + order.id + ': ' + code + ' -> ' + order.customer_contact);
    try {
      const kiosRes = await kirimKeKiosMitu(order);
      console.log('  KiosMitu respons:', JSON.stringify(kiosRes).slice(0, 200));

      if (kiosRes.status === 'success' || kiosRes.status === true) {
        await supabase.from('orders')
          .update({ status: 'PROCESSED' })
          .eq('id', order.id);
        console.log('  PROCESSED: ' + order.id);
      } else {
        console.log('  GAGAL: ' + (kiosRes.message || 'unknown'));
      }
    } catch (err) {
      console.error('  Exception: ' + err.message);
    }
  }
}

// ============ PROSES 3: CEK AKTIVASI MITRA (PENDAFTARAN MITRA) ============
async function pollAktivasi() {
  console.log('Cek aktivasi mitra PENDING...');
  const { data, error } = await supabase
    .from('transaksi_aktivasi')
    .select('*')
    .ilike('status', 'pending');
  if (error) return console.error('DB Error:', error);

  console.log('Total aktivasi PENDING:', data.length);

  for (const trx of data || []) {
    if (!trx.transaction_id) {
      console.log('  Skip: transaction_id kosong');
      continue;
    }

    console.log('Cek aktivasi ' + trx.id + ' | trx=' + trx.transaction_id);

    const result = await callKaruhun('check_payment', {
      token: trx.transaction_id
    });

    let paymentStatus = 'unknown';
    try {
      if (result && result.result && result.result.content && result.result.content[0] && result.result.content[0].text) {
        const inner = JSON.parse(result.result.content[0].text);
        paymentStatus = (inner.status || inner.payment_status || inner.state || 'unknown').toLowerCase();
      } else if (result && result.result && result.result.status) {
        paymentStatus = String(result.result.status).toLowerCase();
      }
    } catch (e) {
      console.log('  Parse error: ' + e.message);
    }

    console.log('  Status Karuhun: ' + paymentStatus);

    if (['paid', 'lunas', 'settlement', 'success', 'completed'].indexOf(paymentStatus) !== -1) {
      console.log('  LUNAS! Update aktivasi -> PAID');

      await supabase.from('transaksi_aktivasi')
        .update({ status: 'PAID', paid_at: new Date().toISOString() })
        .eq('id', trx.id);

      await supabase.from('mitra')
        .update({ status_aktivasi: 'ACTIVE', aktivasi_dibayar_at: new Date().toISOString() })
        .eq('user_id', trx.mitra_id);

      await supabase.from('users')
        .update({ status: 'active' })
        .eq('user_id', trx.mitra_id);

      console.log('  Mitra AKTIF: ' + trx.mitra_id);
    } else if (['expired', 'cancelled', 'canceled', 'failed', 'gagal'].indexOf(paymentStatus) !== -1) {
      console.log('  EXPIRED! Update aktivasi -> EXPIRED');
      await supabase.from('transaksi_aktivasi')
        .update({ status: 'EXPIRED' })
        .eq('id', trx.id);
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
