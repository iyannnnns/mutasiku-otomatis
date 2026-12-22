import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const KARUHUN_KEY = process.env.KARUHUN_API_KEY;
const KIOS_SECRET = process.env.KIOSMITU_SECRET_KEY;
const KIOS_PUBLIC = process.env.KIOSMITU_PUBLIC_KEY;
const KIOS_BASE   = process.env.KIOSMITU_BASE_URL; // isi nanti

const MCP_URL = 'https://kqris.web.id/mcp';

// ====== KARUHUN ======
async function callKaruhun(tool, args) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${KARUHUN_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args }
    })
  });
  return await res.json();
}

// ====== KIOSMITU REQUEST ======
async function kiosRequest(endpoint, method, payload, useSignature = false) {
  const headers = {
    'Authorization': `Bearer ${KIOS_SECRET}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json'
  };

  if (useSignature) {
    const nonce = String(Math.floor(Date.now() / 1000));
    const nonceHash = crypto.createHash('sha256').update(nonce + ':' + KIOS_PUBLIC).digest('hex');
    headers['X-Nonce'] = nonce;
    headers['X-Nonce-Hash'] = nonceHash;
  }

  let url = KIOS_BASE.replace(/\/+$/, '') + '/' + endpoint.replace(/^\/+/, '');
  let opts = { method, headers };

  if (method === 'GET' && payload && Object.keys(payload).length) {
    url += '?' + new URLSearchParams(payload).toString();
  } else if (method !== 'GET') {
    opts.body = JSON.stringify(payload || {});
  }

  const res = await fetch(url, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { status: false, message: 'Invalid JSON', raw: text, http_code: res.status };
  }
}

// ====== SYNC KATALOG (cari denom_id) ======
let denomIndexCache = null;

async function getDenomIndex() {
  if (denomIndexCache) return denomIndexCache;

  const res = await kiosRequest(process.env.KIOSMITU_ENDPOINT_SYNC || 'api/v1/api/sync', 'POST', {}, true);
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

  // partial match
  for (const [k, v] of Object.entries(idx)) {
    if (k.includes(needle) || needle.includes(k)) return v;
  }
  return null;
}

// ====== KIRIM ORDER KE KIOSMITU ======
async function kirimKeKiosMitu(order) {
  const denomId = await resolveDenomId(order.product, order.game_id || null);
  if (!denomId) {
    return { status: false, message: `Denom tidak ditemukan untuk ${order.product}` };
  }

  const payload = {
    denom_id: denomId,
    quantity: 1,
    target_id: order.customer_contact,
    ref_id: order.id
  };
  if (order.server_id) payload.server_id = order.server_id;

  return await kiosRequest(process.env.KIOSMITU_ENDPOINT_BELI || 'api/v1/api/beli2', 'POST', payload, true);
}

// ====== POLL UTAMA ======
async function poll() {
  console.log('⏳ Mulai cek pembayaran...');

  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .eq('status', 'PENDING');

  if (error) return console.error('DB Error:', error);

  for (const order of orders || []) {
    console.log(`Cek order ${order.id} (Rp ${order.amount})...`);

    const result = await callKaruhun('check_payment', {
      transaction_id: order.transaction_id,
      order_id: order.id
    });

    const status = (result?.result?.status || result?.result?.data?.status || '').toLowerCase();

    if (['paid', 'lunas', 'settlement'].includes(status)) {
      console.log(`✅ LUNAS: ${order.id}`);

      // Update Supabase jadi PAID
      await supabase.from('orders')
        .update({ status: 'PAID', paid_at: new Date().toISOString() })
        .eq('id', order.id);

      // Kirim ke KiosMitu
      try {
        console.log(`🚀 Kirim ke KiosMitu: ${order.product} → ${order.customer_contact}`);
        const kiosRes = await kirimKeKiosMitu(order);
        console.log('KiosMitu respons:', JSON.stringify(kiosRes).slice(0, 300));

        if (kiosRes.status === 'success' || kiosRes.status === true) {
          await supabase.from('orders')
            .update({ status: 'PROCESSED' })
            .eq('id', order.id);
          console.log(`✅ ${order.id} → PROCESSED`);
        } else {
          console.log(`❌ KiosMitu gagal: ${kiosRes.message}`);
          // Biarkan status PAID — bisa retry manual
        }
      } catch (err) {
        console.error(`❌ Exception kirim KiosMitu:`, err.message);
      }
    }
  }
  console.log('✔️ Selesai.');
}

poll().catch(console.error);
