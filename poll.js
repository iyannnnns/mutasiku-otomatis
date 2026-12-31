let denomIndexCache = null;

async function getDenomIndex() {
  if (denomIndexCache) return denomIndexCache;
  const res = await kiosRequest(KIOS_SYNC, 'POST', {}, true);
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

// Hanya cocok persis, supaya tidak salah kirim produk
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
    if (!order.sku) throw new Error('SKU kosong');
    denomId = await resolveDenomId(order.sku, order.game_id);
    if (!denomId) throw new Error('Denom tidak ditemukan: ' + order.sku);
  } catch (e) {
    return { belumDikirim: true, blokir: e.blokir, message: e.message };
  }
  const payload = { denom_id: denomId, quantity: 1, target_id: order.customer_contact, ref_id: order.id };
  if (order.server_id) payload.server_id = order.server_id;
  return kiosRequest(KIOS_BELI, 'POST', payload, true);
}

async function setStatus(id, status) {
  const { error } = await supabase.from('orders').update({ status }).eq('id', id);
  if (error) console.error('  DB Error:', error.message);
}

async function processPaidOrders() {
  console.log('Proses order PAID -> KiosMitu...');
  const { data: orders, error } = await supabase.from('orders').select('*').ilike('status', 'paid');
  if (error) return console.error('DB Error:', error);

  for (const order of orders) {
    // Kunci order dulu agar tidak terkirim dua kali
    const { data: kunci, error: errKunci } = await supabase.from('orders')
      .update({ status: 'PROCESSING' })
      .eq('id', order.id).eq('status', order.status)
      .select();
    if (errKunci) { console.error('  DB Error:', errKunci.message); continue; }
    if (!kunci.length) continue;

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
    await setStatus(order.id, status);
    if (blokir) break;
  }
}
