// ============================================================
// REIMBURSEMENTS MODULE — money I paid for others and got back
// An income transaction lists the expenses it pays back in `reimburses: [expenseId, …]`.
// The expense then counts only for what is left, and the income only for what exceeds it.
// Real amounts are never changed: account balances keep using them.
// Pure functions, sums in integer cents.
// ============================================================
const Reimbursements = (() => {
  const cents = v => Math.round((Number(v) || 0) * 100) || 0;

  const canPayBack = t => !!t && t.amountEUR > 0 && t.category !== '__exchange__';
  const canBePaid  = t => !!t && t.amountEUR < 0 && t.category !== '__exchange__';
  const linksOf    = t => Array.isArray(t?.reimburses) ? t.reimburses : [];

  // → { [transaction id]: cents } — for an expense what was paid back, for an income what was used.
  // An income on several expenses is split in proportion to what is still open on each one.
  // Links to deleted transactions, or whose sign changed, are ignored.
  function compute(transactions) {
    const out = {};
    const incomes = (transactions || []).filter(t => linksOf(t).length && canPayBack(t))
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id)));
    if (!incomes.length) return out;
    const byId = new Map(transactions.map(t => [t.id, t]));
    const open = t => -cents(t.amountEUR) - (out[t.id] || 0);

    incomes.forEach(inc => {
      const targets = [...new Set(linksOf(inc))].map(id => byId.get(id)).filter(t => canBePaid(t) && open(t) > 0);
      const total = targets.reduce((s, t) => s + open(t), 0);
      const use = Math.min(cents(inc.amountEUR), total);
      if (!use) return;
      const parts = targets.map(t => ({ t, room: open(t), cents: Math.floor(use * open(t) / total) }));
      let left = use - parts.reduce((s, p) => s + p.cents, 0);
      // Cents lost in rounding go to the first expenses with room
      parts.forEach(p => { const add = Math.min(left, p.room - p.cents); p.cents += add; left -= add; });
      parts.forEach(p => { out[p.t.id] = (out[p.t.id] || 0) + p.cents; });
      out[inc.id] = use;
    });
    return out;
  }

  // Incomes linked to an expense
  const incomesOf = (transactions, expenseId) => transactions.filter(t => canPayBack(t) && linksOf(t).includes(expenseId));

  return { compute, canPayBack, canBePaid, linksOf, incomesOf };
})();
