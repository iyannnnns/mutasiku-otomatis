import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const KARUHUN_KEY = process.env.KARUHUN_API_KEY;
const MCP_URL = 'https://kqris.web.id/mcp';

async function callKaruhun(tool, args) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${KARUHUN_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args }
    })
  });
  return await res.json();
}

async function poll() {
  console.log('Mulai cek pembayaran...');

  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .ilike('status', 'pending');

  if (error) {
    console.error('DB Error:', error);
    return;
  }

  console.log('Total PENDING:', orders.length);

  for (const order of orders) {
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

  console.log('Selesai.');
}

poll().catch(console.error);
