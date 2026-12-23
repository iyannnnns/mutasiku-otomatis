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
