// ============================================================
// BALANCES MODULE — expected vs real balance of each account
// Pure functions: no DOM, no Firestore. Sums are in integer cents of the
// account's own currency, so there are no floating point leftovers.
//
// An account is a transaction `source` ('revolut_eur', 'intesa', …). Wallets are budgets, not accounts.
//   expected(date) = baseline balance + every movement dated after the baseline, up to `date` included
// Movements are the transactions of that account plus `accountMovements`: transfers and
// currency exchanges between my own accounts, which are not income or spending.
// A balance always means "at the end of that day": transactions have a date but no time.
// ============================================================
const Balances = (() => {

  const ACCOUNTS = {
    revolut_eur: { label: 'Revolut EUR',      currency: 'EUR' },
    revolut_usd: { label: 'Revolut USD',      currency: 'USD' },
    intesa:      { label: 'Intesa San Paolo', currency: 'EUR' },
    satispay:    { label: 'Satispay',         currency: 'EUR' }
  };
  // Older iOS versions saved Intesa under another id
  const ALIASES = { intesa_eur: 'intesa' };
  // Cent rounding: up to 2 cents is still a match
  const TOLERANCE = 2;
  const DAY = 86400000;

  // ── Small helpers ────────────────────────────────────────
  const cents = v => Math.round((Number(v) || 0) * 100) || 0;
  const near  = (a, b, tol = TOLERANCE) => Math.abs(a - b) <= tol;
  const dayNum = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY);
  const daysBetween = (a, b) => dayNum(b) - dayNum(a);

  // '' = no account ("Altro / Contanti" or missing source)
  function accountOf(source) {
    const s = String(source || '').trim();
    if (!s || s === 'other') return '';
    return ALIASES[s] || s;
  }

  function accountInfo(id) {
    return { id, ...(ACCOUNTS[id] || { label: id, currency: /_usd$/i.test(id) ? 'USD' : 'EUR' }) };
  }

  // "1.234,56", "1,234.56", "1234.5", "€ 1 234" → number, null when it is not an amount.
  // A single separator followed by exactly 3 digits is a thousands separator (balances have 2 decimals).
  function parseAmount(text) {
    const s = String(text ?? '').replace(/[\s€$'’]/g, '').replace(/[−–]/g, '-');
    let plain = null;
    if (/^[+-]?\d{1,3}([.,])\d{3}(\1\d{3})*$/.test(s)) plain = s.replace(/[.,]/g, '');      // 1.234 · 1,234,567
    else if (/^[+-]?\d{1,3}(\.\d{3})+,\d*$/.test(s)) plain = s.replace(/\./g, '').replace(',', '.'); // 1.234,56
    else if (/^[+-]?\d{1,3}(,\d{3})+\.\d*$/.test(s)) plain = s.replace(/,/g, '');             // 1,234.56
    else if (/^[+-]?(\d+[.,]?\d*|[.,]\d+)$/.test(s)) plain = s.replace(',', '.');              // 1234,5
    if (plain === null) return null;
    const n = Number(plain);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  }

  // ── EUR/USD rate ─────────────────────────────────────────
  // USD for 1 EUR: average of my recorded exchanges, else the one implied by the converted USD transactions.
  // Saved as {eurSpent, usdReceived} (older web imports: {eur, usd}); re-imports can repeat them.
  function exchangePairs(data) {
    const seen = new Set();
    return (data.exchangeRates || []).map(r => ({
      date: String(r.date || '').substring(0, 10),
      eur: Number(r.eurSpent ?? r.eur), usd: Number(r.usdReceived ?? r.usd)
    })).filter(r => {
      const key = `${r.date}|${r.eur}|${r.usd}`;
      // Older imports could pair the wrong amounts: an impossible rate is ignored
      if (!(r.eur > 0 && r.usd > 0) || !Import.plausibleRate(r.usd / r.eur) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function usdRate(data) {
    let eur = 0, usd = 0;
    exchangePairs(data).forEach(r => { eur += r.eur; usd += r.usd; });
    if (eur > 0) return { rate: usd / eur, from: 'exchanges' };
    (data.transactions || []).forEach(t => {
      if (t.currency === 'USD' && t.amount && t.amountEUR) {
        usd += Math.abs(t.amount); eur += Math.abs(t.amountEUR);
      }
    });
    return eur > 0 ? { rate: usd / eur, from: 'transactions' } : { rate: null, from: null };
  }

  function convert(c, from, to, rate) {
    if (from === to) return c;
    if (!rate) return null;
    if (from === 'USD' && to === 'EUR') return Math.round(c / rate);
    if (from === 'EUR' && to === 'USD') return Math.round(c * rate);
    return null;
  }

  // ── Entries: what moves an account's balance ─────────────
  // { id, kind: 'tx'|'move', date, text, cents, approx, tx?, move? }
  // cents = null when the amount is in another currency and cannot be converted.
  function txEntry(t, account, rate) {
    const cur = t.currency || 'EUR';
    const acc = accountInfo(account).currency;
    // The sign is in amountEUR: entries typed by hand can have a positive `amount`
    const raw = t.amount || t.amountEUR || 0;
    const sign = (t.amountEUR || raw) < 0 ? -1 : 1;
    let c = null, approx = false;
    if (cur === acc) {
      // The fee is charged on top of the amount (Revolut "Fee" column)
      c = sign * Math.abs(cents(raw)) - cents(t.fee);
    } else {
      approx = true;
      if (acc === 'EUR' && t.amountEUR != null) c = cents(t.amountEUR);
      else if (acc === 'USD' && t.amountEUR != null) c = convert(cents(t.amountEUR), 'EUR', 'USD', rate);
    }
    return { id: t.id, kind: 'tx', date: t.date, text: t.description || '', cents: c, approx, tx: t };
  }

  function moveEntry(m) {
    const acc = accountInfo(accountOf(m.account)).currency;
    const same = (m.currency || acc) === acc;
    return { id: m.id, kind: 'move', date: m.date, text: m.description || 'Trasferimento',
      cents: same ? cents(m.amount) - cents(m.fee) : null, approx: !same, move: m };
  }

  function buildIndex(data) {
    const { rate, from } = usdRate(data);
    const byAccount = {};
    const unassigned = [];
    const add = (acc, e) => (byAccount[acc] || (byAccount[acc] = [])).push(e);
    const txIds = new Set();
    (data.transactions || []).forEach(t => {
      txIds.add(t.id);
      if (!t.date) return;
      const acc = accountOf(t.source);
      if (acc) add(acc, txEntry(t, acc, rate)); else unassigned.push(t);
    });
    (data.accountMovements || []).forEach(m => {
      const acc = accountOf(m.account);
      // The same bank row may later be imported as a normal transaction: count it once
      if (!acc || !m.date || (m.importId && txIds.has(m.importId))) return;
      add(acc, moveEntry(m));
    });
    Object.values(byAccount).forEach(l => l.sort((a, b) => a.date.localeCompare(b.date)));
    unassigned.sort((a, b) => b.date.localeCompare(a.date));
    return { byAccount, unassigned, rate, rateFrom: from, pairs: exchangePairs(data) };
  }

  const sumBetween = (entries, after, upTo) =>
    entries.reduce((s, e) => s + (e.cents !== null && e.date > after && e.date <= upTo ? e.cents : 0), 0);

  // ── Checks of one account ────────────────────────────────
  // The baseline is the latest check saved with kind 'baseline', or the oldest check if none is.
  // Checks saved before that baseline are history only.
  const byDate = (a, b) => a.date.localeCompare(b.date) || String(a.createdAt).localeCompare(String(b.createdAt));

  function resolveChecks(checks) {
    const all = [...checks].sort(byDate);
    if (!all.length) return { all, baseline: null, live: [] };
    const flagged = all.filter(c => c.kind === 'baseline')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const baseline = flagged[0] || all[0];
    const live = all.filter(c => c === baseline || (c.date >= baseline.date &&
      (!flagged.length || String(c.createdAt) > String(baseline.createdAt))));
    return { all, baseline, live };
  }

  function accountState(id, index, checks, today) {
    const info = accountInfo(id);
    const entries = index.byAccount[id] || [];
    const { all, baseline, live } = resolveChecks(checks);
    const out = { ...info, entries, checks: all, baseline, state: 'none', latest: null, lastMatch: null, expectedNow: null };
    if (!baseline) return out;

    const expectedAt = date => cents(baseline.real) + sumBetween(entries, baseline.date, date);
    // Always recomputed: fixing a transaction also fixes the result of the checks after it
    out.evaluated = live.map(c => {
      const expected = c === baseline ? cents(c.real) : expectedAt(c.date);
      const diff = cents(c.real) - expected;
      return { check: c, date: c.date, real: cents(c.real), expected, diff, match: Math.abs(diff) <= TOLERANCE };
    });
    // On the same day, the last one entered counts
    const order = c => (c.check === baseline ? 0 : 1);
    out.latest = [...out.evaluated].sort((a, b) =>
      a.date.localeCompare(b.date) || order(a) - order(b) || byDate(a.check, b.check)).pop();
    out.state = out.latest.check === baseline ? 'baseline' : out.latest.match ? 'match' : 'off';
    out.lastMatch = [...out.evaluated].reverse().find(e => e.match && e.date < out.latest.date) ||
      out.evaluated.find(e => e.check === baseline);
    out.expectedNow = expectedAt(today);
    out.since = entries.filter(e => e.date > out.latest.date && e.date <= today);
    const from = out.lastMatch.date, to = out.latest.date;
    out.window = { from, to, entries: entries.filter(e => e.date <= to && (from === to ? e.date === to : e.date > from)) };
    return out;
  }

  // What the platform expects on `date`; null without a baseline or before it
  function expectedOn(acc, date) {
    if (!acc.baseline || date < acc.baseline.date) return null;
    return cents(acc.baseline.real) + sumBetween(acc.entries, acc.baseline.date, date);
  }

  // ── Everything the page needs ────────────────────────────
  function analyse(data, today) {
    const index = buildIndex(data);
    const checks = {};
    (data.balanceChecks || []).forEach(c => {
      const acc = accountOf(c.account);
      if (acc && c.date) (checks[acc] || (checks[acc] = [])).push(c);
    });
    const ids = [...new Set([...Object.keys(ACCOUNTS), ...Object.keys(index.byAccount).sort(), ...Object.keys(checks).sort()])];
    const accounts = ids.map(id => accountState(id, index, checks[id] || [], today));

    // Total in EUR, each account at the date of its own last check
    const total = { real: 0, diff: 0, checked: 0, ok: 0, off: 0, baseline: 0, excluded: [], usesRate: false };
    accounts.filter(a => a.latest).forEach(a => {
      total.checked++;
      total[{ off: 'off', match: 'ok', baseline: 'baseline' }[a.state]]++;
      const real = convert(a.latest.real, a.currency, 'EUR', index.rate);
      if (real === null) { total.excluded.push(a.label); return; }
      if (a.currency !== 'EUR') total.usesRate = true;
      total.real += real;
      total.diff += convert(a.latest.diff, a.currency, 'EUR', index.rate);
    });
    total.expected = total.real - total.diff;
    return { accounts, total, unassigned: index.unassigned, rate: index.rate, rateFrom: index.rateFrom, pairs: index.pairs, today };
  }

  // ── Why an account is off ────────────────────────────────
  const TRANSFER_RX = /girocont|trasfer|transfer|bonific|ricaric|top.?up|revolut|satispay|exchang|cambio|\bbanca\b|\bbank\b|conto/i;
  const looksLikeTransfer = e => e.kind === 'move' || e.tx.category === 'Trasferimenti' || e.tx.category === '__exchange__' ||
    TRANSFER_RX.test([e.text, e.tx.details, e.tx.type].join(' '));

  // Two rows saved by the same import are two rows of the bank file, so rarely a duplicate
  function sameImport(a, b) {
    if (a.kind !== 'tx' || b.kind !== 'tx') return false;
    if (/^tx_/.test(a.id) || /^tx_/.test(b.id)) return false;
    return Math.abs(Date.parse(a.tx.importedAt) - Date.parse(b.tx.importedAt)) < 60000;
  }

  function similarity(a, b) {
    if (a.text.trim().toLowerCase() === b.text.trim().toLowerCase()) return 1;
    return Import.textSimilarity(a.tx || { description: a.text }, b.tx || { description: b.text });
  }

  // Returns causes, the ones that account for the whole difference first:
  // { type, explains, title, text, entries?, txs?, transfer? }
  function diagnose(result, accountId) {
    const a = result.accounts.find(x => x.id === accountId);
    if (!a || a.state !== 'off') return [];
    const d = a.latest.diff;                  // > 0: the real balance is higher than expected
    const { from, to, entries } = a.window;
    const usable = entries.filter(e => e.cents !== null);
    const causes = [];
    const blamed = new Set();
    const push = c => causes.push({ explains: false, ...c });

    // 1. Possible duplicates (the other copy can be just before the window)
    const pool = a.entries.filter(e => e.cents && e.date <= to && daysBetween(e.date, from) <= 2);
    const dups = [];
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const x = pool[i], y = pool[j];
        const days = daysBetween(x.date, y.date);
        if (days > 2) break;
        if (x.cents !== y.cents || !usable.includes(y) || blamed.has(y.id)) continue;
        const explains = near(d, -y.cents);
        const alike = similarity(x, y) >= 0.5 && !sameImport(x, y);
        if (!alike && !(explains && days <= 1)) continue;
        dups.push({ pair: [x, y], explains });
        blamed.add(x.id); blamed.add(y.id);
      }
    }
    const dupSum = dups.reduce((s, p) => s + p.pair[1].cents, 0);
    const allExplain = dups.length > 1 && near(d, -dupSum);
    dups.sort((p, q) => q.explains - p.explains).slice(0, 4).forEach(p => push({
      type: 'duplicate', explains: p.explains || allExplain, entries: p.pair,
      title: 'Possibile duplicato',
      text: allExplain && !p.explains ? `Stesso importo a pochi giorni di distanza. I ${dups.length} duplicati trovati, insieme, spiegano la differenza.`
        : 'Due movimenti con lo stesso importo, a pochi giorni di distanza: controlla se è uno solo.'
    }));

    // 2. Transfer recorded on the other account only
    const others = result.accounts.filter(b => b.id !== a.id);
    const wFrom = dayNum(from) - 3, wTo = dayNum(to) + 3;
    others.forEach(b => b.entries.forEach(e => {
      if (!e.cents || dayNum(e.date) < wFrom || dayNum(e.date) > wTo || !looksLikeTransfer(e)) return;
      const mine = convert(-e.cents, b.currency, a.currency, result.rate);
      if (mine === null) return;
      // Different currencies: the rate of that day is not known, so accept 3%
      if (!near(d, mine, b.currency === a.currency ? TOLERANCE : Math.max(TOLERANCE, Math.abs(mine) * 0.03))) return;
      // Not this one if its other half is already here
      if (a.entries.some(x => x.cents && Math.abs(daysBetween(x.date, e.date)) <= 3 &&
        near(x.cents, mine, b.currency === a.currency ? TOLERANCE : Math.abs(mine) * 0.03))) return;
      const incoming = d > 0;
      push({
        type: 'transfer', explains: true, entries: [e], account: b.id,
        title: 'Trasferimento registrato da una parte sola',
        text: `Su ${b.label} c'è ${incoming ? 'un’uscita' : 'un’entrata'} che corrisponde alla differenza, ma qui manca ${incoming ? 'l’entrata' : 'l’uscita'}.`,
        transfer: incoming
          ? { from: b.id, to: a.id, date: e.date, amountFrom: Math.abs(e.cents), amountTo: Math.abs(d), legs: ['to'] }
          : { from: a.id, to: b.id, date: e.date, amountFrom: Math.abs(d), amountTo: Math.abs(e.cents), legs: ['from'] }
      });
    }));

    // 3. Revolut EUR → USD exchanges known from the import but not counted in this balance
    if (a.id === 'revolut_eur' || a.id === 'revolut_usd') {
      const leg = r => a.id === 'revolut_eur' ? -cents(r.eur) : cents(r.usd);
      const missing = result.pairs.filter(r => r.date > from && r.date <= to &&
        !a.entries.some(e => e.cents !== null && near(e.cents, leg(r)) && Math.abs(daysBetween(e.date, r.date)) <= 2));
      const all = near(d, missing.reduce((s, r) => s + leg(r), 0));
      missing.forEach(r => push({
        type: 'exchange', explains: all || near(d, leg(r)),
        title: 'Cambio valuta non contato', exchange: r,
        text: 'Questo cambio EUR → USD risulta dall’importazione ma non è tra i movimenti del conto.',
        transfer: { from: 'revolut_eur', to: 'revolut_usd', date: r.date, amountFrom: cents(r.eur), amountTo: cents(r.usd), legs: null }
      }));
    }

    // 4. Transactions without an account
    const free = result.unassigned.filter(t => t.date > from && t.date <= to);
    const freeHit = free.filter(t => { const e = txEntry(t, a.id, result.rate); return e.cents !== null && !e.approx && near(d, e.cents); });
    if (freeHit.length) push({
      type: 'unassigned', explains: true, txs: freeHit.slice(0, 3), title: 'Movimento senza conto',
      text: 'Ha proprio l’importo della differenza: se è di questo conto, assegnalo.'
    });
    else if (free.length) push({
      type: 'unassigned-count', title: free.length === 1 ? '1 movimento senza conto nel periodo' : `${free.length} movimenti senza conto nel periodo`,
      text: 'Non sono contati in nessun saldo: se qualcuno è di questo conto, assegnalo.'
    });

    // 5. Same day: the balance may have been read before or after that day's movements
    const onDay = usable.filter(e => e.date === to);
    const onBase = a.lastMatch.check === a.baseline ? a.entries.filter(e => e.cents && e.date === a.baseline.date) : [];
    const sum = l => l.reduce((s, e) => s + e.cents, 0);
    const dayHit = from === to ? null
      : onDay.length && near(d, -sum(onDay)) ? onDay : onDay.filter(e => near(d, -e.cents)).slice(0, 1);
    if (dayHit?.length && !dayHit.some(e => blamed.has(e.id))) {
      dayHit.forEach(e => blamed.add(e.id));
      push({ type: 'same-day', explains: true, entries: dayHit, title: 'Movimenti del giorno della verifica',
        text: 'Se hai letto il saldo prima di questi movimenti, i conti tornano: riprova con il saldo di adesso.' });
    }
    const baseHit = onBase.length && near(d, sum(onBase)) ? onBase : onBase.filter(e => near(d, e.cents)).slice(0, 1);
    if (baseHit.length) push({ type: 'same-day-baseline', explains: true, entries: baseHit, title: 'Movimenti del giorno di partenza',
      text: 'Non sono contati perché il saldo di partenza vale a fine giornata. Se sono avvenuti dopo, riparti da un saldo aggiornato.' });

    // 6. One movement that should not be here, or has the wrong sign
    const single = usable.filter(e => !blamed.has(e.id) && from !== to && near(d, -e.cents));
    if (single.length) push({
      type: 'extra', explains: true, entries: single.slice(0, 3), title: 'Un movimento pari alla differenza',
      text: 'Senza questo movimento i conti tornano: controlla che esista davvero e che sia di questo conto.'
    });
    const flipped = usable.filter(e => from !== to && e.cents && near(d, -2 * e.cents));
    if (flipped.length) push({
      type: 'sign', explains: true, entries: flipped.slice(0, 3), title: 'Forse il segno è sbagliato',
      text: 'La differenza è il doppio di questo movimento: potrebbe essere un’entrata salvata come uscita, o il contrario.'
    });

    // 7. Periods with no imported transactions, compared with how often this account is used
    const txDates = l => [...new Set(l.filter(e => e.kind === 'tx').map(e => e.date))];
    const dates = txDates(entries);
    const span = daysBetween(from, to);
    if (!dates.length) {
      if (span >= 3) push({ type: 'gap', from, to, days: span, title: 'Nessun movimento importato',
        text: 'Non c’è nessuna transazione in tutto il periodo: probabilmente manca un’importazione.' });
    } else {
      const usual = txDates(a.entries);
      const steps = usual.slice(1).map((x, i) => daysBetween(usual[i], x)).sort((x, y) => x - y);
      const typical = steps.length >= 4 ? steps[Math.floor(steps.length / 2)] : 3;
      const limit = Math.max(7, typical * 3);
      const points = [from, ...dates, to];
      points.slice(1).map((x, i) => ({ from: points[i], to: x, days: daysBetween(points[i], x) }))
        .filter(g => g.days >= limit).sort((x, y) => y.days - x.days).slice(0, 2)
        .forEach(g => push({ type: 'gap', ...g, title: `${g.days} giorni senza movimenti`,
          text: 'Più del solito per questo conto: forse manca un’importazione.' }));
    }

    // 8. Amounts in another currency
    const foreign = entries.filter(e => e.approx);
    if (foreign.length) push({
      type: 'currency', entries: foreign.slice(0, 3),
      title: foreign.length === 1 ? 'Un movimento in un’altra valuta' : `${foreign.length} movimenti in un’altra valuta`,
      text: foreign.some(e => e.cents === null)
        ? 'Manca il cambio, quindi non sono tutti contati nel saldo previsto.'
        : `Il conto è in ${a.currency}: l’importo è convertito e può essere diverso da quello reale.`
    });

    return causes.map((c, i) => [c, i]).sort((x, y) => (y[0].explains - x[0].explains) || x[1] - y[1]).map(x => x[0]);
  }

  // A movement already on `account` that looks like one side of a transfer (amount in signed cents)
  function findLeg(acc, date, amountCents) {
    return (acc?.entries || []).find(e => e.cents !== null && near(e.cents, amountCents) &&
      Math.abs(daysBetween(e.date, date)) <= 3) || null;
  }

  // ── Total over time, backwards from the real balances ────
  // Each account passes through every real balance entered: a date takes the first check on or after it and
  // undoes the movements in between; after the last check the movements are added. All converted to EUR.
  // A transfer between my accounts cancels out when both sides are known. When only one is, the missing
  // side is assumed for this total only (never saved) and reported in `assumed`.
  const OWN_NAMES = [['satispay', /satispay/i], ['intesa', /intesa|isybank/i], ['revolut_eur', /revolut/i]];
  const SAVINGS_RX = /saving|money box|salvadanaio|invest/i;

  // Is this entry surely between my accounts? → { to: the other account, or null when it is not known }
  // Deliberately strict: "Trasferimenti" also holds money sent to other people, which is real spending.
  function ownTransfer(e, accountId, included) {
    const isMove = e.kind === 'move';
    if (isMove && SAVINGS_RX.test(e.text)) return null;         // savings are not one of these accounts
    const has = id => included.includes(id) && id !== accountId;
    if ((isMove && e.move.kind === 'exchange') || (!isMove && e.tx.category === '__exchange__')) {
      const to = accountId === 'revolut_usd' ? 'revolut_eur' : 'revolut_usd';
      return has(to) ? { to } : null;
    }
    const named = OWN_NAMES.find(([id, rx]) => rx.test(e.text) &&
      id !== accountId && !(id === 'revolut_eur' && accountId === 'revolut_usd'));
    if (named) {
      if (named[0] === 'revolut_eur' && !has('revolut_eur') && has('revolut_usd')) return { to: 'revolut_usd' };
      return has(named[0]) ? { to: named[0] } : null;
    }
    const topUp = !isMove && /^revolut/.test(accountId) && /^top.?up/i.test(String(e.tx.type || ''));
    if ((isMove && e.move.kind === 'internal') || topUp) return has('intesa') ? { to: 'intesa' } : null;
    if (!isMove && /girocont/i.test(e.text)) {
      const rest = included.filter(id => id !== accountId);
      return rest.length ? { to: rest.length === 1 ? rest[0] : null } : null;
    }
    return null;
  }

  function totalHistory(data, today) {
    const index = buildIndex(data);
    const rate = index.rate;
    const anchors = {};
    [...(data.balanceChecks || [])].sort(byDate).forEach(c => {
      const id = accountOf(c.account);
      if (!id || !c.date || c.date > today) return;
      // Same day: the last one entered replaces the others
      const list = (anchors[id] || (anchors[id] = [])).filter(a => a.date !== c.date);
      anchors[id] = [...list, { date: c.date, real: cents(c.real) }];
    });
    const convertible = id => convert(0, accountInfo(id).currency, 'EUR', rate) !== null;
    const included = Object.keys(anchors).filter(convertible);
    if (!included.length) return null;

    const entries = {};
    Object.keys(index.byAccount).forEach(id => {
      entries[id] = index.byAccount[id].filter(e => e.cents && e.date <= today);
    });
    included.forEach(id => { entries[id] = entries[id] || []; });

    // Missing side of one-sided transfers. Every entry can be the other half of one transfer only.
    const used = new Set(), assumed = [], virtual = {}, skipped = new Set();
    const legs = included.flatMap(id => entries[id].map(e => ({ id, e, own: ownTransfer(e, id, included) })))
      .filter(x => x.own).sort((a, b) => a.e.date.localeCompare(b.e.date));
    legs.forEach(({ id, e, own }) => {
      if (used.has(e)) return;
      const cur = accountInfo(id).currency;
      let best = null, score = Infinity;
      Object.keys(entries).filter(o => o !== id).forEach(o => entries[o].forEach(x => {
        if (used.has(x)) return;
        const sibling = e.move?.transferId && e.move.transferId === x.move?.transferId;
        const days = Math.abs(daysBetween(e.date, x.date));
        const want = convert(-e.cents, cur, accountInfo(o).currency, rate);
        if (!sibling && (days > 5 || want === null || Math.sign(want) !== Math.sign(x.cents))) return;
        const off = want === null ? 0 : Math.abs(x.cents - want);
        // Different currencies: the rate of that day can be some way from the average
        if (!sibling && off > (cur === accountInfo(o).currency ? TOLERANCE : Math.abs(want) * 0.1)) return;
        const sc = sibling ? -1 : days * 1e9 + off;
        if (sc < score) { best = x; score = sc; }
      }));
      used.add(e);
      if (best) { used.add(best); return; }
      assumed.push({ account: id, currency: cur, entry: e, to: own.to });
      if (own.to) {
        (virtual[own.to] || (virtual[own.to] = [])).push({ date: e.date, cents: convert(-e.cents, cur, accountInfo(own.to).currency, rate) });
      } else skipped.add(e);   // other account unknown: leave the total as it is
    });

    // Transactions without an account still changed what I own; they just cannot be given to one account
    const loose = index.unassigned.filter(t => t.date <= today && t.amountEUR != null && t.category !== '__exchange__')
      .map(t => ({ date: t.date, cents: cents(t.amountEUR) }));
    const firstAnchor = included.map(id => anchors[id][0].date).sort()[0];
    const lastAnchor = included.map(id => anchors[id][anchors[id].length - 1].date).sort().pop();

    const flows = {};
    included.forEach(id => { flows[id] = [...entries[id].filter(e => !skipped.has(e)), ...(virtual[id] || [])]; });

    function accountAt(id, date) {
      const list = anchors[id];
      const next = list.find(a => a.date >= date);
      if (next) return next.real - sumBetween(flows[id], date, next.date);
      const last = list[list.length - 1];
      return last.real + sumBetween(flows[id], last.date, date);
    }
    // EUR cents at the end of `date`. Whole amounts, not my share of split subscriptions: that is what left the account.
    function at(date) {
      const own = included.reduce((s, id) => s + convert(accountAt(id, date), accountInfo(id).currency, 'EUR', rate), 0);
      // Between the first and the last check the real balances already contain them
      if (date < firstAnchor) return own - sumBetween(loose, date, firstAnchor);
      return date > lastAnchor ? own + sumBetween(loose, lastAnchor, date) : own;
    }

    const dates = [...new Set([...included.flatMap(id => [...flows[id], ...anchors[id]]), ...loose].map(x => x.date))].sort();
    return {
      at, dates, firstDate: dates[0], firstAnchor, lastAnchor, included, assumed, looseCount: loose.length,
      excluded: Object.keys(entries).filter(id => !included.includes(id) && entries[id].length)
    };
  }

  return { ACCOUNTS, TOLERANCE, totalHistory, accountOf, accountInfo, parseAmount, cents, exchangePairs, usdRate, analyse, expectedOn, diagnose, findLeg };
})();
