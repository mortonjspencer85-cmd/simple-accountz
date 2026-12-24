"use strict";

const CURRENCIES = {
  USD: { exponent: 2 },
  AUD: { exponent: 2 },
  GBP: { exponent: 2 },
  EUR: { exponent: 2 },
  JPY: { exponent: 0 },
  BRL: { exponent: 2 }
};

// How many decimals each currency's saved amounts carry. Written down here on purpose: every browser
// has its own table and changes it between versions (the Serbian dinar went from 2 to 0), which would
// make one saved amount read 100 times bigger or smaller after an update or on another device.
// server/helpers.ts and server/digest.ts hold the same two lists (the tests compare them).
const NO_DECIMAL_CURRENCIES = "AFN ALL BIF CLP COP DJF GNF HUF IDR IQD IRR ISK JPY KMF KRW LAK LBP MGA MMK PKR PYG RSD RWF SOS SYP UGX VND VUV XAF XOF XPF YER".split(" ");
const THREE_DECIMAL_CURRENCIES = "BHD JOD KWD LYD OMR TND".split(" ");
// A date and number locale: language, sometimes its script (zh-Hant), sometimes a region (TW, 419).
const LOCALE_SHAPE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/;

const PLAN_MINOR = {
  essentials: { monthly: 699, annual: 6999 },
  plus: { monthly: 1499, annual: 14999 },
  premium: { monthly: 2199, annual: 21999 }
};

const OPEN_STORED = ["sent", "viewed", "partially_paid"];
const LEDGER_TODAY = "2026-11-26";
const QTY_SCALE = 10000n;
const MAX_QTY_BPS = 10000000000;
const MAX_RATE_MINOR = 1000000000000;

const SAMPLE_TRANSACTIONS = [
  { id: "in-nov8", date: "2026-11-08", amountMinor: 124000, currency: "USD", kind: "in", name: "Card payments", accountId: "chk", totalMinor: 124000, taxMinor: 9920 },
  { id: "in-nov21", date: "2026-11-21", amountMinor: 40000, currency: "USD", kind: "in", name: "Oak Street HOA", accountId: "chk" },
  { id: "out-lumber", date: "2026-11-18", amountMinor: 18640, currency: "USD", kind: "out", name: "Harbor Lumber", accountId: "card", category: "Materials" },
  { id: "out-fuel", date: "2026-11-16", amountMinor: 6412, currency: "USD", kind: "out", name: "Fuel", accountId: "card", category: "Travel" },
  { id: "out-paint", date: "2026-11-14", amountMinor: 16948, currency: "USD", kind: "out", name: "Paint store", accountId: "card", category: "Supplies" },
  { id: "in-jun", date: "2026-06-02", amountMinor: 200000, currency: "USD", kind: "in", name: "Spring jobs", accountId: "chk", totalMinor: 200000, taxMinor: 16000 },
  { id: "in-mar", date: "2026-03-15", amountMinor: 180000, currency: "USD", kind: "in", name: "March jobs", accountId: "chk", totalMinor: 180000, taxMinor: 14400 },
  { id: "in-aug", date: "2026-08-01", amountMinor: 436000, currency: "USD", kind: "in", name: "August jobs", accountId: "chk", totalMinor: 436000, taxMinor: 34880 }
];

const PERSONAL_TRANSACTIONS = [
  { id: "p-rent", date: "2026-11-01", amountMinor: 145000, currency: "USD", kind: "out", name: "Rent", accountId: "pchk", category: "Housing" },
  { id: "p-groceries", date: "2026-11-20", amountMinor: 8640, currency: "USD", kind: "out", name: "Market", accountId: "pcard", category: "Groceries" }
];

const SAMPLE_SUBSCRIPTIONS = [
  { businessId: "field", plan: "plus", cadence: "monthly", currency: "USD", started: "2026-01-01" },
  { businessId: "norte", plan: "essentials", cadence: "monthly", currency: "USD", started: "2026-03-01" },
  { businessId: "klein", plan: "premium", cadence: "annual", currency: "USD", started: "2026-02-01" }
];

function formatMoney(minor, currency) {
  const code = CURRENCIES[currency] ? currency : "USD";
  const exponent = CURRENCIES[code].exponent;
  // A missing amount reads as zero, never "$NaN".
  const amount = Number.isFinite(Number(minor)) ? Number(minor) : 0;
  const major = exponent === 0 ? amount : amount / 10 ** exponent;
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency: code,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent
  }).format(major);
}

function divRoundHalfUp(n, d) {
  const N = typeof n === "bigint" ? n : BigInt(n);
  const D = typeof d === "bigint" ? d : BigInt(d);
  if (N < 0n || D <= 0n) throw new Error("non_negative");
  const q = N / D;
  const r = N % D;
  const out = r * 2n >= D ? q + 1n : q;
  if (out > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("amount_out_of_range");
  return Number(out);
}

function allocateLargestRemainder(total, weights) {
  const T = BigInt(total);
  const W = weights.map((weight) => BigInt(weight));
  const sumW = W.reduce((sum, weight) => sum + weight, 0n);
  if (sumW === 0n || T === 0n) return weights.map(() => 0);
  const bases = W.map((weight) => (T * weight) / sumW);
  let left = T - bases.reduce((sum, base) => sum + base, 0n);
  const order = W.map((weight, idx) => ({ idx, rem: (T * weight) % sumW }))
    .sort((a, b) => (a.rem === b.rem ? a.idx - b.idx : (a.rem > b.rem ? -1 : 1)));
  const extra = Number(left);
  for (let i = 0; i < extra; i++) bases[order[i].idx] += 1n;
  return bases.map((base) => Number(base));
}

function movement(doc) {
  if (Array.isArray(doc.payments)) {
    let paid = 0;
    let refunded = 0;
    let transferred = 0;
    doc.payments.forEach((payment) => {
      const status = payment.status || "succeeded";
      if (status === "pending" || status === "processing") return;
      if (payment.kind === "refund") refunded += payment.amountMinor;
      else if (payment.kind === "transferred") transferred += payment.amountMinor;
      else if (status === "succeeded" || status === "refunded") paid += payment.amountMinor;
    });
    return { paid, refunded, transferred };
  }
  return {
    paid: doc.paidMinor || 0,
    refunded: doc.refundedMinor || 0,
    transferred: doc.transferredMinor || 0
  };
}

// A tax rate in thousandths of a percent. Most rates are whole basis points (bps, hundredths of a
// percent); a rate like Quebec's 9.975% QST needs the finer `milli` (9975) to be exact.
function taxMilli(rate) {
  return rate && Number.isSafeInteger(rate.milli) ? rate.milli : (rate ? rate.bps * 10 : 0);
}

function taxRateValid(rate) {
  if (!rate) return false;
  if (rate.milli != null) return Number.isSafeInteger(rate.milli) && rate.milli >= 0;
  return Number.isSafeInteger(rate.bps) && rate.bps >= 0;
}

function taxParts(base, rates, inclusive) {
  const shown = (rate) => taxMilli(rate) / 10;
  if (!rates.length || base <= 0) {
    return { total: 0, parts: rates.map((rate) => ({ name: rate.name || "", bps: shown(rate), minor: 0 })) };
  }
  if (!inclusive) {
    const parts = rates.map((rate) => ({
      name: rate.name || "",
      bps: shown(rate),
      minor: divRoundHalfUp(BigInt(base) * BigInt(taxMilli(rate)), 100000n)
    }));
    return { total: parts.reduce((sum, part) => sum + part.minor, 0), parts };
  }
  const combined = rates.reduce((sum, rate) => sum + taxMilli(rate), 0);
  const total = divRoundHalfUp(BigInt(base) * BigInt(combined), BigInt(100000 + combined));
  const split = allocateLargestRemainder(total, rates.map((rate) => taxMilli(rate)));
  return {
    total,
    parts: rates.map((rate, index) => ({ name: rate.name || "", bps: shown(rate), minor: split[index] }))
  };
}

function calculateDocument(doc) {
  if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) {
    const balanceMinor = doc && doc.balanceMinor ? doc.balanceMinor : 0;
    const totalMinor = doc && doc.totalMinor != null ? doc.totalMinor : balanceMinor;
    const moved = doc ? movement(doc) : { paid: 0, refunded: 0, transferred: 0 };
    return {
      ok: true,
      stored: true,
      subtotalMinor: totalMinor,
      discountMinor: 0,
      taxMinor: doc && doc.taxMinor ? doc.taxMinor : 0,
      shippingMinor: 0,
      shippingTaxMinor: 0,
      totalMinor,
      paidMinor: moved.paid,
      refundedMinor: moved.refunded,
      transferredMinor: moved.transferred,
      balanceMinor,
      lines: []
    };
  }

  const discountBps = doc.discountBps || 0;
  const discountMinorInput = doc.discountMinor || 0;
  if (discountBps > 0 && discountMinorInput > 0) return { ok: false, error: "discount_conflict" };

  const priced = [];
  for (let i = 0; i < doc.lines.length; i++) {
    const line = doc.lines[i];
    if (line.header || line.rateMinor == null) continue;
    const qty = line.qtyBps;
    const rate = line.rateMinor;
    if (typeof qty !== "number" || typeof rate !== "number" || !Number.isSafeInteger(qty) || !Number.isSafeInteger(rate)) {
      return { ok: false, error: "bad_line" };
    }
    if (qty < 0 || rate < 0 || qty > MAX_QTY_BPS || rate > MAX_RATE_MINOR) return { ok: false, error: "amount_out_of_range" };
    const taxes = Array.isArray(line.taxes)
      ? line.taxes
      : (doc.taxBps ? [{ name: doc.taxName || "Tax", bps: doc.taxBps }] : []);
    if (taxes.length > 2 || taxes.some((tax) => !taxRateValid(tax))) {
      return { ok: false, error: "bad_line" };
    }
    let extendedMinor;
    try {
      extendedMinor = divRoundHalfUp(BigInt(qty) * BigInt(rate), QTY_SCALE);
    } catch (error) {
      return { ok: false, error: "amount_out_of_range" };
    }
    priced.push({
      line,
      position: line.position != null ? line.position : i,
      extendedMinor,
      taxes
    });
  }

  const subtotalMinor = priced.reduce((sum, row) => sum + row.extendedMinor, 0);
  let discountMinor = 0;
  if (subtotalMinor > 0 && discountBps > 0) {
    discountMinor = Math.min(subtotalMinor, divRoundHalfUp(BigInt(subtotalMinor) * BigInt(discountBps), 10000n));
  } else if (subtotalMinor > 0 && discountMinorInput > 0) {
    discountMinor = Math.min(subtotalMinor, discountMinorInput);
  }

  const allocated = discountMinor > 0
    ? allocateLargestRemainder(discountMinor, priced.map((row) => row.extendedMinor))
    : priced.map(() => 0);
  const beforeTax = doc.discountBeforeTax !== false;
  const inclusive = doc.taxInclusive === true;
  let lineTaxMinor = 0;
  const lineResults = priced.map((row, index) => {
    const rawBase = beforeTax ? row.extendedMinor - allocated[index] : row.extendedMinor;
    const base = rawBase > 0 ? rawBase : 0;
    const parts = taxParts(base, row.taxes, inclusive);
    lineTaxMinor += parts.total;
    return {
      name: row.line.name || "",
      qtyBps: row.line.qtyBps,
      rateMinor: row.line.rateMinor,
      extendedMinor: row.extendedMinor,
      discountMinor: allocated[index],
      taxMinor: parts.total,
      taxes: parts.parts
    };
  });

  const shippingMinor = doc.shippingMinor || 0;
  if (shippingMinor < 0 || !Number.isSafeInteger(shippingMinor)) return { ok: false, error: "amount_out_of_range" };
  const shippingTaxes = Array.isArray(doc.shippingTaxes) ? doc.shippingTaxes : [];
  if (doc.shippingTaxable && shippingMinor > 0 && shippingTaxes.length === 0) {
    return { ok: false, error: "shipping_tax_required" };
  }
  let shippingTaxMinor = 0;
  if (doc.shippingTaxable && shippingMinor > 0) {
    if (shippingTaxes.some((tax) => !taxRateValid(tax))) return { ok: false, error: "bad_line" };
    shippingTaxes.forEach((tax) => {
      shippingTaxMinor += divRoundHalfUp(BigInt(shippingMinor) * BigInt(taxMilli(tax)), 100000n);
    });
  }

  const taxMinor = lineTaxMinor + shippingTaxMinor;
  const totalMinor = inclusive
    ? subtotalMinor - discountMinor + shippingMinor + shippingTaxMinor
    : subtotalMinor - discountMinor + lineTaxMinor + shippingMinor + shippingTaxMinor;
  const moved = movement(doc);
  const rawBalance = totalMinor - moved.paid + moved.refunded - moved.transferred;
  // Nothing is owed on a voided or written-off invoice.
  const balanceMinor = doc && (doc.stored === "void" || doc.stored === "written_off") ? 0 : Math.min(totalMinor, Math.max(0, rawBalance));
  return {
    ok: true,
    stored: false,
    subtotalMinor,
    discountMinor,
    taxMinor,
    shippingMinor,
    shippingTaxMinor,
    totalMinor,
    paidMinor: moved.paid,
    refundedMinor: moved.refunded,
    transferredMinor: moved.transferred,
    balanceMinor,
    lines: lineResults
  };
}

function creditMinorOf(doc) {
  if (!doc || !Array.isArray(doc.credits)) return 0;
  let sum = 0;
  doc.credits.forEach((row) => {
    if (!row || row.voided === true) return;
    if (!Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0) return;
    sum += row.amountMinor;
  });
  return sum;
}

function balanceOf(doc) {
  if (!doc) return 0;
  // A voided invoice is cancelled and a written-off one is given up on: neither is owed any more.
  if (doc.stored === "void" || doc.stored === "written_off") return 0;
  let base = doc.balanceMinor || 0;
  if (doc.lines && doc.lines.length) {
    const calc = calculateDocument(doc);
    if (calc.ok) base = calc.balanceMinor;
  }
  const credit = creditMinorOf(doc);
  if (!credit) return base;
  return Math.max(0, base - credit);
}

function isOpenInvoice(doc) {
  return doc.type === "invoice"
    && OPEN_STORED.indexOf(doc.stored) !== -1
    && !doc.closed
    && balanceOf(doc) > 0;
}

function outstandingByCurrency(docs) {
  const totals = {};
  docs.forEach((doc) => {
    if (!isOpenInvoice(doc)) return;
    totals[doc.currency] = (totals[doc.currency] || 0) + balanceOf(doc);
  });
  return totals;
}

// How long open invoices have been waiting, in one currency. Drafts are not owed.
function invoiceAging(docs, today, currency) {
  const day = isIso(today) ? today : todayIso();
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, over: 0 };
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    if (!isOpenInvoice(doc) || (currency && doc.currency !== currency)) return;
    const due = isIso(doc.due) ? doc.due : day;
    const late = Math.round((Date.parse(day + "T00:00:00Z") - Date.parse(due + "T00:00:00Z")) / 86400000);
    const bal = balanceOf(doc);
    if (late <= 0) buckets.current += bal;
    else if (late <= 30) buckets.d30 += bal;
    else if (late <= 60) buckets.d60 += bal;
    else if (late <= 90) buckets.d90 += bal;
    else buckets.over += bal;
  });
  return buckets;
}

// One currency. Checking is an asset. Credit, loan, and card balances are owed.
// Open invoices are owed to you. A scheduled bill is a reminder, not a payment.
function balanceSheet(accounts, docs, plannedBills, currency) {
  let cash = 0;
  let owedToYou = 0;
  let cards = 0;
  let bills = 0;
  (Array.isArray(accounts) ? accounts : []).forEach((account) => {
    if (!account || !Number.isSafeInteger(account.balanceMinor)) return;
    if (currency && account.currency && account.currency !== currency) return;
    const kind = String(account.kind || account.type || "");
    if (/credit|loan|mortgage|card/i.test(kind)) cards += Math.abs(account.balanceMinor);
    else cash += account.balanceMinor;
  });
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    if (!isOpenInvoice(doc) || (currency && doc.currency !== currency)) return;
    owedToYou += balanceOf(doc);
  });
  (Array.isArray(plannedBills) ? plannedBills : []).forEach((bill) => {
    if (!bill || !Number.isSafeInteger(bill.amountMinor) || bill.amountMinor <= 0) return;
    if (bill.paidOn && !bill.every) return;
    if (currency && bill.currency && bill.currency !== currency) return;
    bills += bill.amountMinor;
  });
  const assets = cash + owedToYou;
  const liabilities = cards + bills;
  return { cash, owedToYou, cards, bills, assets, liabilities, equity: assets - liabilities, currency: currency || "" };
}

// First rule that has both a match and a category. A later rule is not used for the tag.
function firstBankRule(rules, name) {
  const text = String(name || "").toLowerCase();
  const list = Array.isArray(rules) ? rules : [];
  for (let i = 0; i < list.length; i++) {
    const match = String(list[i] && list[i].match || "").trim().toLowerCase();
    const category = String(list[i] && list[i].category || "").trim().slice(0, 40);
    if (match && category && text.indexOf(match) !== -1) {
      return { category, tag: String(list[i].tag || "").trim().slice(0, 40) };
    }
  }
  return null;
}

// First matching rule wins. The transaction is left unchanged.
function applyBankRules(rules, name) {
  const hit = firstBankRule(rules, name);
  return hit ? hit.category : "";
}

// Income and costs by the tag on each row. Other currencies stay out.
function sumByTag(transactions, currency) {
  const out = {};
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || (currency && tx.currency !== currency)) return;
    const tag = String(tx.tag || tx.className || "").trim().slice(0, 40);
    if (!tag || (tx.kind !== "in" && tx.kind !== "out")) return;
    if (!Number.isSafeInteger(tx.amountMinor)) return;
    if (!out[tag]) out[tag] = { inMinor: 0, outMinor: 0 };
    out[tag][tx.kind === "in" ? "inMinor" : "outMinor"] += tx.amountMinor;
  });
  return out;
}

function stockKey(sku, location, lot) {
  return String(sku || "").trim().slice(0, 40) + "\n" + String(location || "").slice(0, 40) + "\n" + String(lot || "").slice(0, 40);
}

// A count on the shelf. Quantity cannot go below zero. Nothing is shipped or sold here.
function stockMove(items, move) {
  const list = (Array.isArray(items) ? items : []).map((item) => Object.assign({}, item));
  const sku = String(move && move.sku || "").trim().slice(0, 40);
  const delta = move && move.qtyDelta;
  const location = String(move && move.location || "").slice(0, 40);
  const lot = String(move && move.lot || "").slice(0, 40);
  if (!sku || !Number.isSafeInteger(delta) || delta === 0) return { ok: false, error: "bad_move", items: list };
  const key = stockKey(sku, location, lot);
  const idx = list.findIndex((item) => stockKey(item.sku, item.location, item.lot) === key);
  if (idx === -1) {
    if (delta < 0) return { ok: false, error: "no_stock", items: list };
    list.push({ id: "stk-" + key.replace(/\n/g, "|").slice(0, 40), sku, name: sku, qty: delta, location, lot, reorderAt: 0 });
    return { ok: true, items: list };
  }
  const next = list[idx].qty + delta;
  if (!Number.isSafeInteger(next) || next < 0) return { ok: false, error: "short", items: list };
  list[idx] = Object.assign({}, list[idx], { qty: next });
  return { ok: true, items: list };
}

// The next date a bill is due. It does not pay the bill.
function nextBillDate(bill, today) {
  const day = isIso(today) ? today : todayIso();
  const anchor = bill && isIso(bill.next) ? bill.next : "";
  if (!anchor) return "";
  if (anchor >= day) return anchor;
  if (bill.every === "week") {
    let date = anchor;
    for (let i = 0; i < 520 && date < day; i++) date = shiftDate(date, 7);
    return date;
  }
  if (bill.every !== "month" && bill.every !== "year") return anchor;
  const step = bill.every === "year" ? 12 : 1;
  for (let n = 1; n <= 120; n++) {
    const date = addMonthsIso(anchor, n * step);
    if (date >= day) return date;
  }
  return anchor;
}

// Keeps the good rows and names the rest. It does not write them into the books.
function batchExpenses(rows, currency) {
  const kept = [];
  const refused = [];
  (Array.isArray(rows) ? rows : []).forEach((row, index) => {
    const name = String(row && row.name || "").trim().slice(0, 80);
    const amountMinor = row && row.amountMinor;
    if (!name || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) refused.push(index);
    else kept.push({ name, amountMinor, currency: currency || String(row.currency || "").slice(0, 8), category: String(row.category || "").slice(0, 40), date: isIso(row.date) ? row.date : "" });
  });
  return { ok: refused.length === 0, rows: kept, refused };
}

// This calendar year, one currency. Profit is income minus expenses. Open invoices are still owed.
function booksKpi(docs, transactions, today, currency) {
  const day = isIso(today) ? today : todayIso();
  const year = day.slice(0, 4);
  let income = 0;
  let expense = 0;
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || tx.currency !== currency || String(tx.date || "").slice(0, 4) !== year) return;
    if (!Number.isSafeInteger(tx.amountMinor)) return;
    if (tx.kind === "in") income += tx.amountMinor;
    else if (tx.kind === "refund") income -= tx.amountMinor;
    else if (tx.kind === "out") expense += tx.amountMinor;
  });
  const aging = invoiceAging(docs, day, currency);
  const ar = aging.current + aging.d30 + aging.d60 + aging.d90 + aging.over;
  return { income, expense, profit: income - expense, ar, overdue: ar - aging.current, currency: currency || "" };
}

function booksDoesNot() {
  return { paysBills: false, movesMoney: false, lends: false, filesReturn: false, directDeposit: false, thirdPartySignIn: false };
}

// A credit note lowers what the customer owes. It does not send a refund or move money.
function issueCreditNote(docs, invoiceId, amountMinor, date, reason) {
  const list = Array.isArray(docs) ? docs : [];
  const invoice = list.find((doc) => doc && doc.id === invoiceId && doc.type === "invoice");
  if (!invoice) return { ok: false, error: "invoice" };
  if (invoice.stored === "void" || invoice.stored === "written_off") return { ok: false, error: "closed" };
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return { ok: false, error: "amount" };
  if (amountMinor > balanceOf(invoice)) return { ok: false, error: "toomuch" };
  const day = isIso(date) ? date : LEDGER_TODAY;
  const note = {
    id: "cr-" + String(invoiceId).slice(0, 24) + "-" + day + "-" + amountMinor,
    amountMinor,
    date: day,
    reason: deskText(reason, 80)
  };
  const credits = (Array.isArray(invoice.credits) ? invoice.credits.slice() : []).concat([note]);
  const next = Object.assign({}, invoice, { credits });
  return { ok: true, note, docs: list.map((doc) => (doc && doc.id === invoiceId ? next : doc)), movesMoney: false };
}

// What one customer can see: invoices, estimates, and credit notes. Read only.
function clientPortal(docs, name, today) {
  const key = clientKey(name);
  const day = isIso(today) ? today : todayIso();
  const mine = (Array.isArray(docs) ? docs : []).filter((doc) => doc && clientKey(doc.name) === key);
  const invoices = mine.filter((doc) => doc.type === "invoice").map((doc) => ({
    id: doc.id, number: doc.number || "", status: doc.display || doc.stored || "",
    balanceMinor: balanceOf(doc), currency: doc.currency || "", due: doc.due || ""
  }));
  const estimates = mine.filter((doc) => doc.type === "estimate").map((doc) => ({
    id: doc.id, number: doc.number || "", proposal: doc.proposal || "draft", proposalOn: doc.proposalOn || ""
  }));
  const credits = [];
  mine.forEach((doc) => {
    (Array.isArray(doc.credits) ? doc.credits : []).forEach((row) => {
      if (row && Number.isSafeInteger(row.amountMinor)) credits.push({ id: row.id, amountMinor: row.amountMinor, date: row.date || "", reason: row.reason || "", currency: doc.currency || "" });
    });
  });
  const owed = {};
  invoices.forEach((row) => {
    if (row.balanceMinor > 0) owed[row.currency] = (owed[row.currency] || 0) + row.balanceMinor;
  });
  return { name: String(name || "").trim(), invoices, estimates, credits, owed, statement: clientStatement(docs, name, day, ""), readOnly: true };
}

const PROPOSAL_STATES = ["sent", "viewed", "accepted", "declined"];

// Marks an estimate sent, viewed, accepted, or declined. Acceptance does not create a charge.
function proposalMark(doc, status, date) {
  if (!doc || doc.type !== "estimate") return { ok: false, error: "not_estimate" };
  if (PROPOSAL_STATES.indexOf(status) === -1) return { ok: false, error: "status" };
  const day = isIso(date) ? date : LEDGER_TODAY;
  return { ok: true, doc: Object.assign({}, doc, { proposal: status, proposalOn: day }), movesMoney: false };
}

// Sales tax already on issued invoices, grouped by the place stored on each one.
function salesTaxByPlace(docs, currency) {
  const out = {};
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    if (!doc || doc.type !== "invoice" || doc.stored === "draft" || doc.stored === "void" || doc.stored === "written_off") return;
    if (currency && doc.currency !== currency) return;
    const calc = calculateDocument(doc);
    if (!calc.ok) return;
    const place = deskText(doc.taxPlace || doc.region || "Unassigned", 40) || "Unassigned";
    if (!out[place]) out[place] = { place, taxMinor: 0, netMinor: 0 };
    out[place].taxMinor += calc.taxMinor;
    out[place].netMinor += Math.max(0, calc.totalMinor - calc.taxMinor);
  });
  return Object.keys(out).map((key) => out[key]);
}

// Unpaid bills you still pay yourself, by how late they are. Nothing is paid here.
function billAging(bills, today, currency) {
  const day = isIso(today) ? today : todayIso();
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, over: 0 };
  (Array.isArray(bills) ? bills : []).forEach((bill) => {
    if (!bill || !Number.isSafeInteger(bill.amountMinor) || bill.amountMinor <= 0) return;
    if (bill.paidOn && !bill.every) return;
    if (currency && bill.currency && bill.currency !== currency) return;
    const due = isIso(bill.next) ? bill.next : day;
    const late = Math.round((Date.parse(day + "T00:00:00Z") - Date.parse(due + "T00:00:00Z")) / 86400000);
    const owed = bill.amountMinor;
    if (late <= 0) buckets.current += owed;
    else if (late <= 30) buckets.d30 += owed;
    else if (late <= 60) buckets.d60 += owed;
    else if (late <= 90) buckets.d90 += owed;
    else buckets.over += owed;
  });
  return buckets;
}

// Money recorded between two dates. This is the cash-flow statement for the books, not a filing.
function cashFlowStatement(transactions, start, end, currency) {
  const from = isIso(start) ? start : "0000-01-01";
  const to = isIso(end) ? end : "9999-12-31";
  let inMinor = 0;
  let outMinor = 0;
  let refundMinor = 0;
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || (currency && tx.currency !== currency) || !isIso(tx.date)) return;
    if (tx.date < from || tx.date > to || !Number.isSafeInteger(tx.amountMinor)) return;
    if (tx.kind === "in") inMinor += tx.amountMinor;
    else if (tx.kind === "out") outMinor += tx.amountMinor;
    else if (tx.kind === "refund") refundMinor += tx.amountMinor;
  });
  return { start: from, end: to, currency: currency || "", inMinor, outMinor, refundMinor, netMinor: inMinor - outMinor - refundMinor, filesReturn: false };
}

// One calendar year of a personal account, grouped by category. Transfers between the person's
// own accounts stay out of spending and income. This does not file a return.
function personalYearPacket(transactions, year, currency) {
  const y = String(year || "");
  if (!/^\d{4}$/.test(y)) return { ok: false, error: "year", filesReturn: false };
  const cur = /^[A-Z]{3}$/.test(String(currency || "")) ? currency : "USD";
  const buckets = {};
  let incomeMinor = 0;
  let spentMinor = 0;
  let transferMinor = 0;
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || tx.currency !== cur || String(tx.date || "").slice(0, 4) !== y) return;
    if (!Number.isSafeInteger(tx.amountMinor) || tx.amountMinor <= 0) return;
    if (tx.kind === "transfer") { transferMinor += tx.amountMinor; return; }
    if (tx.kind === "in") incomeMinor += tx.amountMinor;
    else if (tx.kind === "refund") incomeMinor -= tx.amountMinor;
    else if (tx.kind === "out") {
      const category = String(tx.category || "Other").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40) || "Other";
      spentMinor += tx.amountMinor;
      buckets[category] = (buckets[category] || 0) + tx.amountMinor;
    }
  });
  const categories = Object.keys(buckets).sort().map((category) => ({ category, spentMinor: buckets[category] }));
  return { ok: true, year: y, currency: cur, incomeMinor, spentMinor, transferMinor, categories, filesReturn: false };
}

// Profit by customer: invoices before tax, minus expenses tagged with that customer.
function profitByClient(docs, transactions, currency) {
  const map = {};
  const touch = (name) => {
    const key = clientKey(name);
    if (!key) return null;
    if (!map[key]) map[key] = { name: String(name).trim(), billedMinor: 0, costMinor: 0 };
    return map[key];
  };
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    if (!doc || doc.type !== "invoice" || doc.stored === "draft" || doc.stored === "void") return;
    if (currency && doc.currency !== currency) return;
    const row = touch(doc.name);
    if (!row) return;
    const calc = calculateDocument(doc);
    if (!calc.ok) return;
    row.billedMinor += Math.max(0, calc.totalMinor - calc.taxMinor - (calc.shippingTaxMinor || 0));
  });
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || tx.kind !== "out" || !Number.isSafeInteger(tx.amountMinor)) return;
    if (currency && tx.currency !== currency) return;
    const row = touch(tx.client || tx.forClient);
    if (!row) return;
    row.costMinor += tx.amountMinor;
  });
  return Object.keys(map).map((key) => {
    const row = map[key];
    return { name: row.name, billedMinor: row.billedMinor, costMinor: row.costMinor, profitMinor: row.billedMinor - row.costMinor };
  });
}

// Integer rate: home minor units = amount * num / den, rounded half up. No rate is invented.
function convertMinor(amountMinor, num, den) {
  if (!Number.isSafeInteger(amountMinor) || !Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0 || num < 0) return null;
  try {
    return divRoundHalfUp(BigInt(amountMinor) * BigInt(num), BigInt(den));
  } catch (error) {
    return null;
  }
}

function fxOpen(docs, rates, home) {
  const code = String(home || "").slice(0, 8);
  const owed = outstandingByCurrency(docs);
  const rows = [];
  let totalMinor = 0;
  Object.keys(owed).forEach((cur) => {
    if (cur === code) {
      rows.push({ currency: cur, amountMinor: owed[cur], homeMinor: owed[cur] });
      totalMinor += owed[cur];
      return;
    }
    const rate = rates && rates[cur];
    const homeMinor = convertMinor(owed[cur], rate && rate.num, rate && rate.den);
    if (homeMinor == null) return;
    rows.push({ currency: cur, amountMinor: owed[cur], homeMinor });
    totalMinor += homeMinor;
  });
  return { home: code, rows, totalMinor, posted: false };
}

// Payments to freelancers this year. Crossing the threshold is a reminder, not a filed 1099.
function contractorPay(transactions, year, thresholdMinor) {
  const y = /^\d{4}$/.test(String(year || "")) ? String(year) : "";
  // The 1099-NEC line for that year's rules ($2,000 from 2026; it was $600 before).
  const threshold = Number.isSafeInteger(thresholdMinor) && thresholdMinor > 0 ? thresholdMinor : payrollRules(y || String(LEDGER_TODAY).slice(0, 4)).contractorFormMinor;
  const map = {};
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || tx.kind !== "out" || !Number.isSafeInteger(tx.amountMinor)) return;
    if (tx.contractor !== true && String(tx.category || "") !== "Contractors") return;
    if (y && String(tx.date || "").slice(0, 4) !== y) return;
    const name = deskText(tx.name, 80);
    if (!name) return;
    const key = name.toLowerCase();
    if (!map[key]) map[key] = { name, amountMinor: 0 };
    map[key].amountMinor += tx.amountMinor;
  });
  return {
    year: y, thresholdMinor: threshold, filesReturn: false,
    rows: Object.keys(map).map((key) => ({ name: map[key].name, amountMinor: map[key].amountMinor, needsForm: map[key].amountMinor >= threshold }))
  };
}

// The next draft of a repeating invoice. Monthly stays on recurInvoice. Nothing is sent.
function recurEvery(doc, every, today, existingDocs) {
  if (every === "month" || !every) return recurInvoice(doc, today, existingDocs);
  if (every !== "week" && every !== "year") return { ok: false, error: "every" };
  if (!doc || doc.type !== "invoice") return { ok: false, error: "not_invoice" };
  const sourceLines = (doc.lines || []).filter((line) => line.kind !== "late_fee" && !line.header && line.rateMinor != null);
  if (!sourceLines.length) return { ok: false, error: "no_lines" };
  const lines = sourceLines.map((line) => Object.assign({}, line, {
    taxes: line.taxes ? line.taxes.map((tax) => Object.assign({}, tax)) : undefined
  }));
  const start = doc.due || today || LEDGER_TODAY;
  const floor = today || LEDGER_TODAY;
  let due = every === "week" ? shiftDate(start, 7) : addMonths(start, 12);
  let guard = 0;
  while (due <= floor && guard < 600) {
    due = every === "week" ? shiftDate(due, 7) : addMonths(due, 12);
    guard += 1;
  }
  const id = "recur-" + every + "-" + doc.id + "-" + due;
  const already = Array.isArray(existingDocs) ? existingDocs.find((item) => item && item.id === id) : null;
  if (already) return { ok: false, error: "already_drafted", doc: already };
  const draft = {
    id, type: "invoice", name: doc.name, subtitle: every === "week" ? "Weekly" : "Yearly",
    number: "", stored: "draft", display: "Draft", chip: "draft", currency: doc.currency || "USD",
    closed: false, due, paidMinor: 0, payments: null, depositPercent: null, lines, go: "editor-draft"
  };
  const calc = calculateDocument(draft);
  if (!calc.ok) return { ok: false, error: calc.error };
  draft.totalMinor = calc.totalMinor;
  draft.balanceMinor = calc.balanceMinor;
  draft.taxMinor = calc.taxMinor;
  return { ok: true, doc: draft };
}

function stockShort(items) {
  return (Array.isArray(items) ? items : []).filter((item) => item && Number.isSafeInteger(item.qty) && Number.isSafeInteger(item.reorderAt) && item.reorderAt > 0 && item.qty <= item.reorderAt);
}

function productOnHand(catalog, stock) {
  const qty = {};
  (Array.isArray(stock) ? stock : []).forEach((item) => {
    const sku = String(item && item.sku || "").trim();
    if (!sku || !Number.isSafeInteger(item.qty)) return;
    qty[sku] = (qty[sku] || 0) + item.qty;
  });
  return (Array.isArray(catalog) ? catalog : []).filter((item) => item && item.kind === "goods" && item.sku).map((item) => ({
    sku: item.sku, name: item.name || item.sku, qty: qty[item.sku] || 0
  }));
}

// A text packet the owner copies into Zapier or Slack, or keeps as an email draft. No sign-in.
function handoffPacket(kind, rows) {
  const list = (Array.isArray(rows) ? rows : []).slice(0, 200).map((row) => ({
    date: isIso(row && row.date) ? row.date : "",
    name: deskText(row && row.name, 80),
    amountMinor: Number.isSafeInteger(row && row.amountMinor) ? row.amountMinor : 0,
    currency: String(row && row.currency || "").slice(0, 8),
    category: deskText(row && row.category, 40)
  }));
  if (kind === "slack") return { ok: true, kind, signsIn: false, text: list.map((row) => [row.date, row.name, row.amountMinor, row.currency].filter(Boolean).join(" ")).join("\n") };
  if (kind === "email") return { ok: true, kind, signsIn: false, text: "Draft only. Nothing was sent.\n" + list.map((row) => row.name + " " + row.amountMinor).join("\n") };
  if (kind !== "zapier") return { ok: false, error: "kind" };
  return { ok: true, kind, signsIn: false, text: JSON.stringify(list) };
}

function emailInvoiceDraft(text) {
  let parsed = null;
  try { parsed = parseInvoiceText(String(text || ""), LEDGER_TODAY, false); } catch (error) { parsed = null; }
  return { ok: true, sent: false, merchant: parsed && parsed.merchant ? parsed.merchant : "", totalMinor: parsed && parsed.totalMinor ? parsed.totalMinor : 0 };
}

function bookEdit(activity, who, what, at) {
  const name = deskText(who, 60) || "Owner";
  const change = deskText(what, 140);
  if (!change) return cleanActivity(activity);
  const when = typeof at === "string" && at ? at.slice(0, 25) : (LEDGER_TODAY + "T12:00:00.000Z");
  return addActivity(activity, [activityEntry("edited", name + ": " + change, when)]);
}

// A bookkeeper can be named on these books. The seat is not platform admin and cannot grant it.
function bookkeeperSeat(fields) {
  const f = fields || {};
  const name = deskText(f.name, 80);
  const email = deskText(f.email, 200).toLowerCase();
  if (!name) return { ok: false, error: "name" };
  if (!/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(email)) return { ok: false, error: "email" };
  return { ok: true, platformAdmin: false, seat: { id: String(f.id || "seat").slice(0, 40), name, email, role: "bookkeeper" } };
}

function bookkeeperPacket(input, today, currency) {
  const src = input || {};
  const day = isIso(today) ? today : todayIso();
  const aging = invoiceAging(src.docs || [], day, currency);
  const ap = billAging(src.bills || [], day, currency);
  const arMinor = aging.current + aging.d30 + aging.d60 + aging.d90 + aging.over;
  const apMinor = ap.current + ap.d30 + ap.d60 + ap.d90 + ap.over;
  return { readOnly: true, role: "bookkeeper", arMinor, apMinor, currency: currency || "", signsIn: false, movesMoney: false };
}

function formatOutstanding(docs) {
  const totals = outstandingByCurrency(docs);
  const codes = Object.keys(totals);
  if (codes.length === 0) return formatMoney(0, "USD");
  return codes.map((code) => formatMoney(totals[code], code)).join(" · ");
}

function expenseTotal(expenses) {
  return expenses.reduce((sum, expense) => sum + expense.amountMinor, 0);
}

function filterDocuments(docs, type, query) {
  const needle = String(query || "").trim().toLowerCase();
  return docs.filter((doc) => {
    if (type && type !== "all" && doc.type !== type) return false;
    if (!needle) return true;
    const haystack = [doc.name, doc.number, doc.subtitle, doc.display].join(" ").toLowerCase();
    return haystack.indexOf(needle) !== -1;
  });
}

function statusAfterPayment(doc, balanceMinor, today) {
  if (balanceMinor === 0) return { stored: "paid", display: "Paid", chip: "paid" };
  const overdue = doc.due && today && String(doc.due) < String(today);
  if (overdue) return { stored: "partially_paid", display: "Overdue", chip: "overdue" };
  return { stored: "partially_paid", display: "Partial", chip: "partial" };
}

function applyDepositMatch(docs, invoiceId, amountMinor, today) {
  return docs.map((doc) => {
    if (doc.id !== invoiceId || doc.type !== "invoice") return doc;
    const current = balanceOf(doc);
    if (!(amountMinor > 0) || amountMinor > current) return doc;
    let next = doc;
    if (doc.lines && doc.lines.length) {
      next = Array.isArray(doc.payments)
        ? Object.assign({}, doc, { payments: doc.payments.concat([{ kind: "payment", amountMinor, status: "succeeded" }]) })
        : Object.assign({}, doc, { paidMinor: (doc.paidMinor || 0) + amountMinor });
      const calc = calculateDocument(next);
      if (!calc.ok) return doc;
      next = Object.assign({}, next, {
        balanceMinor: calc.balanceMinor,
        totalMinor: calc.totalMinor,
        taxMinor: calc.taxMinor
      });
    } else {
      next = Object.assign({}, doc, { balanceMinor: current - amountMinor });
    }
    return Object.assign({}, next, statusAfterPayment(doc, next.balanceMinor, today));
  });
}

// Money received on an invoice by cash, check, transfer, or card outside the app: a part of it or all of it.
// The invoice's balance goes down and the payment is recorded as income dated the day it came in.
const PART_PAYMENT_METHODS = ["Cash", "Check", "Bank transfer", "Card", "Other"];
// A payment's id must never repeat one already in the books, or syncing would keep only one of them.
function freshTxId(transactions, base) {
  const taken = {};
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => { if (tx && tx.id != null) taken[tx.id] = true; });
  if (!taken[base]) return base;
  let n = 2;
  while (taken[base + "-" + n]) n += 1;
  return base + "-" + n;
}

function recordPartialPayment(docs, transactions, invoiceId, amountMinor, date, method) {
  const invoice = (docs || []).find((doc) => doc.id === invoiceId && doc.type === "invoice");
  if (!invoice || !invoice.lines || !invoice.lines.length) return { ok: false, error: "invoice" };
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return { ok: false, error: "amount" };
  if (amountMinor > balanceOf(invoice)) return { ok: false, error: "toomuch" };
  const day = isIso(date) ? date : (LEDGER_TODAY);
  const how = PART_PAYMENT_METHODS.indexOf(method) !== -1 ? method : "Other";
  const nextDocs = applyDepositMatch(docs, invoiceId, amountMinor, day);
  const calc = calculateDocument(invoice);
  const tx = { id: freshTxId(transactions, "pay-" + invoiceId + "-" + day + "-" + Date.now().toString(36)), date: day, amountMinor, currency: invoice.currency, kind: "in", name: invoice.name, accountId: "chk", invoiceId, memo: how,
    taxMinor: calc.ok ? calc.taxMinor : 0, totalMinor: calc.ok ? calc.totalMinor : amountMinor };
  return { ok: true, docs: nextDocs, transactions: (transactions || []).concat([tx]), fullyPaid: amountMinor === balanceOf(invoice) };
}

// Money given back to a customer: the invoice's balance goes back up and the refund comes out of income
// (with its share of the tax) on the day it was given. It cannot be more than was paid.
function recordRefund(docs, transactions, invoiceId, amountMinor, date) {
  const invoice = (docs || []).find((doc) => doc.id === invoiceId && doc.type === "invoice");
  if (!invoice || !invoice.lines || !invoice.lines.length) return { ok: false, error: "invoice" };
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return { ok: false, error: "amount" };
  const before = calculateDocument(invoice);
  if (!before.ok) return { ok: false, error: "invoice" };
  if (amountMinor > before.paidMinor - before.refundedMinor) return { ok: false, error: "toomuch" };
  const day = isIso(date) ? date : LEDGER_TODAY;
  let next = Array.isArray(invoice.payments)
    ? Object.assign({}, invoice, { payments: invoice.payments.concat([{ kind: "refund", amountMinor, status: "succeeded" }]) })
    : Object.assign({}, invoice, { paidMinor: (invoice.paidMinor || 0) - amountMinor });
  const calc = calculateDocument(next);
  if (!calc.ok) return { ok: false, error: "invoice" };
  next = Object.assign({}, next, { balanceMinor: calc.balanceMinor, totalMinor: calc.totalMinor, taxMinor: calc.taxMinor });
  const netPaid = calc.paidMinor - calc.refundedMinor;
  const storedNow = calc.balanceMinor <= 0 ? "paid" : (netPaid > 0 ? "partially_paid" : "sent");
  next = Object.assign(next, { stored: storedNow }, statusFor(Object.assign({}, next, { stored: storedNow }), day));
  const tx = { id: freshTxId(transactions, "refund-" + invoiceId + "-" + day + "-" + Date.now().toString(36)), date: day, amountMinor, currency: invoice.currency, kind: "refund", name: invoice.name, accountId: "chk", invoiceId, memo: "Refund",
    taxMinor: calc.taxMinor, totalMinor: calc.totalMinor };
  return { ok: true, docs: docs.map((doc) => (doc.id === invoiceId ? next : doc)), transactions: (transactions || []).concat([tx]) };
}

function payInvoice(docs, invoiceId) {
  return docs.map((doc) => {
    if (doc.id !== invoiceId || doc.type !== "invoice") return doc;
    if (doc.lines && doc.lines.length) {
      const calc = calculateDocument(Object.assign({}, doc, { paidMinor: 0, payments: null }));
      const totalMinor = calc.ok ? calc.totalMinor : balanceOf(doc);
      return Object.assign({}, doc, {
        payments: null,
        paidMinor: totalMinor,
        balanceMinor: 0,
        totalMinor,
        taxMinor: calc.ok ? calc.taxMinor : (doc.taxMinor || 0),
        stored: "paid",
        display: "Paid",
        chip: "paid"
      });
    }
    return Object.assign({}, doc, {
      balanceMinor: 0,
      stored: "paid",
      display: "Paid",
      chip: "paid"
    });
  });
}

function planAmount(plan, cadence) {
  const prices = PLAN_MINOR[plan];
  if (!prices) return null;
  return cadence === "annual" ? prices.annual : prices.monthly;
}

function visibleBusinesses(actor, businesses) {
  if (!actor) return [];
  if (actor.role === "creator" || actor.role === "platform_admin") return businesses.slice();
  return businesses.filter((business) => business.ownerId === actor.id);
}

function grantPlatformAdmin(actor, users, targetId) {
  if (!actor || actor.role !== "creator") {
    return { ok: false, error: "creator_only" };
  }
  const target = users.find((user) => user.id === targetId);
  if (!target) return { ok: false, error: "missing" };
  if (target.role === "creator" || target.id === actor.id) {
    return { ok: false, error: "creator_locked" };
  }
  const next = users.map((user) => {
    if (user.id !== targetId) return user;
    return Object.assign({}, user, { role: "platform_admin" });
  });
  return { ok: true, users: next, audit: actor.name + " granted " + target.name + " platform admin" };
}

const FEATURES = [
  "dashboard-cards",
  "invoices",
  "estimates",
  "receipts",
  "document-search",
  "expenses",
  "receipt-photo",
  "invoice-scan",
  "file-upload",
  "auto-calculate",
  "late-fee",
  "recurring-invoice",
  "deposit-request",
  "duplicate-warning",
  "weekly-owed-note",
  "reports",
  "export-books",
  "tax-packet",
  "platform-revenue",
  "linked-bank",
  "linked-card",
  "assistant-confirm",
  "get-paid",
  "plans",
  "clients",
  "country-currency",
  "customer-language",
  "local-tax-name",
  "country-payment-methods",
  "offline-draft-sync",
  "pull-to-refresh",
  "two-factor",
  "authenticator-qr",
  "recovery-email",
  "recovery-qr",
  "account-type",
  "business-profile",
  "business-checking",
  "business-credit",
  "creator-console",
  "grant-admin"
];

const ACCOUNT_KINDS = ["personal", "business"];

const PLATFORM_FEATURES = ["platform-revenue", "creator-console", "grant-admin"];

const PERSONAL_FEATURES = [
  "dashboard-cards",
  "expenses",
  "receipt-photo",
  "invoice-scan",
  "file-upload",
  "auto-calculate",
  "reports",
  "export-books",
  "linked-bank",
  "linked-card",
  "assistant-confirm",
  "country-currency",
  "offline-draft-sync",
  "pull-to-refresh",
  "two-factor",
  "authenticator-qr",
  "recovery-email",
  "recovery-qr",
  "account-type"
];

const SHELLS = ["ios", "android", "windows", "mac", "pc"];

function featuresFor(shell) {
  if (SHELLS.indexOf(shell) === -1) return [];
  return FEATURES.slice();
}

function shellsShareFeatures(shells) {
  if (!shells.length) return false;
  const baseline = featuresFor(shells[0]).join("|");
  if (!baseline) return false;
  return shells.every((shell) => featuresFor(shell).join("|") === baseline);
}

function featuresForAccount(kind) {
  if (kind === "personal") return PERSONAL_FEATURES.slice();
  if (kind === "business") return FEATURES.filter((name) => PLATFORM_FEATURES.indexOf(name) === -1);
  return [];
}

// Primary language people in that country use on their phones. Countries that share a language
// share one entry. Anything not listed is English, which is the phone language in the rest.
const COUNTRY_LANGUAGE = {
  es: "ES MX AR CO CL PE VE EC GT CU BO DO HN PY SV NI CR PA UY GQ PR",
  pt: "PT BR AO MZ GW CV ST TL",
  fr: "FR MC SN CI CM MG CD CG GA BJ BF ML NE TD CF KM HT GN RW BI TG GF GP MQ RE YT PF NC BL MF PM WF LU",
  de: "DE AT LI CH",
  zh: "CN",
  zh_Hant: "TW HK MO",
  ar: "SA AE EG DZ MA IQ SD YE SY TN JO LY LB OM KW MR BH QA PS SO DJ",
  hi: "IN",
  id: "ID",
  it: "IT SM VA",
  ja: "JP",
  ko: "KR",
  nl: "NL BE AW SR",
  pl: "PL",
  ru: "RU BY KZ KG",
  tr: "TR",
  vi: "VN",
  th: "TH",
  uk: "UA",
  sv: "SE",
  da: "DK FO GL",
  fi: "FI AX",
  no: "NO SJ",
  el: "GR CY",
  he: "IL",
  ro: "RO MD",
  cs: "CZ",
  hu: "HU",
  ms: "MY BN",
  fil: "PH",
  sw: "KE TZ UG",
  bn: "BD",
  ur: "PK",
  fa: "IR AF",
  bg: "BG",
  hr: "HR",
  sk: "SK",
  sl: "SI",
  sr: "RS ME",
  lt: "LT",
  lv: "LV",
  et: "EE",
  ca: "AD",
  am: "ET"
};

function languageForCountry(country) {
  const code = String(country || "").toUpperCase();
  const langs = Object.keys(COUNTRY_LANGUAGE);
  for (let i = 0; i < langs.length; i++) {
    if ((" " + COUNTRY_LANGUAGE[langs[i]] + " ").indexOf(" " + code + " ") !== -1) return langs[i];
  }
  return "en";
}

// The full in-app translation, when this phone language has one. Other languages stay English
// until that translation exists; dates and currency still follow the country.
// Chinese comes in Traditional characters (zh_Hant) for Taiwan, Hong Kong, Macau, and Cantonese,
// and Simplified (zh) elsewhere. Older Android phones name Indonesian "in".
const SHIPPED_LANGUAGES = ["en", "es", "fr", "pt", "de", "zh", "zh_Hant", "ja", "ko", "it", "id", "tr", "vi", "pl", "hi"];
function shippedLanguage(locale) {
  const tag = String(locale || "").toLowerCase().replace(/_/g, "-");
  const base = tag.split("-")[0];
  if (base === "zh" || base === "yue") return base === "yue" || /-(hant|tw|hk|mo)(-|$)/.test(tag) ? "zh_Hant" : "zh";
  if (base === "in") return "id";
  return SHIPPED_LANGUAGES.indexOf(base) !== -1 ? base : "";
}

// Where the person most likely is, so a first start already shows their currency, tax, and date
// style: the device's time zone when it names one country, else the region in its language
// setting (en-GB, pt-BR), else the usual region for that language (ja is Japan). It is only a
// starting point; the country chosen in Settings always wins.
const ZONE_COUNTRY = ("America/New_York:US America/Chicago:US America/Denver:US America/Los_Angeles:US America/Phoenix:US America/Anchorage:US "
  + "Pacific/Honolulu:US America/Detroit:US America/Boise:US America/Indiana/Indianapolis:US America/Kentucky/Louisville:US "
  + "America/Toronto:CA America/Vancouver:CA America/Edmonton:CA America/Winnipeg:CA America/Halifax:CA America/St_Johns:CA America/Regina:CA "
  + "America/Mexico_City:MX America/Monterrey:MX America/Cancun:MX America/Tijuana:MX America/Merida:MX America/Chihuahua:MX America/Hermosillo:MX America/Mazatlan:MX "
  + "America/Sao_Paulo:BR America/Fortaleza:BR America/Recife:BR America/Bahia:BR America/Manaus:BR America/Belem:BR America/Cuiaba:BR America/Campo_Grande:BR America/Porto_Velho:BR "
  + "America/Argentina/Buenos_Aires:AR America/Buenos_Aires:AR America/Bogota:CO America/Lima:PE America/Santiago:CL America/Caracas:VE America/Guayaquil:EC "
  + "America/Guatemala:GT America/El_Salvador:SV America/Tegucigalpa:HN America/Managua:NI America/Costa_Rica:CR America/Panama:PA America/Santo_Domingo:DO "
  + "America/Puerto_Rico:PR America/Havana:CU America/La_Paz:BO America/Asuncion:PY America/Montevideo:UY America/Jamaica:JM America/Port_of_Spain:TT "
  + "Europe/London:GB Europe/Dublin:IE Europe/Lisbon:PT Europe/Madrid:ES Europe/Paris:FR Europe/Brussels:BE Europe/Amsterdam:NL Europe/Luxembourg:LU "
  + "Europe/Berlin:DE Europe/Vienna:AT Europe/Zurich:CH Europe/Rome:IT Europe/Malta:MT Europe/Copenhagen:DK Europe/Oslo:NO Europe/Stockholm:SE "
  + "Europe/Helsinki:FI Europe/Warsaw:PL Europe/Prague:CZ Europe/Bratislava:SK Europe/Budapest:HU Europe/Ljubljana:SI Europe/Zagreb:HR Europe/Belgrade:RS "
  + "Europe/Bucharest:RO Europe/Sofia:BG Europe/Athens:GR Europe/Istanbul:TR Europe/Kiev:UA Europe/Kyiv:UA Europe/Vilnius:LT Europe/Riga:LV Europe/Tallinn:EE "
  + "Europe/Moscow:RU Europe/Minsk:BY Asia/Tokyo:JP Asia/Seoul:KR Asia/Taipei:TW Asia/Hong_Kong:HK Asia/Macau:MO Asia/Shanghai:CN Asia/Singapore:SG "
  + "Asia/Kuala_Lumpur:MY Asia/Jakarta:ID Asia/Makassar:ID Asia/Jayapura:ID Asia/Pontianak:ID Asia/Bangkok:TH Asia/Ho_Chi_Minh:VN Asia/Saigon:VN "
  + "Asia/Manila:PH Asia/Kolkata:IN Asia/Calcutta:IN Asia/Karachi:PK Asia/Dhaka:BD Asia/Colombo:LK Asia/Kathmandu:NP Asia/Dubai:AE Asia/Riyadh:SA "
  + "Asia/Qatar:QA Asia/Kuwait:KW Asia/Bahrain:BH Asia/Muscat:OM Asia/Jerusalem:IL Asia/Tel_Aviv:IL Asia/Amman:JO Asia/Beirut:LB Asia/Baghdad:IQ Asia/Tehran:IR "
  + "Asia/Almaty:KZ Asia/Tashkent:UZ Africa/Cairo:EG Africa/Casablanca:MA Africa/Algiers:DZ Africa/Tunis:TN Africa/Lagos:NG Africa/Accra:GH Africa/Abidjan:CI "
  + "Africa/Dakar:SN Africa/Nairobi:KE Africa/Addis_Ababa:ET Africa/Dar_es_Salaam:TZ Africa/Kampala:UG Africa/Kigali:RW Africa/Johannesburg:ZA "
  + "Australia/Sydney:AU Australia/Melbourne:AU Australia/Brisbane:AU Australia/Perth:AU Australia/Adelaide:AU Australia/Hobart:AU Australia/Darwin:AU "
  + "Pacific/Auckland:NZ Pacific/Fiji:FJ").split(" ").reduce((all, pair) => { const i = pair.lastIndexOf(":"); all[pair.slice(0, i)] = pair.slice(i + 1); return all; }, {});
function regionFromDevice(languages, timeZone) {
  const zone = ZONE_COUNTRY[String(timeZone || "")];
  if (zone && COUNTRY_CURRENCY[zone]) return zone;
  const tags = (Array.isArray(languages) ? languages : [languages]).filter(Boolean);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < tags.length; i++) {
      try {
        const loc = new Intl.Locale(String(tags[i]).replace(/_/g, "-"));
        const region = pass === 0 ? loc.region : loc.maximize().region;
        if (region && COUNTRY_CURRENCY[region]) return region;
      } catch (error) { /* an unreadable language tag is skipped */ }
    }
  }
  return "US";
}

const LINK_KINDS = ["Checking", "Credit", "Savings", "Loan"];

function linkFinancialAccount(links, request, accountKind) {
  const current = Array.isArray(links) ? links : [];
  if (ACCOUNT_KINDS.indexOf(accountKind) === -1) return { links: current.slice(), added: false, reason: "bad_account" };
  if (!request || !request.name || LINK_KINDS.indexOf(request.kind) === -1) {
    return { links: current.slice(), added: false, reason: "bad_account" };
  }
  const holder = request.holder || "";
  if (holder !== accountKind) return { links: current.slice(), added: false, reason: "wrong_holder" };
  if (current.some((link) => link.name === request.name && link.holder === holder)) {
    return { links: current.slice(), added: false, reason: "duplicate" };
  }
  const next = current.concat([{
    id: request.id || ("link-" + (current.length + 1)),
    name: request.name,
    kind: request.kind,
    holder,
    mask: request.mask || "0007",
    balanceMinor: request.balanceMinor || 0,
    currency: request.currency || "USD"
  }]);
  return { links: next, added: true };
}

const TAX_NAMES = {
  US: { en: "Sales tax" },
  CA: { en: "Sales tax" },
  GB: { en: "VAT" },
  DE: { en: "VAT", de: "MwSt." },
  FR: { en: "VAT", fr: "TVA" },
  AU: { en: "GST" },
  NZ: { en: "GST" },
  SG: { en: "GST" },
  ES: { en: "IVA", es: "IVA" },
  MX: { en: "IVA", es: "IVA" },
  BR: { en: "IVA", pt: "IVA" },
  JP: { en: "Consumption tax", ja: "消費税" }
};

const CUSTOMER_COPY = {
  en: { languageName: "English", invoice: "Invoice", due: "Due", balance: "Balance due", pay: "Pay balance", total: "Total", paid: "Paid", dueNow: "Due now", dueLater: "Due later", weeklyTitle: "Who owes you this week", weeklyIntro: "These invoices are still open.", weeklyEmpty: "Nothing is open." },
  es: { languageName: "Español", invoice: "Factura", due: "Vence", balance: "Saldo pendiente", pay: "Pagar saldo", total: "Total", paid: "Pagado", dueNow: "Para pagar ahora", dueLater: "Para después", weeklyTitle: "Quién te debe esta semana", weeklyIntro: "Estas facturas siguen abiertas.", weeklyEmpty: "No hay facturas abiertas." },
  de: { languageName: "Deutsch", invoice: "Rechnung", due: "Fällig", balance: "Offener Betrag", pay: "Betrag zahlen", total: "Summe", paid: "Bezahlt", dueNow: "Jetzt fällig", dueLater: "Später fällig", weeklyTitle: "Wer Ihnen diese Woche schuldet", weeklyIntro: "Diese Rechnungen sind noch offen.", weeklyEmpty: "Keine offenen Rechnungen." },
  pt: { languageName: "Português", invoice: "Fatura", due: "Vence", balance: "Saldo em aberto", pay: "Pagar saldo", total: "Total", paid: "Pago", dueNow: "A pagar agora", dueLater: "A pagar depois", weeklyTitle: "Quem lhe deve esta semana", weeklyIntro: "Estas faturas ainda estão em aberto.", weeklyEmpty: "Não há faturas em aberto." },
  ja: { languageName: "日本語", invoice: "請求書", due: "期日", balance: "未払い残高", pay: "支払う", total: "合計", paid: "支払済", dueNow: "今回のお支払", dueLater: "残額", weeklyTitle: "今週の未払い", weeklyIntro: "これらの請求はまだ未払いです。", weeklyEmpty: "未払いの請求はありません。" }
};

const PAYMENT_METHODS = {
  US: ["card", "apple_pay", "google_pay", "ach"],
  CA: ["card", "apple_pay", "google_pay"],
  GB: ["card", "apple_pay", "google_pay"],
  DE: ["card", "apple_pay", "google_pay", "sepa"],
  FR: ["card", "apple_pay", "google_pay", "sepa"],
  AU: ["card", "apple_pay", "google_pay", "becs"],
  NZ: ["card", "apple_pay", "google_pay"],
  JP: ["card", "apple_pay", "google_pay"],
  BR: ["card", "pix"],
  MX: ["card", "apple_pay", "google_pay"],
  ES: ["card", "apple_pay", "google_pay"]
};

const DEMO_AUTH_CODE = "482913";
const RECOVERY_TOKEN = "RCVR-4K7M-9Q2P";
const LATE_FEE_BPS = 150;
const ISSUED_STORED = ["sent", "viewed", "partially_paid", "paid"];

function taxName(country, language) {
  const row = TAX_NAMES[country];
  if (!row) return defaultTaxName(country);
  return row[language] || row.en;
}

function customerInvoiceView(language, customerCountry) {
  const copy = CUSTOMER_COPY[language] || CUSTOMER_COPY.en;
  return {
    ownerLanguage: "en",
    languageName: copy.languageName,
    title: copy.invoice,
    due: copy.due,
    balance: copy.balance,
    pay: copy.pay,
    total: copy.total,
    paid: copy.paid,
    dueNow: copy.dueNow,
    dueLater: copy.dueLater,
    weeklyTitle: copy.weeklyTitle,
    weeklyIntro: copy.weeklyIntro,
    weeklyEmpty: copy.weeklyEmpty,
    taxName: taxName(customerCountry, language)
  };
}

function paymentMethods(country) {
  return (PAYMENT_METHODS[country] || ["card"]).slice();
}

function saveDraft(online, queue, draft) {
  if (online) return { queue: queue.slice(), savedId: draft.id, pending: false };
  return {
    queue: queue.concat([Object.assign({ pending: true }, draft)]),
    savedId: null,
    pending: true
  };
}

function syncDrafts(online, queue) {
  if (!online) return { queue: queue.slice(), synced: [] };
  return { queue: [], synced: queue.map((draft) => draft.id) };
}

function pullRefresh(distance, threshold) {
  return distance >= threshold;
}

function confirmTwoFactor(code) {
  if (code !== DEMO_AUTH_CODE) return { ok: false, enabled: false, error: "bad_code" };
  return { ok: true, enabled: true };
}

function recoverAccount(method, value, account) {
  if (method === "email") {
    const same = String(value || "").trim().toLowerCase() === String(account.email || "").toLowerCase();
    return same ? { ok: true } : { ok: false, error: "email_mismatch" };
  }
  if (method === "qr") {
    return value === account.recoveryToken ? { ok: true } : { ok: false, error: "bad_qr" };
  }
  return { ok: false, error: "unknown" };
}

function replyFor(key) {
  const replies = {
    owed: { label: "" },
    remind: { label: "Send reminder" },
    match: { label: "Match deposit" },
    sort: { label: "File receipt" },
    late: { label: "Add late fee" },
    recur: { label: "Create monthly draft" },
    deposit: { label: "Put 25% due now" },
    weekly: { label: "Send weekly note" }
  };
  return replies[key] || null;
}

function daysBetween(start, end) {
  const from = String(start || "").split("-").map(Number);
  const to = String(end || "").split("-").map(Number);
  if (from.length !== 3 || to.length !== 3 || from.some(isNaN) || to.some(isNaN)) return 0;
  const a = Date.UTC(from[0], from[1] - 1, from[2]);
  const b = Date.UTC(to[0], to[1] - 1, to[2]);
  return Math.round((b - a) / 86400000);
}

function addMonths(iso, count) {
  const parts = String(iso).split("-").map(Number);
  const utc = new Date(Date.UTC(parts[0], parts[1] - 1 + count, 1));
  const last = new Date(Date.UTC(utc.getUTCFullYear(), utc.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(parts[2], last);
  const month = String(utc.getUTCMonth() + 1).padStart(2, "0");
  return utc.getUTCFullYear() + "-" + month + "-" + String(day).padStart(2, "0");
}

function lateFeeQuote(doc, today, rateBps) {
  const rate = rateBps == null ? LATE_FEE_BPS : rateBps;
  if (!doc || doc.type !== "invoice") return { ok: false, error: "not_invoice", feeMinor: 0, days: 0 };
  if (!doc.lines || !doc.lines.length) return { ok: false, error: "no_lines", feeMinor: 0, days: 0 };
  if (doc.lines.some((line) => line.kind === "late_fee")) return { ok: false, error: "already_applied", feeMinor: 0, days: 0 };
  if (OPEN_STORED.indexOf(doc.stored) === -1 || doc.closed) return { ok: false, error: "not_open", feeMinor: 0, days: 0 };
  if (!Number.isInteger(rate) || rate < 0) return { ok: false, error: "bad_rate", feeMinor: 0, days: 0 };
  const days = doc.due ? daysBetween(doc.due, today || LEDGER_TODAY) : 0;
  if (days <= 0) return { ok: true, feeMinor: 0, days: 0, rateBps: rate };
  const balanceMinor = balanceOf(doc);
  const feeMinor = balanceMinor > 0
    ? divRoundHalfUp(BigInt(balanceMinor) * BigInt(rate) * BigInt(days), 10000n * 30n)
    : 0;
  return { ok: true, feeMinor, days, rateBps: rate, balanceMinor };
}

function applyLateFee(docs, invoiceId, today, rateBps) {
  let applied = false;
  let feeMinor = 0;
  const next = docs.map((doc) => {
    if (doc.id !== invoiceId) return doc;
    const quote = lateFeeQuote(doc, today, rateBps);
    if (!quote.ok || quote.feeMinor <= 0) return doc;
    const lines = doc.lines.concat([{
      name: "Late fee",
      kind: "late_fee",
      qtyBps: 10000,
      rateMinor: quote.feeMinor,
      taxes: []
    }]);
    const draft = Object.assign({}, doc, { lines });
    const calc = calculateDocument(draft);
    if (!calc.ok) return doc;
    applied = true;
    feeMinor = quote.feeMinor;
    return Object.assign(draft, {
      balanceMinor: calc.balanceMinor,
      totalMinor: calc.totalMinor,
      taxMinor: calc.taxMinor
    });
  });
  return { docs: next, applied, feeMinor };
}

function depositRequest(doc, percent) {
  if (!doc || doc.type === "estimate") return { ok: false, error: "estimates_cannot_take_a_deposit" };
  if (doc.type !== "invoice") return { ok: false, error: "not_invoice" };
  if (doc.installmentCount) return { ok: false, error: "deposit_or_installments" };
  if (!Number.isInteger(percent) || percent < 10 || percent > 50) return { ok: false, error: "deposit_percent" };
  const calc = calculateDocument(doc);
  if (!calc.ok) return { ok: false, error: calc.error };
  if (doc.closed || doc.stored === "paid" || (doc.stored !== "draft" && calc.balanceMinor <= 0)) {
    return { ok: false, error: "nothing_due" };
  }
  const dueNowMinor = divRoundHalfUp(BigInt(calc.totalMinor) * BigInt(percent), 100n);
  return {
    ok: true,
    percent,
    totalMinor: calc.totalMinor,
    dueNowMinor,
    dueLaterMinor: calc.totalMinor - dueNowMinor
  };
}

function applyDepositRequest(docs, invoiceId, percent) {
  let applied = false;
  const next = docs.map((doc) => {
    if (doc.id !== invoiceId) return doc;
    const split = depositRequest(doc, percent);
    if (!split.ok) return doc;
    applied = true;
    return Object.assign({}, doc, {
      depositPercent: percent,
      dueNowMinor: split.dueNowMinor,
      dueLaterMinor: split.dueLaterMinor
    });
  });
  return { docs: next, applied };
}

function recurInvoice(doc, today, existingDocs) {
  if (!doc || doc.type !== "invoice") return { ok: false, error: "not_invoice" };
  const sourceLines = (doc.lines || []).filter((line) => line.kind !== "late_fee" && !line.header && line.rateMinor != null);
  if (!sourceLines.length) return { ok: false, error: "no_lines" };
  const lines = sourceLines.map((line) => Object.assign({}, line, {
    taxes: line.taxes ? line.taxes.map((tax) => Object.assign({}, tax)) : undefined
  }));
  const start = doc.due || today || LEDGER_TODAY;
  const floor = today || LEDGER_TODAY;
  let step = 1;
  let due = addMonths(start, step);
  while (due <= floor && step < 600) {
    step += 1;
    due = addMonths(start, step);
  }
  const id = "recur-" + doc.id + "-" + due;
  const already = Array.isArray(existingDocs) ? existingDocs.find((item) => item.id === id) : null;
  if (already) return { ok: false, error: "already_drafted", doc: already };
  const draft = {
    id,
    type: "invoice",
    name: doc.name,
    subtitle: doc.subtitle || "Monthly",
    number: "",
    stored: "draft",
    display: "Draft",
    chip: "draft",
    currency: doc.currency || "USD",
    closed: false,
    due,
    paidMinor: 0,
    payments: null,
    depositPercent: null,
    lines,
    go: "editor-draft"
  };
  // The next month's invoice keeps the same discount as this one.
  if (Number.isSafeInteger(doc.discountBps) && doc.discountBps > 0) draft.discountBps = Math.min(doc.discountBps, 10000);
  else if (Number.isSafeInteger(doc.discountMinor) && doc.discountMinor > 0) draft.discountMinor = doc.discountMinor;
  if (doc.discountBeforeTax === false) draft.discountBeforeTax = false;
  const calc = calculateDocument(draft);
  if (!calc.ok) return { ok: false, error: calc.error };
  draft.totalMinor = calc.totalMinor;
  draft.balanceMinor = calc.balanceMinor;
  draft.taxMinor = calc.taxMinor;
  return { ok: true, doc: draft };
}

function issuedTotal(doc) {
  if (doc.lines && doc.lines.length) {
    const calc = calculateDocument(Object.assign({}, doc, { paidMinor: 0, payments: null, lateFeeMinor: 0 }));
    if (calc.ok) return calc.totalMinor;
  }
  return doc.totalMinor != null ? doc.totalMinor : (doc.balanceMinor || 0);
}

function duplicateWarning(docs, candidate, today) {
  if (!candidate || !candidate.name) return { warning: false, matches: [] };
  const total = issuedTotal(candidate);
  const bounds = periodBounds("week", today || LEDGER_TODAY);
  const name = String(candidate.name).trim().toLowerCase();
  const currency = candidate.currency || "USD";
  const matches = docs.filter((doc) => {
    if (doc.id === candidate.id) return false;
    if (doc.type !== "invoice") return false;
    if (ISSUED_STORED.indexOf(doc.stored) === -1) return false;
    if (!doc.sentOn || doc.sentOn < bounds.start || doc.sentOn > bounds.end) return false;
    if (String(doc.name || "").trim().toLowerCase() !== name) return false;
    if ((doc.currency || "USD") !== currency) return false;
    return issuedTotal(doc) === total;
  });
  return {
    warning: matches.length > 0,
    matches: matches.map((doc) => ({ id: doc.id, number: doc.number, name: doc.name }))
  };
}

function weeklyOwedNote(docs, language, today) {
  const view = customerInvoiceView(language, "US");
  const open = docs.filter(isOpenInvoice);
  const lines = open.map((doc) => [doc.name, doc.number].filter(Boolean).join(" · ") + " · " + formatMoney(balanceOf(doc), doc.currency));
  const bounds = periodBounds("week", today || LEDGER_TODAY);
  return {
    language: CUSTOMER_COPY[language] ? language : "en",
    ownerLanguage: "en",
    sent: false,
    title: view.weeklyTitle,
    body: open.length ? view.weeklyIntro + "\n" + lines.join("\n") : view.weeklyEmpty,
    start: bounds.start,
    end: bounds.end
  };
}

function confirmWeeklyNote(note) {
  if (!note || !note.body) return { ok: false, error: "empty" };
  return Object.assign({}, note, { ok: true, sent: true });
}

function shiftDate(iso, days) {
  const parts = String(iso).split("-").map(Number);
  const utc = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  utc.setUTCDate(utc.getUTCDate() + days);
  const month = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const day = String(utc.getUTCDate()).padStart(2, "0");
  return utc.getUTCFullYear() + "-" + month + "-" + day;
}

function periodBounds(period, today) {
  const end = today || LEDGER_TODAY;
  if (period === "week") return { start: shiftDate(end, -6), end };
  if (period === "month") return { start: end.slice(0, 7) + "-01", end };
  if (period === "year") return { start: end.slice(0, 4) + "-01-01", end };
  if (period === "last_month") {
    const parts = end.split("-").map(Number);
    const cursor = new Date(Date.UTC(parts[0], parts[1] - 1, 1));
    cursor.setUTCDate(0);
    const month = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    const day = String(cursor.getUTCDate()).padStart(2, "0");
    return { start: cursor.getUTCFullYear() + "-" + month + "-01", end: cursor.getUTCFullYear() + "-" + month + "-" + day };
  }
  return null;
}

function allocatedTax(tx) {
  if (!tx || !(tx.totalMinor > 0) || !tx.taxMinor) return 0;
  if (tx.kind !== "in" && tx.kind !== "refund") return 0;
  const portion = divRoundHalfUp(BigInt(tx.amountMinor) * BigInt(tx.taxMinor), BigInt(tx.totalMinor));
  return tx.kind === "refund" ? -portion : portion;
}

function expenseCategories(transactions, bounds, currency) {
  const totals = {};
  transactions.forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency) return;
    if (tx.date < bounds.start || tx.date > bounds.end) return;
    const category = tx.category || "Uncategorized";
    totals[category] = (totals[category] || 0) + tx.amountMinor;
  });
  return Object.keys(totals).sort().map((category) => ({ category, amountMinor: totals[category] }));
}

function taxPacket(transactions, period, today, currency, country) {
  const slice = periodTotals(transactions, period, today, currency);
  if (!slice) return null;
  return {
    ok: true,
    filesReturn: false,
    currency,
    taxName: taxName(country || "US", "en"),
    start: slice.start,
    end: slice.end,
    incomeMinor: slice.inMinor,
    expenseMinor: slice.outMinor,
    taxCollectedMinor: slice.taxMinor,
    categories: expenseCategories(transactions, slice, currency)
  };
}

function csvCell(value) {
  const text = String(value == null ? "" : value);
  const safe = /^[=+\-@\t\r]/.test(text) ? "'" + text : text;
  if (/[",\r\n]/.test(safe)) return "\"" + safe.replace(/"/g, "\"\"") + "\"";
  return safe;
}

function exportBooks(docs, transactions, period, today, currency, country) {
  const packet = taxPacket(transactions, period, today, currency, country);
  if (!packet) return { ok: false, error: "bad_period" };
  const lines = ["date,kind,name,category,currency,amount,tax"];
  const amount = (minor) => decimalAmount(minor, currency);
  const ledger = transactions.filter((tx) =>
    tx.currency === currency
    && tx.date >= packet.start
    && tx.date <= packet.end
    && (tx.kind === "in" || tx.kind === "out" || tx.kind === "refund")
  ).sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : (a.date < b.date ? -1 : 1)));
  ledger.forEach((tx) => {
    lines.push([
      tx.date,
      tx.kind,
      csvCell(tx.name),
      csvCell(tx.category || ""),
      currency,
      amount(tx.amountMinor),
      amount(tx.kind === "out" ? 0 : allocatedTax(tx))
    ].join(","));
  });
  (docs || []).filter((doc) =>
    doc
    && doc.type === "invoice"
    && doc.stored !== "void"
    && doc.currency === currency
    && doc.sentOn
    && doc.sentOn >= packet.start
    && doc.sentOn <= packet.end
  ).sort((a, b) => (a.sentOn < b.sentOn ? -1 : 1)).forEach((doc) => {
    const calc = calculateDocument(doc);
    lines.push([
      doc.sentOn,
      "invoice",
      csvCell(doc.name),
      csvCell(doc.number || ""),
      currency,
      amount(issuedTotal(doc)),
      amount(calc.ok ? calc.taxMinor : 0)
    ].join(","));
  });
  lines.push(["", "summary", "income", "", currency, amount(packet.incomeMinor), amount(packet.taxCollectedMinor)].join(","));
  lines.push(["", "summary", "expenses", "", currency, amount(packet.expenseMinor), amount(0)].join(","));
  lines.push(["", "summary", "tax_collected", csvCell(packet.taxName), currency, amount(packet.taxCollectedMinor), amount(packet.taxCollectedMinor)].join(","));
  return {
    ok: true,
    filesReturn: false,
    filename: "simple-accountz-books-" + packet.start + "-to-" + packet.end + ".csv",
    // The byte order mark makes Excel read accents and currency signs correctly.
    csv: "﻿" + lines.join("\r\n") + "\r\n",
    start: packet.start,
    end: packet.end,
    packet
  };
}

// ---- Spreadsheets ----
// A real .xlsx, written here so it needs no library and works offline. Excel,
// Google Sheets, Apple Numbers, and LibreOffice all open it; amounts are real
// numbers, so SUM and pivot tables work. Text cells are inline strings, which
// a spreadsheet never runs as a formula.

// Plain "1850.00" from 185000 minor units, exact (no floating point).
function decimalAmount(minor, currency) {
  const code = CURRENCIES[currency] ? currency : "USD";
  const exponent = CURRENCIES[code].exponent;
  const negative = minor < 0;
  const digits = String(Math.abs(Math.round(minor))).padStart(exponent + 1, "0");
  const whole = digits.slice(0, digits.length - exponent);
  return (negative ? "-" : "") + (exponent ? whole + "." + digits.slice(digits.length - exponent) : whole);
}

let CRC_TABLE = null;
function crc32(binary) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < binary.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ binary.charCodeAt(i)) & 255];
  return (crc ^ -1) >>> 0;
}

// Text to one-byte-per-character UTF-8, the form the zip and base64 helpers use.
function utf8Binary(text) {
  const bytes = new TextEncoder().encode(String(text));
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return out;
}

function le(value, bytes) {
  let out = "";
  let n = value >>> 0;
  for (let i = 0; i < bytes; i++) {
    out += String.fromCharCode(n & 255);
    n = n >>> 8;
  }
  return out;
}

// Zip with stored (uncompressed) entries: smaller code, and every reader accepts it.
function zipArchive(entries) {
  let files = "";
  let central = "";
  let count = 0;
  entries.forEach((entry) => {
    const name = utf8Binary(entry.name);
    const body = entry.binary ? entry.data : utf8Binary(entry.data);
    const crc = crc32(body);
    const head = "\x14\x00\x00\x00\x00\x00\x00\x00\x00\x00" + le(crc, 4) + le(body.length, 4) + le(body.length, 4) + le(name.length, 2) + le(0, 2);
    central += "PK\x01\x02\x14\x00" + head + le(0, 2) + le(0, 2) + le(0, 2) + le(0, 4) + le(files.length, 4) + name;
    files += "PK\x03\x04" + head + name + body;
    count += 1;
  });
  return files + central + "PK\x05\x06" + le(0, 2) + le(0, 2) + le(count, 2) + le(count, 2) + le(central.length, 4) + le(files.length, 4) + le(0, 2);
}

function xmlEscape(text) {
  return String(text == null ? "" : text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function columnName(index) {
  let name = "";
  let n = index;
  while (n >= 0) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

// A cell is a plain string, or { n: "1850.00" } for a number, with s = style.
function sheetXml(rows) {
  let body = "";
  rows.forEach((row, r) => {
    let cells = "";
    (row || []).forEach((cell, c) => {
      if (cell == null || cell === "") return;
      const ref = columnName(c) + (r + 1);
      const style = cell && cell.s ? ' s="' + cell.s + '"' : "";
      if (cell && cell.n != null) cells += '<c r="' + ref + '"' + style + '><v>' + xmlEscape(cell.n) + "</v></c>";
      else cells += '<c r="' + ref + '"' + style + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(cell.t != null ? cell.t : cell) + "</t></is></c>";
    });
    if (cells) body += '<row r="' + (r + 1) + '">' + cells + "</row>";
  });
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + body + "</sheetData></worksheet>";
}

function safeSheetName(name, fallback) {
  const clean = String(name || "").replace(/[\\\/\*\?\[\]:]/g, " ").trim().slice(0, 31);
  return clean || fallback;
}

// sheets: [{ name, rows }]. Styles: 1 bold, 2 money, 3 bold money, 4 title.
function buildWorkbook(sheets) {
  const used = [];
  const named = sheets.map((sheet, i) => {
    let name = safeSheetName(sheet.name, "Sheet" + (i + 1));
    while (used.indexOf(name.toLowerCase()) !== -1) name = safeSheetName(name.slice(0, 28) + "-" + (i + 1), "Sheet" + (i + 1));
    used.push(name.toLowerCase());
    return { name, rows: sheet.rows || [] };
  });
  const entries = [
    { name: "[Content_Types].xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + named.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join("")
      + "</Types>" },
    { name: "_rels/.rels", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + "</Relationships>" },
    { name: "xl/workbook.xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
      + named.map((sheet, i) => '<sheet name="' + xmlEscape(sheet.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join("")
      + "</sheets></workbook>" },
    { name: "xl/_rels/workbook.xml.rels", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + named.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join("")
      + '<Relationship Id="rId' + (named.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + "</Relationships>" },
    { name: "xl/styles.xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>'
      + '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font>'
      + '<font><b/><sz val="11"/><name val="Calibri"/></font>'
      + '<font><b/><sz val="14"/><name val="Calibri"/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
      + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
      + '<cellXfs count="5">'
      + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
      + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
      + '<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>'
      + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
      + "</cellXfs></styleSheet>" }
  ];
  named.forEach((sheet, i) => entries.push({ name: "xl/worksheets/sheet" + (i + 1) + ".xml", data: sheetXml(sheet.rows) }));
  return zipArchive(entries);
}

// The workbook an accountant or a tax preparer can use: a summary plus one
// sheet each for payments in, expenses, and invoices.
// ---- Drive tracking (GPS) ----
// A tracked drive keeps its distance and its route (the start, the end, and
// points along the way, in segments split by breaks), so it doubles as a
// mileage log. Fixes that are blurry, jitter in place, or jump faster than a
// car can go are ignored, so a parked phone does not rack up miles.
// Where roads, odometers, and the tax office count in miles: the US and its territories, the UK,
// Liberia, Myanmar, and the Caribbean and Pacific countries and territories that kept miles.
const MILE_COUNTRIES = ["US", "PR", "GU", "VI", "AS", "MP", "UM", "GB", "LR", "MM", "AG", "BS", "BZ", "DM", "GD", "KN", "LC", "VC", "WS", "VG", "KY", "TC"];

// Official rates per mile or km where one fixed rate is set by the tax office and well known, as a
// starting value the person can change: the IRS rate in the US and its territories, HMRC's 45p a
// mile in the UK, and 0.30 euro a km in Germany. Elsewhere it is left for the person's own rate.
// Official standard mileage rates, by the date each starts: per mile in the US and UK, per km in Germany.
// US: IRS, 70 cents for 2025, 72.5 cents from January 1, 2026 (Notice 2026-10), and 76 cents from July 1,
// 2026 (Announcement 2026-11). A new year keeps the last rate until the IRS sets one. The US territories use
// the same rate. UK: HMRC approved mileage allowance for cars and vans, 45p a mile for the first 10,000
// business miles in a tax year (April 6 to April 5) and 25p after; the first 10,000 rose to 55p from
// April 6, 2026 (announced May 21, 2026, backdated). Germany: 0.30 euro per km for business trips in
// your own car. Nowhere else has one official rate, so nothing is guessed there.
const MILE_RATE_TABLE = {
  US: [["2023-01-01", "0.655"], ["2024-01-01", "0.67"], ["2025-01-01", "0.70"], ["2026-01-01", "0.725"], ["2026-07-01", "0.76"]],
  GB: [["2011-04-06", "0.45"], ["2026-04-06", "0.55"]],
  DE: [["2014-01-01", "0.30"]]
};
const MILE_RATE_SAME = { PR: "US", GU: "US", VI: "US", AS: "US", MP: "US", UM: "US" };
const UK_MILE_TIER = { hundredths: 1000000, rate: "0.25" };

function mileRateFor(country, date) {
  const table = MILE_RATE_TABLE[MILE_RATE_SAME[country] || country];
  if (!table) return "";
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? date : todayIso();
  const row = table.filter((r) => r[0] <= day).pop() || table[0];
  return row[1];
}

// True when a rate is (or was) one of the country's official rates, so a rate remembered from an
// earlier year can give way to the one for the drive's date.
function isOfficialMileRate(country, rate, mark) {
  const table = MILE_RATE_TABLE[MILE_RATE_SAME[country] || country];
  const got = parseDecimalToScale(plainTypedNumber(rate, mark) || "x", 3);
  if (!table || !got.ok || !got.value) return false;
  return table.some((r) => parseDecimalToScale(r[1], 3).value === got.value)
    || (country === "GB" && parseDecimalToScale(UK_MILE_TIER.rate, 3).value === got.value);
}

// US drives saved at the rate that had just ended, because the IRS raised it for their date (as it did on
// July 1, 2026). Says how many, how much they are short, and gives the books with them put right. A drive
// at the person's own rate, or one someone was paid back for, is never touched.
function mileRateCatchUp(transactions, country) {
  const list = Array.isArray(transactions) ? transactions : [];
  const table = (MILE_RATE_SAME[country] || country) === "US" ? MILE_RATE_TABLE.US : [];
  const rates = table.map((r) => parseDecimalToScale(r[1], 3).value);
  let count = 0;
  let addMinor = 0;
  const next = list.map((tx) => {
    const m = tx && tx.kind === "out" && tx.currency === "USD" && !tx.reimburse && tx.mileage;
    if (!m || m.unit === "km" || m.parts || !isIso(tx.date)) return tx;
    const at = table.filter((r) => r[0] <= tx.date).length - 1;
    if (at < 1 || rates[at] <= rates[at - 1] || (m.rateTenths || m.rateMinor * 10) !== rates[at - 1]) return tx;
    const price = (rateTenths) => mileageExpense({ milesHundredths: m.milesHundredths, rateTenths, date: tx.date, currency: "USD" });
    const was = price(rates[at - 1]);
    const now = price(rates[at]);
    if (!was.ok || !now.ok || was.expense.amountMinor !== tx.amountMinor || now.expense.amountMinor <= tx.amountMinor) return tx;
    count += 1;
    addMinor += now.expense.amountMinor - tx.amountMinor;
    const mileage = Object.assign({}, m, { rateMinor: now.expense.mileage.rateMinor });
    if (now.expense.mileage.rateTenths) mileage.rateTenths = now.expense.mileage.rateTenths; else delete mileage.rateTenths;
    return Object.assign({}, tx, { amountMinor: now.expense.amountMinor, mileage });
  });
  return { count, addMinor, transactions: count ? next : list };
}

// The UK tax year a date falls in starts on April 6.
function ukTaxYearStart(date) {
  const y = Number(String(date).slice(0, 4));
  return (String(date).slice(5) >= "04-06" ? y : y - 1) + "-04-06";
}

// Business distance already logged from one date through another (both included), in hundredths.
function mileageSoFar(transactions, from, through, unit) {
  return (transactions || []).reduce((sum, tx) => {
    const m = tx && tx.kind === "out" && tx.mileage;
    if (!m || (m.unit === "km" ? "km" : "mi") !== (unit === "km" ? "km" : "mi")) return sum;
    const d = String(tx.date || "");
    return d >= from && d <= through && Number.isSafeInteger(m.milesHundredths) && m.milesHundredths > 0 ? sum + m.milesHundredths : sum;
  }, 0);
}

// How a drive's distance is priced: [[hundredths, rate in tenths of a minor unit], ...]. In the UK, at
// HMRC's own rate, the miles past 10,000 in the tax year are priced at 25p; everywhere else one rate.
function mileageParts(country, date, milesHundredths, priorHundredths, rateTenths) {
  if (!Number.isSafeInteger(milesHundredths) || milesHundredths <= 0 || !Number.isSafeInteger(rateTenths) || rateTenths <= 0) return [];
  const official = parseDecimalToScale(mileRateFor(country, date), 3);
  if (country === "GB" && official.ok && official.value === rateTenths) {
    const left = Math.max(0, UK_MILE_TIER.hundredths - Math.max(0, priorHundredths || 0));
    const first = Math.min(milesHundredths, left);
    const lower = parseDecimalToScale(UK_MILE_TIER.rate, 3).value;
    return [[first, rateTenths], [milesHundredths - first, lower]].filter((p) => p[0] > 0);
  }
  return [[milesHundredths, rateTenths]];
}

function distanceUnit(country) {
  return MILE_COUNTRIES.indexOf(country) !== -1 ? "mi" : "km";
}

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function newDrive(at) {
  return { startedAt: at, meters: 0, last: null, fixes: 0, paused: false, route: [[]], start: null, end: null };
}

const ROUTE_MAX_POINTS = 600;
const roundCoord = (value) => Math.round(value * 1e5) / 1e5;

// Adds a point to the last route segment, thinning the route if it grows long.
function addRoutePoint(route, point) {
  const segments = (Array.isArray(route) && route.length ? route : [[]]).map((segment) => segment.slice());
  segments[segments.length - 1].push([roundCoord(point.lat), roundCoord(point.lon)]);
  let total = segments.reduce((sum, segment) => sum + segment.length, 0);
  while (total > ROUTE_MAX_POINTS) {
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.length > 2) segments[i] = seg.filter((pt, k) => k === 0 || k === seg.length - 1 || k % 2 === 0);
    }
    const next = segments.reduce((sum, segment) => sum + segment.length, 0);
    if (next === total) break;
    total = next;
  }
  return segments;
}

// A break: miles stop counting, and the route starts a new segment on resume
// so the map never draws a straight line across the time off.
function pauseDrive(drive, at) {
  if (!drive || drive.paused) return drive;
  return Object.assign({}, drive, { paused: true, pausedAt: at });
}

function resumeDrive(drive) {
  if (!drive || !drive.paused) return drive;
  const route = Array.isArray(drive.route) ? drive.route.slice() : [[]];
  if (!route.length || route[route.length - 1].length) route.push([]);
  return Object.assign({}, drive, { paused: false, pausedAt: null, last: null, route });
}

// What gets saved with the expense: start, end, and the route.
function cleanAddress(text) {
  return String(text == null ? "" : text).replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

function driveRecord(drive) {
  if (!drive) return null;
  const route = (Array.isArray(drive.route) ? drive.route : []).filter((segment) => segment.length);
  return { start: drive.start || null, end: drive.end || null, route, from: cleanAddress(drive.from), to: cleanAddress(drive.to) };
}

function driveStep(drive, fix) {
  if (!drive || !drive.startedAt || !fix || drive.paused) return drive;
  const lat = Number(fix.lat);
  const lon = Number(fix.lon);
  const accuracy = Number(fix.accuracy);
  const at = Number(fix.at);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return drive;
  if (!Number.isFinite(accuracy) || accuracy > 50 || !Number.isFinite(at)) return drive;
  const point = { lat, lon, accuracy, at };
  const place = { lat: roundCoord(lat), lon: roundCoord(lon), at };
  if (!drive.last) {
    return Object.assign({}, drive, {
      last: point, fixes: (drive.fixes || 0) + 1, start: drive.start || place, end: place, route: addRoutePoint(drive.route, point)
    });
  }
  const step = distanceMeters(drive.last, point);
  const seconds = (at - drive.last.at) / 1000;
  if (seconds <= 0) return drive;
  if (step < Math.max(12, accuracy, drive.last.accuracy)) return drive;
  if (step / seconds > 70) return drive;
  return Object.assign({}, drive, {
    meters: (drive.meters || 0) + step, last: point, fixes: (drive.fixes || 0) + 1, end: place, route: addRoutePoint(drive.route, point)
  });
}

// The route as SVG paths fitted into a box, for a small map with no map service.
function routePaths(route, width, height, pad) {
  const margin = pad == null ? 10 : pad;
  const segments = (Array.isArray(route) ? route : []).filter((segment) => Array.isArray(segment) && segment.length);
  const all = [].concat.apply([], segments);
  if (!all.length) return { paths: [], start: null, end: null };
  const midLat = all.reduce((sum, pt) => sum + pt[0], 0) / all.length;
  const kx = Math.cos(midLat * Math.PI / 180);
  const xs = all.map((pt) => pt[1] * kx);
  const ys = all.map((pt) => -pt[0]);
  const minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
  const minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
  const span = Math.max(maxX - minX, maxY - minY, 1e-6);
  const scale = Math.min((width - 2 * margin) / Math.max(maxX - minX, span * 0.05), (height - 2 * margin) / Math.max(maxY - minY, span * 0.05));
  const offX = (width - (maxX - minX) * scale) / 2;
  const offY = (height - (maxY - minY) * scale) / 2;
  const project = (pt) => ({ x: Math.round((offX + (pt[1] * kx - minX) * scale) * 10) / 10, y: Math.round((offY + (-pt[0] - minY) * scale) * 10) / 10 });
  const paths = segments.map((segment) => segment.map((pt, i) => { const q = project(pt); return (i ? "L" : "M") + q.x + " " + q.y; }).join(" "));
  return { paths, start: project(segments[0][0]), end: project(segments[segments.length - 1][segments[segments.length - 1].length - 1]) };
}

// Street-map view of a route: Web Mercator tiles at the closest zoom that fits it.
// Map pictures come through Simple Accountz's helpers service, which asks OpenStreetMap for them
// the way its tile policy asks (the app itself sends no referrer, and OpenStreetMap blocks that).
const TILE_BASE = "https://weather-production-032f27e2.up.railway.app/tiles/";

function routeMapView(route, width, height, pad) {
  const margin = pad == null ? 16 : pad;
  const all = [].concat.apply([], (Array.isArray(route) ? route : []).filter((s) => Array.isArray(s)))
    .filter((pt) => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
  if (!all.length) return null;
  const world = (pt, z) => {
    const n = 256 * Math.pow(2, z), lat = Math.max(-85, Math.min(85, pt[0])) * Math.PI / 180;
    return { x: (pt[1] + 180) / 360 * n, y: (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * n };
  };
  let zoom = 17;
  for (; zoom > 3; zoom--) {
    const ps = all.map((pt) => world(pt, zoom));
    const w = Math.max.apply(null, ps.map((p) => p.x)) - Math.min.apply(null, ps.map((p) => p.x));
    const h = Math.max.apply(null, ps.map((p) => p.y)) - Math.min.apply(null, ps.map((p) => p.y));
    if (w <= width - 2 * margin && h <= height - 2 * margin) break;
  }
  const ps = all.map((pt) => world(pt, zoom));
  const cx = (Math.max.apply(null, ps.map((p) => p.x)) + Math.min.apply(null, ps.map((p) => p.x))) / 2;
  const cy = (Math.max.apply(null, ps.map((p) => p.y)) + Math.min.apply(null, ps.map((p) => p.y))) / 2;
  const left = cx - width / 2, top = cy - height / 2, count = Math.pow(2, zoom);
  const tiles = [];
  for (let ty = Math.floor(top / 256); ty <= Math.floor((top + height) / 256); ty++) {
    if (ty < 0 || ty >= count) continue;
    for (let tx = Math.floor(left / 256); tx <= Math.floor((left + width) / 256); tx++) {
      const wrap = ((tx % count) + count) % count;
      tiles.push({ url: TILE_BASE + zoom + "/" + wrap + "/" + ty + ".png", x: Math.round(tx * 256 - left), y: Math.round(ty * 256 - top) });
    }
  }
  const project = (pt) => { const p = world(pt, zoom); return { x: Math.round((p.x - left) * 10) / 10, y: Math.round((p.y - top) * 10) / 10 }; };
  return { zoom, tiles, project };
}

function placeText(place) {
  return place && Number.isFinite(place.lat) && Number.isFinite(place.lon) ? place.lat.toFixed(5) + ", " + place.lon.toFixed(5) : "";
}

// Opens the trip in the phone's maps app (Apple Maps on iPhone, Google Maps elsewhere).
function mapLink(start, end, apple) {
  const a = placeText(start).replace(" ", "");
  const b = placeText(end).replace(" ", "");
  if (!a && !b) return "";
  if (apple) return "https://maps.apple.com/?" + (a ? "saddr=" + a : "") + (a && b ? "&" : "") + (b ? "daddr=" + b : "");
  if (a && b) return "https://www.google.com/maps/dir/?api=1&origin=" + a + "&destination=" + b;
  return "https://www.google.com/maps/search/?api=1&query=" + (a || b);
}

// Distance in hundredths of the unit, the same scale mileageExpense takes.
function driveDistance(drive, unit) {
  const meters = Math.max(0, Number(drive && drive.meters) || 0);
  return Math.round(meters / (unit === "km" ? 1000 : 1609.344) * 100);
}

// ---- OpenDocument spreadsheet (LibreOffice, OpenOffice, Calligra) ----
function odsCell(cell) {
  if (cell == null || cell === "") return "<table:table-cell/>";
  const style = cell.s === 2 ? ' table:style-name="m"' : (cell.s === 3 ? ' table:style-name="mb"' : (cell.s === 1 || cell.s === 4 ? ' table:style-name="b"' : ""));
  if (cell.n != null) {
    return '<table:table-cell' + style + ' office:value-type="float" office:value="' + xmlEscape(cell.n) + '"><text:p>' + xmlEscape(cell.n) + "</text:p></table:table-cell>";
  }
  return '<table:table-cell' + style + ' office:value-type="string"><text:p>' + xmlEscape(cell.t != null ? cell.t : cell) + "</text:p></table:table-cell>";
}

function buildOds(sheets) {
  const tables = sheets.map((sheet, i) => {
    const rows = (sheet.rows || []).map((row) => "<table:table-row>" + ((row && row.length) ? row.map(odsCell).join("") : "<table:table-cell/>") + "</table:table-row>").join("");
    return '<table:table table:name="' + xmlEscape(safeSheetName(sheet.name, "Sheet" + (i + 1))) + '">' + rows + "</table:table>";
  }).join("");
  const content = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
    + ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
    + ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" office:version="1.2">'
    + '<office:automatic-styles>'
    + '<number:number-style style:name="N2"><number:number number:decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:number-style>'
    + '<style:style style:name="b" style:family="table-cell"><style:text-properties fo:font-weight="bold"/></style:style>'
    + '<style:style style:name="m" style:family="table-cell" style:data-style-name="N2"/>'
    + '<style:style style:name="mb" style:family="table-cell" style:data-style-name="N2"><style:text-properties fo:font-weight="bold"/></style:style>'
    + '</office:automatic-styles><office:body><office:spreadsheet>' + tables + "</office:spreadsheet></office:body></office:document-content>";
  const manifest = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
    + '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>'
    + '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
    + "</manifest:manifest>";
  // The mimetype entry must come first and be stored uncompressed; zipArchive stores everything.
  return zipArchive([
    { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet" },
    { name: "META-INF/manifest.xml", data: manifest },
    { name: "content.xml", data: content }
  ]);
}

function exportWorkbook(docs, transactions, period, today, currency, country, businessName, format) {
  const packet = taxPacket(transactions, period, today, currency, country);
  if (!packet) return { ok: false, error: "bad_period" };
  const money = (minor) => ({ n: decimalAmount(minor, currency), s: 2 });
  const head = (labels) => labels.map((label) => ({ t: label, s: 1 }));
  const inPeriod = (tx) => tx.currency === currency && tx.date >= packet.start && tx.date <= packet.end;
  const byDate = (a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : (a.date < b.date ? -1 : 1));

  const summary = [
    [{ t: (businessName || "Simple Accountz") + " · books", s: 4 }],
    ["Period", packet.start + " to " + packet.end],
    ["Currency", currency],
    [],
    head(["", "Amount"]),
    [{ t: "Money in", s: 1 }, money(packet.incomeMinor)],
    [{ t: "Money out", s: 1 }, money(packet.expenseMinor)],
    [{ t: "Profit", s: 1 }, Object.assign(money(packet.incomeMinor - packet.expenseMinor), { s: 3 })],
    [{ t: packet.taxName + " collected", s: 1 }, money(packet.taxCollectedMinor)],
    [],
    [{ t: "Expenses by category", s: 1 }]
  ];
  packet.categories.forEach((row) => summary.push([row.category, money(row.amountMinor)]));
  summary.push([], ["Simple Accountz keeps records. It does not file tax returns."]);

  const paymentsIn = transactions.filter((tx) => inPeriod(tx) && (tx.kind === "in" || tx.kind === "refund")).sort(byDate);
  const payments = [head(["Date", "Name", "Kind", "Currency", "Amount", packet.taxName + " in it"])];
  paymentsIn.forEach((tx) => payments.push([
    tx.date, tx.name || "", tx.kind === "refund" ? "Refund" : "Payment", currency,
    money(tx.kind === "refund" ? -tx.amountMinor : tx.amountMinor), money(allocatedTax(tx))
  ]));
  payments.push([{ t: "Total", s: 1 }, "", "", "", Object.assign(money(packet.incomeMinor), { s: 3 }), Object.assign(money(packet.taxCollectedMinor), { s: 3 })]);

  const spent = transactions.filter((tx) => inPeriod(tx) && tx.kind === "out").sort(byDate);
  const expenses = [head(["Date", "Merchant", "Category", "Currency", "Amount", "Paid with", "Items", "Note"])];
  spent.forEach((tx) => expenses.push([tx.date, tx.name || "", tx.category || "Uncategorized", currency, money(tx.amountMinor),
    paymentLabel(tx.payment), cleanItems(tx.items).map((it) => (it.qty > 1 ? it.qty + " x " : "") + it.name).join("; "), String(tx.memo || "")]));
  expenses.push([{ t: "Total", s: 1 }, "", "", "", Object.assign(money(packet.expenseMinor), { s: 3 })]);

  const sent = (docs || []).filter((doc) => doc && doc.type === "invoice" && doc.currency === currency
    && doc.sentOn && doc.sentOn >= packet.start && doc.sentOn <= packet.end)
    .sort((a, b) => (a.sentOn < b.sentOn ? -1 : 1));
  const invoices = [head(["Number", "Client", "Sent", "Due", "Status", "Currency", "Total", packet.taxName, "Paid", "Balance"])];
  sent.forEach((doc) => {
    const calc = calculateDocument(doc);
    const total = issuedTotal(doc);
    const balance = balanceOf(doc);
    invoices.push([
      doc.number || "", doc.name || "", doc.sentOn, doc.due || "", doc.display || "", currency,
      money(total), money(calc.ok ? calc.taxMinor : 0), money(calc.ok ? Math.max(0, calc.paidMinor - (calc.refundedMinor || 0)) : total - balance), money(balance)
    ]);
  });

  const drives = spent.filter((tx) => tx.mileage && tx.mileage.milesHundredths > 0);
  const mileage = [head(["Date", "Trip", "Distance", "Unit", "Rate", "Amount", "From", "To", "Map"])];
  let mileageMinor = 0;
  drives.forEach((tx) => {
    mileageMinor += tx.amountMinor;
    mileage.push([tx.date, tx.name || "", { n: String(tx.mileage.milesHundredths / 100) }, tx.mileage.unit === "km" ? "km" : "mi",
      tx.mileage.rateTenths ? { n: boxScaled(tx.mileage.rateTenths, (CURRENCIES[tx.currency] ? CURRENCIES[tx.currency].exponent : 2) + 1, ".") } : money(tx.mileage.rateMinor), money(tx.amountMinor),
      placeText(tx.mileage.start), placeText(tx.mileage.end), mapLink(tx.mileage.start, tx.mileage.end, false)]);
  });
  mileage.push([{ t: "Total", s: 1 }, "", "", "", "", Object.assign(money(mileageMinor), { s: 3 })]);

  const clients = [head(["Client", "Email", "Phone", "Open invoices", "Overdue", "Owed"])];
  clientSummaries(docs, today).forEach((row) => clients.push([
    row.name, row.email || "", row.phone || "", { n: String(row.openCount) }, { n: String(row.overdueCount) }, money(row.owed[currency] || 0)
  ]));

  const sheets = [
    { name: "Summary", rows: summary },
    { name: "Payments in", rows: payments },
    { name: "Expenses", rows: expenses },
    { name: "Invoices", rows: invoices },
    { name: "Mileage", rows: mileage },
    { name: "Clients", rows: clients }
  ];
  const ods = format === "ods";
  return {
    ok: true,
    filename: "simple-accountz-books-" + packet.start + "-to-" + packet.end + (ods ? ".ods" : ".xlsx"),
    mime: ods ? "application/vnd.oasis.opendocument.spreadsheet" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    data: ods ? buildOds(sheets) : buildWorkbook(sheets),
    sheets,
    start: packet.start,
    end: packet.end,
    packet
  };
}

function subscriptionCharges(subscriptions, today) {
  const end = today || LEDGER_TODAY;
  const charges = [];
  (subscriptions || []).forEach((sub) => {
    const amountMinor = planAmount(sub.plan, sub.cadence);
    if (amountMinor == null || !sub.started || sub.started > end) return;
    const step = sub.cadence === "annual" ? 12 : 1;
    let date = sub.started;
    let guard = 0;
    while (date <= end && guard < 240) {
      charges.push({
        businessId: sub.businessId,
        plan: sub.plan,
        cadence: sub.cadence,
        currency: sub.currency || "USD",
        date,
        amountMinor
      });
      date = addMonths(date, step);
      guard += 1;
    }
  });
  return charges;
}

function platformRevenue(subscriptions, period, today) {
  const bounds = periodBounds(period, today);
  if (!bounds) return null;
  const charges = subscriptionCharges(subscriptions, bounds.end).filter((charge) =>
    charge.date >= bounds.start && charge.date <= bounds.end
  );
  const currencies = {};
  charges.forEach((charge) => {
    if (!currencies[charge.currency]) currencies[charge.currency] = { totalMinor: 0, byPlan: {}, businessIds: {} };
    const bucket = currencies[charge.currency];
    bucket.totalMinor += charge.amountMinor;
    bucket.byPlan[charge.plan] = (bucket.byPlan[charge.plan] || 0) + charge.amountMinor;
    bucket.businessIds[charge.businessId] = (bucket.businessIds[charge.businessId] || 0) + charge.amountMinor;
  });
  return { start: bounds.start, end: bounds.end, charges, currencies };
}

function periodTotals(transactions, period, today, currency) {
  const bounds = periodBounds(period, today);
  if (!bounds) return null;
  let inMinor = 0;
  let outMinor = 0;
  let taxMinor = 0;
  transactions.forEach((tx) => {
    if (tx.currency !== currency) return;
    if (tx.date < bounds.start || tx.date > bounds.end) return;
    if (tx.kind === "in") inMinor += tx.amountMinor;
    if (tx.kind === "out") outMinor += tx.amountMinor;
    if (tx.kind === "refund") inMinor -= tx.amountMinor;
    if ((tx.kind === "in" || tx.kind === "refund") && tx.totalMinor > 0 && tx.taxMinor) {
      const portion = divRoundHalfUp(BigInt(tx.amountMinor) * BigInt(tx.taxMinor), BigInt(tx.totalMinor));
      taxMinor += tx.kind === "refund" ? -portion : portion;
    }
  });
  return {
    inMinor,
    outMinor,
    profitMinor: inMinor - outMinor,
    taxMinor,
    start: bounds.start,
    end: bounds.end
  };
}

const RECEIPT_PHOTO_MAX = 1500000;

function stageReceiptPhoto(photo) {
  if (photo === "sample") return { ok: true, source: "sample", photo: "sample", files: false };
  const text = String(photo || "");
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,[a-z0-9+/=\s]+$/i.test(text)) {
    return { ok: false, error: "not_image", files: false };
  }
  if (text.length > RECEIPT_PHOTO_MAX) return { ok: false, error: "too_large", files: false };
  return { ok: true, source: "photo", photo: text, files: false };
}

function stageInvoiceScan(photo) {
  const staged = stageReceiptPhoto(photo);
  if (!staged.ok) return staged;
  return Object.assign({}, staged, { kind: "invoice", files: false });
}

function invoiceFromScan(scan, fields) {
  if (!scan || !scan.ok) return { ok: false, error: "no_scan", sent: false };
  const name = String(fields && fields.name || "").trim();
  const amountMinor = fields && fields.amountMinor;
  if (!name) return { ok: false, error: "client", sent: false };
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return { ok: false, error: "bad_amount", sent: false };
  const date = fields.date || LEDGER_TODAY;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return {
    ok: true,
    sent: false,
    doc: {
      id: "scan-" + date + "-" + slug + "-" + amountMinor,
      type: "invoice",
      name: name,
      number: "",
      subtitle: scan.photo ? "Scanned" : "Typed in",
      stored: "draft",
      display: "Draft",
      chip: "draft",
      currency: fields.currency || "USD",
      balanceMinor: amountMinor,
      totalMinor: amountMinor,
      paidMinor: 0,
      due: date,
      closed: false,
      scan: scan.photo,
      go: "invoice-review"
    }
  };
}

function cleanFileName(name) {
  const raw = String(name || "").trim();
  if (!raw || raw.length > 120 || /[\\/]/.test(raw) || raw.charAt(0) === ".") return "";
  if (!/^[\w .\-()]+$/.test(raw)) return "";
  return raw;
}

function stageUpload(file) {
  const types = {
    pdf: "application/pdf",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    csv: "text/csv",
    txt: "text/plain"
  };
  if (!file) return { ok: false, error: "empty", files: false };
  const name = cleanFileName(file.name);
  if (!name) return { ok: false, error: "bad_name", files: false };
  const ext = name.split(".").pop().toLowerCase();
  const expected = types[ext];
  if (!expected) return { ok: false, error: "bad_type", files: false };
  const data = String(file.data || "");
  const jpegOk = expected === "image/jpeg" && data.indexOf("data:image/jpg;base64,") === 0;
  if (data.indexOf("data:" + expected + ";base64,") !== 0 && !jpegOk) {
    return { ok: false, error: "bad_type", files: false };
  }
  if (data.length > RECEIPT_PHOTO_MAX) return { ok: false, error: "too_large", files: false };
  return { ok: true, name: name, type: expected, data: data, size: data.length, files: false };
}

// Ids must not collide when two devices add records offline and later merge.
function uniqueId(prefix) {
  let rand = "";
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    rand = Array.from(bytes).map((b) => b.toString(36)).join("");
  } else {
    rand = Math.random().toString(36).slice(2, 10);
  }
  return prefix + "-" + Date.now().toString(36) + rand;
}

function addUpload(files, staged) {
  const current = Array.isArray(files) ? files : [];
  if (!staged || !staged.ok) return { files: current.slice(), added: false, reason: "not_ready" };
  if (current.some((item) => item.name === staged.name && item.type === staged.type)) {
    return { files: current.slice(), added: false, reason: "duplicate" };
  }
  return {
    files: current.concat([{
      id: uniqueId("file"),
      name: staged.name,
      type: staged.type,
      size: staged.size,
      data: staged.data,
      addedOn: staged.addedOn || todayIso()
    }]),
    added: true
  };
}

function expensesFromLedger(transactions, currency) {
  return transactions.filter((tx) => tx.kind === "out" && (!currency || tx.currency === currency));
}

function addExpense(transactions, expense, businessCurrency) {
  if (!expense || !(expense.amountMinor > 0)) return { transactions, added: false, reason: "bad_amount" };
  if (businessCurrency && expense.currency !== businessCurrency) {
    return { transactions, added: false, reason: "currency_mismatch" };
  }
  const duplicate = transactions.some((tx) =>
    tx.kind === "out"
    && tx.date === expense.date
    && tx.name === expense.name
    && tx.amountMinor === expense.amountMinor
    && tx.currency === expense.currency
  );
  if (duplicate) return { transactions, added: false, reason: "duplicate" };
  const next = transactions.concat([Object.assign({
    id: uniqueId("out"),
    kind: "out"
  }, expense)]);
  return { transactions: next, added: true };
}

function linkDeposit(transactions, txnId, invoiceId, tax) {
  return transactions.map((tx) => {
    const copy = Object.assign({}, tx);
    if (tx.id !== txnId) return copy;
    copy.invoiceId = invoiceId;
    if (tax) {
      copy.taxMinor = tax.taxMinor || 0;
      copy.totalMinor = tax.totalMinor || 0;
    }
    return copy;
  });
}

function suggestDepositMatch(docs, transactions, deposit) {
  if (!deposit || deposit.invoiceId || deposit.kind !== "in") return null;
  const candidates = docs.filter((doc) =>
    isOpenInvoice(doc)
    && doc.currency === deposit.currency
    && doc.name === deposit.name
    && balanceOf(doc) >= deposit.amountMinor
  );
  if (candidates.length !== 1) return null;
  const doc = candidates[0];
  return {
    invoiceId: doc.id,
    amountMinor: deposit.amountMinor,
    balanceAfterMinor: balanceOf(doc) - deposit.amountMinor
  };
}

function recordCustomerPayment(docs, transactions, invoiceId, today) {
  const invoice = docs.find((doc) => doc.id === invoiceId);
  if (!invoice) return { docs, transactions, recordedMinor: 0 };
  const due = balanceOf(invoice);
  if (!(due > 0)) return { docs, transactions, recordedMinor: 0 };
  let cover = 0;
  const linked = transactions.map((tx) => {
    const copy = Object.assign({}, tx);
    if (copy.kind !== "in" || copy.invoiceId || copy.name !== invoice.name || copy.currency !== invoice.currency) return copy;
    if (cover + copy.amountMinor > due) return copy;
    cover += copy.amountMinor;
    copy.invoiceId = invoice.id;
    return copy;
  });
  const recordedMinor = due - cover;
  let next = linked;
  if (recordedMinor > 0) {
    const calc = calculateDocument(invoice);
    next = linked.concat([{
      // Paid, refunded, and paid again on one day still gives each payment its own id.
      id: freshTxId(linked, "pay-" + invoiceId + "-" + (today || LEDGER_TODAY)),
      date: today || LEDGER_TODAY,
      amountMinor: recordedMinor,
      currency: invoice.currency,
      kind: "in",
      name: invoice.name,
      accountId: "chk",
      invoiceId: invoice.id,
      taxMinor: calc.ok ? calc.taxMinor : 0,
      totalMinor: calc.ok ? calc.totalMinor : due
    }]);
  }
  return { docs: payInvoice(docs, invoiceId), transactions: next, recordedMinor };
}

function parseDecimalToScale(text, scale) {
  const cleaned = String(text == null ? "" : text).trim();
  if (cleaned === "") return { ok: true, value: 0 };
  if (cleaned.charAt(0) === "-") return { ok: false, error: "bad_amount" };
  // Drop a currency sign or a three-letter code ("$", "£", "USD") and thousands
  // separators. Nothing else is stripped: a typo like "15o" or "1O" is refused,
  // never quietly read as $15 or $1.
  const raw = cleaned.replace(/[\s,]/g, "")
    .replace(/^(?:[A-Za-z]{3})?[$£€¥₹₦₱₩₫₺₴₸₽₪₵₲₡₭₮₼₾৳฿៛]?/, "")
    .replace(/(?:[A-Za-z]{3})$/, "");
  if (raw === "") return { ok: false, error: "bad_amount" };
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(raw)) return { ok: false, error: "bad_amount" };
  const bits = raw.split(".");
  if (bits[0] === "") bits[0] = "0";
  const frac = bits[1] || "";
  const keep = frac.slice(0, scale);
  const extra = frac.slice(scale);
  const padded = keep.padEnd(scale, "0");
  let value = Number(bits[0]) * (10 ** scale) + (padded ? Number(padded) : 0);
  if (extra.length && extra[0] >= "5") value += 1;
  if (!Number.isSafeInteger(value)) return { ok: false, error: "amount_out_of_range" };
  return { ok: true, value };
}

// ---- Numbers people type ----
// How a decimal is written depends on where a person lives: 12.50 in the US, UK, India, China, and
// Japan; 12,50 across most of Europe, Latin America, and Africa. Phone number pads show the device's
// own mark, so that is what people type. A typed number is read with the device's decimal mark, and
// shapes that can only mean one thing decide on their own: "1.234,56" and "1,234.56" are both one
// thousand two hundred thirty-four and 56 hundredths, "1,23,456" is Indian grouping, and a mark that
// is not the device's own followed by exactly three digits ("1.500" on a US phone is still 1.5, but
// on a German phone it is 1500) is a thousands separator.
function decimalMarkFor(locale) {
  try {
    const part = new Intl.NumberFormat(locale || undefined).formatToParts(1.5).find((p) => p.type === "decimal");
    return part && part.value === "," ? "," : ".";
  } catch (error) {
    return ".";
  }
}

// "1.234,56" -> "1234.56"; null when it is not a number at all.
function plainTypedNumber(text, mark) {
  const own = mark === "," ? "," : ".";
  // A currency code or sign may lead or trail ("USD 12", "$12", "12,50 €", "1234 kr"), but letters stuck to
  // the digits are a typo ("15o"), refused, never read as 15.
  const raw = String(text == null ? "" : text).trim()
    .replace(/^(?:[A-Z]{3}|\p{L}{1,3}\.?(?=\s)|\p{L}{1,2}(?=\p{Sc}))?\s*\p{Sc}?\s*/u, "")
    .replace(/\s*\p{Sc}?\s*(?:[A-Z]{3}|(?<=\s)\p{L}{1,3}\.?)?$/u, "")
    .replace(/[\s\u00a0\u202f'\u2019]/g, "");
  if (!/^[\d.,]+$/.test(raw) || !/\d/.test(raw)) return null;
  const dots = (raw.match(/\./g) || []).length;
  const commas = (raw.match(/,/g) || []).length;
  let dec = "";
  if (dots && commas) dec = raw.lastIndexOf(".") > raw.lastIndexOf(",") ? "." : ",";
  else if (dots + commas === 1) {
    const m = dots ? "." : ",";
    const after = raw.length - raw.indexOf(m) - 1;
    dec = m === own || after !== 3 ? m : "";
  }
  if (dec && raw.split(dec).length !== 2) return null;
  const at = dec ? raw.lastIndexOf(dec) : raw.length;
  let whole = raw.slice(0, at);
  const frac = dec ? raw.slice(at + 1) : "";
  const group = dec === "." ? "," : (dec === "," ? "." : (dots ? "." : ","));
  if (whole.indexOf(group) !== -1) {
    const parts = whole.split(group);
    const rest = parts.slice(1);
    const western = /^\d{1,3}$/.test(parts[0]) && rest.every((g) => /^\d{3}$/.test(g));
    const indian = group === "," && /^\d{1,2}$/.test(parts[0]) && rest.length >= 2
      && rest.slice(0, -1).every((g) => /^\d{2}$/.test(g)) && /^\d{3}$/.test(rest[rest.length - 1]);
    if (!western && !indian) return null;
    whole = parts.join("");
  }
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac) || (whole === "" && frac === "")) return null;
  return (whole || "0") + (frac ? "." + frac : "");
}

// A typed number at a fixed scale, rounded half up past it: ("12,50", 2, ",") -> 1250.
function parseTypedNumber(text, scale, mark) {
  const raw = String(text == null ? "" : text).trim();
  if (raw === "") return { ok: true, value: 0 };
  const plain = plainTypedNumber(raw, mark);
  if (plain == null) return { ok: false, error: "bad_amount" };
  return parseDecimalToScale(plain, scale);
}

// A number written into a box the person can edit: plain digits with the device's decimal mark and
// no grouping, so reading it back with parseTypedNumber gives exactly the same amount.
function boxText(plain, mark) {
  const text = String(plain == null ? "" : plain);
  return mark === "," ? text.replace(".", ",") : text;
}

// A scaled whole number (1250 at scale 2) as box text ("12.5" or "12,5"); "" for zero when asked.
function boxScaled(value, scale, mark, blankZero) {
  if (!Number.isSafeInteger(value) || (blankZero && value === 0)) return "";
  const neg = value < 0;
  const digits = String(Math.abs(value)).padStart(scale + 1, "0");
  let text = scale ? digits.slice(0, -scale) + "." + digits.slice(-scale) : digits;
  if (scale) text = text.replace(/0+$/, "").replace(/\.$/, "");
  return boxText((neg ? "-" : "") + text, mark);
}

// An amount of money as box text, in the currency's own decimals ("1250.00" / "1250,00" / "1250" for yen).
function boxMoney(minor, currency, mark) {
  return boxText(minorText(minor, currency), mark);
}

function formatQty(qtyBps) {
  const qty = qtyBps > 0 ? Math.round(qtyBps) : 0;
  const whole = Math.floor(qty / 10000);
  const frac = String(qty % 10000).padStart(4, "0").replace(/0+$/, "");
  return frac ? whole + "." + frac : String(whole);
}

// ---- Live web app: real invoices, real dates, books saved on the device ----

const BOOKS_KEY = "simpleaccountz.books.v1";

function todayIso(date) {
  const d = date || new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// How this person numbers invoices: a prefix (INV-, 2026-, ACME-) and the number to start from.
let NUMBERING = { prefix: "INV-", start: 1001 };

// A prefix is up to 10 letters, digits, and dashes; the start is a whole number from 1 to 999,999,999.
// Anything else leaves the standard numbering (INV-1001, INV-1002, ...).
function cleanNumbering(value) {
  const v = value || {};
  const prefix = /^[A-Za-z0-9-]{1,10}$/.test(String(v.prefix == null ? "INV-" : v.prefix)) ? String(v.prefix == null ? "INV-" : v.prefix) : "INV-";
  const start = Number.isSafeInteger(v.start) && v.start >= 1 && v.start <= 999999999 ? v.start : 1001;
  return { prefix, start };
}

function setInvoiceNumbering(value) {
  NUMBERING = cleanNumbering(value);
  return NUMBERING;
}

function nextInvoiceNumber(docs) {
  let top = NUMBERING.start - 1;
  const head = NUMBERING.prefix;
  (docs || []).forEach((doc) => {
    const text = String(doc.number || "");
    if (text.slice(0, head.length) !== head) return;
    const rest = text.slice(head.length);
    if (/^\d+$/.test(rest) && Number(rest) <= 999999999) top = Math.max(top, Number(rest));
  });
  return head + (top + 1);
}

function nextEstimateNumber(docs) {
  let top = 1000;
  (docs || []).forEach((doc) => {
    const match = /^EST-(\d+)$/.exec(String(doc.number || ""));
    if (match) top = Math.max(top, Number(match[1]));
  });
  return "EST-" + (top + 1);
}

function statusFor(doc, today) {
  if (doc.type === "estimate") {
    if (doc.stored === "draft") return { display: "Draft", chip: "draft" };
    if (doc.stored === "accepted") return { display: "Accepted", chip: "signed" };
    if (doc.stored === "declined") return { display: "Declined", chip: "closed" };
    if (doc.stored === "converted") return { display: "Invoiced", chip: "paid" };
    if (doc.due && today && doc.due < today) return { display: "Expired", chip: "closed" };
    return { display: "Sent", chip: "sent" };
  }
  if (doc.type !== "invoice") return { display: doc.display, chip: doc.chip };
  if (doc.stored === "draft") return { display: "Draft", chip: "draft" };
  if (doc.stored === "void") return { display: "Void", chip: "void" };
  if (doc.stored === "written_off") return { display: "Written off", chip: "closed" };
  if (doc.stored === "paid" || balanceOf(doc) <= 0) return { display: "Paid", chip: "paid" };
  if (doc.due && today && doc.due < today) return { display: "Overdue", chip: "overdue" };
  if (doc.stored === "partially_paid") return { display: "Partial", chip: "partial" };
  return { display: "Sent", chip: "sent" };
}

function createInvoice(docs, fields, today) {
  const f = fields || {};
  const name = String(f.name || "").trim();
  if (!name) return { ok: false, error: "client" };
  const qtyBps = f.qtyBps;
  const rateMinor = f.rateMinor;
  const taxBps = Number.isSafeInteger(f.taxBps) && f.taxBps > 0 ? f.taxBps : 0;
  // Taxes worked out for the person (taxRateFor) win over a single typed rate.
  const lineTaxes = Array.isArray(f.taxes) && f.taxes.length <= 2 && f.taxes.every(taxRateValid)
    ? f.taxes.filter((t) => taxMilli(t) > 0).map((t) => Object.assign({ name: t.name || f.taxName || "Tax" }, t.milli != null ? { milli: t.milli } : { bps: t.bps }))
    : (taxBps ? [{ name: f.taxName || "Tax", bps: taxBps }] : []);
  // Up to 60 line items; the single-line form still works the same as before.
  const given = Array.isArray(f.lines) && f.lines.length ? f.lines.slice(0, 60) : [{ name: f.description, qtyBps, rateMinor }];
  const lines = given.slice(0, 200).map((l) => ({
    name: String((l && l.name) || f.description || "").trim().slice(0, 200) || "Services",
    qtyBps: l && l.qtyBps,
    rateMinor: l && l.rateMinor,
    taxes: lineTaxes.map((t) => Object.assign({}, t))
  }));
  if (lines.some((l) => !Number.isSafeInteger(l.qtyBps) || l.qtyBps <= 0 || !Number.isSafeInteger(l.rateMinor) || l.rateMinor <= 0)) {
    return { ok: false, error: "line" };
  }
  const day = today || todayIso();
  // An estimate is a quote: the same lines, taxes, and discount, numbered EST-, good for 30 days.
  const estimate = f.kind === "estimate";
  const number = estimate ? nextEstimateNumber(docs) : nextInvoiceNumber(docs);
  const doc = {
    id: uniqueId((estimate ? "est-" : "inv-") + String(number).replace(/^[^0-9]*/, "").replace(/[^A-Za-z0-9]/g, "")),
    type: estimate ? "estimate" : "invoice",
    name,
    email: String(f.email || "").trim(),
    phone: cleanPhone(f.phone),
    address: cleanAddress(f.address).slice(0, 200),
    poNumber: String(f.poNumber || "").trim().slice(0, 40),
    notes: String(f.notes || "").trim().slice(0, 500),
    number,
    subtitle: String(f.description || "").trim() || "Services",
    stored: "draft",
    currency: f.currency || "USD",
    closed: false,
    created: day,
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(f.due || "")) ? f.due : shiftDate(day, estimate ? 30 : 14),
    paidMinor: 0,
    lines,
    go: "doc-view"
  };
  if (typeof f.jobId === "string" && f.jobId) doc.jobId = f.jobId.slice(0, 120);
  // A discount is a percent (in basis points) or a fixed amount, never both, and never more than the subtotal.
  if (Number.isSafeInteger(f.discountBps) && f.discountBps > 0) doc.discountBps = Math.min(f.discountBps, 10000);
  else if (Number.isSafeInteger(f.discountMinor) && f.discountMinor > 0) doc.discountMinor = f.discountMinor;
  const calc = calculateDocument(doc);
  if (!calc.ok) return { ok: false, error: calc.error };
  if (calc.totalMinor <= 0) return { ok: false, error: "discount_all" };
  Object.assign(doc, { totalMinor: calc.totalMinor, balanceMinor: calc.balanceMinor, taxMinor: calc.taxMinor }, statusFor(doc, day));
  return { ok: true, doc, docs: (docs || []).concat([doc]) };
}

// An invoice can be changed until it is sent. Once it is sent (or has money on it) it is final.
function canEditInvoice(doc) {
  return !!(doc && (doc.type === "invoice" || doc.type === "estimate") && doc.stored === "draft" && !doc.closed && !(doc.paidMinor > 0) && Array.isArray(doc.lines) && doc.lines.length);
}

// Saves changes to a draft invoice. It keeps its id, number, and issue date; everything else is rebuilt
// from the fields the same way a new invoice is, so the same checks apply.
function updateInvoice(docs, invoiceId, fields, today) {
  const old = (docs || []).find((doc) => doc.id === invoiceId);
  if (!canEditInvoice(old)) return { ok: false, error: "locked" };
  const made = createInvoice((docs || []).filter((doc) => doc.id !== invoiceId), Object.assign({}, fields, old.type === "estimate" ? { kind: "estimate" } : {}), today);
  if (!made.ok) return made;
  const next = Object.assign({}, old, made.doc, {
    id: old.id,
    // A monthly draft made for the person has no number until it is first saved or opened.
    number: old.number || made.doc.number,
    created: old.created || made.doc.created,
    // The editor has no subtitle field, so the one the invoice already had is kept.
    subtitle: String(fields && fields.description || "").trim() ? made.doc.subtitle : (old.subtitle || made.doc.subtitle)
  });
  ["discountBps", "discountMinor", "jobId"].forEach((key) => { if (!(key in made.doc)) delete next[key]; });
  Object.assign(next, statusFor(next, today));
  return { ok: true, doc: next, docs: docs.map((doc) => (doc.id === invoiceId ? next : doc)) };
}

// The client's answer to an estimate, as the person records it.
function respondEstimate(docs, estimateId, answer, today) {
  const doc = (docs || []).find((item) => item.id === estimateId);
  if (!doc || doc.type !== "estimate") return { ok: false, error: "estimate" };
  if (["sent", "accepted", "declined"].indexOf(doc.stored) === -1) return { ok: false, error: "not_sent" };
  if (answer !== "accepted" && answer !== "declined") return { ok: false, error: "answer" };
  const next = Object.assign({}, doc, { stored: answer, respondedOn: isIso(today) ? today : todayIso() });
  Object.assign(next, statusFor(next, today));
  return { ok: true, doc: next, docs: docs.map((item) => (item.id === estimateId ? next : item)) };
}

// Turns an estimate the client agreed to into a draft invoice with the same client, lines, taxes, and discount.
// The estimate stays on file marked Invoiced and points at the invoice; it can only be turned into one invoice.
function convertEstimate(docs, estimateId, today) {
  const est = (docs || []).find((item) => item.id === estimateId);
  if (!est || est.type !== "estimate" || !Array.isArray(est.lines) || !est.lines.length) return { ok: false, error: "estimate" };
  if (est.stored === "converted") return { ok: false, error: "already" };
  if (est.stored === "draft") return { ok: false, error: "not_sent" };
  if (est.stored === "declined") return { ok: false, error: "declined" };
  const lines = est.lines.filter((l) => !l.header && l.rateMinor != null);
  const made = createInvoice(docs, {
    name: est.name, email: est.email, phone: est.phone, address: est.address, poNumber: est.poNumber, notes: est.notes,
    description: est.subtitle, currency: est.currency, jobId: est.jobId,
    lines: lines.map((l) => ({ name: l.name, qtyBps: l.qtyBps, rateMinor: l.rateMinor })),
    taxes: ((lines[0] && lines[0].taxes) || []).map((t) => Object.assign({}, t)),
    discountBps: est.discountBps, discountMinor: est.discountMinor
  }, today);
  if (!made.ok) return made;
  const invoice = Object.assign({}, made.doc, { fromEstimate: est.number });
  const nextEst = Object.assign({}, est, { stored: "converted", invoiceId: invoice.id, convertedOn: isIso(today) ? today : todayIso() });
  Object.assign(nextEst, statusFor(nextEst, today));
  const nextDocs = (docs || []).map((item) => (item.id === estimateId ? nextEst : item)).concat([invoice]);
  return { ok: true, invoice, estimate: nextEst, docs: nextDocs };
}

// Cancels a sent invoice nobody paid. The record stays (its number is never reused) but it is no longer owed.
// An invoice with money on it is refunded first, so the books never show a cancelled invoice that was paid.
function voidInvoice(docs, invoiceId, today) {
  const doc = (docs || []).find((item) => item.id === invoiceId);
  if (!doc || doc.type !== "invoice" || !Array.isArray(doc.lines) || !doc.lines.length) return { ok: false, error: "invoice" };
  if (doc.stored === "draft") return { ok: false, error: "draft" };
  if (doc.stored === "void" || doc.stored === "written_off") return { ok: false, error: "already" };
  const calc = calculateDocument(doc);
  if (!calc.ok) return { ok: false, error: "invoice" };
  if (calc.paidMinor - calc.refundedMinor > 0) return { ok: false, error: "has_payments" };
  const next = Object.assign({}, doc, { stored: "void", closed: true, voidedOn: isIso(today) ? today : todayIso(), display: "Void", chip: "void" });
  return { ok: true, doc: next, docs: docs.map((item) => (item.id === invoiceId ? next : item)) };
}

// Gives up on what a client still owes (bad debt). What was paid stays as income; the rest is simply not collected.
function writeOffInvoice(docs, invoiceId, today) {
  const doc = (docs || []).find((item) => item.id === invoiceId);
  if (!doc || doc.type !== "invoice" || !Array.isArray(doc.lines) || !doc.lines.length) return { ok: false, error: "invoice" };
  if (!isOpenInvoice(doc)) return { ok: false, error: "not_open" };
  const owed = balanceOf(doc);
  const next = Object.assign({}, doc, { stored: "written_off", closed: true, writtenOffMinor: owed, writtenOffOn: isIso(today) ? today : todayIso(), display: "Written off", chip: "closed" });
  return { ok: true, doc: next, docs: docs.map((item) => (item.id === invoiceId ? next : item)), writtenOffMinor: owed };
}

// A new draft with the same client, lines, taxes, discount, and notes: for work that repeats. It gets its own
// number and a fresh due date, and carries no payments.
function duplicateInvoice(docs, invoiceId, today) {
  const src = (docs || []).find((doc) => doc.id === invoiceId && doc.type === "invoice" && Array.isArray(doc.lines) && doc.lines.length);
  if (!src) return { ok: false, error: "invoice" };
  const lines = src.lines.filter((l) => !l.header && l.kind !== "late_fee" && l.rateMinor != null);
  if (!lines.length) return { ok: false, error: "no_lines" };
  return createInvoice(docs, {
    name: src.name, email: src.email, phone: src.phone, address: src.address, poNumber: src.poNumber, notes: src.notes,
    description: src.subtitle, currency: src.currency, jobId: src.jobId,
    lines: lines.map((l) => ({ name: l.name, qtyBps: l.qtyBps, rateMinor: l.rateMinor })),
    taxes: (lines[0].taxes || []).map((t) => Object.assign({}, t)),
    discountBps: src.discountBps, discountMinor: src.discountMinor
  }, today);
}

// A draft the app made for the person (next month's repeat) gets its invoice number when it is first opened,
// so it can be checked, edited, and sent like any other invoice.
function claimDraft(docs, invoiceId, today) {
  const doc = (docs || []).find((item) => item.id === invoiceId);
  if (!doc || doc.type !== "invoice" || doc.stored !== "draft" || doc.go === "doc-view") return { docs: docs || [], doc: doc || null };
  const day = isIso(today) ? today : todayIso();
  const next = Object.assign({}, doc, { number: doc.number || nextInvoiceNumber(docs.filter((item) => item.id !== invoiceId)), created: doc.created || day, go: "doc-view" });
  Object.assign(next, statusFor(next, day));
  return { docs: docs.map((item) => (item.id === invoiceId ? next : item)), doc: next };
}

function markSent(docs, invoiceId, today) {
  let sent = false;
  const next = (docs || []).map((doc) => {
    if (doc.id !== invoiceId || (doc.type !== "invoice" && doc.type !== "estimate")) return doc;
    if (!doc.name || !(balanceOf(doc) > 0) || doc.closed) return doc;
    if (doc.stored !== "draft") { sent = true; return doc; }
    sent = true;
    const updated = Object.assign({}, doc, { stored: "sent", sentOn: today || todayIso() });
    return Object.assign(updated, statusFor(updated, today));
  });
  return { docs: next, sent };
}

function refreshStatuses(docs, today) {
  return (docs || []).map((doc) => {
    if ((doc.type !== "invoice" && doc.type !== "estimate") || doc.go !== "doc-view") return doc;
    const status = statusFor(doc, today);
    return status.display === doc.display && status.chip === doc.chip ? doc : Object.assign({}, doc, status);
  });
}

function invoiceText(doc, businessName, payUrl) {
  if (!doc) return "";
  const calc = calculateDocument(doc);
  const total = calc.ok ? calc.totalMinor : (doc.totalMinor || 0);
  const est = doc.type === "estimate";
  const lines = [
    (businessName || "Simple Accountz") + " · " + (est ? "Estimate " : "Invoice ") + (doc.number || ""),
    "Bill to: " + (doc.name || "")
  ];
  // Lines saved by an older or damaged copy may lack a number; they count as zero instead of stopping the email.
  const whole = (value) => BigInt(Math.round(Number(value) || 0));
  (doc.lines || []).forEach((line) => {
    const amount = divRoundHalfUp(whole(line.qtyBps) * whole(line.rateMinor), QTY_SCALE);
    lines.push(line.name + " · " + formatQty(line.qtyBps) + " × " + formatMoney(line.rateMinor, doc.currency) + " = " + formatMoney(amount, doc.currency));
  });
  if (calc.ok && calc.discountMinor) lines.push("Discount: -" + formatMoney(calc.discountMinor, doc.currency));
  if (calc.ok && calc.taxMinor) lines.push("Tax: " + formatMoney(calc.taxMinor, doc.currency));
  lines.push("Total: " + formatMoney(total, doc.currency));
  lines.push(est ? "Estimate total: " + formatMoney(total, doc.currency) + (doc.due ? ", valid until " + prettyDate(doc.due) : "")
    : "Balance due: " + formatMoney(balanceOf(doc), doc.currency) + (doc.due ? " by " + prettyDate(doc.due) : ""));
  if (/^https:\/\/\S+$/.test(String(payUrl || ""))) lines.push("", "Pay by card: " + payUrl);
  return lines.join("\n");
}

function reminderText(doc, businessName, today) {
  if (!doc) return "";
  const day = today || todayIso();
  const when = doc.due ? (doc.due < day ? " was due " : " is due ") + prettyDate(doc.due) : " is open";
  return "Hello " + (doc.name || "there") + ",\n\nA friendly reminder that invoice " + (doc.number || "") + " for "
    + formatMoney(balanceOf(doc), doc.currency) + when
    + ".\n\nThank you,\n" + (businessName || "");
}

function mailtoLink(email, subject, body) {
  const to = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(String(email || "")) ? email : "";
  return "mailto:" + encodeURIComponent(to).replace(/%40/g, "@")
    + "?subject=" + encodeURIComponent(subject || "") + "&body=" + encodeURIComponent(body || "");
}

// ---- Text messages ----
// Keeps a leading + and the digits. 7 to 15 digits is a real phone number anywhere.
function cleanPhone(value) {
  const raw = String(value || "").trim();
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return "";
  return (raw.charAt(0) === "+" ? "+" : "") + digits;
}

// For display: (555) 010-2299 for US numbers, otherwise as stored.
function formatPhone(value) {
  const phone = cleanPhone(value);
  const us = /^(?:\+?1)?(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return us ? "(" + us[1] + ") " + us[2] + "-" + us[3] : phone;
}

// "sms:NUMBER?&body=" opens Messages with the text filled in on iPhone, Android, and Mac.
function smsLink(phone, body) {
  return "sms:" + cleanPhone(phone) + "?&body=" + encodeURIComponent(body || "");
}

function invoiceSms(doc, businessName, today, payUrl) {
  if (!doc) return "";
  const day = today || todayIso();
  const owed = formatMoney(balanceOf(doc), doc.currency);
  if (doc.type === "estimate") return (businessName || "Simple Accountz") + ": estimate " + (doc.number || "") + " for " + owed + (doc.due ? ", valid until " + prettyDate(doc.due) : "") + ". Thank you!";
  const when = doc.due ? (doc.due < day ? ", was due " : ", due ") + prettyDate(doc.due) : "";
  const pay = /^https:\/\/\S+$/.test(String(payUrl || "")) ? " Pay by card: " + payUrl : "";
  return (businessName || "Simple Accountz") + ": invoice " + (doc.number || "") + " for " + owed + when + "." + pay + " Thank you!";
}

// ---- Invoice layout shared by the PDF and the print page ----
// ---- Words on invoices and pay stubs, in the person's language ----
const DOC_WORDS = {
  en: { invoice: "INVOICE", po: "PO", balanceDue: "Balance due", billTo: "BILL TO", issued: "ISSUED", due: "DUE", description: "DESCRIPTION", qty: "QTY", rate: "RATE", amount: "AMOUNT", continued: "Continued on the next page", subtotal: "Subtotal", tax: "Tax", salesTax: "Sales tax", vat: "VAT", gst: "GST", total: "Total", paid: "Paid", thanks: "Thank you for your business.", made: "Made with Simple Accountz", printPreview: "Print preview", previewHint: "This is how it will look on paper. Tap Print, or choose “Save as PDF” in the print dialog.", print: "Print", close: "Close", paper: "Paper", letter: "Letter", a4: "A4", stub: "Pay stub", earningsStatement: "Earnings statement", paymentStatement: "Payment statement", paidOn: "Paid", period: "Period", to: "to", thisPeriod: "This period", ytd: "Year to date", earnings: "Earnings", payment: "Payment", salary: "Salary", regular: "Regular ({1} hours)", overtime: "Overtime ({1} hours at 1.5x)", pto: "Paid time off ({1} hours)", bonus: "Bonus", gross: "Gross pay", deductions: "Taxes and deductions", fit: "Federal income tax", ss: "Social Security", social: "Social contributions", medicare: "Medicare", stateTax: "State income tax", incomeTax: "Income tax", retirement: "Retirement (pre-tax)", health: "Health benefits (pre-tax)", reimb: "Reimbursements (not taxed)", net: "Net pay", ptoLeft: "Paid time off left: {1} hours", contractorNote: "No taxes were withheld. Contractors pay their own taxes.", estimateNote: "Tax amounts are estimates from the information on file. Check them with your payroll adviser.", dueOnReceipt: "Due on receipt", netDays: "Net {1}", discount: "Discount", shipping: "Shipping", payBy: "Pay by card", employerCost: "Employer cost (not taken from pay)", employerShare: "employer share", confidential: "Confidential. This pay record is not a tax form.", stubRate: "Rate", stubHours: "Hours", statutory: "Statutory deductions", otherDed: "Other deductions", filingStatus: "Filing status", benefitsInfo: "Other benefits and information", notes: "Important notes", advice: "Pay advice", adviceNo: "Advice number", nonNegotiable: "NON-NEGOTIABLE. THIS IS NOT A CHECK.", payDate: "Pay date", periodBegin: "Period beginning", periodEnd: "Period ending", filingsingle: "Single", filingmarried: "Married filing jointly", filinghead: "Head of household", regularPlain: "Regular", overtimePlain: "Overtime (1.5x)", ptoPlain: "Paid time off", payTo: "Paid to" },
  es: { invoice: "FACTURA", po: "OC", balanceDue: "Saldo pendiente", billTo: "FACTURAR A", issued: "EMITIDA", due: "VENCE", description: "DESCRIPCIÓN", qty: "CANT.", rate: "PRECIO", amount: "IMPORTE", continued: "Continúa en la página siguiente", subtotal: "Subtotal", tax: "Impuesto", salesTax: "Impuesto sobre las ventas", vat: "IVA", gst: "GST", total: "Total", paid: "Pagado", thanks: "Gracias por su preferencia.", made: "Hecho con Simple Accountz", printPreview: "Vista previa de impresión", previewHint: "Así se verá en papel. Toca Imprimir o elige “Guardar como PDF” en el cuadro de impresión.", print: "Imprimir", close: "Cerrar", paper: "Papel", letter: "Carta", a4: "A4", stub: "Recibo de nómina", earningsStatement: "Recibo de salario", paymentStatement: "Comprobante de pago", paidOn: "Pagado el", period: "Período", to: "a", thisPeriod: "Este período", ytd: "En el año", earnings: "Ingresos", payment: "Pago", salary: "Salario", regular: "Normal ({1} horas)", overtime: "Horas extra ({1} horas a 1,5x)", pto: "Tiempo libre pagado ({1} horas)", bonus: "Bono", gross: "Pago bruto", deductions: "Impuestos y deducciones", fit: "Impuesto federal sobre la renta", ss: "Seguro Social", social: "Cotizaciones sociales", medicare: "Medicare", stateTax: "Impuesto estatal sobre la renta", incomeTax: "Impuesto sobre la renta", retirement: "Jubilación (antes de impuestos)", health: "Beneficios de salud (antes de impuestos)", reimb: "Reembolsos (no gravados)", net: "Pago neto", ptoLeft: "Tiempo libre pagado restante: {1} horas", contractorNote: "No se retuvieron impuestos. Los contratistas pagan sus propios impuestos.", estimateNote: "Los importes de impuestos son estimaciones con la información registrada. Revísalos con tu asesor de nómina.", dueOnReceipt: "Vence al recibo", netDays: "Neto {1} días", discount: "Descuento", shipping: "Envío", payBy: "Pagar con tarjeta", employerCost: "Costo del empleador (no se descuenta del pago)", employerShare: "parte del empleador", confidential: "Confidencial. Este recibo no es un formulario de impuestos.", stubRate: "Tarifa", stubHours: "Horas", statutory: "Deducciones obligatorias", otherDed: "Otras deducciones", filingStatus: "Estado civil para impuestos", benefitsInfo: "Otros beneficios e información", notes: "Notas importantes", advice: "Aviso de pago", adviceNo: "Número de aviso", nonNegotiable: "NO NEGOCIABLE. ESTO NO ES UN CHEQUE.", payDate: "Fecha de pago", periodBegin: "Inicio del período", periodEnd: "Fin del período", filingsingle: "Soltero", filingmarried: "Casado, declaración conjunta", filinghead: "Cabeza de familia", regularPlain: "Normal", overtimePlain: "Horas extra (1,5x)", ptoPlain: "Tiempo libre pagado", payTo: "Pagado a" },
  fr: { invoice: "FACTURE", po: "BC", balanceDue: "Solde dû", billTo: "FACTURER À", issued: "ÉMISE", due: "ÉCHÉANCE", description: "DESCRIPTION", qty: "QTÉ", rate: "PRIX", amount: "MONTANT", continued: "Suite à la page suivante", subtotal: "Sous-total", tax: "Taxe", salesTax: "Taxe de vente", vat: "TVA", gst: "TPS", total: "Total", paid: "Payé", thanks: "Merci de votre confiance.", made: "Réalisé avec Simple Accountz", printPreview: "Aperçu avant impression", previewHint: "Voici le rendu sur papier. Touchez Imprimer, ou choisissez « Enregistrer au format PDF » dans la fenêtre d’impression.", print: "Imprimer", close: "Fermer", paper: "Papier", letter: "Lettre US", a4: "A4", stub: "Bulletin de paie", earningsStatement: "Bulletin de salaire", paymentStatement: "Relevé de paiement", paidOn: "Payé le", period: "Période", to: "au", thisPeriod: "Cette période", ytd: "Cumul annuel", earnings: "Gains", payment: "Paiement", salary: "Salaire", regular: "Heures normales ({1} heures)", overtime: "Heures supplémentaires ({1} heures à 1,5x)", pto: "Congés payés ({1} heures)", bonus: "Prime", gross: "Salaire brut", deductions: "Impôts et retenues", fit: "Impôt fédéral sur le revenu", ss: "Sécurité sociale (États-Unis)", social: "Cotisations sociales", medicare: "Medicare", stateTax: "Impôt sur le revenu de l’État", incomeTax: "Impôt sur le revenu", retirement: "Retraite (avant impôt)", health: "Avantages santé (avant impôt)", reimb: "Remboursements (non imposés)", net: "Salaire net", ptoLeft: "Congés payés restants : {1} heures", contractorNote: "Aucun impôt retenu. Les prestataires paient leurs propres impôts.", estimateNote: "Les montants d’impôt sont des estimations d’après les informations enregistrées. Vérifiez-les avec votre conseiller en paie.", dueOnReceipt: "Payable à réception", netDays: "Net {1} jours", discount: "Remise", shipping: "Livraison", payBy: "Payer par carte", employerCost: "Coût employeur (non déduit du salaire)", employerShare: "part employeur", confidential: "Confidentiel. Ce bulletin n’est pas un formulaire fiscal.", stubRate: "Taux", stubHours: "Heures", statutory: "Retenues obligatoires", otherDed: "Autres retenues", filingStatus: "Situation fiscale", benefitsInfo: "Autres avantages et informations", notes: "Remarques importantes", advice: "Avis de paie", adviceNo: "Numéro d’avis", nonNegotiable: "NON NÉGOCIABLE. CECI N’EST PAS UN CHÈQUE.", payDate: "Date de paie", periodBegin: "Début de période", periodEnd: "Fin de période", filingsingle: "Célibataire", filingmarried: "Marié, déclaration commune", filinghead: "Chef de famille", regularPlain: "Heures normales", overtimePlain: "Heures supplémentaires (1,5x)", ptoPlain: "Congés payés", payTo: "Payé à" },
  pt: { invoice: "FATURA", po: "PC", balanceDue: "Saldo devedor", billTo: "COBRAR DE", issued: "EMITIDA", due: "VENCIMENTO", description: "DESCRIÇÃO", qty: "QTD.", rate: "VALOR UNIT.", amount: "VALOR", continued: "Continua na próxima página", subtotal: "Subtotal", tax: "Imposto", salesTax: "Imposto sobre vendas", vat: "IVA", gst: "GST", total: "Total", paid: "Pago", thanks: "Obrigado pela preferência.", made: "Feito com Simple Accountz", printPreview: "Visualizar impressão", previewHint: "É assim que vai ficar no papel. Toque em Imprimir ou escolha “Salvar como PDF” na janela de impressão.", print: "Imprimir", close: "Fechar", paper: "Papel", letter: "Carta", a4: "A4", stub: "Holerite", earningsStatement: "Demonstrativo de pagamento", paymentStatement: "Comprovante de pagamento", paidOn: "Pago em", period: "Período", to: "a", thisPeriod: "Este período", ytd: "No ano", earnings: "Proventos", payment: "Pagamento", salary: "Salário", regular: "Normal ({1} horas)", overtime: "Horas extras ({1} horas a 1,5x)", pto: "Folga remunerada ({1} horas)", bonus: "Bônus", gross: "Salário bruto", deductions: "Impostos e descontos", fit: "Imposto de renda federal", ss: "Seguro Social", social: "Contribuições sociais", medicare: "Medicare", stateTax: "Imposto de renda estadual", incomeTax: "Imposto de renda", retirement: "Aposentadoria (antes dos impostos)", health: "Benefícios de saúde (antes dos impostos)", reimb: "Reembolsos (não tributados)", net: "Salário líquido", ptoLeft: "Folga remunerada restante: {1} horas", contractorNote: "Nenhum imposto foi retido. Prestadores pagam seus próprios impostos.", estimateNote: "Os valores de impostos são estimativas com base nas informações cadastradas. Confira com seu consultor de folha.", dueOnReceipt: "Vence no recebimento", netDays: "Líquido {1} dias", discount: "Desconto", shipping: "Frete", payBy: "Pagar com cartão", employerCost: "Custo do empregador (não sai do pagamento)", employerShare: "parte do empregador", confidential: "Confidencial. Este holerite não é um formulário fiscal.", stubRate: "Taxa", stubHours: "Horas", statutory: "Descontos obrigatórios", otherDed: "Outros descontos", filingStatus: "Situação fiscal", benefitsInfo: "Outros benefícios e informações", notes: "Observações importantes", advice: "Aviso de pagamento", adviceNo: "Número do aviso", nonNegotiable: "NÃO NEGOCIÁVEL. ISTO NÃO É UM CHEQUE.", payDate: "Data de pagamento", periodBegin: "Início do período", periodEnd: "Fim do período", filingsingle: "Solteiro", filingmarried: "Casado, declaração conjunta", filinghead: "Chefe de família", regularPlain: "Normal", overtimePlain: "Horas extras (1,5x)", ptoPlain: "Folga remunerada", payTo: "Pago a" },
  de: { invoice: "RECHNUNG", po: "Bestellnr.", balanceDue: "Offener Betrag", billTo: "RECHNUNG AN", issued: "AUSGESTELLT", due: "FÄLLIG", description: "BESCHREIBUNG", qty: "MENGE", rate: "PREIS", amount: "BETRAG", continued: "Fortsetzung auf der nächsten Seite", subtotal: "Zwischensumme", tax: "Steuer", salesTax: "Umsatzsteuer", vat: "MwSt.", gst: "GST", total: "Summe", paid: "Bezahlt", thanks: "Vielen Dank für Ihren Auftrag.", made: "Erstellt mit Simple Accountz", printPreview: "Druckvorschau", previewHint: "So sieht es auf Papier aus. Tippe auf Drucken oder wähle im Druckdialog „Als PDF speichern“.", print: "Drucken", close: "Schließen", paper: "Papier", letter: "US Letter", a4: "A4", stub: "Gehaltsabrechnung", earningsStatement: "Verdienstabrechnung", paymentStatement: "Zahlungsnachweis", paidOn: "Bezahlt am", period: "Zeitraum", to: "bis", thisPeriod: "Dieser Zeitraum", ytd: "Seit Jahresbeginn", earnings: "Bezüge", payment: "Zahlung", salary: "Gehalt", regular: "Regulär ({1} Stunden)", overtime: "Überstunden ({1} Stunden zu 1,5x)", pto: "Bezahlter Urlaub ({1} Stunden)", bonus: "Bonus", gross: "Bruttolohn", deductions: "Steuern und Abzüge", fit: "Bundeseinkommensteuer", ss: "Sozialversicherung (USA)", social: "Sozialabgaben", medicare: "Medicare", stateTax: "Einkommensteuer des Bundesstaats", incomeTax: "Einkommensteuer", retirement: "Altersvorsorge (vor Steuern)", health: "Gesundheitsleistungen (vor Steuern)", reimb: "Erstattungen (steuerfrei)", net: "Nettolohn", ptoLeft: "Verbleibender bezahlter Urlaub: {1} Stunden", contractorNote: "Es wurden keine Steuern einbehalten. Auftragnehmer zahlen ihre Steuern selbst.", estimateNote: "Steuerbeträge sind Schätzungen anhand der hinterlegten Angaben. Prüfe sie mit deinem Lohnberater.", dueOnReceipt: "Zahlbar bei Erhalt", netDays: "Netto {1} Tage", discount: "Rabatt", shipping: "Versand", payBy: "Mit Karte zahlen", employerCost: "Arbeitgeberkosten (nicht vom Lohn abgezogen)", employerShare: "Arbeitgeberanteil", confidential: "Vertraulich. Diese Abrechnung ist kein Steuerformular.", stubRate: "Satz", stubHours: "Stunden", statutory: "Gesetzliche Abzüge", otherDed: "Sonstige Abzüge", filingStatus: "Steuerstatus", benefitsInfo: "Weitere Leistungen und Informationen", notes: "Wichtige Hinweise", advice: "Zahlungsavis", adviceNo: "Avis-Nummer", nonNegotiable: "NICHT ÜBERTRAGBAR. DIES IST KEIN SCHECK.", payDate: "Zahltag", periodBegin: "Periodenbeginn", periodEnd: "Periodenende", filingsingle: "Ledig", filingmarried: "Verheiratet, gemeinsame Erklärung", filinghead: "Haushaltsvorstand", regularPlain: "Regulär", overtimePlain: "Überstunden (1,5x)", ptoPlain: "Bezahlter Urlaub", payTo: "Gezahlt an" },
  zh: { invoice: "发票", po: "采购单号", balanceDue: "应付余额", billTo: "开票给", issued: "开具日期", due: "到期日", description: "描述", qty: "数量", rate: "单价", amount: "金额", continued: "续下页", subtotal: "小计", tax: "税", salesTax: "销售税", vat: "增值税", gst: "商品及服务税", total: "总计", paid: "已付款", thanks: "感谢惠顾。", made: "由 Simple Accountz 制作", printPreview: "打印预览", previewHint: "这是打印在纸上的样子。点按“打印”，或在打印对话框中选择“存储为 PDF”。", print: "打印", close: "关闭", paper: "纸张", letter: "Letter", a4: "A4", stub: "工资单", earningsStatement: "工资明细", paymentStatement: "付款凭证", paidOn: "发薪日期", period: "期间", to: "至", thisPeriod: "本期", ytd: "年初至今", earnings: "收入", payment: "付款", salary: "薪水", regular: "正常工时（{1} 小时）", overtime: "加班（{1} 小时，1.5 倍）", pto: "带薪休假（{1} 小时）", bonus: "奖金", gross: "税前工资", deductions: "税款和扣除", fit: "联邦所得税", ss: "社会保障税", social: "社保缴费", medicare: "联邦医疗保险", stateTax: "州所得税", incomeTax: "所得税", retirement: "退休金（税前）", health: "健康福利（税前）", reimb: "报销（免税）", net: "实发工资", ptoLeft: "剩余带薪休假：{1} 小时", contractorNote: "未预扣税款。承包商自行缴税。", estimateNote: "税额是根据存档信息的估算。请与你的薪资顾问核对。", dueOnReceipt: "收到即付", netDays: "净 {1} 天", discount: "折扣", shipping: "运费", payBy: "刷卡付款", employerCost: "雇主成本（不从工资扣除）", employerShare: "雇主承担", confidential: "保密。此工资单不是税务表格。", stubRate: "费率", stubHours: "工时", statutory: "法定扣除", otherDed: "其他扣除", filingStatus: "报税身份", benefitsInfo: "其他福利和信息", notes: "重要说明", advice: "工资通知", adviceNo: "通知编号", nonNegotiable: "不可转让。此非支票。", payDate: "发薪日", periodBegin: "期间开始", periodEnd: "期间结束", filingsingle: "单身", filingmarried: "已婚联合申报", filinghead: "户主", regularPlain: "正常工时", overtimePlain: "加班（1.5 倍）", ptoPlain: "带薪休假", payTo: "支付给" },
  ja: { invoice: "請求書", po: "注文番号", balanceDue: "未払い残高", billTo: "請求先", issued: "発行日", due: "支払期日", description: "内容", qty: "数量", rate: "単価", amount: "金額", continued: "次ページに続く", subtotal: "小計", tax: "税", salesTax: "売上税", vat: "付加価値税", gst: "GST", total: "合計", paid: "支払済み", thanks: "ご利用ありがとうございます。", made: "Simple Accountz で作成", printPreview: "印刷プレビュー", previewHint: "紙に印刷するとこのようになります。「印刷」をタップするか、印刷ダイアログで「PDF として保存」を選んでください。", print: "印刷", close: "閉じる", paper: "用紙", letter: "レター", a4: "A4", stub: "給与明細", earningsStatement: "給与支給明細書", paymentStatement: "支払明細書", paidOn: "支払日", period: "対象期間", to: "〜", thisPeriod: "今回", ytd: "年初来累計", earnings: "支給", payment: "支払い", salary: "給与", regular: "通常（{1} 時間）", overtime: "残業（{1} 時間、1.5 倍）", pto: "有給休暇（{1} 時間）", bonus: "賞与", gross: "総支給額", deductions: "税金と控除", fit: "連邦所得税", ss: "社会保障税", social: "社会保険料", medicare: "メディケア", stateTax: "州所得税", incomeTax: "所得税", retirement: "退職金積立（税引前）", health: "健康保険（税引前）", reimb: "立替精算（非課税）", net: "差引支給額", ptoLeft: "有給休暇の残り：{1} 時間", contractorNote: "源泉徴収された税金はありません。業務委託先は自分で税金を納めます。", estimateNote: "税額は登録情報に基づく概算です。給与の専門家にご確認ください。", dueOnReceipt: "受領時払い", netDays: "{1} 日以内払い", discount: "割引", shipping: "送料", payBy: "カードで支払う", employerCost: "事業主負担（給与から差し引かれません）", employerShare: "事業主負担分", confidential: "社外秘。この給与記録は税務書類ではありません。", stubRate: "単価", stubHours: "時間", statutory: "法定控除", otherDed: "その他の控除", filingStatus: "申告区分", benefitsInfo: "その他の手当と情報", notes: "重要事項", advice: "支払通知", adviceNo: "通知番号", nonNegotiable: "譲渡不可。これは小切手ではありません。", payDate: "支給日", periodBegin: "期間開始", periodEnd: "期間終了", filingsingle: "独身", filingmarried: "夫婦合算申告", filinghead: "世帯主", regularPlain: "通常", overtimePlain: "残業（1.5 倍）", ptoPlain: "有給休暇", payTo: "支払先" },
  ko: { invoice: "청구서", po: "주문 번호", balanceDue: "미결제 잔액", billTo: "청구 대상", issued: "발행일", due: "기한", description: "내용", qty: "수량", rate: "단가", amount: "금액", continued: "다음 페이지에 계속", subtotal: "소계", tax: "세금", salesTax: "판매세", vat: "부가가치세", gst: "GST", total: "합계", paid: "결제됨", thanks: "거래해 주셔서 감사합니다.", made: "Simple Accountz로 작성", printPreview: "인쇄 미리보기", previewHint: "종이에 인쇄하면 이렇게 보여요. '인쇄'를 누르거나 인쇄 대화상자에서 'PDF로 저장'을 선택하세요.", print: "인쇄", close: "닫기", paper: "용지", letter: "레터", a4: "A4", stub: "급여 명세서", earningsStatement: "급여 지급 명세서", paymentStatement: "지급 명세서", paidOn: "지급일", period: "기간", to: "~", thisPeriod: "이번 기간", ytd: "연초 대비 누계", earnings: "지급 항목", payment: "지급", salary: "급여", regular: "정규({1}시간)", overtime: "초과 근무({1}시간, 1.5배)", pto: "유급 휴가({1}시간)", bonus: "상여금", gross: "총급여", deductions: "세금 및 공제", fit: "연방 소득세", ss: "사회보장세", social: "사회보험료", medicare: "메디케어", stateTax: "주 소득세", incomeTax: "소득세", retirement: "퇴직 연금(세전)", health: "건강 혜택(세전)", reimb: "비용 환급(비과세)", net: "실수령액", ptoLeft: "남은 유급 휴가: {1}시간", contractorNote: "원천징수된 세금이 없어요. 외주 업체는 세금을 직접 납부해요.", estimateNote: "세액은 등록된 정보에 따른 추정치예요. 급여 전문가에게 확인하세요.", dueOnReceipt: "수령 즉시 지급", netDays: "{1}일 이내 지급", discount: "할인", shipping: "배송비", payBy: "카드로 결제", employerCost: "사업주 비용(급여에서 공제되지 않음)", employerShare: "사업주 부담분", confidential: "기밀. 이 급여 기록은 세금 서식이 아니에요.", stubRate: "단가", stubHours: "시간", statutory: "법정 공제", otherDed: "기타 공제", filingStatus: "신고 유형", benefitsInfo: "기타 혜택 및 정보", notes: "중요 안내", advice: "지급 통지서", adviceNo: "통지 번호", nonNegotiable: "양도 불가. 수표가 아닙니다.", payDate: "지급일", periodBegin: "기간 시작", periodEnd: "기간 종료", filingsingle: "미혼", filingmarried: "부부 공동 신고", filinghead: "세대주", regularPlain: "정규", overtimePlain: "초과 근무(1.5배)", ptoPlain: "유급 휴가", payTo: "지급 대상" },
  zh_Hant: { invoice: "發票", po: "採購單號", balanceDue: "應付餘額", billTo: "開立對象", issued: "開立日期", due: "到期日", description: "說明", qty: "數量", rate: "單價", amount: "金額", continued: "續下頁", subtotal: "小計", tax: "稅", salesTax: "銷售稅", vat: "加值稅", gst: "商品及服務稅", total: "總計", paid: "已付款", thanks: "感謝您的惠顧。", made: "由 Simple Accountz 製作", printPreview: "列印預覽", previewHint: "這是列印在紙上的樣子。點一下「列印」，或在列印對話框中選擇「儲存為 PDF」。", print: "列印", close: "關閉", paper: "紙張", letter: "Letter", a4: "A4", stub: "薪資單", earningsStatement: "薪資明細", paymentStatement: "付款憑證", paidOn: "發薪日期", period: "期間", to: "至", thisPeriod: "本期", ytd: "年初至今", earnings: "收入", payment: "付款", salary: "薪水", regular: "正常工時（{1} 小時）", overtime: "加班（{1} 小時，1.5 倍）", pto: "帶薪休假（{1} 小時）", bonus: "獎金", gross: "稅前薪資", deductions: "稅款與扣除", fit: "聯邦所得稅", ss: "社會安全稅", social: "社會保險費", medicare: "聯邦醫療保險", stateTax: "州所得稅", incomeTax: "所得稅", retirement: "退休金（稅前）", health: "健康福利（稅前）", reimb: "報銷（免稅）", net: "實領薪資", ptoLeft: "剩餘帶薪休假：{1} 小時", contractorNote: "未預扣稅款。承包商自行繳稅。", estimateNote: "稅額是根據存檔資訊的估算。請與你的薪資顧問核對。", dueOnReceipt: "收到即付", netDays: "淨 {1} 天", discount: "折扣", shipping: "運費", payBy: "刷卡付款", employerCost: "雇主成本（不從薪資扣除）", employerShare: "雇主負擔", confidential: "機密。此薪資單不是稅務表格。", stubRate: "費率", stubHours: "工時", statutory: "法定扣除", otherDed: "其他扣除", filingStatus: "報稅身分", benefitsInfo: "其他福利與資訊", notes: "重要說明", advice: "薪資通知", adviceNo: "通知編號", nonNegotiable: "不可轉讓。此非支票。", payDate: "發薪日", periodBegin: "期間開始", periodEnd: "期間結束", filingsingle: "單身", filingmarried: "已婚合併申報", filinghead: "戶長", regularPlain: "正常工時", overtimePlain: "加班（1.5 倍）", ptoPlain: "帶薪休假", payTo: "支付給" },
  it: { invoice: "FATTURA", po: "N. ordine", balanceDue: "Saldo dovuto", billTo: "FATTURARE A", issued: "EMESSA", due: "SCADENZA", description: "DESCRIZIONE", qty: "QTÀ", rate: "PREZZO", amount: "IMPORTO", continued: "Continua alla pagina successiva", subtotal: "Subtotale", tax: "Imposta", salesTax: "Imposta sulle vendite", vat: "IVA", gst: "GST", total: "Totale", paid: "Pagato", thanks: "Grazie per la fiducia.", made: "Creato con Simple Accountz", printPreview: "Anteprima di stampa", previewHint: "Ecco come apparirà su carta. Tocca Stampa o scegli «Salva come PDF» nella finestra di stampa.", print: "Stampa", close: "Chiudi", paper: "Carta", letter: "Letter (USA)", a4: "A4", stub: "Busta paga", earningsStatement: "Prospetto retributivo", paymentStatement: "Prospetto di pagamento", paidOn: "Pagato il", period: "Periodo", to: "al", thisPeriod: "Questo periodo", ytd: "Da inizio anno", earnings: "Competenze", payment: "Pagamento", salary: "Stipendio", regular: "Ordinario ({1} ore)", overtime: "Straordinario ({1} ore a 1,5x)", pto: "Ferie retribuite ({1} ore)", bonus: "Bonus", gross: "Retribuzione lorda", deductions: "Imposte e trattenute", fit: "Imposta federale sul reddito", ss: "Social Security (USA)", social: "Contributi previdenziali", medicare: "Medicare", stateTax: "Imposta statale sul reddito", incomeTax: "Imposta sul reddito", retirement: "Previdenza (prima delle imposte)", health: "Assistenza sanitaria (prima delle imposte)", reimb: "Rimborsi (non tassati)", net: "Retribuzione netta", ptoLeft: "Ferie retribuite residue: {1} ore", contractorNote: "Nessuna imposta è stata trattenuta. I collaboratori pagano le proprie imposte.", estimateNote: "Gli importi delle imposte sono stime basate sui dati registrati. Verificali con il tuo consulente del lavoro.", dueOnReceipt: "Pagamento a vista", netDays: "Netto {1} giorni", discount: "Sconto", shipping: "Spedizione", payBy: "Paga con carta", employerCost: "Costo del datore di lavoro (non trattenuto dalla paga)", employerShare: "quota del datore di lavoro", confidential: "Riservato. Questo prospetto paga non è un modulo fiscale.", stubRate: "Tariffa", stubHours: "Ore", statutory: "Trattenute obbligatorie", otherDed: "Altre trattenute", filingStatus: "Stato fiscale", benefitsInfo: "Altri benefit e informazioni", notes: "Note importanti", advice: "Avviso di pagamento", adviceNo: "Numero avviso", nonNegotiable: "NON NEGOZIABILE. QUESTO NON È UN ASSEGNO.", payDate: "Data di pagamento", periodBegin: "Inizio periodo", periodEnd: "Fine periodo", filingsingle: "Single", filingmarried: "Coniugati, dichiarazione congiunta", filinghead: "Capofamiglia", regularPlain: "Ordinario", overtimePlain: "Straordinario (1,5x)", ptoPlain: "Ferie retribuite", payTo: "Pagato a" },
  pl: { invoice: "FAKTURA", po: "Nr zamówienia", balanceDue: "Do zapłaty", billTo: "NABYWCA", issued: "WYSTAWIONO", due: "TERMIN PŁATNOŚCI", description: "OPIS", qty: "ILOŚĆ", rate: "CENA", amount: "KWOTA", continued: "Ciąg dalszy na następnej stronie", subtotal: "Suma częściowa", tax: "Podatek", salesTax: "Podatek od sprzedaży", vat: "VAT", gst: "GST", total: "Razem", paid: "Zapłacono", thanks: "Dziękujemy za współpracę.", made: "Utworzono w Simple Accountz", printPreview: "Podgląd wydruku", previewHint: "Tak będzie wyglądać na papierze. Dotknij Drukuj lub wybierz „Zapisz jako PDF” w oknie drukowania.", print: "Drukuj", close: "Zamknij", paper: "Papier", letter: "Letter (USA)", a4: "A4", stub: "Odcinek płacowy", earningsStatement: "Zestawienie wynagrodzenia", paymentStatement: "Potwierdzenie płatności", paidOn: "Zapłacono", period: "Okres", to: "do", thisPeriod: "Ten okres", ytd: "Od początku roku", earnings: "Wynagrodzenie", payment: "Płatność", salary: "Pensja", regular: "Podstawowe ({1} godz.)", overtime: "Nadgodziny ({1} godz. po 1,5x)", pto: "Płatny urlop ({1} godz.)", bonus: "Premia", gross: "Wynagrodzenie brutto", deductions: "Podatki i potrącenia", fit: "Federalny podatek dochodowy", ss: "Social Security (USA)", social: "Składki społeczne", medicare: "Medicare", stateTax: "Stanowy podatek dochodowy", incomeTax: "Podatek dochodowy", retirement: "Emerytura (przed opodatkowaniem)", health: "Świadczenia zdrowotne (przed opodatkowaniem)", reimb: "Zwroty kosztów (nieopodatkowane)", net: "Wynagrodzenie netto", ptoLeft: "Pozostały płatny urlop: {1} godz.", contractorNote: "Nie potrącono podatków. Wykonawcy płacą podatki samodzielnie.", estimateNote: "Kwoty podatków są szacunkami na podstawie zapisanych danych. Sprawdź je u swojego doradcy płacowego.", dueOnReceipt: "Płatne przy odbiorze", netDays: "{1} dni netto", discount: "Rabat", shipping: "Wysyłka", payBy: "Zapłać kartą", employerCost: "Koszt pracodawcy (niepotrącany z wynagrodzenia)", employerShare: "część pracodawcy", confidential: "Poufne. Ten dokument płacowy nie jest formularzem podatkowym.", stubRate: "Stawka", stubHours: "Godziny", statutory: "Potrącenia ustawowe", otherDed: "Inne potrącenia", filingStatus: "Status podatkowy", benefitsInfo: "Inne świadczenia i informacje", notes: "Ważne uwagi", advice: "Awizo płatności", adviceNo: "Numer awizo", nonNegotiable: "NIEZBYWALNE. TO NIE JEST CZEK.", payDate: "Data wypłaty", periodBegin: "Początek okresu", periodEnd: "Koniec okresu", filingsingle: "Osoba samotna", filingmarried: "Małżonkowie, wspólne rozliczenie", filinghead: "Głowa gospodarstwa domowego", regularPlain: "Podstawowe", overtimePlain: "Nadgodziny (1,5x)", ptoPlain: "Płatny urlop", payTo: "Zapłacono dla" },
  tr: { invoice: "FATURA", po: "Sipariş no.", balanceDue: "Ödenecek bakiye", billTo: "FATURA EDİLEN", issued: "DÜZENLENME", due: "VADE", description: "AÇIKLAMA", qty: "MİKTAR", rate: "BİRİM FİYAT", amount: "TUTAR", continued: "Sonraki sayfada devam ediyor", subtotal: "Ara toplam", tax: "Vergi", salesTax: "Satış vergisi", vat: "KDV", gst: "GST", total: "Toplam", paid: "Ödendi", thanks: "İş birliğiniz için teşekkür ederiz.", made: "Simple Accountz ile oluşturuldu", printPreview: "Baskı önizlemesi", previewHint: "Kâğıtta böyle görünecek. Yazdır'a dokunun veya yazdırma penceresinde “PDF olarak kaydet”i seçin.", print: "Yazdır", close: "Kapat", paper: "Kâğıt", letter: "Letter (ABD)", a4: "A4", stub: "Maaş bordrosu", earningsStatement: "Kazanç bildirimi", paymentStatement: "Ödeme dökümü", paidOn: "Ödeme tarihi", period: "Dönem", to: "-", thisPeriod: "Bu dönem", ytd: "Yılbaşından bu yana", earnings: "Kazançlar", payment: "Ödeme", salary: "Maaş", regular: "Normal ({1} saat)", overtime: "Fazla mesai ({1} saat, 1,5x)", pto: "Ücretli izin ({1} saat)", bonus: "Prim", gross: "Brüt ücret", deductions: "Vergiler ve kesintiler", fit: "Federal gelir vergisi", ss: "Sosyal Güvenlik (ABD)", social: "Sosyal güvenlik primleri", medicare: "Medicare", stateTax: "Eyalet gelir vergisi", incomeTax: "Gelir vergisi", retirement: "Emeklilik (vergi öncesi)", health: "Sağlık yardımları (vergi öncesi)", reimb: "Masraf iadeleri (vergisiz)", net: "Net ücret", ptoLeft: "Kalan ücretli izin: {1} saat", contractorNote: "Vergi kesintisi yapılmadı. Yükleniciler vergilerini kendileri öder.", estimateNote: "Vergi tutarları kayıtlı bilgilere dayalı tahminlerdir. Bordro danışmanınızla kontrol edin.", dueOnReceipt: "Alındığında ödenir", netDays: "Net {1} gün", discount: "İndirim", shipping: "Kargo", payBy: "Kartla öde", employerCost: "İşveren maliyeti (ücretten kesilmez)", employerShare: "işveren payı", confidential: "Gizli. Bu ücret kaydı bir vergi formu değildir.", stubRate: "Ücret", stubHours: "Saat", statutory: "Yasal kesintiler", otherDed: "Diğer kesintiler", filingStatus: "Beyan durumu", benefitsInfo: "Diğer yan haklar ve bilgiler", notes: "Önemli notlar", advice: "Ödeme bildirimi", adviceNo: "Bildirim numarası", nonNegotiable: "CİRO EDİLEMEZ. BU BİR ÇEK DEĞİLDİR.", payDate: "Ödeme günü", periodBegin: "Dönem başlangıcı", periodEnd: "Dönem sonu", filingsingle: "Bekâr", filingmarried: "Evli, ortak beyan", filinghead: "Hane reisi", regularPlain: "Normal", overtimePlain: "Fazla mesai (1,5x)", ptoPlain: "Ücretli izin", payTo: "Ödenen kişi" },
  id: { invoice: "FAKTUR", po: "No. PO", balanceDue: "Sisa tagihan", billTo: "DITAGIHKAN KEPADA", issued: "DITERBITKAN", due: "JATUH TEMPO", description: "DESKRIPSI", qty: "JML", rate: "HARGA", amount: "JUMLAH", continued: "Bersambung ke halaman berikutnya", subtotal: "Subtotal", tax: "Pajak", salesTax: "Pajak penjualan", vat: "PPN", gst: "GST", total: "Total", paid: "Dibayar", thanks: "Terima kasih atas kepercayaan Anda.", made: "Dibuat dengan Simple Accountz", printPreview: "Pratinjau cetak", previewHint: "Beginilah tampilannya di kertas. Ketuk Cetak, atau pilih “Simpan sebagai PDF” di dialog cetak.", print: "Cetak", close: "Tutup", paper: "Kertas", letter: "Letter (AS)", a4: "A4", stub: "Slip gaji", earningsStatement: "Rincian penghasilan", paymentStatement: "Rincian pembayaran", paidOn: "Dibayar", period: "Periode", to: "sampai", thisPeriod: "Periode ini", ytd: "Sejak awal tahun", earnings: "Penghasilan", payment: "Pembayaran", salary: "Gaji", regular: "Reguler ({1} jam)", overtime: "Lembur ({1} jam, 1,5x)", pto: "Cuti berbayar ({1} jam)", bonus: "Bonus", gross: "Gaji kotor", deductions: "Pajak dan potongan", fit: "Pajak penghasilan federal", ss: "Social Security (AS)", social: "Iuran jaminan sosial", medicare: "Medicare", stateTax: "Pajak penghasilan negara bagian", incomeTax: "Pajak penghasilan", retirement: "Pensiun (sebelum pajak)", health: "Tunjangan kesehatan (sebelum pajak)", reimb: "Penggantian biaya (tidak dikenai pajak)", net: "Gaji bersih", ptoLeft: "Sisa cuti berbayar: {1} jam", contractorNote: "Tidak ada pajak yang dipotong. Kontraktor membayar pajaknya sendiri.", estimateNote: "Jumlah pajak adalah perkiraan dari informasi yang tersimpan. Periksa dengan konsultan penggajian Anda.", dueOnReceipt: "Bayar saat diterima", netDays: "Net {1} hari", discount: "Diskon", shipping: "Pengiriman", payBy: "Bayar dengan kartu", employerCost: "Biaya pemberi kerja (tidak dipotong dari gaji)", employerShare: "bagian pemberi kerja", confidential: "Rahasia. Catatan gaji ini bukan formulir pajak.", stubRate: "Tarif", stubHours: "Jam", statutory: "Potongan wajib", otherDed: "Potongan lain", filingStatus: "Status pelaporan", benefitsInfo: "Tunjangan dan informasi lain", notes: "Catatan penting", advice: "Pemberitahuan pembayaran", adviceNo: "Nomor pemberitahuan", nonNegotiable: "TIDAK DAPAT DIPINDAHTANGANKAN. INI BUKAN CEK.", payDate: "Tanggal gajian", periodBegin: "Awal periode", periodEnd: "Akhir periode", filingsingle: "Lajang", filingmarried: "Menikah, lapor bersama", filinghead: "Kepala rumah tangga", regularPlain: "Reguler", overtimePlain: "Lembur (1,5x)", ptoPlain: "Cuti berbayar", payTo: "Dibayarkan kepada" },
  vi: { invoice: "HÓA ĐƠN", po: "Số PO", balanceDue: "Số dư phải trả", billTo: "GỬI ĐẾN", issued: "NGÀY LẬP", due: "HẠN THANH TOÁN", description: "MÔ TẢ", qty: "SL", rate: "ĐƠN GIÁ", amount: "THÀNH TIỀN", continued: "Tiếp tục ở trang sau", subtotal: "Tạm tính", tax: "Thuế", salesTax: "Thuế bán hàng", vat: "VAT", gst: "GST", total: "Tổng cộng", paid: "Đã thanh toán", thanks: "Cảm ơn quý khách đã tin dùng.", made: "Tạo bằng Simple Accountz", printPreview: "Xem trước khi in", previewHint: "Đây là cách nó hiển thị trên giấy. Chạm In, hoặc chọn “Lưu dưới dạng PDF” trong hộp thoại in.", print: "In", close: "Đóng", paper: "Giấy", letter: "Letter (Mỹ)", a4: "A4", stub: "Phiếu lương", earningsStatement: "Bảng kê thu nhập", paymentStatement: "Bảng kê thanh toán", paidOn: "Ngày trả", period: "Kỳ", to: "đến", thisPeriod: "Kỳ này", ytd: "Từ đầu năm", earnings: "Thu nhập", payment: "Khoản thanh toán", salary: "Lương", regular: "Thường ({1} giờ)", overtime: "Làm thêm ({1} giờ, 1,5x)", pto: "Nghỉ phép có lương ({1} giờ)", bonus: "Thưởng", gross: "Lương gộp", deductions: "Thuế và khấu trừ", fit: "Thuế thu nhập liên bang", ss: "An sinh Xã hội (Mỹ)", social: "Đóng góp bảo hiểm xã hội", medicare: "Medicare", stateTax: "Thuế thu nhập tiểu bang", incomeTax: "Thuế thu nhập", retirement: "Hưu trí (trước thuế)", health: "Phúc lợi y tế (trước thuế)", reimb: "Hoàn ứng (không chịu thuế)", net: "Lương thực nhận", ptoLeft: "Nghỉ phép có lương còn lại: {1} giờ", contractorNote: "Không khấu trừ thuế. Nhà thầu tự nộp thuế.", estimateNote: "Số thuế là ước tính từ thông tin đã lưu. Hãy kiểm tra với chuyên gia tính lương của bạn.", dueOnReceipt: "Thanh toán khi nhận", netDays: "Thanh toán trong {1} ngày", discount: "Giảm giá", shipping: "Phí vận chuyển", payBy: "Thanh toán bằng thẻ", employerCost: "Chi phí chủ lao động (không trừ vào lương)", employerShare: "phần chủ lao động", confidential: "Bảo mật. Hồ sơ lương này không phải biểu mẫu thuế.", stubRate: "Đơn giá", stubHours: "Giờ", statutory: "Khấu trừ bắt buộc", otherDed: "Khấu trừ khác", filingStatus: "Tình trạng khai thuế", benefitsInfo: "Phúc lợi và thông tin khác", notes: "Lưu ý quan trọng", advice: "Thông báo thanh toán", adviceNo: "Số thông báo", nonNegotiable: "KHÔNG CHUYỂN NHƯỢNG. ĐÂY KHÔNG PHẢI LÀ SÉC.", payDate: "Ngày trả lương", periodBegin: "Đầu kỳ", periodEnd: "Cuối kỳ", filingsingle: "Độc thân", filingmarried: "Vợ chồng khai chung", filinghead: "Chủ hộ", regularPlain: "Thường", overtimePlain: "Làm thêm (1,5x)", ptoPlain: "Nghỉ phép có lương", payTo: "Trả cho" },
  hi: { invoice: "इनवॉइस", po: "PO नंबर", balanceDue: "बकाया राशि", billTo: "बिल प्राप्तकर्ता", issued: "जारी", due: "देय तिथि", description: "विवरण", qty: "मात्रा", rate: "दर", amount: "राशि", continued: "अगले पेज पर जारी", subtotal: "उप-योग", tax: "टैक्स", salesTax: "बिक्री कर", vat: "VAT", gst: "GST", total: "कुल", paid: "भुगतान हुआ", thanks: "आपके व्यवसाय के लिए धन्यवाद।", made: "Simple Accountz से बनाया गया", printPreview: "प्रिंट प्रीव्यू", previewHint: "कागज़ पर यह ऐसा दिखेगा। प्रिंट करें पर टैप करें, या प्रिंट डायलॉग में “PDF के रूप में सहेजें” चुनें।", print: "प्रिंट करें", close: "बंद करें", paper: "कागज़", letter: "Letter (US)", a4: "A4", stub: "वेतन पर्ची", earningsStatement: "कमाई का विवरण", paymentStatement: "भुगतान विवरण", paidOn: "भुगतान तिथि", period: "अवधि", to: "–", thisPeriod: "इस अवधि", ytd: "साल की शुरुआत से", earnings: "कमाई", payment: "भुगतान", salary: "वेतन", regular: "नियमित ({1} घंटे)", overtime: "ओवरटाइम ({1} घंटे, 1.5x)", pto: "सवेतन छुट्टी ({1} घंटे)", bonus: "बोनस", gross: "कुल वेतन", deductions: "टैक्स और कटौतियाँ", fit: "संघीय आयकर (US)", ss: "Social Security (US)", social: "सामाजिक सुरक्षा अंशदान", medicare: "Medicare", stateTax: "राज्य आयकर", incomeTax: "आयकर", retirement: "रिटायरमेंट (टैक्स से पहले)", health: "स्वास्थ्य लाभ (टैक्स से पहले)", reimb: "प्रतिपूर्ति (टैक्स मुक्त)", net: "शुद्ध वेतन", ptoLeft: "बची सवेतन छुट्टी: {1} घंटे", contractorNote: "कोई टैक्स नहीं काटा गया। कॉन्ट्रैक्टर अपना टैक्स खुद भरते हैं।", estimateNote: "टैक्स की राशियाँ दर्ज जानकारी पर आधारित अनुमान हैं। इन्हें अपने पेरोल सलाहकार से जाँचें।", dueOnReceipt: "मिलते ही देय", netDays: "नेट {1} दिन", discount: "छूट", shipping: "शिपिंग", payBy: "कार्ड से भुगतान करें", employerCost: "नियोक्ता की लागत (वेतन से नहीं कटती)", employerShare: "नियोक्ता का हिस्सा", confidential: "गोपनीय। यह वेतन रिकॉर्ड टैक्स फ़ॉर्म नहीं है।", stubRate: "दर", stubHours: "घंटे", statutory: "वैधानिक कटौतियाँ", otherDed: "अन्य कटौतियाँ", filingStatus: "फ़ाइलिंग स्थिति", benefitsInfo: "अन्य लाभ और जानकारी", notes: "ज़रूरी नोट", advice: "भुगतान सूचना", adviceNo: "सूचना नंबर", nonNegotiable: "अहस्तांतरणीय। यह चेक नहीं है।", payDate: "वेतन तिथि", periodBegin: "अवधि की शुरुआत", periodEnd: "अवधि का अंत", filingsingle: "अविवाहित", filingmarried: "विवाहित, संयुक्त फ़ाइलिंग", filinghead: "परिवार का मुखिया", regularPlain: "नियमित", overtimePlain: "ओवरटाइम (1.5x)", ptoPlain: "सवेतन छुट्टी", payTo: "भुगतान पाने वाला" }
};

function docWords(lang) { return DOC_WORDS[lang] || DOC_WORDS.en; }
// The print preview's own bar, in the person's language (the page keeps the document's).
function printWords(lang) {
  const words = docWords(lang);
  const out = {};
  ["printPreview", "previewHint", "print", "close", "paper", "letter", "a4"].forEach((key) => { out[key] = words[key]; });
  return out;
}
// Letter paper where it is the norm; A4 everywhere else.
function paperFor(country) { return ["US", "CA", "MX", "PH", "CL", "CO", "VE", "GT", "CR", "DO", "PR", "PA", "SV", "NI", "HN"].indexOf(String(country || "").toUpperCase()) !== -1 ? "letter" : "a4"; }
const fill = (template, value) => String(template).replace("{1}", value);
// A short date (Nov 18) in the document's language and region.
function docDate(iso, locale) {
  const parts = String(iso || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return String(iso || "");
  if (!locale || /^en(-US)?$/.test(locale)) return prettyDate(iso) + ", " + parts[0];
  try { return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).toLocaleDateString(locale, { month: "short", day: "numeric", timeZone: "UTC" }); } catch (error) { return prettyDate(iso); }
}
// The tax's name on a document: the usual names are translated; any other name is kept as written.
function docTerms(doc, words) {
  const created = doc && doc.created;
  const due = doc && doc.due;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(created || "")) || !/^\d{4}-\d{2}-\d{2}$/.test(String(due || ""))) return "";
  const days = Math.round((Date.parse(due + "T00:00:00Z") - Date.parse(created + "T00:00:00Z")) / 86400000);
  if (!Number.isFinite(days)) return "";
  if (days <= 0) return words.dueOnReceipt;
  return fill(words.netDays, days);
}

function docTaxLabel(label, words) {
  const l = String(label || "Tax");
  return l === "Sales tax" ? words.salesTax : l === "VAT" ? words.vat : l === "GST" ? words.gst : l === "Tax" ? words.tax : l;
}

// What an estimate says where an invoice says INVOICE, the amount due, and the due date.
const ESTIMATE_WORDS = {
  en: { invoice: "ESTIMATE", balanceDue: "Estimate total", due: "VALID UNTIL" },
  es: { invoice: "PRESUPUESTO", balanceDue: "Total del presupuesto", due: "VÁLIDO HASTA" },
  fr: { invoice: "DEVIS", balanceDue: "Total du devis", due: "VALABLE JUSQU'AU" },
  pt: { invoice: "ORÇAMENTO", balanceDue: "Total do orçamento", due: "VÁLIDO ATÉ" },
  de: { invoice: "ANGEBOT", balanceDue: "Angebotssumme", due: "GÜLTIG BIS" },
  zh: { invoice: "报价单", balanceDue: "报价总额", due: "有效期至" },
  ja: { invoice: "見積書", balanceDue: "見積合計", due: "有効期限" },
  ko: { invoice: "견적서", balanceDue: "견적 합계", due: "유효 기한" },
  zh_Hant: { invoice: "估價單", balanceDue: "估價總額", due: "有效期至" },
  it: { invoice: "PREVENTIVO", balanceDue: "Totale preventivo", due: "VALIDO FINO AL" },
  pl: { invoice: "WYCENA", balanceDue: "Suma wyceny", due: "WAŻNA DO" },
  tr: { invoice: "TEKLİF", balanceDue: "Teklif toplamı", due: "GEÇERLİLİK" },
  id: { invoice: "PENAWARAN", balanceDue: "Total penawaran", due: "BERLAKU SAMPAI" },
  vi: { invoice: "BÁO GIÁ", balanceDue: "Tổng báo giá", due: "HIỆU LỰC ĐẾN" },
  hi: { invoice: "एस्टिमेट", balanceDue: "एस्टिमेट का कुल", due: "तक मान्य" }
};

function invoiceView(doc, businessName, taxLabel, lang, locale) {
  const words = doc && doc.type === "estimate" ? Object.assign({}, docWords(lang), ESTIMATE_WORDS[lang] || ESTIMATE_WORDS.en) : docWords(lang);
  const calc = calculateDocument(doc);
  const currency = doc.currency || "USD";
  const lines = calc.ok ? calc.lines.map((line) => ({
    name: line.name || "Item",
    qty: formatQty(line.qtyBps),
    rate: formatMoney(line.rateMinor, currency),
    amount: formatMoney(line.extendedMinor, currency)
  })) : [];
  const paid = calc.ok ? Math.max(0, calc.paidMinor - calc.refundedMinor) : 0;
  return {
    business: businessName || "Simple Accountz",
    number: doc.number || "",
    status: doc.display || "",
    client: doc.name || "",
    email: doc.email || "",
    phone: formatPhone(doc.phone),
    address: doc.address || "",
    poNumber: doc.poNumber || "",
    notes: doc.notes || "",
    issued: doc.sentOn || doc.created || "",
    due: doc.due || "",
    lines,
    subtotal: formatMoney(calc.ok ? calc.subtotalMinor : 0, currency),
    taxLabel: docTaxLabel(taxLabel, words),
    words,
    lang: DOC_WORDS[lang] ? lang : "en",
    locale: locale || "",
    tax: formatMoney(calc.ok ? calc.taxMinor : 0, currency),
    total: formatMoney(calc.ok ? calc.totalMinor : (doc.totalMinor || 0), currency),
    paid: paid ? formatMoney(paid, currency) : "",
    balance: formatMoney(balanceOf(doc), currency),
    currency,
    discount: calc.ok && calc.discountMinor ? formatMoney(calc.discountMinor, currency) : "",
    shipping: calc.ok && calc.shippingMinor ? formatMoney(calc.shippingMinor, currency) : "",
    // An estimate has a valid-until date, not payment terms.
    terms: doc.type === "estimate" ? "" : docTerms(doc, words)
  };
}

// ---- PDF (written by hand: no library, works offline) ----
// Standard Helvetica with WinAnsi encoding. The app draws any page these fonts cannot show as a
// picture instead (docPdf in app.html), so "?" is only ever the last resort.
const WIN_ANSI = { "€": 128, "‚": 130, "ƒ": 131, "„": 132, "…": 133, "†": 134, "‡": 135, "ˆ": 136, "‰": 137, "Š": 138, "‹": 139, "Œ": 140, "Ž": 142, "‘": 145, "’": 146, "“": 147, "”": 148, "•": 149, "–": 150, "—": 151, "˜": 152, "™": 153, "š": 154, "›": 155, "œ": 156, "ž": 158, "Ÿ": 159 };

// True when the built-in PDF fonts can show every character, so the PDF can be plain, searchable
// text. Anything else (Chinese, Arabic, a client's name in another script) is drawn as a picture.
function pdfCanEncode(text) {
  for (const ch of String(text == null ? "" : text).replace(/[₦₹₱₩₫₺₴₸₽₪₵₲₡₭₮₼₾৳฿៛]/g, "")) {
    const code = ch.codePointAt(0);
    if ((code >= 32 && code <= 126) || (code >= 160 && code <= 255) || code === 9 || code === 10 || code === 13 || WIN_ANSI[ch]) continue;
    return false;
  }
  return true;
}

// Currency signs the built-in PDF fonts cannot draw are written as the code.
const PDF_CURRENCY_SIGNS = { "₦": "NGN ", "₹": "INR ", "₱": "PHP ", "₩": "KRW ", "₫": "VND ", "₺": "TRY ", "₴": "UAH ", "₸": "KZT ", "₽": "RUB ", "₪": "ILS ", "₵": "GHS ", "₲": "PYG ", "₡": "CRC ", "₭": "LAK ", "₮": "MNT ", "₼": "AZN ", "₾": "GEL ", "৳": "BDT ", "฿": "THB ", "៛": "KHR " };

function pdfString(value) {
  let out = "";
  const text = String(value == null ? "" : value).replace(/[₦₹₱₩₫₺₴₸₽₪₵₲₡₭₮₼₾৳฿៛]/g, (sign) => PDF_CURRENCY_SIGNS[sign]);
  for (const ch of text) {
    const code = ch.codePointAt(0);
    let byte = 63;
    if (code >= 32 && code <= 126) byte = code;
    else if (code >= 160 && code <= 255) byte = code;
    else if (WIN_ANSI[ch]) byte = WIN_ANSI[ch];
    else if (code === 9 || code === 10 || code === 13) byte = 32;
    const c = String.fromCharCode(byte);
    out += (c === "(" || c === ")" || c === "\\") ? "\\" + c : c;
  }
  return out;
}

// Helvetica glyph widths (per 1000), close enough to right-align amounts.
function pdfTextWidth(text, size, bold) {
  let units = 0;
  for (const ch of String(text)) {
    if (/[0-9$€£¥#]/.test(ch)) units += 556;
    else if (/[.,:;' ]/.test(ch)) units += 278;
    else if (ch === "-") units += 333;
    else if (ch === "™") units += 1000;
    else if (ch === "©") units += 737;
    else if (ch === "|") units += 260;
    else if (/[A-Z]/.test(ch)) units += bold ? 722 : 667;
    else if (/[a-z]/.test(ch)) units += bold ? 556 : 500;
    else units += 556;
  }
  return units * size / 1000;
}

// A page drawer for PDF text. The layouts below only ever call these methods, so the browser can
// hand them a canvas drawer instead for text the built-in fonts cannot show.
function pdfTextPen(W, H) {
  const pages = [];
  let ops = [];
  const rgb = (c) => (c[0] / 255).toFixed(3) + " " + (c[1] / 255).toFixed(3) + " " + (c[2] / 255).toFixed(3);
  return {
    measure: (t, size, bold) => pdfTextWidth(t, size, bold),
    rect: (x, y, w, h, c) => ops.push(rgb(c) + " rg " + x + " " + y + " " + w + " " + h + " re f"),
    text: (x, y, value, size, bold, c, align) => {
      const t = String(value == null ? "" : value);
      const tx = align === "right" ? x - pdfTextWidth(t, size, bold) : x;
      ops.push("BT " + rgb(c || [14, 15, 12]) + " rg /" + (bold ? "F2" : "F1") + " " + size + " Tf " + tx.toFixed(1) + " " + y.toFixed(1) + " Td (" + pdfString(t) + ") Tj ET");
    },
    rule: (x1, y, x2) => ops.push("0.890 0.902 0.878 RG 0.8 w " + x1 + " " + y + " m " + x2 + " " + y + " l S"),
    newPage: () => { pages.push(ops); ops = []; },
    finish: () => { pages.push(ops); return assemblePdf(pages, W, H); }
  };
}

const penClip = (pen, text, size, bold, width) => {
  let t = String(text || "");
  while (t.length > 1 && pen.measure(t, size, bold) > width) t = t.slice(0, -2) + "\u2026";
  return t;
};

// A PDF made of page pictures (JPEG, as binary strings), for writing the built-in fonts cannot show.
function imagePdf(jpegs, W, H, pixelW, pixelH) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", ""];
  const kids = [];
  jpegs.forEach((jpeg, i) => {
    const base = 3 + i * 3;
    kids.push(base + " 0 R");
    const draw = "q " + W + " 0 0 " + H + " 0 0 cm /Im" + i + " Do Q";
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /XObject << /Im" + i + " " + (base + 1) + " 0 R >> >> /Contents " + (base + 2) + " 0 R >>");
    objects.push("<< /Type /XObject /Subtype /Image /Width " + pixelW + " /Height " + pixelH + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.length + " >>\nstream\n" + jpeg + "\nendstream");
    objects.push("<< /Length " + draw.length + " >>\nstream\n" + draw + "\nendstream");
  });
  objects[1] = "<< /Type /Pages /Kids [" + kids.join(" ") + "] /Count " + jpegs.length + " >>";
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += (i + 1) + " 0 obj\n" + body + "\nendobj\n"; });
  const xref = out.length;
  out += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  offsets.forEach((offset) => { out += String(offset).padStart(10, "0") + " 00000 n \n"; });
  out += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return out;
}

// The Free plan's line at the foot of a page: a hairline across the page, then one quiet centered
// line with a small mark, the name in bold with its trademark sign, the website, and the copyright
// notice, set well below the business's own content.
function brandFooter(pen, W, M, made, year) {
  const grey = [128, 134, 124];
  const forest = [22, 51, 0];
  const lime = [159, 232, 112];
  const name = "Simple Accountz";
  const said = String(made || "Made with Simple Accountz");
  const at = said.indexOf(name);
  const before = at === -1 ? said + " " : said.slice(0, at);
  const after = at === -1 ? "" : said.slice(at + name.length);
  const yr = Number.isInteger(year) && year > 2000 ? year : new Date().getUTCFullYear();
  const site = "   |   simpleaccountz.com   |   © " + yr + " SJM Enterprises";
  const size = 7.5;
  const mark = 9;
  const parts = [[before, false, grey], [at === -1 ? "" : name + "™", true, forest], [after, false, grey], [site, false, grey]].filter((p) => p[0]);
  const width = mark + 6 + parts.reduce((t, p) => t + pen.measure(p[0], size, p[1]), 0);
  let x = Math.round((W - width) / 2);
  pen.rule(M, 38, W - M);
  pen.rect(x, 19, mark, mark, forest);
  pen.rect(x + 2.5, 21.5, mark - 5, mark - 5, lime);
  x += mark + 6;
  parts.forEach((p) => { pen.text(x, 20.5, p[0], size, p[1], p[2]); x += pen.measure(p[0], size, p[1]); });
}

function invoicePdf(view, givenPen) {
  const W = 612;
  const H = 792;
  const M = 48;
  const pen = givenPen || pdfTextPen(W, H);
  const w = view.words || DOC_WORDS.en;
  const date = (iso) => docDate(iso, view.locale);
  const rect = (x, y, wd, h, c) => pen.rect(x, y, wd, h, c);
  const text = (x, y, value, size, bold, c, align) => pen.text(x, y, value, size, bold, c, align);
  const clip = (t, size, bold, width) => penClip(pen, t, size, bold, width);
  const line = (y) => pen.rule(M, y, W - M);
  const forest = [22, 51, 0];
  const lime = [180, 255, 106];
  const slate = [79, 82, 78];

  // Header band
  rect(0, H - 120, W, 120, forest);
  text(M, H - 62, clip(view.business, 22, true, 330), 22, true, [255, 255, 255]);
  text(M, H - 86, w.invoice + " " + view.number + (view.poNumber ? "  \u00b7  " + w.po + " " + view.poNumber : ""), 11, true, lime);
  text(W - M, H - 62, view.balance, 22, true, [255, 255, 255], "right");
  text(W - M, H - 86, w.balanceDue + (view.currency ? "  \u00b7  " + view.currency : ""), 11, false, lime, "right");

  let y = H - 160;
  text(M, y, w.billTo, 9, true, slate);
  text(340, y, w.issued, 9, true, slate);
  text(460, y, w.due, 9, true, slate);
  y -= 18;
  text(M, y, clip(view.client, 13, true, 270), 13, true);
  text(340, y, date(view.issued) || "\u2014", 12, false);
  text(460, y, date(view.due) || "\u2014", 12, false);
  [view.address, view.email, view.phone].filter(Boolean).forEach((extra) => { y -= 16; text(M, y, clip(extra, 11, false, 270), 11, false, slate); });
  if (view.status || view.terms) { y -= 16; text(340, y, clip([view.status, view.terms].filter(Boolean).join("  \u00b7  "), 10, false, 220), 10, false, slate); }

  const tableHead = (top) => {
    rect(M, top - 6, W - M * 2, 24, [238, 241, 236]);
    text(M + 10, top + 2, w.description, 9, true, slate);
    text(380, top + 2, w.qty, 9, true, slate, "right");
    text(470, top + 2, w.rate, 9, true, slate, "right");
    text(W - M - 10, top + 2, w.amount, 9, true, slate, "right");
    return top - 30;
  };
  y = tableHead(y - 44);
  view.lines.forEach((row) => {
    if (y < 150) {
      text(W - M, 40, w.continued, 9, false, slate, "right");
      pen.newPage();
      y = tableHead(H - 70);
    }
    text(M + 10, y, clip(row.name, 11, false, 250), 11, false);
    text(380, y, row.qty, 11, false, null, "right");
    text(470, y, row.rate, 11, false, null, "right");
    text(W - M - 10, y, row.amount, 11, false, null, "right");
    line(y - 9);
    y -= 26;
  });

  y -= 6;
  const totalRow = (label, value, strong) => {
    text(430, y, label, strong ? 12 : 11, strong, strong ? null : slate, "right");
    text(W - M - 10, y, value, strong ? 12 : 11, strong, null, "right");
    y -= strong ? 22 : 18;
  };
  totalRow(w.subtotal, view.subtotal);
  if (view.discount) totalRow(w.discount, view.discount);
  if (view.shipping) totalRow(w.shipping, view.shipping);
  totalRow(view.taxLabel, view.tax);
  totalRow(w.total, view.total, true);
  if (view.paid) totalRow(w.paid, view.paid);
  y -= 10;
  rect(300, y - 12, W - M - 300, 32, forest);
  text(316, y, w.balanceDue, 12, true, lime);
  text(W - M - 10, y, view.balance, 13, true, [255, 255, 255], "right");

  if (view.notes) {
    // Words split on spaces; writing without spaces (Chinese, Japanese) wraps by character.
    const spaced = /\s/.test(String(view.notes).trim());
    const words = spaced ? String(view.notes).split(/\s+/) : Array.from(String(view.notes));
    const noteLines = [];
    let current = "";
    words.forEach((word) => {
      const tried = current ? current + (spaced ? " " : "") + word : word;
      if (pen.measure(tried, 10, false) > W - M * 2 && current) { noteLines.push(current); current = word; }
      else current = tried;
    });
    if (current) noteLines.push(current);
    noteLines.slice(0, 4).forEach((lineText, i) => text(M, 86 - i * 13, lineText, 10, false, slate));
  }
  text(M, 56, w.thanks, 11, false, slate);
  // On Free every invoice carries a small line back to Simple Accountz; a paid plan can turn it off.
  if (view.brand !== false) brandFooter(pen, W, M, w.made);
  return pen.finish();
}

// Assembles pages of drawing commands into a PDF file. Objects: 1 catalog, 2 pages, 3 F1, 4 F2,
// then a page and its content for each page.
function assemblePdf(pages, W, H) {
  const objects = [];
  const kids = pages.map((_, i) => (5 + i * 2) + " 0 R").join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push("<< /Type /Pages /Kids [" + kids + "] /Count " + pages.length + " >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  pages.forEach((pageOps, i) => {
    const stream = pageOps.join("\n");
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + W + " " + H + "] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents " + (6 + i * 2) + " 0 R >>");
    objects.push("<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream");
  });
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += (i + 1) + " 0 obj\n" + body + "\nendobj\n";
  });
  const xref = out.length;
  out += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  offsets.forEach((offset) => { out += String(offset).padStart(10, "0") + " 00000 n \n"; });
  out += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return out;
}

function invoicePdfName(view) {
  const who = String(view.client || "client").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "client";
  return (view.number || "Invoice") + "-" + who + ".pdf";
}

// Bytes (one per character) to base64, in browsers and in Node.
function binaryToBase64(binary) {
  if (typeof btoa === "function") return btoa(binary);
  return Buffer.from(binary, "latin1").toString("base64");
}

// ---- Print page link (data rides in the #fragment, which never reaches a server) ----
function printLink(view, base) {
  const json = JSON.stringify(view);
  const utf8 = unescape(encodeURIComponent(json));
  const b64 = binaryToBase64(utf8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return (base || "https://simpleaccountz.com/print.html") + "#d=" + b64;
}

// ---- Updates from the assistant: the person's choice, kept with the books ----
// The updates job (server/digest.ts) reads this every hour and writes the update in these words.
const DIGEST_WORDS = {
 "en": {
  "subject": "Your Simple Accountz update",
  "tx": "{n} new bank transactions",
  "tx1": "1 new bank transaction",
  "flow": "{out} went out and {in} came in.",
  "balances": "Balances",
  "overdue": "{n} overdue invoices: {amt} owed to you.",
  "overdue1": "1 overdue invoice: {amt} owed to you.",
  "approve": "{n} timecards are waiting on your approval.",
  "approve1": "1 timecard is waiting on your approval.",
  "confirm": "{n} finished shifts have not been confirmed by the employee yet.",
  "confirm1": "1 finished shift has not been confirmed by the employee yet.",
  "pending": "pending",
  "did": "What your assistant did",
  "open": "Open Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "You chose these updates in Simple Accountz. Change or stop them under Settings, Updates from your assistant."
 },
 "es": {
  "subject": "Tu resumen de Simple Accountz",
  "tx": "{n} movimientos bancarios nuevos",
  "tx1": "1 movimiento bancario nuevo",
  "flow": "Salieron {out} y entraron {in}.",
  "balances": "Saldos",
  "overdue": "{n} facturas vencidas: te deben {amt}.",
  "overdue1": "1 factura vencida: te deben {amt}.",
  "approve": "{n} registros de horas esperan tu aprobación.",
  "approve1": "1 registro de horas espera tu aprobación.",
  "confirm": "{n} turnos terminados aún no fueron confirmados por el empleado.",
  "confirm1": "1 turno terminado aún no fue confirmado por el empleado.",
  "pending": "pendiente",
  "did": "Lo que hizo tu asistente",
  "open": "Abre Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Elegiste estos avisos en Simple Accountz. Cámbialos o desactívalos en Ajustes, Avisos de tu asistente."
 },
 "fr": {
  "subject": "Votre point Simple Accountz",
  "tx": "{n} nouvelles opérations bancaires",
  "tx1": "1 nouvelle opération bancaire",
  "flow": "{out} sont sortis et {in} sont entrés.",
  "balances": "Soldes",
  "overdue": "{n} factures en retard : {amt} vous est dû.",
  "overdue1": "1 facture en retard : {amt} vous est dû.",
  "approve": "{n} feuilles de temps attendent votre approbation.",
  "approve1": "1 feuille de temps attend votre approbation.",
  "confirm": "{n} services terminés n'ont pas encore été confirmés par l'employé.",
  "confirm1": "1 service terminé n'a pas encore été confirmé par l'employé.",
  "pending": "en attente",
  "did": "Ce qu’a fait votre assistant",
  "open": "Ouvrez Simple Accountz : https://simpleaccountz.com/app.html",
  "why": "Vous avez choisi ces nouvelles dans Simple Accountz. Modifiez-les ou arrêtez-les dans Réglages, Nouvelles de votre assistant."
 },
 "pt": {
  "subject": "Seu resumo da Simple Accountz",
  "tx": "{n} transações bancárias novas",
  "tx1": "1 transação bancária nova",
  "flow": "Saíram {out} e entraram {in}.",
  "balances": "Saldos",
  "overdue": "{n} faturas vencidas: devem {amt} a você.",
  "overdue1": "1 fatura vencida: devem {amt} a você.",
  "approve": "{n} registros de ponto aguardam sua aprovação.",
  "approve1": "1 registro de ponto aguarda sua aprovação.",
  "confirm": "{n} turnos encerrados ainda não foram confirmados pelo funcionário.",
  "confirm1": "1 turno encerrado ainda não foi confirmado pelo funcionário.",
  "pending": "pendente",
  "did": "O que seu assistente fez",
  "open": "Abra a Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Você escolheu estes avisos na Simple Accountz. Altere ou desligue em Ajustes, Avisos do seu assistente."
 },
 "de": {
  "subject": "Dein Simple Accountz-Überblick",
  "tx": "{n} neue Bankumsätze",
  "tx1": "1 neuer Bankumsatz",
  "flow": "{out} gingen raus, {in} kamen rein.",
  "balances": "Kontostände",
  "overdue": "{n} überfällige Rechnungen: dir werden {amt} geschuldet.",
  "overdue1": "1 überfällige Rechnung: dir werden {amt} geschuldet.",
  "approve": "{n} Zeitkarten warten auf deine Freigabe.",
  "approve1": "1 Zeitkarte wartet auf deine Freigabe.",
  "confirm": "{n} beendete Schichten wurden vom Mitarbeiter noch nicht bestätigt.",
  "confirm1": "1 beendete Schicht wurde vom Mitarbeiter noch nicht bestätigt.",
  "pending": "ausstehend",
  "did": "Was dein Assistent erledigt hat",
  "open": "Simple Accountz öffnen: https://simpleaccountz.com/app.html",
  "why": "Du hast diese Nachrichten in Simple Accountz gewählt. Ändere oder beende sie unter Einstellungen, Nachrichten von deinem Assistenten."
 },
 "zh": {
  "subject": "你的 Simple Accountz 动态",
  "tx": "{n} 笔新的银行交易",
  "tx1": "1 笔新的银行交易",
  "flow": "支出 {out}，收入 {in}。",
  "balances": "余额",
  "overdue": "{n} 张逾期发票：别人欠你 {amt}。",
  "overdue1": "1 张逾期发票：别人欠你 {amt}。",
  "approve": "{n} 张工时卡等待你批准。",
  "approve1": "1 张工时卡等待你批准。",
  "confirm": "{n} 个已结束的班次员工尚未确认。",
  "confirm1": "1 个已结束的班次员工尚未确认。",
  "pending": "待入账",
  "did": "助手为你做了什么",
  "open": "打开 Simple Accountz：https://simpleaccountz.com/app.html",
  "why": "这些通知是你在 Simple Accountz 中选择的。可在“设置 > 助手通知”中更改或关闭。"
 },
 "ja": {
  "subject": "Simple Accountz からのお知らせ",
  "tx": "新しい銀行取引 {n} 件",
  "tx1": "新しい銀行取引 1 件",
  "flow": "出金 {out}、入金 {in}。",
  "balances": "残高",
  "overdue": "期限超過の請求書 {n} 件：未収金 {amt}。",
  "overdue1": "期限超過の請求書 1 件：未収金 {amt}。",
  "approve": "承認待ちのタイムカードが {n} 件あります。",
  "approve1": "承認待ちのタイムカードが 1 件あります。",
  "confirm": "従業員がまだ確認していない終了済みシフトが {n} 件あります。",
  "confirm1": "従業員がまだ確認していない終了済みシフトが 1 件あります。",
  "pending": "保留中",
  "did": "アシスタントが行ったこと",
  "open": "Simple Accountz を開く：https://simpleaccountz.com/app.html",
  "why": "このお知らせは Simple Accountz で選択したものです。「設定」の「アシスタントからのお知らせ」で変更または停止できます。"
 },
 "ko": {
  "subject": "Simple Accountz 소식",
  "tx": "새 은행 거래 {n}건",
  "tx1": "새 은행 거래 1건",
  "flow": "나간 돈 {out}, 들어온 돈 {in}.",
  "balances": "잔액",
  "overdue": "연체된 청구서 {n}건: 받을 돈 {amt}.",
  "overdue1": "연체된 청구서 1건: 받을 돈 {amt}.",
  "approve": "승인을 기다리는 근무 기록이 {n}건 있어요.",
  "approve1": "승인을 기다리는 근무 기록이 1건 있어요.",
  "confirm": "직원이 아직 확인하지 않은 완료된 근무가 {n}건 있어요.",
  "confirm1": "직원이 아직 확인하지 않은 완료된 근무가 1건 있어요.",
  "pending": "대기 중",
  "did": "어시스턴트가 한 일",
  "open": "Simple Accountz 열기: https://simpleaccountz.com/app.html",
  "why": "Simple Accountz에서 이 소식을 선택하셨어요. 설정의 '어시스턴트 소식'에서 변경하거나 중지할 수 있어요."
 },
 "zh_Hant": {
  "subject": "你的 Simple Accountz 最新消息",
  "tx": "{n} 筆新的銀行交易",
  "tx1": "1 筆新的銀行交易",
  "flow": "支出 {out}，收入 {in}。",
  "balances": "餘額",
  "overdue": "{n} 張逾期發票：別人欠你 {amt}。",
  "overdue1": "1 張逾期發票：別人欠你 {amt}。",
  "approve": "{n} 張工時卡等待你核准。",
  "approve1": "1 張工時卡等待你核准。",
  "confirm": "{n} 個已結束的班次員工尚未確認。",
  "confirm1": "1 個已結束的班次員工尚未確認。",
  "pending": "待入帳",
  "did": "助理為你做了什麼",
  "open": "開啟 Simple Accountz：https://simpleaccountz.com/app.html",
  "why": "這些通知是你在 Simple Accountz 中選擇的。可在「設定 > 助理的最新消息」中變更或關閉。"
 },
 "it": {
  "subject": "Il tuo aggiornamento di Simple Accountz",
  "tx": "{n} nuovi movimenti bancari",
  "tx1": "1 nuovo movimento bancario",
  "flow": "Sono usciti {out} e sono entrati {in}.",
  "balances": "Saldi",
  "overdue": "{n} fatture scadute: ti devono {amt}.",
  "overdue1": "1 fattura scaduta: ti devono {amt}.",
  "approve": "{n} cartellini orari attendono la tua approvazione.",
  "approve1": "1 cartellino orario attende la tua approvazione.",
  "confirm": "{n} turni conclusi non sono ancora stati confermati dal dipendente.",
  "confirm1": "1 turno concluso non è ancora stato confermato dal dipendente.",
  "pending": "in sospeso",
  "did": "Cosa ha fatto il tuo assistente",
  "open": "Apri Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Hai scelto questi aggiornamenti in Simple Accountz. Modificali o disattivali in Impostazioni, Aggiornamenti dal tuo assistente."
 },
 "pl": {
  "subject": "Twoje podsumowanie Simple Accountz",
  "tx": "Nowe transakcje bankowe: {n}",
  "tx1": "1 nowa transakcja bankowa",
  "flow": "Wydano {out}, wpłynęło {in}.",
  "balances": "Salda",
  "overdue": "Faktury po terminie: {n}, należne Tobie {amt}.",
  "overdue1": "1 faktura po terminie: należne Tobie {amt}.",
  "approve": "Karty czasu pracy czekające na Twoje zatwierdzenie: {n}.",
  "approve1": "1 karta czasu pracy czeka na Twoje zatwierdzenie.",
  "confirm": "Zakończone zmiany niepotwierdzone jeszcze przez pracownika: {n}.",
  "confirm1": "1 zakończona zmiana nie została jeszcze potwierdzona przez pracownika.",
  "pending": "oczekuje",
  "did": "Co zrobił Twój asystent",
  "open": "Otwórz Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Te powiadomienia wybrano w Simple Accountz. Zmień je lub wyłącz w Ustawienia, Wiadomości od asystenta."
 },
 "tr": {
  "subject": "Simple Accountz güncellemeniz",
  "tx": "{n} yeni banka işlemi",
  "tx1": "1 yeni banka işlemi",
  "flow": "{out} çıktı ve {in} girdi.",
  "balances": "Bakiyeler",
  "overdue": "{n} gecikmiş fatura: size {amt} borçlu olunuyor.",
  "overdue1": "1 gecikmiş fatura: size {amt} borçlu olunuyor.",
  "approve": "{n} puantaj onayını bekliyor.",
  "approve1": "1 puantaj onayını bekliyor.",
  "confirm": "{n} tamamlanmış vardiya çalışan tarafından henüz onaylanmadı.",
  "confirm1": "1 tamamlanmış vardiya çalışan tarafından henüz onaylanmadı.",
  "pending": "beklemede",
  "did": "Asistanınızın yaptıkları",
  "open": "Simple Accountz'u açın: https://simpleaccountz.com/app.html",
  "why": "Bu güncellemeleri Simple Accountz'da siz seçtiniz. Ayarlar, Asistanınızdan güncellemeler bölümünden değiştirin veya durdurun."
 },
 "id": {
  "subject": "Kabar Simple Accountz Anda",
  "tx": "{n} transaksi bank baru",
  "tx1": "1 transaksi bank baru",
  "flow": "{out} keluar dan {in} masuk.",
  "balances": "Saldo",
  "overdue": "{n} faktur terlambat: {amt} terutang kepada Anda.",
  "overdue1": "1 faktur terlambat: {amt} terutang kepada Anda.",
  "approve": "{n} kartu waktu menunggu persetujuan Anda.",
  "approve1": "1 kartu waktu menunggu persetujuan Anda.",
  "confirm": "{n} giliran kerja yang selesai belum dikonfirmasi oleh karyawan.",
  "confirm1": "1 giliran kerja yang selesai belum dikonfirmasi oleh karyawan.",
  "pending": "tertunda",
  "did": "Yang dilakukan asisten Anda",
  "open": "Buka Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Anda memilih kabar ini di Simple Accountz. Ubah atau hentikan di Pengaturan, Kabar dari asisten Anda."
 },
 "vi": {
  "subject": "Cập nhật Simple Accountz của bạn",
  "tx": "{n} giao dịch ngân hàng mới",
  "tx1": "1 giao dịch ngân hàng mới",
  "flow": "Đã chi {out} và đã nhận {in}.",
  "balances": "Số dư",
  "overdue": "{n} hóa đơn quá hạn: người khác nợ bạn {amt}.",
  "overdue1": "1 hóa đơn quá hạn: người khác nợ bạn {amt}.",
  "approve": "{n} thẻ chấm công đang chờ bạn duyệt.",
  "approve1": "1 thẻ chấm công đang chờ bạn duyệt.",
  "confirm": "{n} ca đã kết thúc chưa được nhân viên xác nhận.",
  "confirm1": "1 ca đã kết thúc chưa được nhân viên xác nhận.",
  "pending": "đang chờ xử lý",
  "did": "Những gì trợ lý đã làm",
  "open": "Mở Simple Accountz: https://simpleaccountz.com/app.html",
  "why": "Bạn đã chọn nhận các cập nhật này trong Simple Accountz. Thay đổi hoặc dừng trong Cài đặt, Cập nhật từ trợ lý của bạn."
 },
 "hi": {
  "subject": "आपका Simple Accountz अपडेट",
  "tx": "{n} नए बैंक लेन-देन",
  "tx1": "1 नया बैंक लेन-देन",
  "flow": "{out} गया और {in} आया।",
  "balances": "बैलेंस",
  "overdue": "{n} इनवॉइस की तारीख निकल गई: आपको {amt} मिलना है।",
  "overdue1": "1 इनवॉइस की तारीख निकल गई: आपको {amt} मिलना है।",
  "approve": "{n} टाइमकार्ड आपकी मंज़ूरी का इंतज़ार कर रहे हैं।",
  "approve1": "1 टाइमकार्ड आपकी मंज़ूरी का इंतज़ार कर रहा है।",
  "confirm": "{n} पूरी हुई शिफ़्ट की कर्मचारी ने अभी पुष्टि नहीं की है।",
  "confirm1": "1 पूरी हुई शिफ़्ट की कर्मचारी ने अभी पुष्टि नहीं की है।",
  "pending": "लंबित",
  "did": "आपके असिस्टेंट ने क्या किया",
  "open": "Simple Accountz खोलें: https://simpleaccountz.com/app.html",
  "why": "आपने ये अपडेट Simple Accountz में चुने हैं। इन्हें सेटिंग्स, आपके असिस्टेंट से अपडेट में बदलें या बंद करें।"
 }
};
const NOTIFY_FREQUENCIES = ["instant", "daily", "weekly"];

// Updates saved before a sentence existed would send that sentence in English.
function digestWordsMissing(n) {
  return !!n && (n.push || n.email) && Object.keys(DIGEST_WORDS.en).some((k) => !(n.words && n.words[k]));
}

function digestWords(lang) { return Object.assign({}, DIGEST_WORDS.en, DIGEST_WORDS[lang] || {}); }

function cleanNotifyPrefs(raw) {
  const n = raw && typeof raw === "object" ? raw : {};
  const words = {};
  if (n.words && typeof n.words === "object") Object.keys(DIGEST_WORDS.en).forEach((k) => { if (typeof n.words[k] === "string") words[k] = n.words[k].replace(/[<>]/g, "").slice(0, 300); });
  return {
    push: n.push === true, email: n.email === true,
    frequency: NOTIFY_FREQUENCIES.indexOf(n.frequency) !== -1 ? n.frequency : "daily",
    hour: Number.isInteger(n.hour) && n.hour >= 0 && n.hour <= 23 ? n.hour : 8,
    tz: String(n.tz || "").slice(0, 64), locale: LOCALE_SHAPE.test(String(n.locale || "")) ? n.locale : "en-US",
    words, updated: Number(n.updated) || 0
  };
}

function cleanDeskRow(row, kind) {
  if (!row || typeof row.id !== "string" || !row.id) return null;
  const id = row.id.slice(0, 40);
  if (kind === "rule") {
    const match = String(row.match || "").trim().slice(0, 40);
    const category = String(row.category || "").trim().slice(0, 40);
    if (!match || !category) return null;
    return { id, match, category, tag: String(row.tag || "").trim().slice(0, 40) };
  }
  if (kind === "stock") {
    const sku = String(row.sku || "").trim().slice(0, 40);
    if (!sku || !Number.isSafeInteger(row.qty) || row.qty < 0) return null;
    return {
      id, sku, name: String(row.name || sku).slice(0, 80), qty: row.qty,
      location: String(row.location || "").slice(0, 40), lot: String(row.lot || "").slice(0, 40),
      reorderAt: Number.isSafeInteger(row.reorderAt) && row.reorderAt >= 0 ? row.reorderAt : 0
    };
  }
  if (kind === "item") {
    const name = deskText(row.name, 80);
    if (!name || !Number.isSafeInteger(row.rateMinor) || row.rateMinor < 0 || row.rateMinor >= 1e12) return null;
    return { id, name, rateMinor: row.rateMinor, unit: deskText(row.unit, 20), kind: row.kind === "goods" ? "goods" : "service", sku: deskText(row.sku, 40), currency: String(row.currency || "").slice(0, 8) };
  }
  if (kind === "gig") {
    const title = deskText(row.title, 80);
    const client = deskText(row.client, 80);
    if (!title || !client || !Number.isSafeInteger(row.feeMinor) || row.feeMinor <= 0 || row.feeMinor >= 1e12) return null;
    const email = deskText(row.email, 200).toLowerCase();
    return {
      id, title, client, email: /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(email) ? email : "",
      kind: GIG_KINDS[row.kind] ? row.kind : "show", date: isIso(row.date) ? row.date : "", venue: deskText(row.venue, 80),
      feeMinor: row.feeMinor,
      depositMinor: Number.isSafeInteger(row.depositMinor) && row.depositMinor > 0 && row.depositMinor < row.feeMinor ? row.depositMinor : 0,
      currency: String(row.currency || "").slice(0, 8), artist: deskText(row.artist, 80),
      splitBps: Number.isSafeInteger(row.splitBps) && row.splitBps > 0 && row.splitBps <= 10000 ? row.splitBps : 0,
      status: GIG_STATUSES.indexOf(row.status) !== -1 ? row.status : "booked", docId: String(row.docId || "").slice(0, 60),
      artistPaid: row.artistPaid === true, ref: deskText(row.ref, 40), notes: deskText(row.notes, 300)
    };
  }
  if (kind === "po") {
    const vendor = deskText(row.vendor || row.name, 80);
    if (!vendor || !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0) return null;
    const status = row.status === "sent" || row.status === "received" ? row.status : "draft";
    return { id, vendor, amountMinor: row.amountMinor, currency: String(row.currency || "").slice(0, 8), status, needed: isIso(row.needed) ? row.needed : "", note: deskText(row.note, 120) };
  }
  if (kind === "seat") {
    const made = bookkeeperSeat(Object.assign({}, row, { id }));
    if (!made.ok) return null;
    return { id, name: made.seat.name, email: made.seat.email, role: "bookkeeper" };
  }
  if (kind === "plan") {
    const planName = deskText(row.name, 80);
    if (!planName || !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0 || !isIso(row.anchor)) return null;
    const every = row.every === "week" || row.every === "year" ? row.every : "month";
    return { id, name: planName, amountMinor: row.amountMinor, currency: String(row.currency || "").slice(0, 8), every, anchor: row.anchor, active: row.active !== false };
  }
  if (kind === "rate") {
    const code = String(row.code || "").trim().slice(0, 8).toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !Number.isSafeInteger(row.num) || !Number.isSafeInteger(row.den) || row.num < 0 || row.den <= 0) return null;
    return { id, code, num: row.num, den: row.den };
  }
  const name = String(row.name || "").trim().slice(0, 80);
  if (!name || !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0) return null;
  // A bill repeats weekly, monthly, or yearly, or is due once ("").
  if (BILL_REPEATS.indexOf(row.every) === -1) return null;
  if (!isIso(row.next)) return null;
  const bill = { id, name, amountMinor: row.amountMinor, currency: String(row.currency || "").slice(0, 8), every: row.every, next: row.next };
  const category = deskText(row.category, 40);
  if (category) bill.category = category;
  if (row.every === "" && isIso(row.paidOn)) bill.paidOn = row.paidOn;
  const note = deskText(row.note, 120);
  if (note) bill.note = note;
  if (row.holder === "personal" || row.holder === "business") bill.holder = row.holder;
  return bill;
}

function deskText(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// Room for years of bookings, bills, and stock: past this, a new row would be dropped without a word.
const DESK_MAX = 2000;
function cleanDeskList(list, kind) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map((row) => cleanDeskRow(row, kind)).filter((row) => {
    if (!row || seen[row.id]) return false;
    seen[row.id] = true;
    return true;
  }).slice(0, DESK_MAX);
}

function cleanDesk(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    rules: cleanDeskList(src.rules, "rule"),
    stock: cleanDeskList(src.stock, "stock"),
    bills: cleanDeskList(src.bills, "bill"),
    items: cleanDeskList(src.items, "item"),
    gigs: cleanDeskList(src.gigs, "gig"),
    pos: cleanDeskList(src.pos, "po"),
    seats: cleanDeskList(src.seats, "seat"),
    plans: cleanDeskList(src.plans, "plan"),
    rates: cleanDeskList(src.rates, "rate"),
    updated: Number.isSafeInteger(src.updated) ? src.updated : 0
  };
}

// Every desk list leaves out what either device deleted, so a deleted row never comes back.
function deskWithout(raw, deleted) {
  const d = cleanDesk(raw);
  const out = { updated: d.updated };
  DESK_LISTS.forEach((key) => { out[key] = withoutDeleted(d[key], deleted); });
  return out;
}

function mergeDesk(a, b) {
  const left = cleanDesk(a);
  const right = cleanDesk(b);
  const preferRight = right.updated >= left.updated;
  const pick = (x, y) => {
    const map = {};
    x.forEach((item) => { map[item.id] = item; });
    y.forEach((item) => { if (!map[item.id] || preferRight) map[item.id] = item; });
    return Object.keys(map).map((id) => map[id]).slice(0, DESK_MAX);
  };
  return cleanDesk({
    rules: pick(left.rules, right.rules),
    stock: pick(left.stock, right.stock),
    bills: pick(left.bills, right.bills),
    items: pick(left.items, right.items),
    gigs: pick(left.gigs, right.gigs),
    pos: pick(left.pos, right.pos),
    seats: pick(left.seats, right.seats),
    plans: pick(left.plans, right.plans),
    rates: pick(left.rates, right.rates),
    updated: Math.max(left.updated, right.updated)
  });
}

// ---- Desk lists ----
const DESK_LISTS = ["rules", "stock", "bills", "items", "gigs", "pos", "seats", "plans", "rates"];
const BILL_REPEATS = ["", "week", "month", "year"];

// A whole amount as the plain number a money box takes ("1250.00"), in the currency's own decimals.
function minorText(minor, currency) {
  if (!Number.isSafeInteger(minor)) return "";
  const exp = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  const neg = minor < 0;
  const digits = String(Math.abs(minor)).padStart(exp + 1, "0");
  const text = exp ? digits.slice(0, -exp) + "." + digits.slice(-exp) : digits;
  return (neg ? "-" : "") + text;
}

// ---- Products and services: what a business sells, ready to drop onto an invoice ----
function newItem(fields, currency) {
  const f = fields || {};
  const row = cleanDeskRow({ id: f.id || uniqueId("item"), name: f.name, rateMinor: f.rateMinor, unit: f.unit, kind: f.kind, sku: f.sku, currency: currency || f.currency }, "item");
  if (!deskText(f.name, 80)) return { ok: false, error: "name" };
  if (!row) return { ok: false, error: "rate" };
  return { ok: true, item: row };
}

// ---- Bookings: the shows, songs, sessions, and licenses an artist is paid for ----
// A label or agency can book for its artists: the artist's name and their share of the fee are kept
// with the booking, so what each artist is owed is always one tap away.
const GIG_KINDS = {
  show: "Show or performance", song: "Song, feature, or beat", session: "Studio session",
  license: "License or sync placement", appearance: "Appearance or DJ set", other: "Other booking"
};
const GIG_STATUSES = ["booked", "played", "cancelled"];
const GIG_STATE_WORDS = { upcoming: "Coming up", to_invoice: "Ready to invoice", invoiced: "Invoiced, not paid yet", paid: "Paid", cancelled: "Cancelled" };

function newGig(fields, currency) {
  const f = fields || {};
  if (!deskText(f.title, 80)) return { ok: false, error: "title" };
  if (!deskText(f.client, 80)) return { ok: false, error: "client" };
  if (!Number.isSafeInteger(f.feeMinor) || f.feeMinor <= 0) return { ok: false, error: "fee" };
  if (f.depositMinor != null && (!Number.isSafeInteger(f.depositMinor) || f.depositMinor < 0 || f.depositMinor >= f.feeMinor)) return { ok: false, error: "deposit" };
  if (f.splitBps != null && (!Number.isSafeInteger(f.splitBps) || f.splitBps < 0 || f.splitBps > 10000)) return { ok: false, error: "split" };
  const gig = cleanDeskRow(Object.assign({}, f, { id: f.id || uniqueId("gig"), currency: currency || f.currency }), "gig");
  return gig ? { ok: true, gig } : { ok: false, error: "fee" };
}

function gigDocPaid(doc) {
  return !!doc && doc.type === "invoice" && (doc.stored === "paid" || (OPEN_STORED.indexOf(doc.stored) !== -1 && balanceOf(doc) === 0));
}

// Where a booking stands: its invoice (if any) decides, then its date.
function gigState(gig, docs, today) {
  if (!gig) return "upcoming";
  if (gig.status === "cancelled") return "cancelled";
  const day = isIso(today) ? today : todayIso();
  const doc = gig.docId ? (Array.isArray(docs) ? docs : []).find((d) => d && d.id === gig.docId) : null;
  if (doc && doc.stored !== "void") return gigDocPaid(doc) ? "paid" : "invoiced";
  if (gig.status === "played" || (gig.date && gig.date < day)) return "to_invoice";
  return "upcoming";
}

// What the artist (or the artist on a label's books) gets from a booking.
function artistShare(gig) {
  if (!gig || !gig.artist || !gig.splitBps) return 0;
  return Math.floor((gig.feeMinor * gig.splitBps) / 10000);
}

// The invoice a booking becomes: billed to whoever booked it, for the fee less any deposit already paid.
function gigInvoice(gig, currency) {
  if (!gig) return null;
  const cur = gig.currency || currency || "";
  const balance = gig.feeMinor - (gig.depositMinor || 0);
  const what = (GIG_KINDS[gig.kind] || GIG_KINDS.other).split(",")[0].split(" or ")[0];
  const parts = [what + ": " + gig.title];
  if (gig.artist) parts.push("by " + gig.artist);
  if (gig.venue) parts.push("at " + gig.venue);
  if (gig.date) parts.push("on " + gig.date);
  const notes = gig.depositMinor
    ? "Deposit of " + formatMoney(gig.depositMinor, cur) + " already received, so this invoice is for the balance of the " + formatMoney(gig.feeMinor, cur) + " fee."
    : "";
  return {
    client: gig.client, email: gig.email || "", desc: parts.join(" ").slice(0, 120), qty: "1",
    rateMinor: balance, rate: minorText(balance, cur), po: gig.ref || "", notes: (notes + (gig.notes ? (notes ? " " : "") + gig.notes : "")).slice(0, 400)
  };
}

function gigSummary(gigs, docs, today, currency) {
  const out = { upcoming: { n: 0, minor: 0 }, to_invoice: { n: 0, minor: 0 }, invoiced: { n: 0, minor: 0 }, paid: { n: 0, minor: 0 }, cancelled: { n: 0, minor: 0 }, artists: [] };
  const byArtist = {};
  (Array.isArray(gigs) ? gigs : []).forEach((gig) => {
    if (!gig || (currency && gig.currency && gig.currency !== currency)) return;
    const state = gigState(gig, docs, today);
    out[state].n += 1;
    out[state].minor += gig.feeMinor;
    if (gig.artist && state !== "cancelled") {
      const key = gig.artist.toLowerCase();
      const a = byArtist[key] || (byArtist[key] = { artist: gig.artist, bookings: 0, feesMinor: 0, shareMinor: 0, unpaidShareMinor: 0 });
      a.bookings += 1;
      a.feesMinor += gig.feeMinor;
      a.shareMinor += artistShare(gig);
      if (!gig.artistPaid && state === "paid") a.unpaidShareMinor += artistShare(gig);
    }
  });
  out.artists = Object.keys(byArtist).map((k) => byArtist[k]).sort((a, b) => b.feesMinor - a.feesMinor);
  return out;
}

// ---- Bills you pay yourself ----
// Simple Accountz never pays a bill or moves money: it reminds you, and records the payment you made.
const BILL_STATE_WORDS = { overdue: "Overdue", due_soon: "Due this week", scheduled: "Scheduled", paid: "Paid" };

function newBill(fields, currency, today) {
  const f = fields || {};
  if (!deskText(f.name, 80)) return { ok: false, error: "name" };
  if (!Number.isSafeInteger(f.amountMinor) || f.amountMinor <= 0) return { ok: false, error: "amount" };
  const every = BILL_REPEATS.indexOf(f.every) !== -1 ? f.every : "";
  const due = isIso(f.next) ? f.next : (isIso(today) ? today : todayIso());
  const bill = cleanDeskRow({ id: f.id || uniqueId("bill"), name: f.name, amountMinor: f.amountMinor, currency: currency || f.currency, every, next: due, category: f.category, note: f.note, holder: f.holder }, "bill");
  return bill ? { ok: true, bill } : { ok: false, error: "amount" };
}

function billState(bill, today) {
  const day = isIso(today) ? today : todayIso();
  if (!bill) return "scheduled";
  if (bill.paidOn && !bill.every) return "paid";
  if (bill.next < day) return "overdue";
  if (bill.next <= shiftDate(day, 7)) return "due_soon";
  return "scheduled";
}

// Marking a bill paid: a repeating bill moves to its next due date; a one-time bill is done.
// The expense is what goes into the books for the payment you already made yourself.
function payBill(bill, today) {
  if (!bill || (bill.paidOn && !bill.every)) return null;
  const day = isIso(today) ? today : todayIso();
  const next = Object.assign({}, bill);
  if (bill.every === "week") next.next = shiftDate(bill.next, 7);
  else if (bill.every === "month") next.next = addMonthsIso(bill.next, 1);
  else if (bill.every === "year") next.next = addMonthsIso(bill.next, 12);
  else next.paidOn = day;
  return {
    bill: next,
    expense: { date: day, name: bill.name, amountMinor: bill.amountMinor, currency: bill.currency, category: bill.category || "Bills and utilities", memo: "Bill paid" + (bill.note ? ": " + bill.note : "") }
  };
}

function billsSummary(bills, today, currency) {
  const out = { overdue: { n: 0, minor: 0 }, due_soon: { n: 0, minor: 0 }, scheduled: { n: 0, minor: 0 }, paid: { n: 0, minor: 0 }, owedMinor: 0 };
  (Array.isArray(bills) ? bills : []).forEach((bill) => {
    if (!bill || (currency && bill.currency && bill.currency !== currency)) return;
    const state = billState(bill, today);
    out[state].n += 1;
    out[state].minor += bill.amountMinor;
    if (state !== "paid") out.owedMinor += bill.amountMinor;
  });
  return out;
}

// ---- Funding summary ----
// The numbers a bank or lender asks for first, from the books as they stand: the last twelve months
// of money in and out, what customers owe, cash, and what is owed. Simple Accountz does not lend or
// apply for loans; this is a page to take to a lender of your choosing.
function fundingSummary(input, today, currency) {
  const src = input || {};
  const day = isIso(today) ? today : todayIso();
  const start = shiftDate(day, -364);
  let income = 0;
  let expense = 0;
  const months = {};
  (Array.isArray(src.transactions) ? src.transactions : []).forEach((tx) => {
    if (!tx || (currency && tx.currency !== currency) || !Number.isSafeInteger(tx.amountMinor)) return;
    const date = String(tx.date || "");
    if (date < start || date > day) return;
    if (tx.kind === "in") { income += tx.amountMinor; months[date.slice(0, 7)] = true; }
    else if (tx.kind === "refund") income -= tx.amountMinor;
    else if (tx.kind === "out") expense += tx.amountMinor;
  });
  const aging = invoiceAging(src.docs || [], day, currency);
  const sheet = balanceSheet(src.accounts || [], src.docs || [], src.bills || [], currency);
  const profit = income - expense;
  return {
    start, end: day, currency: currency || "",
    incomeMinor: income, expenseMinor: expense, profitMinor: profit,
    monthlyIncomeMinor: Math.round(income / 12), monthsWithIncome: Object.keys(months).length,
    marginPct: income > 0 ? Math.round((profit * 1000) / income) / 10 : null,
    arMinor: aging.current + aging.d30 + aging.d60 + aging.d90 + aging.over,
    late30Minor: aging.d60 + aging.d90 + aging.over,
    cashMinor: sheet.cash, owedMinor: sheet.liabilities, netWorthMinor: sheet.equity
  };
}

function emptyBooks() {
  return {
    version: 1,
    businessName: "",
    accountKind: "business",
    docs: [],
    business: [],
    personal: [],
    uploads: [],
    autoMode: true,
    autoHandled: [],
    autoSkip: [],
    deleted: {},
    activity: [],
    budgets: cleanBudgets(null),
    itinerary: [],
    jobs: [],
    payPeople: [],
    payRuns: [],
    timePunches: [],
    timeOff: [],
    timeSettings: cleanTimeSettings(null),
    paySettings: cleanPaySettings(null),
    notifyPrefs: cleanNotifyPrefs(null),
    stripe: cleanStripe(null),
    desk: cleanDesk(null)
  };
}

function serializeBooks(state) {
  const base = emptyBooks();
  const s = state || {};
  return JSON.stringify({
    version: 1,
    businessName: String(s.businessName || ""),
    accountKind: ACCOUNT_KINDS.indexOf(s.accountKind) !== -1 ? s.accountKind : base.accountKind,
    docs: Array.isArray(s.docs) ? s.docs : [],
    business: Array.isArray(s.business) ? s.business : [],
    personal: Array.isArray(s.personal) ? s.personal : [],
    uploads: Array.isArray(s.uploads) ? s.uploads : [],
    autoMode: s.autoMode !== false,
    autoHandled: Array.isArray(s.autoHandled) ? s.autoHandled : [],
    autoSkip: Array.isArray(s.autoSkip) ? s.autoSkip : [],
    deleted: cleanDeleted(s.deleted),
    activity: cleanActivity(s.activity),
    budgets: cleanBudgets(s.budgets),
    itinerary: cleanItinerary(s.itinerary),
    jobs: cleanJobs(s.jobs),
    payPeople: cleanPayPeople(s.payPeople),
    payRuns: cleanPayRuns(s.payRuns),
    timePunches: cleanTimePunches(s.timePunches),
    timeOff: cleanTimeOff(s.timeOff),
    timeSettings: cleanTimeSettings(s.timeSettings),
    paySettings: cleanPaySettings(s.paySettings),
    notifyPrefs: cleanNotifyPrefs(s.notifyPrefs),
    stripe: cleanStripe(s.stripe),
    desk: cleanDesk(s.desk)
  });
}

// A deleted invoice or estimate leaves nothing behind. The payments and refunds it recorded go with it,
// and are remembered as deleted so no other device brings them back. Money that came in on its own (a bank
// deposit, a Stripe payout, an income line typed by hand) is real and stays, but no longer counts as that
// invoice's payment or carries its tax. Its activity lines go, and a booking that pointed at it lets go.
function forgetDeletedDocs(books) {
  const b = books || {};
  const deleted = Object.assign({}, b.deleted || {});
  const live = {};
  (Array.isArray(b.docs) ? b.docs : []).forEach((doc) => { if (doc && doc.id) live[doc.id] = true; });
  const gone = (id) => typeof id === "string" && !!id && Object.prototype.hasOwnProperty.call(deleted, id) && !live[id];
  const own = (tx) => {
    const id = String(tx.id || "");
    return id.indexOf("pay-" + tx.invoiceId) === 0 || id.indexOf("refund-" + tx.invoiceId) === 0;
  };
  const clean = (list) => {
    const out = [];
    (Array.isArray(list) ? list : []).forEach((tx) => {
      if (!tx || !gone(tx.invoiceId)) { out.push(tx); return; }
      if (own(tx)) { deleted[tx.id] = deleted[tx.invoiceId]; return; }
      const copy = Object.assign({}, tx);
      delete copy.invoiceId;
      delete copy.taxMinor;
      delete copy.totalMinor;
      out.push(copy);
    });
    return out;
  };
  const out = Object.assign({}, b, {
    docs: (Array.isArray(b.docs) ? b.docs : []).filter((doc) => !doc || !Object.prototype.hasOwnProperty.call(deleted, doc.id)),
    business: clean(b.business),
    personal: clean(b.personal),
    activity: (Array.isArray(b.activity) ? b.activity : []).filter((item) => !item || !gone(item.docId)),
    deleted
  });
  if (b.desk && Array.isArray(b.desk.gigs)) {
    out.desk = Object.assign({}, b.desk, { gigs: b.desk.gigs.map((g) => (g && gone(g.docId) ? Object.assign({}, g, { docId: "" }) : g)) });
  }
  return out;
}

function restoreBooks(text) {
  const base = emptyBooks();
  if (!text) return base;
  let raw;
  try { raw = JSON.parse(text); } catch (error) { return base; }
  if (!raw || typeof raw !== "object" || raw.version !== 1) return base;
  const arr = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
  return forgetDeletedDocs({
    version: 1,
    businessName: typeof raw.businessName === "string" ? raw.businessName.slice(0, 80) : "",
    accountKind: ACCOUNT_KINDS.indexOf(raw.accountKind) !== -1 ? raw.accountKind : "business",
    docs: arr(raw.docs).filter((doc) => typeof doc.id === "string" && typeof doc.type === "string"),
    business: arr(raw.business).filter((tx) => typeof tx.id === "string" && Number.isSafeInteger(tx.amountMinor)),
    personal: arr(raw.personal).filter((tx) => typeof tx.id === "string" && Number.isSafeInteger(tx.amountMinor)),
    uploads: arr(raw.uploads),
    autoMode: raw.autoMode !== false,
    autoHandled: Array.isArray(raw.autoHandled) ? raw.autoHandled.filter((item) => typeof item === "string") : [],
    autoSkip: Array.isArray(raw.autoSkip) ? raw.autoSkip.filter((item) => typeof item === "string") : [],
    deleted: cleanDeleted(raw.deleted),
    activity: cleanActivity(raw.activity),
    budgets: cleanBudgets(raw.budgets),
    itinerary: cleanItinerary(raw.itinerary),
    jobs: cleanJobs(raw.jobs),
    payPeople: cleanPayPeople(raw.payPeople),
    payRuns: cleanPayRuns(raw.payRuns),
    timePunches: withoutPeople(cleanTimePunches(raw.timePunches), cleanDeleted(raw.deleted)),
    timeOff: withoutPeople(cleanTimeOff(raw.timeOff), cleanDeleted(raw.deleted)),
    timeSettings: cleanTimeSettings(raw.timeSettings),
    paySettings: cleanPaySettings(raw.paySettings),
    notifyPrefs: cleanNotifyPrefs(raw.notifyPrefs),
    stripe: cleanStripe(raw.stripe),
    desk: cleanDesk(raw.desk)
  });
}

// ---- Stripe: the business's own Stripe account, linked with Stripe Connect ----
// Kept with the books, so every device knows: the key that proves this person to the helper
// service (server/helpers.ts), whether invoices carry a Pay by card link, and what was brought in.
const STRIPE_KEY_RE = /^[0-9a-f]{64}$/;
function cleanStripe(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const key = STRIPE_KEY_RE.test(String(r.stripeKey || "")) ? String(r.stripeKey) : "";
  const num = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
  const seen = {};
  const payouts = [];
  (Array.isArray(r.payouts) ? r.payouts : []).forEach((p) => {
    if (!p || payouts.length >= 60 || !/^txn_[A-Za-z0-9]+$/.test(String(p.id)) || seen[p.id]) return;
    if (!Number.isSafeInteger(p.amountMinor) || p.amountMinor <= 0 || !/^[A-Z]{3}$/.test(String(p.currency)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(p.date))) return;
    seen[p.id] = true;
    payouts.push({ id: p.id, amountMinor: p.amountMinor, currency: p.currency, date: p.date });
  });
  return {
    stripeKey: key,
    connected: r.connected === true && !!key,
    name: String(r.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80),
    payLinks: r.payLinks !== false,
    importedAt: num(r.importedAt),
    updated: num(r.updated),
    payouts
  };
}

// The newer choice wins, and payouts seen on either device are kept.
function mergeStripe(mine, theirs) {
  const a = cleanStripe(mine);
  const b = cleanStripe(theirs);
  const newer = b.updated > a.updated ? b : a;
  return cleanStripe(Object.assign({}, newer, { payouts: newer.payouts.concat(a.payouts, b.payouts) }));
}

// Stripe's activity as entries in the books: a card payment is income (and Stripe's fee on it an
// expense under Fees), a refund is a refund, and Stripe's own fees are expenses. Each keeps Stripe's
// id, so nothing comes in twice and a deleted entry stays deleted.
function stripeBookEntries(events) {
  const out = [];
  (Array.isArray(events) ? events : []).forEach((e) => {
    if (!e || !/^txn_[A-Za-z0-9]+$/.test(String(e.id)) || !/^[A-Z]{3}$/.test(String(e.currency)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(e.date))) return;
    const amount = Number(e.amountMinor);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= 1e12) return;
    const name = String(e.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80);
    const base = { date: e.date, currency: e.currency, accountId: "stripe", bank: "Stripe" };
    if (e.kind === "payment") {
      const pay = Object.assign({ id: "stripe-" + e.id, kind: "in", amountMinor: amount, name: name || "Stripe payment" }, base);
      if (e.doc) pay.stripeDoc = String(e.doc).slice(0, 80);
      if (e.number) pay.stripeNumber = String(e.number).slice(0, 40);
      out.push(pay);
      const fee = Number(e.feeMinor);
      if (Number.isSafeInteger(fee) && fee > 0 && fee < amount) out.push(Object.assign({ id: "stripe-fee-" + e.id, kind: "out", amountMinor: fee, name: "Stripe fees", category: "Fees" }, base));
    } else if (e.kind === "refund") {
      out.push(Object.assign({ id: "stripe-" + e.id, kind: "refund", amountMinor: amount, name: name || "Stripe refund" }, base));
    } else if (e.kind === "fee") {
      out.push(Object.assign({ id: "stripe-" + e.id, kind: "out", amountMinor: amount, name: name || "Stripe fees", category: "Fees" }, base));
    }
  });
  return out;
}

// A card payment made through an invoice's Pay by card link marks that invoice paid (or partly).
function linkStripePayments(docs, transactions, today) {
  let nextDocs = Array.isArray(docs) ? docs.slice() : [];
  let nextTx = Array.isArray(transactions) ? transactions.slice() : [];
  const matched = [];
  nextTx.filter((tx) => tx && tx.kind === "in" && tx.accountId === "stripe" && !tx.invoiceId && (tx.stripeDoc || tx.stripeNumber)).forEach((tx) => {
    const invoices = nextDocs.filter((d) => d && d.type === "invoice" && d.currency === tx.currency);
    const doc = (tx.stripeDoc && invoices.find((d) => d.id === tx.stripeDoc)) || (tx.stripeNumber && invoices.find((d) => d.number === tx.stripeNumber));
    if (!doc || !isOpenInvoice(doc) || tx.amountMinor > balanceOf(doc)) return;
    const calc = calculateDocument(doc);
    nextDocs = applyDepositMatch(nextDocs, doc.id, tx.amountMinor, today);
    nextTx = linkDeposit(nextTx, tx.id, doc.id, calc.ok ? calc : null);
    matched.push({ txId: tx.id, invoiceId: doc.id, number: doc.number || "", amountMinor: tx.amountMinor, currency: tx.currency });
  });
  return { docs: nextDocs, transactions: nextTx, matched };
}

// Stripe paying out to the bank is money moving between your own accounts, not new income:
// the bank's "STRIPE" deposit for that payout becomes a transfer, so the sale is counted once.
function markPayouts(transactions, payouts) {
  const list = Array.isArray(transactions) ? transactions : [];
  const all = Array.isArray(payouts) ? payouts : [];
  const used = {};
  list.forEach((tx) => { if (tx && tx.payoutId) used[tx.payoutId] = true; });
  let changed = 0;
  const next = list.map((tx) => {
    if (!tx || tx.kind !== "in" || !isBankTx(tx) || tx.invoiceId || !/stripe/i.test(String(tx.name || ""))) return tx;
    const p = all.find((po) => po && !used[po.id] && po.amountMinor === tx.amountMinor && po.currency === tx.currency && daysApart(po.date, tx.date) <= 4);
    if (!p) return tx;
    used[p.id] = true;
    changed += 1;
    return Object.assign({}, tx, { kind: "transfer", payoutId: p.id, transferFrom: "Stripe" });
  });
  return { transactions: changed ? next : list, changed };
}

// A payment from checking onto the person's own card, or a move into savings, is not spending
// and not income. A fee or a charge keeps its name and is not treated as that move.
function looksLikeOwnMove(name) {
  const text = String(name || "");
  if (/\b(fee|charge|interest)\b/i.test(text)) return false;
  return /\b(payment thank you|credit card payment|card payment|autopay|online transfer|transfer to|transfer from|to savings|from savings|savings transfer)\b/i.test(text);
}

function suggestOwnTransfers(transactions) {
  const ids = [];
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || typeof tx.id !== "string" || tx.invoiceId || tx.mileage) return;
    if (tx.kind !== "in" && tx.kind !== "out") return;
    if (looksLikeOwnMove(tx.name)) ids.push(tx.id);
  });
  return ids;
}

// Marks one line as a transfer, and the matching opposite line when that one is a move too.
// Nothing is sent to a bank.
function markOwnTransfer(transactions, id) {
  const list = (Array.isArray(transactions) ? transactions : []).map((tx) => Object.assign({}, tx));
  const at = list.findIndex((tx) => tx && tx.id === id);
  if (at === -1) return { transactions: list, marked: 0, movesMoney: false, reason: "missing" };
  const tx = list[at];
  if ((tx.kind !== "in" && tx.kind !== "out") || tx.invoiceId || tx.mileage) {
    return { transactions: list, marked: 0, movesMoney: false, reason: "not_move" };
  }
  const side = tx.kind;
  list[at] = Object.assign({}, tx, { kind: "transfer", transferSide: side, transferFrom: "own" });
  let marked = 1;
  const pair = list.findIndex((other, index) => index !== at && other && other.kind === (side === "out" ? "in" : "out")
    && other.amountMinor === tx.amountMinor && other.currency === tx.currency && !other.invoiceId && !other.mileage
    && looksLikeOwnMove(other.name) && daysApart(other.date, tx.date) <= 3);
  if (pair !== -1) {
    const other = list[pair];
    list[pair] = Object.assign({}, other, { kind: "transfer", transferSide: other.kind, transferFrom: "own" });
    marked = 2;
  }
  return { transactions: list, marked, movesMoney: false };
}

function applyOwnTransfers(transactions) {
  let next = Array.isArray(transactions) ? transactions.slice() : [];
  const ids = suggestOwnTransfers(next);
  let marked = 0;
  ids.forEach((id) => {
    const step = markOwnTransfer(next, id);
    if (step.marked) { next = step.transactions; marked += step.marked; }
  });
  return { transactions: next, marked, movesMoney: false };
}

function unmarkOwnTransfer(transactions, id) {
  const list = (Array.isArray(transactions) ? transactions : []).map((tx) => Object.assign({}, tx));
  const at = list.findIndex((tx) => tx && tx.id === id);
  if (at === -1) return { transactions: list, unmarked: 0, movesMoney: false, reason: "missing" };
  const tx = list[at];
  if (tx.kind !== "transfer" || tx.transferFrom !== "own") {
    return { transactions: list, unmarked: 0, movesMoney: false, reason: "not_own" };
  }
  const copy = Object.assign({}, tx, { kind: tx.transferSide === "in" ? "in" : "out" });
  delete copy.transferSide;
  delete copy.transferFrom;
  list[at] = copy;
  return { transactions: list, unmarked: 1, movesMoney: false };
}

// What the Stripe screen adds up. Money is integer minor units.
// Payments are in, Stripe fees and refunds are out, and a payout is a transfer, not new income.
function stripeDashboard(transactions, payouts, today, currency) {
  const all = Array.isArray(transactions) ? transactions : [];
  const stripeish = all.filter((tx) => tx && (tx.accountId === "stripe" || tx.bank === "Stripe" || tx.transferFrom === "Stripe"));
  let cur = /^[A-Z]{3}$/.test(String(currency || "")) ? currency : "USD";
  if (!stripeish.some((tx) => tx.currency === cur)) {
    const counts = {};
    stripeish.forEach((tx) => { if (/^[A-Z]{3}$/.test(String(tx.currency || ""))) counts[tx.currency] = (counts[tx.currency] || 0) + 1; });
    const best = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
    if (best) cur = best;
  }
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? today : todayIso();
  const end = new Date(day + "T00:00:00Z");
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1));
    const key = d.toISOString().slice(0, 7);
    months.push({ key, label: monthShort(key + "-01"), inMinor: 0, outMinor: 0, profitMinor: 0 });
  }
  let collected = 0, fees = 0, refunds = 0;
  const lines = [];
  stripeish.forEach((tx) => {
    if (tx.currency !== cur) return;
    const amount = Number(tx.amountMinor);
    if (!Number.isSafeInteger(amount) || amount <= 0) return;
    const month = months.find((m) => m.key === String(tx.date || "").slice(0, 7));
    let focus = "";
    if (tx.kind === "refund") { refunds += amount; focus = "refund"; if (month) month.outMinor += amount; }
    else if (tx.kind === "out") { fees += amount; focus = "fee"; if (month) month.outMinor += amount; }
    else if (tx.kind === "in") { collected += amount; focus = "payment"; if (month) month.inMinor += amount; }
    else return;
    lines.push({ id: String(tx.id || ""), date: String(tx.date || ""), name: String(tx.name || "Stripe").slice(0, 80), amountMinor: amount, currency: cur, focus });
  });
  const pays = [];
  (Array.isArray(payouts) ? payouts : []).forEach((p) => {
    if (!p || p.currency !== cur || !Number.isSafeInteger(p.amountMinor) || p.amountMinor <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(String(p.date || ""))) return;
    pays.push({ id: String(p.id), date: p.date, name: "Payout", amountMinor: p.amountMinor, currency: cur, focus: "payout" });
  });
  months.forEach((m) => { m.profitMinor = m.inMinor - m.outMinor; });
  lines.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  pays.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return {
    currency: cur,
    collected,
    fees,
    refunds,
    net: collected - fees - refunds,
    payoutMinor: pays.reduce((sum, p) => sum + p.amountMinor, 0),
    months,
    lines,
    payouts: pays
  };
}

// ---- Cloud sync rules ----
// meta: { version: the server version this device last matched, dirty: unsynced local edits }
// server: { books, version } from GET /api/books

function hasBooksData(books) {
  if (!books) return false;
  // Every kind of record counts. Leaving one out would let a sign-in replace it, or never upload it.
  const full = (list) => Array.isArray(list) && list.length > 0;
  if (["docs", "business", "personal", "uploads", "itinerary", "jobs", "payPeople", "payRuns", "timePunches", "timeOff"].some((key) => full(books[key]))) return true;
  if (DESK_LISTS.some((key) => full((books.desk || {})[key]))) return true;
  const planned = (b) => Boolean(b) && (full(b.goals) || full(b.items) || full(b.scores) || Object.keys(b.limits || {}).length > 0);
  if (planned((books.budgets || {}).business) || planned((books.budgets || {}).personal)) return true;
  return Boolean(books.businessName || (books.stripe && books.stripe.stripeKey));
}

function planSync(meta, server) {
  const m = meta || { version: 0, dirty: false };
  const s = server || { books: null, version: 0 };
  if (s.version === m.version) return m.dirty ? "push" : "none";
  if (!m.dirty) return "pull";
  // An account whose records were all deleted still has to say so, or this device would bring them back.
  if (!hasBooksData(s.books) && !Object.keys((s.books && s.books.deleted) || {}).length) return "push";
  return "merge";
}

function unionById(mine, theirs) {
  const out = [];
  const seen = {};
  (Array.isArray(mine) ? mine : []).concat(Array.isArray(theirs) ? theirs : []).forEach((item) => {
    if (!item || item.id == null || seen[item.id]) return;
    seen[item.id] = true;
    out.push(item);
  });
  return out;
}

function unionStrings(a, b) {
  const out = [];
  (Array.isArray(a) ? a : []).concat(Array.isArray(b) ? b : []).forEach((item) => {
    if (typeof item === "string" && out.indexOf(item) === -1) out.push(item);
  });
  return out;
}

// Both devices changed the books. Keep everything from both; where the same
// record changed on both, this device's copy wins because it is the newer edit.
// Deleted record ids and when they were deleted. Every device keeps the list,
// so a record deleted on one device is not brought back by another.
function cleanDeleted(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  const keys = Object.keys(value).filter((key) => key.length <= 120 && Number.isFinite(value[key]));
  keys.sort((a, b) => value[b] - value[a]).slice(0, 20000).forEach((key) => { out[key] = value[key]; });
  return out;
}

function mergeDeleted(a, b) {
  const out = Object.assign({}, cleanDeleted(a));
  const other = cleanDeleted(b);
  Object.keys(other).forEach((key) => { out[key] = Math.max(out[key] || 0, other[key]); });
  return out;
}

function withoutDeleted(list, deleted) {
  return (Array.isArray(list) ? list : []).filter((item) => !item || !Object.prototype.hasOwnProperty.call(deleted, item.id));
}

// The shifts and time off of a person who was deleted go with them.
function withoutPeople(list, deleted) {
  return list.filter((row) => !deleted[row.personId]);
}

// What the time clock still has to send, in parts the server takes whole (1,500 shifts and 500 requests each).
function clockUploads(punches, off, since) {
  const p = cleanTimePunches(punches).filter((row) => row.updated > since);
  const o = cleanTimeOff(off).filter((row) => row.updated > since);
  const parts = [];
  for (let i = 0; i === 0 || i * 1500 < p.length || i * 500 < o.length; i++) {
    parts.push({ punches: p.slice(i * 1500, (i + 1) * 1500), off: o.slice(i * 500, (i + 1) * 500) });
  }
  return parts;
}

// The newest deletions of one kind ("punch", "off", "person"), for the server to delete too.
function deletedOf(deleted, kind) {
  const d = cleanDeleted(deleted);
  return Object.keys(d).filter((id) => id.indexOf(kind + "-") === 0).slice(0, 2000);
}

function mergeBooks(local, server) {
  const mine = restoreBooks(JSON.stringify(local || emptyBooks()));
  const theirs = restoreBooks(JSON.stringify(server || emptyBooks()));
  const deleted = mergeDeleted(mine.deleted, theirs.deleted);
  return {
    version: 1,
    businessName: mine.businessName || theirs.businessName,
    accountKind: mine.accountKind,
    docs: withoutDeleted(unionById(mine.docs, theirs.docs), deleted),
    business: withoutDeleted(unionById(mine.business, theirs.business), deleted),
    personal: withoutDeleted(unionById(mine.personal, theirs.personal), deleted),
    uploads: withoutDeleted(unionById(mine.uploads, theirs.uploads), deleted),
    deleted,
    autoMode: mine.autoMode,
    autoHandled: unionStrings(mine.autoHandled, theirs.autoHandled),
    autoSkip: unionStrings(mine.autoSkip, theirs.autoSkip),
    // Newest first, both devices' entries kept, capped.
    activity: unionById(mine.activity, theirs.activity).sort((a, b) => (a.at < b.at ? 1 : (a.at > b.at ? -1 : 0))).slice(0, ACTIVITY_MAX),
    budgets: mergeBudgets(mine.budgets, theirs.budgets),
    itinerary: withoutDeleted(mergeItinerary(mine.itinerary, theirs.itinerary), deleted),
    jobs: withoutDeleted(mergeJobs(mine.jobs, theirs.jobs), deleted),
    payPeople: withoutDeleted(mergePayPeople(mine.payPeople, theirs.payPeople), deleted),
    payRuns: withoutDeleted(cleanPayRuns(unionById(mine.payRuns, theirs.payRuns)), deleted),
    timePunches: withoutPeople(withoutDeleted(mergeTimePunches(mine.timePunches, theirs.timePunches), deleted), deleted),
    timeOff: withoutPeople(withoutDeleted(mergeTimeOff(mine.timeOff, theirs.timeOff), deleted), deleted),
    timeSettings: cleanTimeSettings((theirs.timeSettings && theirs.timeSettings.updated > ((mine.timeSettings && mine.timeSettings.updated) || 0)) ? theirs.timeSettings : mine.timeSettings),
    paySettings: cleanPaySettings(Object.assign({}, theirs.paySettings.updated > mine.paySettings.updated ? theirs.paySettings : mine.paySettings, { filed: Object.assign({}, theirs.paySettings && theirs.paySettings.filed, mine.paySettings && mine.paySettings.filed) })),
    // The newer choice wins, whichever device made it.
    notifyPrefs: cleanNotifyPrefs((theirs.notifyPrefs && theirs.notifyPrefs.updated > ((mine.notifyPrefs && mine.notifyPrefs.updated) || 0)) ? theirs.notifyPrefs : mine.notifyPrefs),
    stripe: mergeStripe(mine.stripe, theirs.stripe),
    desk: mergeDesk(deskWithout(mine.desk, deleted), deskWithout(theirs.desk, deleted))
  };
}

// ---- Document scanning ----
// Finds the sheet of paper in a camera frame, straightens it, and reads the
// fields off it. Everything here works on plain arrays, so it can be tested
// without a camera and runs the same in a browser and in the store apps.

// Splits light paper from a darker background. Otsu's method: the cut that
// leaves the two sides as tight as possible.
function otsuThreshold(gray) {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < gray.length; i++) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let weightB = 0;
  let best = 0;
  let cut = 128;
  for (let t = 0; t < 256; t++) {
    weightB += hist[t];
    if (!weightB) continue;
    const weightF = total - weightB;
    if (!weightF) break;
    sumB += t * hist[t];
    const between = weightB * weightF * Math.pow(sumB / weightB - (sum - sumB) / weightF, 2);
    if (between > best) { best = between; cut = t; }
  }
  return cut;
}

// The four corners of the page, as a quadrilateral, or null when the frame does
// not hold one clearly. gray is one brightness value (0-255) per pixel.
// The smallest rectangle that still contains every point, found by spinning a
// pair of calipers around the outline. A page is a rectangle, so this hugs its
// real edges even when it is held at an angle - far better than guessing the
// four most extreme points, which slide onto the wrong edges on a straight page.
function convexHull(points) {
  const pts = points.slice().sort((a, b) => (a.x === b.x ? a.y - b.y : a.x - b.x));
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const build = (list) => {
    const out = [];
    for (const pt of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], pt) <= 0) out.pop();
      out.push(pt);
    }
    out.pop();
    return out;
  };
  return build(pts).concat(build(pts.slice().reverse()));
}

function minAreaRect(hull) {
  if (!hull || hull.length < 3) return null;
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) continue;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const pt of hull) {
      const u = pt.x * ux + pt.y * uy;
      const v = -pt.x * uy + pt.y * ux;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (best && area >= best.area) continue;
    const at = (u, v) => ({ x: u * ux - v * uy, y: u * uy + v * ux });
    best = { area, corners: [at(minU, minV), at(maxU, minV), at(maxU, maxV), at(minU, maxV)] };
  }
  if (!best) return null;
  return orderQuad(best.corners);
}

// Name the corners the way the rest of the app expects: top left first, then clockwise.
function orderQuad(points) {
  const mid = points.reduce((sum, pt) => ({ x: sum.x + pt.x / 4, y: sum.y + pt.y / 4 }), { x: 0, y: 0 });
  const ordered = points.slice().sort((a, b) => Math.atan2(a.y - mid.y, a.x - mid.x) - Math.atan2(b.y - mid.y, b.x - mid.x));
  let first = 0;
  ordered.forEach((pt, i) => { if (pt.x + pt.y < ordered[first].x + ordered[first].y) first = i; });
  return ordered.slice(first).concat(ordered.slice(0, first)).map((pt) => ({ x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10 }));
}

// Where the line through a and b meets the line through d and c, or null when they run parallel.
function lineMeet(a, b, c, d) {
  const rx = b.x - a.x, ry = b.y - a.y, sx = c.x - d.x, sy = c.y - d.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((d.x - a.x) * sy - (d.y - a.y) * sx) / denom;
  return { x: a.x + t * rx, y: a.y + t * ry };
}

function polyArea(points) {
  let total = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    total += a.x * b.y - b.x * a.y;
  }
  return total / 2;
}

// Shrinks a convex outline to `count` sides by dropping, again and again, the side whose removal
// adds the least area and letting its two neighbours run on until they meet. A page held at an
// angle is a four-sided shape with a short far edge, not a rectangle, and this finds its real
// four corners where a plain rectangle sits loose around it.
function reduceHull(hull, count) {
  if (!hull || hull.length < count) return null;
  let poly = hull.map((p) => ({ x: p.x, y: p.y }));
  const orient = polyArea(poly) >= 0 ? 1 : -1;
  while (poly.length > count) {
    const m = poly.length;
    let best = -1, bestAdd = Infinity, bestPoint = null;
    for (let i = 0; i < m; i++) {
      const a = poly[(i + m - 1) % m], b = poly[i], c = poly[(i + 1) % m], d = poly[(i + 2) % m];
      const p = lineMeet(a, b, c, d);
      if (!p) continue;
      const cross = (c.x - b.x) * (p.y - b.y) - (c.y - b.y) * (p.x - b.x);
      if (cross * orient >= 0) continue;
      const add = Math.abs(cross) / 2;
      if (add < bestAdd) { bestAdd = add; best = i; bestPoint = p; }
    }
    if (best < 0) return null;
    poly = [bestPoint].concat(poly.slice(best).concat(poly.slice(0, best)).slice(2));
  }
  return poly;
}

// Inside a shape that holds a page and perhaps a lit patch of the table beside it, keep only what
// is as bright as the paper (at least 70% of its white), so the outline follows the page and not
// the glow around it. Print and folds are closed over afterwards. A shape with nothing to peel
// off comes back as it was.
function paperCore(gray, mask, width, height) {
  const n = width * height;
  const hist = new Uint32Array(256);
  let count = 0;
  for (let i = 0; i < n; i++) if (mask[i]) { hist[gray[i]] += 1; count += 1; }
  if (count < n * 0.04) return mask;
  let white = 255;
  for (let v = 0, seen = 0; v < 256; v++) { seen += hist[v]; if (seen > count * 0.9) { white = v; break; } }
  const floor = white * 0.7;
  const core = new Uint8Array(n);
  let kept = 0;
  for (let i = 0; i < n; i++) if (mask[i] && gray[i] >= floor) { core[i] = 1; kept += 1; }
  if (kept >= count * 0.97 || kept < n * 0.04) return mask;
  return closeMask(closeMask(core, width, height), width, height);
}

// Finds the page by what it is not: the edges of the picture show the table,
// desk, or hand behind it, and the page is the solid shape that differs from
// that. Works for a white receipt on a dark table, on a wooden desk, or on a
// light counter, as long as the paper is a little brighter or darker than it.
// A light page on an equally light surface has no edge to find, so nothing is
// returned rather than a box around the whole picture.
function findDocumentQuad(gray, width, height) {
  if (!gray || gray.length !== width * height || width < 16 || height < 16) return null;
  const n = width * height;
  const median = (list) => { const sorted = list.slice().sort((a, b) => a - b); return sorted[sorted.length >> 1]; };
  const ring = Math.max(2, Math.round(Math.min(width, height) * 0.02));
  const top = [], bottom = [], left = [], right = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = gray[y * width + x];
      if (y < ring) top.push(v);
      else if (y >= height - ring) bottom.push(v);
      if (x < ring) left.push(v);
      else if (x >= width - ring) right.push(v);
    }
  }
  const all = top.concat(bottom, left, right);
  const center = median(all);
  const spread = median(all.map((v) => Math.abs(v - center)));
  const cut = Math.max(16, Math.min(60, spread * 4.5 + 6));
  // A side mostly covered by the page itself falls back to the whole ring.
  const side = (list) => { const m = median(list); return Math.abs(m - center) > cut ? center : m; };
  const T = side(top), B = side(bottom), L = side(left), R = side(right);

  // Mark what differs from the background, allowing for light that fades across the picture.
  const fg = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const v = y / (height - 1);
    for (let x = 0; x < width; x++) {
      const u = x / (width - 1);
      const bg = ((1 - v) * T + v * B + (1 - u) * L + u * R) / 2;
      if (Math.abs(gray[y * width + x] - bg) > cut) fg[y * width + x] = 1;
    }
  }

  // First by difference from the surface; if that misses, by plain brightness
  // (a white receipt on anything darker). Gaps from print or shadow are closed first.
  const attempt = (mask) => {
    const closed = closeMask(mask, width, height);
    const core = paperCore(gray, closed, width, height);
    return quadFromMask(core, width, height, cut) || (core !== closed ? quadFromMask(closed, width, height, cut) : null);
  };
  return attempt(fg) || attempt(brightMask(gray));
}

function brightMask(gray) {
  const cut = otsuThreshold(gray);
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) if (gray[i] > cut) out[i] = 1;
  return out;
}

// Grow then shrink by one pixel: joins a page split by print or a fold without moving its edges.
function closeMask(mask, width, height) {
  const grow = new Uint8Array(mask.length);
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let on = 0;
    for (let dy = -1; dy <= 1 && !on; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy >= 0 && yy < height && xx >= 0 && xx < width && mask[yy * width + xx]) { on = 1; break; }
    }
    grow[y * width + x] = on;
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let all = 1;
    for (let dy = -1; dy <= 1 && all; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy < 0 || yy >= height || xx < 0 || xx >= width) continue;
      if (!grow[yy * width + xx]) { all = 0; break; }
    }
    out[y * width + x] = all;
  }
  return out;
}

function quadFromMask(fg, width, height, cut) {
  const n = width * height;
  // The page is the largest connected shape.
  const label = new Int32Array(n);
  const queue = new Int32Array(n);
  let best = 0, bestSize = 0, next = 0;
  for (let i = 0; i < n; i++) {
    if (!fg[i] || label[i]) continue;
    next += 1;
    let head = 0, tail = 0, size = 0;
    queue[tail++] = i;
    label[i] = next;
    while (head < tail) {
      const at = queue[head++];
      size += 1;
      const x = at % width;
      if (x > 0 && fg[at - 1] && !label[at - 1]) { label[at - 1] = next; queue[tail++] = at - 1; }
      if (x < width - 1 && fg[at + 1] && !label[at + 1]) { label[at + 1] = next; queue[tail++] = at + 1; }
      if (at >= width && fg[at - width] && !label[at - width]) { label[at - width] = next; queue[tail++] = at - width; }
      if (at < n - width && fg[at + width] && !label[at + width]) { label[at + width] = next; queue[tail++] = at + width; }
    }
    if (size > bestSize) { bestSize = size; best = next; }
  }
  if (!best || bestSize < n * 0.04 || bestSize > n * 0.97) return null;

  // Its left and right edge on every row is its outline.
  const edge = [];
  for (let y = 0; y < height; y++) {
    let first = -1, last = -1;
    for (let x = 0; x < width; x++) {
      if (label[y * width + x] === best) { if (first < 0) first = x; last = x; }
    }
    if (first >= 0) { edge.push({ x: first, y }); if (last !== first) edge.push({ x: last, y }); }
  }
  if (edge.length < 8) return null;
  const hull = convexHull(edge);
  const boxed = minAreaRect(hull);
  if (!boxed || boxed.length !== 4) return null;
  // Use the four-sided outline when it fits the page tighter than the plain rectangle does.
  let rect = boxed;
  const tight = reduceHull(hull, 4);
  if (tight && tight.length === 4) {
    const fitted = Math.abs(polyArea(tight));
    if (fitted <= Math.abs(polyArea(boxed)) * 1.02 && fitted <= Math.abs(polyArea(hull)) * 1.25) rect = orderQuad(tight);
  }
  const margin = Math.max(2, Math.round(Math.min(width, height) * 0.015));
  const touches = rect.some((c) => c.x <= margin || c.y <= margin || c.x >= width - 1 - margin || c.y >= height - 1 - margin);
  const corners = rect.map((c) => ({ x: Math.max(0, Math.min(width - 1, c.x)), y: Math.max(0, Math.min(height - 1, c.y)) }));
  const area = Math.abs(quadArea(corners));
  if (area < n * 0.06) return null;
  const sides = [0, 1, 2, 3].map((i) => Math.hypot(corners[(i + 1) % 4].x - corners[i].x, corners[(i + 1) % 4].y - corners[i].y));
  if (Math.min.apply(null, sides) < Math.min(width, height) * 0.12) return null;
  // A page fills its outline. A hand, a shadow, or a pattern does not.
  let inside = 0, hit = 0;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      if (!pointInQuad(x, y, corners)) continue;
      inside += 1;
      if (label[y * width + x] === best) hit += 1;
    }
  }
  if (!inside || hit / inside < 0.64) return null;
  return { corners, area, fill: area / n, solid: hit / inside, threshold: cut, touches };
}

function pointInQuad(px, py, corners) {
  let hit = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const a = corners[i];
    const b = corners[j];
    if ((a.y > py) !== (b.y > py) && px < (b.x - a.x) * (py - a.y) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}

function quadArea(corners) {
  let total = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    total += a.x * b.y - b.x * a.y;
  }
  return total / 2;
}

// True when two readings of the page sit in almost the same place, which means
// the hand has stopped moving and the shot is worth taking.
// A found outline is only shown when it can really be a page: no corner on the
// frame edge (that means the page runs off screen or the edge is background),
// opposite sides of similar length, and every corner roughly square.
function quadLooksLikePage(quad, width, height) {
  if (!quad || !Array.isArray(quad.corners) || quad.corners.length !== 4) return false;
  const c = quad.corners;
  if (c.some((p) => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) return false;
  const edge = Math.max(2, Math.round(Math.min(width, height) * 0.015));
  if (c.some((p) => p.x <= edge || p.y <= edge || p.x >= width - 1 - edge || p.y >= height - 1 - edge)) return false;
  const len = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const sides = [len(c[0], c[1]), len(c[1], c[2]), len(c[2], c[3]), len(c[3], c[0])];
  if (Math.min(...sides) < Math.min(width, height) * 0.12) return false;
  if (Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2]) < 0.6) return false;
  if (Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]) < 0.6) return false;
  for (let i = 0; i < 4; i++) {
    const p = c[i];
    const a = c[(i + 3) % 4];
    const b = c[(i + 1) % 4];
    const v1x = a.x - p.x, v1y = a.y - p.y, v2x = b.x - p.x, v2y = b.y - p.y;
    const cos = (v1x * v2x + v1y * v2y) / ((Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y)) || 1);
    const degrees = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
    if (degrees < 55 || degrees > 125) return false;
  }
  return true;
}

function quadIsSteady(a, b, tolerance) {
  if (!a || !b || !a.corners || !b.corners) return false;
  const limit = tolerance == null ? 0.02 : tolerance;
  return a.corners.every((corner, i) =>
    Math.hypot(corner.x - b.corners[i].x, corner.y - b.corners[i].y) <= limit * 100);
}

// The live finder shows any page it sees, even one running off the edge (so it
// can say "move back"). A photo is only straightened by a page that is wholly
// in the picture; otherwise the whole photo is kept as it is.
// The finder sees a slightly different shape in every frame, and now and then a wrong one.
// This only believes a shape several recent frames agree on, and returns the middle of what
// they saw. That, not the drawing, is what stops the box jumping about.
function quadConsensus(recent, width, height, tolerance, need) {
  const list = (Array.isArray(recent) ? recent : []).filter((quad) => quad && Array.isArray(quad.corners) && quad.corners.length === 4);
  const want = Math.max(2, need || 3);
  if (list.length < want) return null;
  const span = Math.hypot(width, height) * (tolerance || 0.05);
  const apart = (a, b) => Math.max.apply(null, a.corners.map((p, i) => Math.hypot(p.x - b.corners[i].x, p.y - b.corners[i].y)));
  // The newest shape is the one to confirm: the outline should follow the page, not lag behind it.
  const latest = list[list.length - 1];
  const agree = list.filter((quad) => apart(quad, latest) <= span);
  if (agree.length < want) return null;
  const middle = (values) => {
    const sorted = values.slice().sort((a, b) => a - b);
    const half = sorted.length >> 1;
    return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
  };
  const corners = [0, 1, 2, 3].map((i) => ({
    x: middle(agree.map((quad) => quad.corners[i].x)),
    y: middle(agree.map((quad) => quad.corners[i].y))
  }));
  return Object.assign({}, latest, { corners, agreed: agree.length });
}

function quadForScan(gray, width, height) {
  return findDocumentQuad(gray, width, height) || pageFillsFrame(gray, width, height);
}

// A receipt held right up to the lens has no background to compare with. It
// counts only when the picture is paper all the way round AND print shows up
// across the whole picture, right to all four edges. A receipt lying on an
// equally light counter keeps its print in the middle, so it is not mistaken
// for one filling the frame (that mistake drew a box around the whole room).
function pageFillsFrame(gray, width, height) {
  if (!gray || gray.length !== width * height || width < 16 || height < 16) return null;
  const n = width * height;
  const sorted = Array.from(gray).sort((a, b) => a - b);
  const paper = sorted[Math.floor(n * 0.7)];
  if (paper < 150) return null;
  const ring = [];
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.03));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < band || y < band || x >= width - band || y >= height - band) ring.push(gray[y * width + x]);
    }
  }
  ring.sort((a, b) => a - b);
  if (ring[ring.length >> 1] < paper - 25) return null;
  const inkCut = paper - 70;
  let ink = 0;
  const cells = new Uint8Array(16);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (gray[y * width + x] >= inkCut) continue;
      ink += 1;
      cells[Math.min(3, Math.floor(y * 4 / height)) * 4 + Math.min(3, Math.floor(x * 4 / width))] = 1;
    }
  }
  if (ink < n * 0.01 || ink > n * 0.35) return null;
  let used = 0;
  for (let i = 0; i < 16; i++) used += cells[i];
  const edgeCells = [0, 1, 2, 3, 4, 7, 8, 11, 12, 13, 14, 15].reduce((sum, i) => sum + cells[i], 0);
  if (used < 13 || edgeCells < 10) return null;
  const margin = Math.max(3, Math.round(Math.min(width, height) * 0.04));
  const corners = [
    { x: margin, y: margin },
    { x: width - 1 - margin, y: margin },
    { x: width - 1 - margin, y: height - 1 - margin },
    { x: margin, y: height - 1 - margin }
  ];
  return { corners, area: (width - margin * 2) * (height - margin * 2), fill: 1, solid: 1, filled: true, touches: false };
}

function quadForStill(gray, width, height) {
  const found = findDocumentQuad(gray, width, height);
  return found && !found.touches && quadLooksLikePage(found, width, height) ? found : null;
}

// The transform that pulls a slanted page into a straight rectangle.
function solveHomography(from, to) {
  const rows = [];
  for (let i = 0; i < 4; i++) {
    const s = from[i];
    const d = to[i];
    rows.push([s.x, s.y, 1, 0, 0, 0, -s.x * d.x, -s.y * d.x, d.x]);
    rows.push([0, 0, 0, s.x, s.y, 1, -s.x * d.y, -s.y * d.y, d.y]);
  }
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(rows[r][col]) > Math.abs(rows[pivot][col])) pivot = r;
    if (Math.abs(rows[pivot][col]) < 1e-9) return null;
    const swap = rows[col];
    rows[col] = rows[pivot];
    rows[pivot] = swap;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const factor = rows[r][col] / rows[col][col];
      for (let c = col; c < 9; c++) rows[r][c] -= factor * rows[col][c];
    }
  }
  const h = rows.map((row, i) => row[8] / row[i]);
  return h.concat([1]);
}

function applyHomography(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  if (!w) return { x: 0, y: 0 };
  return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
}

// How big the straightened page should be, keeping the paper's real proportions.
// Pushes the corners out from the middle, so the photo keeps a margin round the page
// and never cuts off its edge. Stays inside the picture.
function padQuad(corners, width, height, frac) {
  const share = frac == null ? 0.035 : frac;
  const cx = corners.reduce((sum, c) => sum + c.x, 0) / corners.length;
  const cy = corners.reduce((sum, c) => sum + c.y, 0) / corners.length;
  const reach = Math.max(width, height) * share;
  return corners.map((c) => {
    const dx = c.x - cx, dy = c.y - cy, len = Math.hypot(dx, dy) || 1;
    return {
      x: Math.max(0, Math.min(width - 1, c.x + dx / len * reach)),
      y: Math.max(0, Math.min(height - 1, c.y + dy / len * reach))
    };
  });
}

function straightenedSize(corners, maxWidth) {
  const side = (a, b) => Math.hypot(corners[b].x - corners[a].x, corners[b].y - corners[a].y);
  const width = Math.max(side(0, 1), side(3, 2));
  const height = Math.max(side(0, 3), side(1, 2));
  if (!width || !height) return null;
  const limit = maxWidth || 1600;
  const scale = Math.min(1, limit / width);
  return { width: Math.max(8, Math.round(width * scale)), height: Math.max(8, Math.round(height * scale)) };
}

// ---- Reading the text off a scan ----
// Money written any of the usual ways: $1,234.56 · 1 234,56 · 1234.56 · 1234
// How many decimals the currency being read has: 2 for most, 0 for yen or won, 3 for the Gulf
// dinars. The readers set it for the length of one read, so every amount comes back in that
// currency's own smallest unit (¥1,234 is 1234; KWD 12.345 is 12345; $12.40 is 1240).
let moneyExponent = 2;
function withCurrency(currency, read) {
  const before = moneyExponent;
  moneyExponent = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  try { return read(); } finally { moneyExponent = before; }
}

function parseMoneyToken(text) {
  const raw = String(text || "").trim().replace(/[^\d.,-]/g, "");
  if (!/\d/.test(raw)) return null;
  const negative = /^-/.test(raw);
  let body = raw.replace(/-/g, "");
  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  const mark = Math.max(lastDot, lastComma);
  const tail = mark === -1 ? "" : body.slice(mark + 1);
  let frac = "";
  // Decimals: one or two digits after the last mark, or three after a dot in a 3-decimal currency.
  if (mark !== -1 && (/^\d{1,2}$/.test(tail) || (moneyExponent === 3 && mark === lastDot && /^\d{3}$/.test(tail)))) {
    frac = tail;
    body = body.slice(0, mark);
  }
  const whole = body.replace(/[.,\s]/g, "");
  if (!/^\d+$/.test(whole)) return null;
  const scale = 10 ** moneyExponent;
  const part = moneyExponent === 0 ? 0 : Number((frac + "000").slice(0, moneyExponent));
  const minor = Number(whole) * scale + part;
  if (!Number.isSafeInteger(minor) || minor > 1e11 * scale / 100) return null;
  return negative ? -minor : minor;
}

// Thousands may be grouped by dot, comma, space, or apostrophe (Swiss 1'234.50), and India groups
// by twos after the first three (1,23,456.00).
const MONEY_RE = /(?:[$£€¥₹]\s?)?\d{1,3}(?:,\d{2}(?=,\d{2,3}))*(?:[.,\s'’]\d{3})*(?:[.,]\d{1,3})?|\d+(?:[.,]\d{1,3})?/g;

function findMoney(line) {
  const out = [];
  String(line || "").replace(MONEY_RE, (match, offset) => {
    if (!/\d/.test(match)) return match;
    const minor = parseMoneyToken(match);
    if (minor != null && minor > 0) out.push({ minor, raw: match.trim(), at: offset });
    return match;
  });
  return out;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// A date in any common layout, turned into 2026-11-26. Ambiguous day/month pairs
// use the order the business's country writes them in.
function parseLooseDate(text, today, dayFirst) {
  const value = String(text || "");
  const iso = /(20\d{2})[-\/.](\d{1,2})[-\/.](\d{1,2})/.exec(value);
  const pick = (y, m, d) => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return "";
    const out = y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
    return out;
  };
  if (iso) return pick(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const named = new RegExp("(\\d{1,2})?\\s*(" + MONTHS.join("|") + ")[a-z]*\\.?,?\\s*(\\d{1,2})?,?\\s*(20\\d{2})", "i").exec(value);
  if (named) {
    const month = MONTHS.indexOf(named[2].toLowerCase()) + 1;
    const day = Number(named[1] || named[3] || 1);
    return pick(Number(named[4]), month, day);
  }
  const slash = /(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/.exec(value);
  if (slash) {
    let year = Number(slash[3]);
    if (year < 100) year += 2000;
    let a = Number(slash[1]);
    let b = Number(slash[2]);
    // 13 or more can only be the day, whatever the local habit is. A dotted date (05.03.2026) is
    // day-first everywhere it is written.
    const dotted = /^\d{1,2}\.\d{1,2}\./.test(slash[0]);
    const monthFirst = b > 12 ? true : (a > 12 ? false : (dotted ? false : !dayFirst));
    return monthFirst ? pick(year, a, b) : pick(year, b, a);
  }
  return "";
}

// "Balance to Pay" and "Amount payable" are the amount to pay, like "Total".
const TOTAL_WORDS = /\b(grand\s*total|balance\s*due|amount\s*due|total\s*due|balance\s*to\s*pay|amount\s*to\s*pay|total\s*to\s*pay|amount\s*payable|total\s*payable|total|summe|gesamt(?:betrag)?|betrag|montant|importe|totale|totaal)\b|合計|お会計|総額|合计/i;
// Savings, promotions, rewards, and item counts are never the amount paid, even
// when the line says "Total" ("Total Savings today is $2.40").
const SKIP_TOTAL = /\b(sub\s*-?total|zwischensumme|sous-?total|subtotale|tax|vat|gst|hst|qst|pst|mwst|ust|tva|iva|btw|tip|trinkgeld|pourboire|propina|change|r[üu]ckgeld|wechselgeld|monnaie|cambio|cash|bar|tendered|discount|rabatt|remise|descuento|sav(?:e|ed|ing|ings)|promo(?:tion)?s?|coupons?|rewards?|points|items?|qty|quantity|count|units?)\b|小計|消費税|お釣り|預り/i;
const NOT_A_NAME = /^[\s\d\W]*$/;

// ---- Sturdier reading of what the camera's reader returns ----
// The reader often gets one letter or digit wrong. Label words are matched allowing one slip,
// so "TOTAI", "SUB1OTAL" and "TAX1" still count as TOTAL, SUBTOTAL and TAX.
const LABEL_WORDS = ["total", "subtotal", "balance", "amount", "change", "tender", "debit", "credit", "payable", "invoice"];

function editDistance(a, b) {
  const row = [];
  for (let j = 0; j <= b.length; j++) row.push(j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

function fixLabelWords(line) {
  return String(line || "").replace(/[A-Za-z0-9]{3,}/g, (word) => {
    if (/^\d+$/.test(word)) return word;
    const plain = word.toLowerCase().replace(/0/g, "o").replace(/1/g, "l").replace(/5/g, "s").replace(/8/g, "b");
    if (/^tax[a-z0-9]?$/.test(plain) && /^[Tt][Aa][Xx]\d?$/.test(word)) return "TAX";
    if (plain.length < 5) return word;
    for (let i = 0; i < LABEL_WORDS.length; i++) {
      const target = LABEL_WORDS[i];
      if (Math.abs(plain.length - target.length) <= 1 && editDistance(plain, target) <= 1) return target.toUpperCase();
    }
    // "SUB1OTAL" reads as "subiotal": one extra letter inside SUBTOTAL.
    if (editDistance(plain.replace(/l/g, "i"), "subiotal") <= 1 && /^sub/.test(plain)) return "SUBTOTAL";
    return word;
  });
}

// A total that adds up: some amount that is the sum of two others, and is paid (it shows
// again on a card, cash, or debit line). Item prices alone never make a total, so this only
// settles what the labels could not.
function amountsOf(lines, only) {
  const out = [];
  lines.forEach((line, index) => {
    if (isCardLine(line) || (parseLooseDate(line) && !/[$£€¥]/.test(line))) return;
    if (only && !only.test(line)) return;
    findMoney(line.replace(/\d+(?:[.,]\d+)?\s*%/g, " ")).forEach((item) => {
      if (/[$£€¥]/.test(item.raw) || /[.,]\d{2}$/.test(item.raw)) out.push({ minor: item.minor, index });
    });
  });
  return out;
}

const TENDER_LINE = /\b(debit|credit|tender|tend|paid|payment|card|eft|cash|visa|mastercard|amex|discover)\b/i;

function tenderAmounts(lines) {
  return amountsOf(lines, TENDER_LINE).map((item) => item.minor);
}

function consistentTotal(lines) {
  const all = amountsOf(lines);
  const tender = tenderAmounts(lines);
  // The sums are made from prices, subtotal, and tax. Never from cash handed over or change given:
  // total plus change is just the cash again.
  const addends = amountsOf(lines.filter((line) => !TENDER_LINE.test(line) && !/\bchange\b/i.test(line)));
  const set = {};
  all.forEach((item) => { set[item.minor] = (set[item.minor] || 0) + 1; });
  let best = 0;
  Object.keys(set).forEach((key) => {
    const z = Number(key);
    const paid = tender.indexOf(z) !== -1 || set[key] >= 2;
    if (!paid || z <= best) return;
    for (let i = 0; i < addends.length; i++) {
      for (let j = i + 1; j < addends.length; j++) {
        if (addends[i].minor > 0 && addends[j].minor > 0 && addends[i].minor + addends[j].minor === z && addends[i].minor !== z && addends[j].minor !== z) { best = z; return; }
      }
    }
  });
  return best;
}

// Output that is mostly noise is not a reading. Real receipts have words and prices.
function textLooksReadable(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const good = lines.filter((line) => /[A-Za-z]{3,}/.test(line) || /\d+[.,]\d{2}\b/.test(line)).length;
  const letters = (String(text || "").match(/[A-Za-z0-9]/g) || []).length;
  const noise = (String(text || "").match(/[^A-Za-z0-9\s.,$%#:\/&@'*-]/g) || []).length;
  return good >= 3 && noise <= letters * 0.35;
}

// Two looks at the same page: keep whatever either one found, the first look winning a tie.
function mergeScans(first, second) {
  if (!first) return second;
  if (!second) return first;
  const out = Object.assign({}, second, first);
  Object.keys(second).forEach((key) => {
    const mine = first[key];
    const empty = mine === "" || mine === 0 || mine == null || (Array.isArray(mine) && !mine.length)
      || (key === "payment" && !(mine && mine.method));
    if (empty) out[key] = second[key];
    // The look that found more of the items keeps them.
    if (key === "items" && Array.isArray(mine) && Array.isArray(second[key]) && second[key].length > mine.length) out[key] = second[key];
  });
  out.readable = Boolean(first.readable || second.readable);
  const keys = ["merchant", "client", "number", "totalMinor", "date", "due", "email", "phone"];
  out.fields = keys.filter((key) => out[key]).length;
  return out;
}

function scanIsComplete(scan, kind) {
  if (!scan || !(scan.totalMinor > 0)) return false;
  return kind === "invoice" ? Boolean(scan.client) : Boolean(scan.merchant);
}

// The reader's usual slips inside an amount: O for 0, l or I for 1, a space by the
// decimal point, S for $. Only fixed where the text is plainly a price (it has cents).
function repairAmounts(line) {
  return line
    .replace(/(\d)\s*([.,])\s+(\d{2})\b/g, "$1$2$3")
    .replace(/(\d)\s+([.,])(\d{2})\b/g, "$1$2$3")
    .replace(/(^|[\s:])S(?=\s?\d[\dOoIl]*[.,][\dOoIl]{2}\b)/g, "$1$")
    .replace(/(^|[^A-Za-z])([\dOoIl]*\d[\dOoIl]*[.,][\dOoIl]{2})(?![A-Za-z\d])/g,
      (all, before, amount) => before + amount.replace(/[Oo]/g, "0").replace(/[Il]/g, "1"));
}

function cleanLines(text) {
  return String(text || "").split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean)
    .map((line) => repairAmounts(line.replace(/\bT[0O]TAL\b/gi, "TOTAL").replace(/\bAM0UNT\b/gi, "AMOUNT")
      .replace(/\bSUBT[0O]TAL\b/gi, "SUBTOTAL")))
    // One slipped letter in a label ("TOTAI", "SUB1OTAL", "TAX1") still counts. A rate like "6.625 %" is not an amount.
    .map((line) => fixLabelWords(line).replace(/\d+(?:[.,]\d+)?\s*%/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

// grand = the amount to pay. skip = tax, subtotal, tender. total = a plain total.
function lineTotalKind(line) {
  if (/grand\s*total|balance\s*due|amount\s*due|total\s*due|balance\s*to\s*pay|amount\s*to\s*pay|total\s*to\s*pay|amount\s*payable|total\s*payable|incl(?:uding)?\.?\s*(?:tax|vat|gst)|inc\.?\s*(?:tax|vat|gst)|total\s*ttc|gesamtbetrag|zu\s*zahlen|à\s*payer|a\s*pagar|totale\s*da\s*pagare|te\s*betalen|お支払|合計金額/i.test(line)) return "grand";
  if (SKIP_TOTAL.test(line)) return "skip";
  if (TOTAL_WORDS.test(line)) return "total";
  return "";
}

function isCardLine(line) {
  return /[*xX#]{2,}\s*\d|\b(?:visa|mastercard|amex|american express|discover)\b/i.test(line);
}

// A price, not a card, a year, or a long item code. Bare 45 is $45. Bare 1884 is not.
function priceTokens(line, allowLarge) {
  if (isCardLine(line)) return [];
  return findMoney(line).filter((item) => {
    const raw = String(item.raw || "");
    if (/[$£€¥]/.test(raw) || /[.,]\d{1,2}$/.test(raw)) return true;
    const digits = raw.replace(/\D/g, "");
    if (/^20\d{2}$/.test(digits)) return false;
    return digits.length > 0 && digits.length <= (allowLarge ? 6 : 3);
  });
}

function amountAfterLabel(lines, index) {
  const here = priceTokens(lines[index], true);
  if (here.length) return here[here.length - 1].minor;
  for (let step = 1; step <= 2; step++) {
    const next = lines[index + step];
    if (!next) break;
    const kind = lineTotalKind(next);
    if (kind === "grand" || kind === "total") break;
    if (kind === "skip") continue;
    const money = priceTokens(next, true);
    if (money.length) return money[money.length - 1].minor;
    if (/[A-Za-z]{3,}/.test(next) && !/^(usd|eur|gbp|cad|aud|dollars?)$/i.test(next)) break;
  }
  return 0;
}

// The labelled amount to pay. A later grand total beats an earlier plain total.
function readLabeledTotal(lines) {
  let best = null;
  lines.forEach((line, index) => {
    const kind = lineTotalKind(line);
    if (kind !== "grand" && kind !== "total") return;
    const minor = amountAfterLabel(lines, index);
    if (!minor) return;
    const rank = kind === "grand" ? 2 : 1;
    if (!best || rank > best.rank || (rank === best.rank && index >= best.index)) best = { minor, rank, index };
  });
  return best ? best.minor : 0;
}

const STREET = /\b(road|rd|street|st|avenue|ave|blvd|boulevard|drive|dr|lane|ln|way|court|ct|suite|ste|apt|unit)\b/i;
const NOT_MERCHANT = /\b(receipt|invoice|order|www\.|https?:|tel|phone|welcome|thank\s*you|thanks|customer\s*copy|store\s*copy|merchant\s*copy|cashier|terminal|approved|subtotal)\b|\bsale\b|\d{3}[-.\s]\d{4}/i;

function looksLikeAddress(line) {
  if (/^\d{1,6}\s+\S/.test(line)) return true;
  if (/\b(po box|p\.?o\.?\s*box)\b/i.test(line)) return true;
  if (STREET.test(line) && /\d/.test(line)) return true;
  if (/\b\d{5}(?:-\d{4})?\b/.test(line)) return true;
  return false;
}

// "DOLLAR GENERAL STORE #31889" names the shop; the store number is not part of it.
function merchantName(line) {
  return String(line || "")
    .replace(/#\s*\d+/g, " ")
    .replace(/\b(?:store|branch|location|loc|shop)\s*(?:no\.?|number|#)?\s*\d+\b/gi, " ")
    .replace(/\s+(?:store|branch|location)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function merchantLine(line) {
  if (!line || line.length < 3 || line.length > 40) return false;
  // Stray marks (> | ~ = _ and the like) mean the reader was guessing at smudges.
  if (/[<>|~=_^\[\]{}\\\u2014\u2018\u2019\u201c\u201d]/.test(line)) return false;
  // Real names have vowels. Two or more consonant-only words of three letters or more is noise.
  const longWords = line.split(" ").filter((word) => /^[A-Za-z]{3,}$/.test(word));
  if (longWords.filter((word) => !/[aeiouyAEIOUY]/.test(word)).length >= 2 || (longWords.length && longWords.filter((word) => !/[aeiouyAEIOUY]/.test(word)).length / longWords.length > 0.34)) return false;
  if (NOT_A_NAME.test(line)) return false;
  if (lineTotalKind(line)) return false;
  if (NOT_MERCHANT.test(line)) return false;
  if (looksLikeAddress(line)) return false;
  if (parseLooseDate(line)) return false;
  if (isCardLine(line)) return false;
  if (/\b\d{4,}\b/.test(line)) return false;
  if (priceTokens(line, false).length) return false;
  return (line.match(/[A-Za-z]/g) || []).length >= 3;
}

// Shops whose name is usually a logo the reader cannot see, matched anywhere on the
// receipt (a footer, "Thank you for shopping at", or the web address).
const KNOWN_SHOPS = [
  ["Walmart", /\bwal[\s-]?mart\b/i], ["Target", /\btarget\b(?!\s*(?:price|date))/i], ["The Home Depot", /\bhome\s*depot\b/i],
  ["Lowe's", /\blowe'?s\b/i], ["Costco", /\bcostco\b/i], ["Sam's Club", /\bsam'?s\s*club\b/i], ["Dollar General", /\bdollar\s*general\b/i],
  ["Dollar Tree", /\bdollar\s*tree\b/i], ["Family Dollar", /\bfamily\s*dollar\b/i], ["Walgreens", /\bwalgreens\b/i], ["CVS", /\bcvs\b/i],
  ["Rite Aid", /\brite\s*aid\b/i], ["Kroger", /\bkroger\b/i], ["Safeway", /\bsafeway\b/i], ["Publix", /\bpublix\b/i], ["Aldi", /\baldi\b/i],
  ["Trader Joe's", /\btrader\s*joe'?s\b/i], ["Whole Foods", /\bwhole\s*foods\b/i], ["ShopRite", /\bshop\s*rite\b/i], ["Wegmans", /\bwegmans\b/i],
  ["Stop & Shop", /\bstop\s*&\s*shop\b/i], ["7-Eleven", /\b7[\s-]?eleven\b/i], ["Wawa", /\bwawa\b/i], ["Sheetz", /\bsheetz\b/i],
  ["Shell", /\bshell\b(?:\s*oil)?/i], ["ExxonMobil", /\bexxon|\bmobil\b/i], ["Chevron", /\bchevron\b/i], ["Sunoco", /\bsunoco\b/i],
  ["Speedway", /\bspeedway\b/i], ["Circle K", /\bcircle\s*k\b/i], ["Staples", /\bstaples\b/i], ["Office Depot", /\boffice\s*depot\b/i],
  ["Best Buy", /\bbest\s*buy\b/i], ["Menards", /\bmenards\b/i], ["Ace Hardware", /\bace\s*hardware\b/i], ["Harbor Freight", /\bharbor\s*freight\b/i],
  ["Tractor Supply", /\btractor\s*supply\b/i], ["AutoZone", /\bauto\s*zone\b/i], ["O'Reilly Auto Parts", /\bo'?reilly\b/i],
  ["Advance Auto Parts", /\badvance\s*auto\b/i], ["IKEA", /\bikea\b/i], ["Michaels", /\bmichaels\b/i], ["Hobby Lobby", /\bhobby\s*lobby\b/i],
  ["PetSmart", /\bpetsmart\b/i], ["Petco", /\bpetco\b/i], ["Starbucks", /\bstarbucks\b/i], ["Dunkin'", /\bdunkin\b/i],
  ["McDonald's", /\bmc\s*donald'?s\b/i], ["Chick-fil-A", /\bchick[\s-]?fil[\s-]?a\b/i], ["Chipotle", /\bchipotle\b/i], ["Subway", /\bsubway\b/i],
  ["Panera Bread", /\bpanera\b/i], ["Wendy's", /\bwendy'?s\b/i], ["Burger King", /\bburger\s*king\b/i], ["Taco Bell", /\btaco\s*bell\b/i],
  ["Domino's", /\bdomino'?s\b/i], ["Pizza Hut", /\bpizza\s*hut\b/i], ["The UPS Store", /\bups\s*store\b/i], ["FedEx", /\bfedex\b/i],
  ["USPS", /\busps\b|\bpostal\s*service\b/i], ["Amazon", /\bamazon\b/i], ["Apple", /\bapple\s*store\b/i]
];

function knownShop(lines) {
  const all = lines.join("\n");
  for (let i = 0; i < KNOWN_SHOPS.length; i++) if (KNOWN_SHOPS[i][1].test(all)) return KNOWN_SHOPS[i][0];
  return "";
}

// How much a header line looks like a shop's name: mostly letters, real words, near the top.
function merchantScore(line, index) {
  const letters = (line.match(/[A-Za-z]/g) || []).length;
  const words = line.split(/\s+/).filter((word) => /^[A-Za-z&'.-]{2,}$/.test(word));
  if (letters / line.replace(/\s/g, "").length < 0.7 || !words.length) return 0;
  if (words.some((word) => word.length >= 3 && !/[aeiouy]/i.test(word) && !/^[A-Z&.]{2,5}$/.test(word))) return 0;
  return 10 - index + Math.min(words.length, 4) + (line === line.toUpperCase() ? 2 : 0);
}

function labelledAmount(lines, pattern) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!pattern.test(lines[i])) continue;
    const money = priceTokens(lines[i], true);
    if (money.length) return money[money.length - 1].minor;
  }
  return 0;
}

// A receipt date is today or earlier, and not years old: a misread is skipped, not used.
function plausibleReceiptDate(date, today) {
  if (!date || !today) return !!date;
  const now = Date.parse(today + "T00:00:00Z");
  const then = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(then) && then <= now + 86400000 && now - then <= 3 * 366 * 86400000;
}

// Pulls merchant, total, and date off a shop receipt.
function parseReceiptText(text, today, dayFirst, currency) {
  return withCurrency(currency, () => readReceiptText(text, today, dayFirst));
}

// ---- What else a receipt says: the items, and how it was paid ----
const CHANGE_LINE = /\b(change(?:\s*due)?|cambio|vuelto|r[üu]ckgeld|wechselgeld|monnaie|rendu|troco)\b|お釣り|找零/i;
const CASH_LINE = /\b(cash(?!\s*back)|tendered|tend|efectivo|bargeld|gegeben|esp[eè]ces|dinheiro)\b|お預り|預り/i;
const CARD_BRANDS = [[/\bvisa\b/i, "Visa"], [/\bmaster\s*card\b|\bmc\b/i, "Mastercard"], [/\bamex\b|american\s*express/i, "American Express"], [/\bdiscover\b/i, "Discover"],
  [/\binterac\b/i, "Interac"], [/apple\s*pay/i, "Apple Pay"], [/google\s*pay/i, "Google Pay"], [/\bdebit\b/i, "Debit card"], [/\bcredit\b/i, "Credit card"]];

const CARD_PAY = /\b(debit|credit|card|visa|master\s*card|amex|discover|eft|interac|chip|contactless|tarjeta|carte|karte|cart[aã]o)\b/i;

// The cash handed over and the change given, each from its own labelled line.
function cashAndChange(lines) {
  let cash = 0, change = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const money = priceTokens(line, true).filter((m) => /[.,]\d{2}$/.test(String(m.raw || "")) || /[$£€¥]/.test(String(m.raw || "")));
    if (!money.length) continue;
    if (!change && CHANGE_LINE.test(line)) change = money[money.length - 1].minor;
    // "DEBIT TEND 4.72" is a card payment, not cash handed over.
    else if (!cash && CASH_LINE.test(line) && !CHANGE_LINE.test(line) && !CARD_PAY.test(line)) cash = money[money.length - 1].minor;
  }
  return { cash, change };
}

// How it was paid: cash, or the card brand and its last four digits.
function receiptPayment(lines, cash) {
  if (cash > 0) return { method: "Cash", last4: "" };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const brand = CARD_BRANDS.find(([re]) => re.test(line));
    if (!brand) continue;
    const four = /(?:[*xX#•]{2,}|ending(?:\s*in)?|acct|account)\s*[:#]?\s*[*xX#•]*\s*(\d{4})\b/i.exec(line) || /(\d{4})\s*$/.exec(line.replace(/[\s$]*\d+[.,]\d{2}\s*$/, ""));
    return { method: brand[1], last4: four ? four[1] : "" };
  }
  return { method: "", last4: "" };
}

// Each line above the subtotal (or total) that names something and ends in a price is an item.
// Store codes, tax flags, and quantity marks are tidied away; "2 @ 3.99" becomes a quantity.
function receiptItems(lines) {
  const stop = lines.findIndex((line) => /\bsub\s*-?total\b|zwischensumme|sous-?total|subtotale|小計/i.test(line) || lineTotalKind(line) === "grand" || lineTotalKind(line) === "total");
  const scope = stop === -1 ? lines : lines.slice(0, stop);
  const items = [];
  let waiting = "";
  scope.forEach((raw) => {
    const line = String(raw || "").trim();
    if (!line || isCardLine(line) || TENDER_LINE.test(line) || CHANGE_LINE.test(line)) { waiting = ""; return; }
    // "2 @ 3.25 PAPER TOWELS 6.50" starts like a street number; a line with a price in cents is not an address.
    if (looksLikeAddress(line) && !/\d[.,]\d{2}\b/.test(line)) { waiting = ""; return; }
    if (lineTotalKind(line) === "skip" && !/\b(items?|qty|quantity)\b/i.test(line)) { waiting = ""; return; }
    if (/\b(tel|phone|fax|store|register|cashier|trans(?:action)?|receipt|order|ticket)\b\s*#?\s*\d/i.test(line) || /\d{1,2}:\d{2}/.test(line)) { waiting = ""; return; }
    const money = priceTokens(line, true).filter((m) => /[.,]\d{2}$/.test(String(m.raw || "")));
    const letters = (line.match(/[A-Za-z\u00c0-\u024f\u3040-\u30ff\u4e00-\u9fff]/g) || []).length;
    if (!money.length) { waiting = letters >= 3 && !parseLooseDate(line) ? line : ""; return; }
    const last = money[money.length - 1];
    let name = line.slice(0, line.lastIndexOf(String(last.raw))).trim();
    let qty = 1;
    const at = /(\d+(?:[.,]\d+)?)\s*(?:@|x|×)\s*\$?\d+[.,]\d{2}/i.exec(line);
    if (at) { qty = Math.max(1, Math.round(Number(at[1].replace(",", ".")))); name = name.replace(at[0], "").trim(); }
    const lead = /^(\d{1,3})\s*(?:x|×)?\s+(?=[A-Za-z])/i.exec(name);
    if (lead && !at) { qty = Math.max(1, Number(lead[1])); name = name.slice(lead[0].length); }
    name = name.replace(/^\d{5,}\s*/, "").replace(/\s+\d{5,}\b/g, "").replace(/[\s$]*\d+[.,]\d{2}\s*$/, "").replace(/\s+(?:[A-Z]|TX|NT|FT|TF)$/, "").replace(/[*#|_]+/g, " ").replace(/\s+/g, " ").trim();
    if (!/[A-Za-z\u00c0-\u024f\u3040-\u30ff\u4e00-\u9fff]{2,}/.test(name) && waiting) name = waiting.replace(/^\d{5,}\s*/, "").trim();
    waiting = "";
    if (!/[A-Za-z\u00c0-\u024f\u3040-\u30ff\u4e00-\u9fff]{2,}/.test(name) || parseLooseDate(name)) return;
    if (last.minor <= 0 || items.length >= 40) return;
    items.push({ name: name.slice(0, 60), qty, amountMinor: last.minor });
  });
  return items;
}

// How it was paid, in a few words: "Cash", "Visa \u2022\u2022\u2022\u2022 4321", "Debit card".
function paymentLabel(payment) {
  const p = payment || {};
  if (!p.method) return "";
  return String(p.method).slice(0, 30) + (/^\d{4}$/.test(String(p.last4 || "")) ? " \u2022\u2022\u2022\u2022 " + p.last4 : "");
}

// The extra facts a scan found, cleaned for saving with the expense.
function receiptExtras(scan) {
  const s = scan || {};
  const out = {};
  const money = (v) => Number.isSafeInteger(v) && v > 0 && v < 1e12;
  if (money(s.subtotalMinor)) out.subtotalMinor = s.subtotalMinor;
  if (money(s.tenderedMinor)) out.tenderedMinor = s.tenderedMinor;
  if (money(s.changeMinor)) out.changeMinor = s.changeMinor;
  if (s.payment && s.payment.method) out.payment = { method: String(s.payment.method).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 30), last4: /^\d{4}$/.test(String(s.payment.last4 || "")) ? String(s.payment.last4) : "" };
  return out;
}

// Items as saved: a name, how many, and the line's amount. Anything else is dropped.
function cleanItems(items) {
  return (Array.isArray(items) ? items : []).filter((it) => it && typeof it === "object").slice(0, 60).map((it) => ({
    name: String(it.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60) || "Item",
    qty: Number.isSafeInteger(it.qty) && it.qty > 0 && it.qty < 10000 ? it.qty : 1,
    amountMinor: Number.isSafeInteger(it.amountMinor) && it.amountMinor >= 0 && it.amountMinor < 1e12 ? it.amountMinor : 0
  }));
}

// What the items add up to, against what they should: the subtotal, or the total less tax, or the total.
function itemsCheck(items, facts) {
  const list = cleanItems(items);
  const f = facts || {};
  const sum = list.reduce((acc, it) => acc + it.amountMinor, 0);
  if (!list.length || !sum) return { sumMinor: 0, targetMinor: 0, gapMinor: 0, state: "none" };
  const target = f.subtotalMinor > 0 ? f.subtotalMinor : (f.totalMinor > 0 ? f.totalMinor - (f.taxMinor > 0 && f.taxMinor < f.totalMinor ? f.taxMinor : 0) : 0);
  if (!target) return { sumMinor: sum, targetMinor: 0, gapMinor: 0, state: "sum" };
  const gap = target - sum;
  return { sumMinor: sum, targetMinor: target, gapMinor: gap, state: gap === 0 ? "match" : (gap > 0 ? "short" : "over") };
}

// The shop part of a name, so "DOLLAR GENERAL #31889" and "Dollar General Store" are one shop.
function shopKey(name) {
  return merchantKey(String(name || "").replace(/['\u2019]/g, "")).replace(/^(?:sq|tst|pp|sp|py|dd)\s+/, "").replace(/\b(?:store|stores|shop|supercenter|super center)\b/g, " ")
    .replace(/\s+/g, " ").trim().split(" ").slice(0, 2).join(" ");
}

// The category you last filed this shop under, so the next receipt or bank charge from it
// is filed the same way. Only your own choices count, never the assistant's guesses.
function learnedCategory(transactions, name, exceptId) {
  const key = shopKey(name);
  if (!key || key.length < 3) return "";
  let best = null;
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || tx.kind !== "out" || tx.id === exceptId || tx.autoFiled || tx.mileage) return;
    if (!tx.category || tx.category === "Uncategorized" || tx.category === "Other") return;
    if (shopKey(tx.name) !== key) return;
    if (!best || String(tx.date || "") >= String(best.date || "")) best = tx;
  });
  return best ? String(best.category).slice(0, 40) : "";
}

// Changes to a filed expense. A bank charge or a drive keeps its amount: that came from the bank
// or the trip, so only the name, category, items, and note change.
function updateExpense(transactions, id, changes) {
  const list = Array.isArray(transactions) ? transactions : [];
  const tx = list.find((row) => row && row.id === id && row.kind === "out");
  if (!tx) return { transactions: list, updated: false, reason: "not_found" };
  const c = changes || {};
  const locked = isBankTx(tx) || !!tx.bankId || !!tx.mileage;
  const next = Object.assign({}, tx);
  if (typeof c.name === "string" && c.name.trim()) next.name = c.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80);
  if (!locked && Number.isSafeInteger(c.amountMinor) && c.amountMinor > 0 && c.amountMinor < 1e12) next.amountMinor = c.amountMinor;
  if (typeof c.category === "string") {
    next.category = c.category.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40);
    if (next.category !== tx.category) delete next.autoFiled;
  }
  if (Array.isArray(c.items)) {
    const items = cleanItems(c.items);
    if (items.length) next.items = items; else delete next.items;
  }
  if (typeof c.jobId === "string") {
    if (c.jobId) next.jobId = c.jobId.slice(0, 60); else delete next.jobId;
  }
  if (typeof c.memo === "string") {
    const memo = c.memo.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200);
    if (memo) next.memo = memo; else delete next.memo;
  }
  if (typeof c.tag === "string") {
    const tag = c.tag.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40);
    if (tag) next.tag = tag; else delete next.tag;
  }
  if (next.taxMinor && next.taxMinor >= next.amountMinor) delete next.taxMinor;
  const same = JSON.stringify(next) === JSON.stringify(tx);
  return { transactions: same ? list : list.map((row) => (row === tx ? next : row)), updated: !same, locked };
}

// Items as editable lines ("2 x Coffee 7.00"), and back again.
function itemsToText(items, currency) {
  const exponent = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  return (Array.isArray(items) ? items : []).map((it) => (it.qty > 1 ? it.qty + " x " : "") + it.name + "  " + (it.amountMinor / Math.pow(10, exponent)).toFixed(exponent)).join("\n");
}

function itemsFromText(text, currency) {
  const exponent = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  return String(text || "").split(/\n+/).map((line) => line.trim()).filter(Boolean).slice(0, 60).map((line) => {
    const m = /^(?:(\d{1,3})\s*[x×]\s+)?(.*?)\s+\$?(\d[\d,]*(?:\.\d+)?)$/i.exec(line);
    if (!m) return { name: line.slice(0, 60), qty: 1, amountMinor: 0 };
    const typed = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(m[3]) ? m[3].replace(/,/g, "") : m[3].replace(",", ".");
    const value = parseDecimalToScale(typed, exponent);
    return { name: m[2].trim().slice(0, 60) || "Item", qty: m[1] ? Math.max(1, Number(m[1])) : 1, amountMinor: value.ok ? value.value : 0 };
  });
}

function readReceiptText(text, today, dayFirst) {
  const lines = cleanLines(text);
  const found = { merchant: "", totalMinor: 0, date: "", category: "", fields: 0 };
  if (!lines.length) return found;

  let totalMinor = readLabeledTotal(lines);
  // Subtotal plus tax checks the total. When the total and the sum disagree, the one the
  // card, debit, or cash line paid wins; failing that, a total below the sum is a misread.
  const sub = labelledAmount(lines, /\bsub\s*-?total\b|\bzwischensumme\b|\bsous-?total\b|\bsubtotale\b|小計/i);
  const tax = labelledAmount(lines, /\b(?:sales\s*)?(?:tax|vat|gst|hst|qst|pst|mwst|ust|tva|iva|btw)\b|消費税/i);
  const tender = tenderAmounts(lines);
  const paidOf = (amount) => tender.indexOf(amount) !== -1;
  if (sub && tax > 0 && tax < sub) {
    const sum = sub + tax;
    if (!totalMinor) totalMinor = sum;
    else if (totalMinor !== sum) {
      if (paidOf(sum) && !paidOf(totalMinor)) totalMinor = sum;
      else if (!paidOf(totalMinor) && totalMinor < sum) totalMinor = sum;
    }
  } else if (sub) {
    if (!totalMinor || totalMinor < sub) totalMinor = sub;
  }
  // A total that adds up (two amounts make it, and it was paid) settles what the labels could not.
  const adds = consistentTotal(lines);
  if (!totalMinor) totalMinor = adds;
  else if (adds && adds !== totalMinor && paidOf(adds) && !paidOf(totalMinor)) totalMinor = adds;
  if (!totalMinor) {
    // Still nothing: the largest real price, never a card, a year, a street number, or a bare whole number.
    lines.forEach((line) => {
      if (lineTotalKind(line) === "skip") return;
      if (parseLooseDate(line) && !/[$£€¥]/.test(line)) return;
      if (looksLikeAddress(line) || isCardLine(line)) return;
      priceTokens(line, false).forEach((item) => {
        if (!(/[$£€¥]/.test(item.raw) || /[.,]\d{1,2}$/.test(item.raw))) return;
        if (item.minor > totalMinor) totalMinor = item.minor;
      });
    });
  }
  // Cash handed over minus the change given is what was spent. Two labelled amounts that agree
  // beat one misread TOTAL line: $50.00 cash and $31.30 change is an $18.70 receipt.
  const till = cashAndChange(lines);
  if (till.cash > 0 && till.change > 0 && till.cash > till.change) {
    const spent = till.cash - till.change;
    // Keep a total that subtotal plus tax already proves (the change was the misread); otherwise the till wins.
    const proven = sub && tax > 0 && sub + tax === totalMinor && spent !== sub + tax && spent !== sub;
    if (totalMinor + till.change !== till.cash && !proven) totalMinor = spent;
    found.tenderedMinor = till.cash;
    found.changeMinor = till.change;
  }
  if (totalMinor > 0) { found.totalMinor = totalMinor; found.fields += 1; }
  found.payment = receiptPayment(lines, till.cash);
  found.items = receiptItems(lines);
  // The tax on the receipt (for VAT/GST claims and the books), only when it fits the total.
  if (tax > 0 && totalMinor > 0 && tax < totalMinor) {
    found.taxMinor = tax;
    if (sub && sub + tax === totalMinor) found.subtotalMinor = sub;
  }

  for (let i = 0; i < lines.length && !found.date; i++) {
    // "11/2O/2O26": the reader's O for 0 inside a date.
    const date = parseLooseDate(lines[i].replace(/[\dOo]{1,4}[\/.-][\dOo]{1,2}[\/.-][\dOo]{2,4}/g, (m) => m.replace(/[Oo]/g, "0")), today, dayFirst);
    if (date && plausibleReceiptDate(date, today)) { found.date = date; found.fields += 1; }
  }

  // Only the header and the thank-you or web-address lines: an item called "Shell pasta" is not Shell.
  const firstPrice = lines.findIndex((line) => /[$£€¥]\s?\d|\d[.,]\d{2}\b/.test(line));
  const top = lines.slice(0, Math.min(8, firstPrice === -1 ? 8 : firstPrice));
  let header = knownShop(top.concat(lines.filter((line) => /www\.|\.com\b|thank|shopping|visit/i.test(line))));
  if (!header) {
    let best = 0;
    lines.slice(0, 8).map(merchantName).forEach((line, index) => {
      if (!merchantLine(line)) return;
      const score = merchantScore(line, index);
      if (score > best) { best = score; header = line; }
    });
  }
  if (header) {
    found.merchant = header.replace(/[*#|]+/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
    found.fields += 1;
    found.category = guessCategory(found.merchant);
  }
  return found;
}

// Pulls client, number, total, and due date off a paper invoice.
function parseInvoiceText(text, today, dayFirst, currency) {
  return withCurrency(currency, () => readInvoiceText(text, today, dayFirst));
}

function readInvoiceText(text, today, dayFirst) {
  const lines = cleanLines(text);
  const found = { client: "", number: "", totalMinor: 0, due: "", email: "", phone: "", fields: 0 };
  if (!lines.length) return found;
  const all = lines.join("\n");

  const number = /\b(?:invoice|inv)\s*(?:number|no\.?|#)?\s*[:#]?\s*([A-Z]{0,4}-?\d{2,8})\b/i.exec(all);
  if (number) { found.number = number[1].toUpperCase().slice(0, 20); found.fields += 1; }

  const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(all);
  if (email) { found.email = email[0].toLowerCase(); found.fields += 1; }

  const phone = /(\+?\d[\d\s().-]{7,17}\d)/.exec(all.replace(/\b(?:invoice|inv|no|#)\s*[:#]?\s*\d+/gi, ""));
  if (phone) {
    const clean = cleanPhone(phone[1]);
    if (clean) { found.phone = clean; found.fields += 1; }
  }

  const totalMinor = readLabeledTotal(lines);
  if (totalMinor > 0) { found.totalMinor = totalMinor; found.fields += 1; }

  const dueLine = lines.find((line) => /\bdue\b/i.test(line) && parseLooseDate(line, today, dayFirst));
  if (dueLine) { found.due = parseLooseDate(dueLine, today, dayFirst); found.fields += 1; }

  const billIndex = lines.findIndex((line) => /\b(bill\s*to|invoice\s*to|sold\s*to|customer)\b/i.test(line));
  if (billIndex !== -1) {
    const sameLine = lines[billIndex].replace(/.*\b(?:bill\s*to|invoice\s*to|sold\s*to|customer)\b\s*:?\s*/i, "").trim();
    const next = lines.slice(billIndex + 1).find((line) => !NOT_A_NAME.test(line));
    const name = sameLine && !NOT_A_NAME.test(sameLine) ? sameLine : next;
    if (name) { found.client = name.slice(0, 60); found.fields += 1; }
  }
  if (!found.client) {
    const header = lines.slice(0, 4).find((line) =>
      line.length >= 3 && line.length <= 40 && !NOT_A_NAME.test(line) && !/invoice|receipt|statement/i.test(line));
    if (header) { found.client = header.slice(0, 60); found.fields += 1; }
  }
  return found;
}

// ---- Activity feed and notifications ----
// Every change worth telling the owner about becomes one entry. The feed lives
// in the books, so it syncs: something recorded on a phone shows on the laptop.
// Each device remembers which entries it has already shown, so nothing is
// announced twice.
const ACTIVITY_MAX = 60;
const ACTIVITY_KINDS = [
  "sent", "paid", "overdue", "match", "sort", "recur", "late_fee", "reminded", "collections", "edited",
  // Bank feed. Nothing produces these yet: they arrive once a bank provider is
  // connected and its events are handed to applyBankEvents.
  "check_cleared", "deposit", "bill_paid", "payment_cleared"
];
const BANK_KINDS = ["check_cleared", "deposit", "bill_paid", "payment_cleared"];

function cleanActivity(value) {
  if (!Array.isArray(value)) return [];
  const seen = {};
  return value.filter((item) => {
    if (!item || typeof item !== "object") return false;
    if (typeof item.id !== "string" || item.id.length > 120 || seen[item.id]) return false;
    if (typeof item.text !== "string" || typeof item.at !== "string") return false;
    if (ACTIVITY_KINDS.indexOf(item.kind) === -1) return false;
    seen[item.id] = true;
    return true;
  }).map((item) => {
    const row = {
      id: item.id,
      at: item.at.slice(0, 25),
      kind: item.kind,
      text: item.text.slice(0, 200),
      docId: typeof item.docId === "string" ? item.docId.slice(0, 120) : undefined
    };
    if (typeof item.account === "string" && item.account.trim()) row.account = item.account.trim().slice(0, 80);
    return row;
  }).slice(0, ACTIVITY_MAX);
}

// Adds entries, newest first, ignoring ids already in the feed.
function addActivity(activity, entries) {
  const list = cleanActivity(activity);
  const have = {};
  list.forEach((item) => { have[item.id] = true; });
  const fresh = cleanActivity(entries).filter((item) => !have[item.id]);
  if (!fresh.length) return list;
  return fresh.concat(list).sort((a, b) => (a.at < b.at ? 1 : (a.at > b.at ? -1 : 0))).slice(0, ACTIVITY_MAX);
}

function activityEntry(kind, text, at, extra) {
  return Object.assign({ id: uniqueId(kind), at: at || new Date().toISOString(), kind, text }, extra || {});
}

// Invoices that have just passed their due date and have not been announced yet.
function overdueActivity(docs, today, activity) {
  const day = today || todayIso();
  const told = {};
  cleanActivity(activity).forEach((item) => { if (item.kind === "overdue" && item.docId) told[item.docId] = true; });
  return (docs || []).filter((doc) => isOpenInvoice(doc) && doc.due && doc.due < day && !told[doc.id]).map((doc) =>
    activityEntry("overdue", (doc.number || "An invoice") + " for " + doc.name + " is overdue: "
      + formatMoney(balanceOf(doc), doc.currency) + ", due " + prettyDate(doc.due) + ".",
      day + "T09:00:00.000Z", { docId: doc.id }));
}

// What this device has not shown a notification for yet. Entries older than a
// day are skipped, so installing the app does not replay the whole history.
function unseenActivity(activity, seenIds, nowMs) {
  const seen = Array.isArray(seenIds) ? seenIds : [];
  const cutoff = new Date((nowMs || Date.now()) - 36 * 60 * 60 * 1000).toISOString();
  return cleanActivity(activity).filter((item) => item.at >= cutoff && seen.indexOf(item.id) === -1);
}

// ---- Bank feed plumbing ----
// A connected bank provider hands over events like these; nothing produces them
// yet. Each event: { kind, amountMinor, currency, name, date, reference }.
function bankEventText(event) {
  const amount = formatMoney(Math.abs(Number(event.amountMinor) || 0), event.currency || "USD");
  const who = String(event.name || "").trim();
  const when = /^\d{4}-\d{2}-\d{2}$/.test(String(event.date || "")) ? " on " + prettyDate(event.date) : "";
  const ref = event.reference ? " (" + String(event.reference).slice(0, 40) + ")" : "";
  if (event.kind === "check_cleared") return "Check" + ref + " for " + amount + " cleared" + when + ".";
  if (event.kind === "deposit") return amount + " was deposited" + (who ? " from " + who : "") + when + ".";
  if (event.kind === "bill_paid") return "A bill of " + amount + (who ? " to " + who : "") + " was paid" + when + ".";
  return amount + (who ? " from " + who : "") + " cleared your account" + when + ".";
}

function applyBankEvents(activity, events, nowIso) {
  const fresh = (Array.isArray(events) ? events : []).filter((event) =>
    event && BANK_KINDS.indexOf(event.kind) !== -1 && Number.isFinite(Number(event.amountMinor))
  ).map((event) => {
    const extra = {};
    // A provider id keeps the same event from being added twice.
    if (event.id) extra.id = "bank-" + String(event.id).slice(0, 100);
    if (event.account) extra.account = String(event.account).slice(0, 80);
    return Object.assign(
      activityEntry(event.kind, bankEventText(event), /^\d{4}-\d{2}-\d{2}/.test(String(event.at || "")) ? event.at : (nowIso || new Date().toISOString())),
      extra
    );
  });
  return addActivity(activity, fresh);
}

// Bank activity as entries in the books: money out is an expense, money in is income. Each keeps
// the bank's own id, so the same transaction is never added twice, and a deleted one stays deleted.
function bankTransactions(events, currency, today) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? today : todayIso();
  return (Array.isArray(events) ? events : []).filter((e) => e && e.id && BANK_KINDS.indexOf(e.kind) !== -1 && Number.isSafeInteger(Number(e.amountMinor)) && Number(e.amountMinor) > 0)
    .map((e) => {
      const name = String(e.name || "").trim().slice(0, 80) || (e.kind === "check_cleared" ? "Check" + (e.reference ? " #" + String(e.reference).slice(0, 12) : "") : (e.kind === "deposit" ? "Deposit" : "Bank payment"));
      return {
        id: "bank-" + String(e.id).slice(0, 100),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || "")) ? e.date : day,
        amountMinor: Number(e.amountMinor),
        currency: /^[A-Z]{3}$/.test(String(e.currency || "")) ? e.currency : (currency || "USD"),
        kind: e.kind === "deposit" ? "in" : "out",
        name,
        accountId: "bank",
        bank: String(e.account || "").slice(0, 80) || "Bank"
      };
    });
}

// ---- One purchase, counted once: a receipt and the bank's record of it ----
function daysApart(a, b) {
  const x = Date.parse(String(a || "") + "T00:00:00Z");
  const y = Date.parse(String(b || "") + "T00:00:00Z");
  return Number.isFinite(x) && Number.isFinite(y) ? Math.abs(x - y) / 86400000 : Infinity;
}

function isBankTx(tx) { return !!tx && (tx.accountId === "bank" || /^bank-/.test(String(tx.id || ""))); }

// The same shop, even when the bank writes it "POS DEBIT DOLLAR GENERAL #1234".
function sameShop(a, b) {
  const x = shopKey(a);
  const y = shopKey(b);
  if (!x || !y) return false;
  const first = (k) => k.split(" ")[0];
  return x === y || (first(x) === first(y) && first(x).length >= 4);
}

// The bank charge a card receipt belongs to: the same amount and shop, within five days.
// A cash receipt never matches: cash does not show up on the bank.
function receiptBankMatch(transactions, expense) {
  const e = expense || {};
  if (!(e.amountMinor > 0) || (e.payment && e.payment.method === "Cash") || e.reimburse) return null;
  let best = null;
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!isBankTx(tx) || tx.kind !== "out" || tx.receiptPhoto || tx.currency !== e.currency || tx.amountMinor !== e.amountMinor) return;
    const gap = daysApart(tx.date, e.date);
    if (gap > 5 || !sameShop(tx.name, e.name)) return;
    if (!best || gap < best.gap) best = { tx, gap };
  });
  return best ? best.tx : null;
}

// A receipt joins the bank's record of the purchase: the photo, items, and details go on it,
// the receipt's shop name replaces the bank's code, and the amount stays the bank's.
function attachReceipt(transactions, bankId, expense) {
  const e = expense || {};
  let attached = false;
  const next = (Array.isArray(transactions) ? transactions : []).map((tx) => {
    if (!tx || tx.id !== bankId || attached) return tx;
    attached = true;
    const copy = Object.assign({}, tx);
    ["receiptPhoto", "items", "memo", "subtotalMinor", "payment", "tenderedMinor", "changeMinor", "jobId"].forEach((key) => {
      if (e[key] !== undefined && e[key] !== null && e[key] !== "") copy[key] = e[key];
    });
    if (Number.isSafeInteger(e.taxMinor) && e.taxMinor > 0 && e.taxMinor < tx.amountMinor) copy.taxMinor = e.taxMinor;
    if (e.category) { copy.category = String(e.category).slice(0, 40); delete copy.autoFiled; }
    if (e.name && e.name !== tx.name) { copy.bankName = tx.name; copy.name = String(e.name).slice(0, 80); }
    return copy;
  });
  return { transactions: next, attached };
}

function addBankTransactions(transactions, added, deleted) {
  const gone = deleted && typeof deleted === "object" ? deleted : {};
  const have = {};
  const list = Array.isArray(transactions) ? transactions.slice() : [];
  list.forEach((tx) => { if (tx && tx.id) have[tx.id] = true; if (tx && tx.bankId) have[tx.bankId] = true; });
  let count = 0;
  let matched = 0;
  (Array.isArray(added) ? added : []).forEach((tx) => {
    if (!tx || have[tx.id] || Object.prototype.hasOwnProperty.call(gone, tx.id)) return;
    have[tx.id] = true;
    // A card receipt you already filed for this purchase: the bank's record joins it instead of counting twice.
    if (tx.kind === "out") {
      const at = list.findIndex((row) => row && row.kind === "out" && !isBankTx(row) && !row.bankId && !row.mileage && !row.reimburse
        && !(row.payment && row.payment.method === "Cash") && row.currency === tx.currency && row.amountMinor === tx.amountMinor
        && daysApart(row.date, tx.date) <= 5 && sameShop(row.name, tx.name));
      if (at !== -1) {
        list[at] = Object.assign({}, list[at], { bankId: tx.id, bankName: tx.name, bank: tx.bank });
        matched += 1;
        return;
      }
    }
    list.push(tx);
    count += 1;
  });
  list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return { transactions: list, added: count, matched };
}

// The total balance of the linked bank accounts that belong to one set of books.
function linkedBalance(items, holders, kind) {
  let minor = 0, accounts = 0, currency = "";
  (Array.isArray(items) ? items : []).forEach((item) => {
    if (((holders || {})[item.itemId] || kind) !== kind) return;
    (item.accounts || []).forEach((a) => {
      if (a.balanceMinor == null) return;
      accounts += 1;
      currency = currency || a.currency;
      // A credit card or loan balance is money owed, not money held.
      minor += /credit|loan|mortgage/i.test(String(a.type || "")) ? -a.balanceMinor : a.balanceMinor;
    });
  });
  return { minor, accounts, currency: currency || "USD" };
}

// Match a bank statement without moving money. The ending balance should equal the
// opening balance plus the ticked lines (money in minus money out). Lines already
// matched, and other currencies, stay out of this pass.
function reconcileStatement(transactions, statementMinor, openingMinor, clearedIds, currency) {
  const want = {};
  (Array.isArray(clearedIds) ? clearedIds : []).forEach((id) => { if (typeof id === "string" && id) want[id] = true; });
  const opening = Number.isSafeInteger(openingMinor) ? openingMinor : 0;
  const statement = Number.isSafeInteger(statementMinor) ? statementMinor : 0;
  let clearedNet = 0;
  const lines = [];
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (!tx || typeof tx.id !== "string") return;
    if (currency && tx.currency && tx.currency !== currency) return;
    const side = tx.kind === "transfer" && tx.transferFrom === "own" ? tx.transferSide : tx.kind;
    const sign = side === "in" ? 1 : (side === "out" || tx.kind === "refund") ? -1 : 0;
    if (!sign || !Number.isSafeInteger(tx.amountMinor)) return;
    if (tx.reconciled) return;
    const cleared = !!want[tx.id];
    if (cleared) clearedNet += sign * tx.amountMinor;
    lines.push({
      id: tx.id,
      name: String(tx.name || "").slice(0, 80),
      date: String(tx.date || ""),
      kind: tx.kind,
      amountMinor: tx.amountMinor,
      cleared
    });
  });
  const booksMinor = opening + clearedNet;
  const differenceMinor = statement - booksMinor;
  return { statementMinor: statement, openingMinor: opening, booksMinor, clearedNet, differenceMinor, balanced: differenceMinor === 0, lines };
}

// A new expense goes on the card linked to the account you are in, so a
// personal receipt shows under the personal card, not the business card.
function expenseAccountId(links, accountKind) {
  const own = (Array.isArray(links) ? links : []).filter((link) => link.holder === accountKind);
  const card = own.find((link) => link.kind === "Credit") || own[0];
  if (card) return card.id;
  return accountKind === "personal" ? "pcard" : "card";
}

// Each account keeps its own books. Save the open ledger back before switching,
// so matched deposits and new expenses survive a trip to the other account.
function switchAccountBooks(books, fromKind, toKind, current) {
  const store = Object.assign({}, books);
  if (ACCOUNT_KINDS.indexOf(fromKind) !== -1 && Array.isArray(current)) store[fromKind] = current;
  if (ACCOUNT_KINDS.indexOf(toKind) === -1) return { books: store, transactions: current, kind: fromKind };
  return { books: store, transactions: store[toKind] || [], kind: toKind };
}

const AUTO_CATEGORY_RULES = [
  [/lumber|hardware|home depot|lowe'?s|tile|concrete/i, "Materials"],
  [/fuel|gas station|shell|chevron|exxon|parking|toll|uber|lyft/i, "Travel"],
  [/restaurant|caf[eé]|coffee|starbucks|dunkin|mc\s*donald|burger|pizza|taco|chipotle|subway|panera|wendy|chick-fil-a|domino|grill|diner|bistro|bakery/i, "Meals"],
  [/paint|supplies|supply|office|staples/i, "Supplies"],
  [/market|grocer|whole foods|trader joe/i, "Groceries"],
  [/rent|mortgage|landlord/i, "Housing"],
  [/insurance/i, "Insurance"],
  [/phone|internet|electric|water|utility/i, "Utilities"]
];

// Short dates inside sentences follow the person's language once the app sets it (English by default).
let textLocale = "";
function setTextLocale(locale) { textLocale = LOCALE_SHAPE.test(String(locale || "")) && !/^en(-US)?$/.test(locale) ? locale : ""; }

function prettyDate(iso) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parts = String(iso || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return String(iso || "");
  if (textLocale) {
    try { return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).toLocaleDateString(textLocale, { month: "short", day: "numeric", timeZone: "UTC" }); } catch (error) { /* English below */ }
  }
  return months[parts[1] - 1] + " " + parts[2];
}

function guessCategory(name) {
  const text = String(name || "");
  for (let i = 0; i < AUTO_CATEGORY_RULES.length; i++) {
    if (AUTO_CATEGORY_RULES[i][0].test(text)) return AUTO_CATEGORY_RULES[i][1];
  }
  return "";
}

// The assistant's automatic pass. It does the bookkeeping that stays inside the
// books (match a deposit, file an expense, start next month's draft) and
// returns those as `done`. Anything a customer would see (a reminder, a late
// fee on their invoice, the weekly note) is prepared and returned as `waiting`
// for one lime tap. Running it twice does nothing new the second time.
function autopilot(docs, transactions, today, options) {
  const opts = options || {};
  const day = today || LEDGER_TODAY;
  const empty = { docs, transactions, done: [], waiting: [] };
  if (opts.enabled === false) return empty;
  const skip = Array.isArray(opts.skip) ? opts.skip : [];
  let nextDocs = docs.slice();
  let nextTx = transactions.slice();
  const done = [];
  const waiting = [];

  if (opts.kind !== "personal") {
    transactions.forEach((tx) => {
      if (skip.indexOf("match:" + tx.id) !== -1) return;
      const live = nextTx.find((row) => row.id === tx.id);
      const suggestion = suggestDepositMatch(nextDocs, nextTx, live);
      if (!suggestion) return;
      const before = nextDocs.find((doc) => doc.id === suggestion.invoiceId);
      const calc = calculateDocument(before);
      nextDocs = applyDepositMatch(nextDocs, suggestion.invoiceId, suggestion.amountMinor, day);
      nextTx = linkDeposit(nextTx, live.id, suggestion.invoiceId, calc.ok ? calc : null);
      done.push({
        key: "match",
        txId: live.id,
        invoiceId: suggestion.invoiceId,
        text: "Matched the " + formatMoney(suggestion.amountMinor, live.currency) + " deposit from " + live.name
          + " to " + (before.number || before.name) + ". Balance left: " + formatMoney(suggestion.balanceAfterMinor, live.currency) + "."
      });
    });
  }

  nextTx = nextTx.map((tx) => {
    const unfiled = !tx.category || tx.category === "Uncategorized";
    if (tx.kind !== "out" || !unfiled || skip.indexOf("sort:" + tx.id) !== -1) return tx;
    const category = learnedCategory(transactions, tx.name, tx.id) || guessCategory(tx.name);
    if (!category) return tx;
    done.push({
      key: "sort",
      txId: tx.id,
      text: "Filed " + tx.name + " (" + formatMoney(tx.amountMinor, tx.currency) + ") under " + category + "."
    });
    return Object.assign({}, tx, { category, autoFiled: true });
  });

  if (opts.kind !== "personal") {
    nextDocs.slice().forEach((doc) => {
      if (!doc.repeatMonthly || doc.type !== "invoice") return;
      const recur = recurInvoice(doc, day, nextDocs);
      if (!recur.ok || skip.indexOf("recur:" + recur.doc.id) !== -1) return;
      nextDocs = nextDocs.concat([Object.assign({}, recur.doc, { autoMade: true })]);
      done.push({
        key: "recur",
        invoiceId: recur.doc.id,
        sourceId: doc.id,
        text: "Started next month's draft for " + doc.name + ", due " + prettyDate(recur.doc.due) + ", "
          + formatMoney(recur.doc.totalMinor, recur.doc.currency) + ". It is not sent."
      });
    });

    nextDocs.forEach((doc) => {
      if (!isOpenInvoice(doc) || !doc.due || doc.due >= day) return;
      const owed = formatMoney(balanceOf(doc), doc.currency);
      waiting.push({
        key: "remind",
        invoiceId: doc.id,
        text: "Reminder for " + doc.name + " is written: " + (doc.number || "Invoice") + " for " + owed + " was due " + prettyDate(doc.due) + "."
      });
      const quote = lateFeeQuote(doc, day);
      if (quote.ok && quote.feeMinor > 0) {
        waiting.push({
          key: "late",
          invoiceId: doc.id,
          feeMinor: quote.feeMinor,
          text: "Late fee for " + doc.name + " is figured: " + formatMoney(quote.feeMinor, doc.currency) + " for " + quote.days + " days."
        });
      }
    });

    if (!opts.weeklySent && nextDocs.some(isOpenInvoice)) {
      waiting.push({ key: "weekly", text: "This week's note on who owes you is written." });
    }
  }

  const handled = Array.isArray(opts.handled) ? opts.handled : [];
  const open = waiting.filter((item) => handled.indexOf(item.key + ":" + (item.invoiceId || "")) === -1);
  return { docs: nextDocs, transactions: nextTx, done, waiting: open };
}

// ---- Clients, statements, mileage, time, and cash forecast ----

function clientKey(name) {
  return String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// One row per client, built from the invoices themselves, so the list is
// never out of step with the books.
function clientSummaries(docs, today) {
  const day = today || todayIso();
  const map = {};
  (docs || []).forEach((doc) => {
    if (!doc || (doc.type !== "invoice" && doc.type !== "estimate")) return;
    const key = clientKey(doc.name);
    if (!key) return;
    const row = map[key] || (map[key] = {
      key, name: String(doc.name).trim(), email: "", phone: "", address: "",
      owed: {}, openCount: 0, overdueCount: 0, invoiceCount: 0, last: ""
    });
    if (doc.email && !row.email) row.email = doc.email;
    if (doc.phone && !row.phone) row.phone = doc.phone;
    if (doc.address && !row.address) row.address = doc.address;
    const date = doc.created || "";
    if (date > row.last) row.last = date;
    if (doc.type !== "invoice") return;
    row.invoiceCount += 1;
    if (isOpenInvoice(doc)) {
      const owe = balanceOf(doc);
      row.owed[doc.currency] = (row.owed[doc.currency] || 0) + owe;
      row.openCount += 1;
      if (doc.due && doc.due < day) row.overdueCount += 1;
    }
  });
  return Object.keys(map).map((k) => map[k]).sort((a, b) => {
    if (b.overdueCount !== a.overdueCount) return b.overdueCount - a.overdueCount;
    const ao = Object.keys(a.owed).reduce((t, c) => t + a.owed[c], 0);
    const bo = Object.keys(b.owed).reduce((t, c) => t + b.owed[c], 0);
    if (bo !== ao) return bo - ao;
    return a.name.localeCompare(b.name);
  });
}

function owedText(owed) {
  const keys = Object.keys(owed || {}).filter((c) => owed[c] > 0);
  return keys.length ? keys.map((c) => formatMoney(owed[c], c)).join(" + ") : "";
}

// A plain statement a client can read in an email or a text.
function clientStatement(docs, name, today, businessName) {
  const day = today || todayIso();
  const key = clientKey(name);
  const open = (docs || []).filter((doc) => doc && doc.type === "invoice" && clientKey(doc.name) === key && isOpenInvoice(doc))
    .sort((a, b) => (a.due < b.due ? -1 : (a.due > b.due ? 1 : 0)));
  const from = String(businessName || "").trim() || "Simple Accountz";
  const subject = "Statement from " + from;
  if (!open.length) {
    return { ok: true, open: 0, subject, body: "Hi " + String(name || "").trim() + ",\n\nYou are all paid up with " + from + ". Thank you.\n\n" + from };
  }
  const owed = {};
  const lines = open.map((doc) => {
    const owe = balanceOf(doc);
    owed[doc.currency] = (owed[doc.currency] || 0) + owe;
    const late = doc.due && doc.due < day ? " (overdue " + daysBetween(doc.due, day) + " days)" : "";
    return "- " + (doc.number || "Invoice") + ": " + formatMoney(owe, doc.currency) + " due " + (doc.due || "now") + late;
  });
  const body = "Hi " + String(name || "").trim() + ",\n\nHere is what is open with " + from + " as of " + day + ":\n\n"
    + lines.join("\n") + "\n\nTotal: " + owedText(owed) + "\n\nThank you,\n" + from;
  return { ok: true, open: open.length, owed, subject, body };
}

// ---- Payment receipt as a PDF ----
// Proof for the customer of what was received on an invoice: each payment, then what is left. Made on the device.
const RECEIPT_WORDS = {
  en: { title: "PAYMENT RECEIPT", forInvoice: "For invoice", date: "PAYMENT DATE", amount: "AMOUNT RECEIVED", received: "Received", invoiceTotal: "Invoice total", paidInFull: "Paid in full", remaining: "Balance remaining", thanks: "Thank you for your payment." },
  es: { title: "RECIBO DE PAGO", forInvoice: "Por la factura", date: "FECHA DE PAGO", amount: "IMPORTE RECIBIDO", received: "Recibido", invoiceTotal: "Total de la factura", paidInFull: "Pagada por completo", remaining: "Saldo pendiente", thanks: "Gracias por su pago." },
  fr: { title: "REÇU DE PAIEMENT", forInvoice: "Pour la facture", date: "DATE DU PAIEMENT", amount: "MONTANT REÇU", received: "Reçu", invoiceTotal: "Total de la facture", paidInFull: "Payée en totalité", remaining: "Solde restant", thanks: "Merci pour votre paiement." },
  pt: { title: "RECIBO DE PAGAMENTO", forInvoice: "Da fatura", date: "DATA DO PAGAMENTO", amount: "VALOR RECEBIDO", received: "Recebido", invoiceTotal: "Total da fatura", paidInFull: "Paga por completo", remaining: "Saldo restante", thanks: "Obrigado pelo seu pagamento." },
  de: { title: "ZAHLUNGSBELEG", forInvoice: "Für Rechnung", date: "ZAHLUNGSDATUM", amount: "ERHALTENER BETRAG", received: "Erhalten", invoiceTotal: "Rechnungssumme", paidInFull: "Vollständig bezahlt", remaining: "Restbetrag", thanks: "Vielen Dank für Ihre Zahlung." },
  zh: { title: "付款收据", forInvoice: "发票", date: "付款日期", amount: "收款金额", received: "已收", invoiceTotal: "发票总额", paidInFull: "已全额付清", remaining: "剩余余额", thanks: "感谢您的付款。" },
  ja: { title: "領収書", forInvoice: "対象の請求書", date: "支払日", amount: "受領金額", received: "受領", invoiceTotal: "請求合計", paidInFull: "全額支払済み", remaining: "残高", thanks: "お支払いありがとうございました。" },
  ko: { title: "결제 영수증", forInvoice: "대상 청구서", date: "결제일", amount: "받은 금액", received: "받음", invoiceTotal: "청구서 합계", paidInFull: "전액 결제됨", remaining: "남은 잔액", thanks: "결제해 주셔서 감사합니다." },
  zh_Hant: { title: "付款收據", forInvoice: "發票", date: "付款日期", amount: "收款金額", received: "已收", invoiceTotal: "發票總額", paidInFull: "已全額付清", remaining: "剩餘餘額", thanks: "感謝您的付款。" },
  it: { title: "RICEVUTA DI PAGAMENTO", forInvoice: "Per la fattura", date: "DATA DI PAGAMENTO", amount: "IMPORTO RICEVUTO", received: "Ricevuto", invoiceTotal: "Totale fattura", paidInFull: "Pagato per intero", remaining: "Saldo residuo", thanks: "Grazie per il pagamento." },
  pl: { title: "POTWIERDZENIE PŁATNOŚCI", forInvoice: "Do faktury", date: "DATA PŁATNOŚCI", amount: "OTRZYMANA KWOTA", received: "Otrzymano", invoiceTotal: "Suma faktury", paidInFull: "Zapłacono w całości", remaining: "Pozostało do zapłaty", thanks: "Dziękujemy za płatność." },
  tr: { title: "ÖDEME MAKBUZU", forInvoice: "İlgili fatura", date: "ÖDEME TARİHİ", amount: "ALINAN TUTAR", received: "Alındı", invoiceTotal: "Fatura toplamı", paidInFull: "Tamamı ödendi", remaining: "Kalan bakiye", thanks: "Ödemeniz için teşekkür ederiz." },
  id: { title: "KUITANSI PEMBAYARAN", forInvoice: "Untuk faktur", date: "TANGGAL PEMBAYARAN", amount: "JUMLAH DITERIMA", received: "Diterima", invoiceTotal: "Total faktur", paidInFull: "Lunas", remaining: "Sisa saldo", thanks: "Terima kasih atas pembayaran Anda." },
  vi: { title: "BIÊN NHẬN THANH TOÁN", forInvoice: "Cho hóa đơn", date: "NGÀY THANH TOÁN", amount: "SỐ TIỀN ĐÃ NHẬN", received: "Đã nhận", invoiceTotal: "Tổng hóa đơn", paidInFull: "Đã thanh toán đủ", remaining: "Số dư còn lại", thanks: "Cảm ơn quý khách đã thanh toán." },
  hi: { title: "भुगतान रसीद", forInvoice: "इनवॉइस के लिए", date: "भुगतान तिथि", amount: "प्राप्त राशि", received: "प्राप्त", invoiceTotal: "इनवॉइस का कुल", paidInFull: "पूरा भुगतान हुआ", remaining: "बचा बैलेंस", thanks: "आपके भुगतान के लिए धन्यवाद।" }
};

function receiptView(doc, transactions, businessName, lang, locale) {
  const base = invoiceView(doc, businessName, "Tax", lang, locale);
  const cur = doc.currency || "USD";
  const paidTx = (transactions || []).filter((tx) => tx && (tx.kind === "in" || tx.kind === "refund") && tx.invoiceId === doc.id && tx.currency === cur).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let rows = paidTx.map((tx) => ({ date: tx.date, amountMinor: tx.kind === "refund" ? -tx.amountMinor : tx.amountMinor }));
  const calc = calculateDocument(doc);
  const movedMinor = calc.ok ? (calc.paidMinor != null ? calc.paidMinor : (calc.totalMinor - calc.balanceMinor)) : 0;
  const listed = rows.reduce((s, r) => s + r.amountMinor, 0);
  if (movedMinor > listed) rows = rows.concat([{ date: "", amountMinor: movedMinor - listed }]);
  const receivedMinor = rows.reduce((s, r) => s + r.amountMinor, 0);
  const balanceMinor = calc.ok ? calc.balanceMinor : 0;
  return {
    business: base.business, client: base.client, address: base.address, email: base.email, phone: base.phone, number: base.number, poNumber: base.poNumber,
    currency: cur, locale, words: docWords(lang), rw: RECEIPT_WORDS[lang] || RECEIPT_WORDS.en,
    rows: rows.map((r) => ({ date: r.date, amount: formatMoney(r.amountMinor, cur) })),
    received: formatMoney(receivedMinor, cur), receivedMinor, total: base.total, balance: formatMoney(balanceMinor, cur), balanceMinor
  };
}

function receiptPdf(view, givenPen) {
  const W = 612;
  const H = 792;
  const M = 48;
  const pen = givenPen || pdfTextPen(W, H);
  const w = view.words || DOC_WORDS.en;
  const r = view.rw || RECEIPT_WORDS.en;
  const date = (iso) => docDate(iso, view.locale);
  const rect = (x, y, wd, h, c) => pen.rect(x, y, wd, h, c);
  const text = (x, y, value, size, bold, c, align) => pen.text(x, y, value, size, bold, c, align);
  const clip = (t, size, bold, width) => penClip(pen, t, size, bold, width);
  const forest = [22, 51, 0];
  const lime = [180, 255, 106];
  const slate = [79, 82, 78];
  rect(0, H - 120, W, 120, forest);
  text(M, H - 62, clip(view.business, 22, true, 330), 22, true, [255, 255, 255]);
  text(M, H - 86, r.title + "  \u00b7  " + r.forInvoice + " " + view.number + (view.poNumber ? "  \u00b7  " + w.po + " " + view.poNumber : ""), 11, true, lime);
  text(W - M, H - 62, view.received, 22, true, [255, 255, 255], "right");
  text(W - M, H - 86, r.received + (view.currency ? "  \u00b7  " + view.currency : ""), 11, false, lime, "right");
  let y = H - 160;
  text(M, y, w.billTo, 9, true, slate);
  y -= 18;
  text(M, y, clip(view.client, 13, true, 330), 13, true);
  [view.address, view.email, view.phone].filter(Boolean).forEach((extra) => { y -= 16; text(M, y, clip(extra, 11, false, 330), 11, false, slate); });
  y -= 40;
  rect(M, y - 6, W - M * 2, 24, [238, 241, 236]);
  text(M + 10, y + 2, r.date, 9, true, slate);
  text(W - M - 10, y + 2, r.amount, 9, true, slate, "right");
  y -= 30;
  view.rows.forEach((row) => {
    if (y < 200) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = H - 70; }
    text(M + 10, y, date(row.date) || "\u2014", 11, false);
    text(W - M - 10, y, row.amount, 11, false, null, "right");
    pen.rule(M, y - 9, W - M);
    y -= 26;
  });
  y -= 6;
  const totalRow = (label, value, strong) => {
    text(430, y, label, strong ? 12 : 11, strong, strong ? null : slate, "right");
    text(W - M - 10, y, value, strong ? 12 : 11, strong, null, "right");
    y -= strong ? 22 : 18;
  };
  totalRow(r.invoiceTotal, view.total);
  totalRow(r.received, view.received);
  y -= 10;
  rect(300, y - 12, W - M - 300, 32, forest);
  text(316, y, view.balanceMinor > 0 ? r.remaining : r.paidInFull, 12, true, lime);
  text(W - M - 10, y, view.balance, 13, true, [255, 255, 255], "right");
  text(M, 56, r.thanks, 11, false, slate);
  if (view.brand !== false) brandFooter(pen, W, M, w.made);
  return pen.finish();
}

function receiptPdfName(view) {
  const who = String(view.client || "client").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "client";
  return "Receipt-" + (view.number || "Invoice") + "-" + who + ".pdf";
}

// ---- Profit and loss as a PDF ----
// Money in by who paid, money out by category, and the difference, for the period picked on Reports.
// On a cash basis: payments and expenses by their date. It is not a tax return.
const PL_WORDS = {
  en: { title: "PROFIT AND LOSS", income: "Money in", refunds: "Refunds", expenses: "Money out", profit: "Profit", loss: "Loss", margin: "Profit margin", taxNote: "Money in includes tax you collected, which is not profit.", basis: "Cash basis: payments and expenses by their date.", none: "Nothing recorded", other: "All other" },
  es: { title: "ESTADO DE RESULTADOS", income: "Ingresos", refunds: "Reembolsos", expenses: "Gastos", profit: "Ganancia", loss: "Pérdida", margin: "Margen de ganancia", taxNote: "Los ingresos incluyen el impuesto cobrado, que no es ganancia.", basis: "Base de caja: pagos y gastos por su fecha.", none: "Nada registrado", other: "Todo lo demás" },
  fr: { title: "COMPTE DE RÉSULTAT", income: "Entrées", refunds: "Remboursements", expenses: "Sorties", profit: "Bénéfice", loss: "Perte", margin: "Marge bénéficiaire", taxNote: "Les entrées incluent la taxe perçue, qui n'est pas un bénéfice.", basis: "Base de caisse : paiements et dépenses à leur date.", none: "Rien d'enregistré", other: "Tout le reste" },
  pt: { title: "DEMONSTRAÇÃO DE RESULTADOS", income: "Entradas", refunds: "Reembolsos", expenses: "Saídas", profit: "Lucro", loss: "Prejuízo", margin: "Margem de lucro", taxNote: "As entradas incluem o imposto cobrado, que não é lucro.", basis: "Base de caixa: pagamentos e despesas pela data.", none: "Nada registrado", other: "Todos os outros" },
  de: { title: "GEWINN UND VERLUST", income: "Einnahmen", refunds: "Erstattungen", expenses: "Ausgaben", profit: "Gewinn", loss: "Verlust", margin: "Gewinnmarge", taxNote: "Die Einnahmen enthalten eingezogene Steuer, die kein Gewinn ist.", basis: "Kassenbasis: Zahlungen und Ausgaben nach Datum.", none: "Nichts erfasst", other: "Alle anderen" },
  zh: { title: "损益表", income: "收入", refunds: "退款", expenses: "支出", profit: "利润", loss: "亏损", margin: "利润率", taxNote: "收入包含已收取的税款,不属于利润。", basis: "现金制:按付款和支出的日期。", none: "没有记录", other: "其他" },
  ja: { title: "損益計算書", income: "入金", refunds: "返金", expenses: "出金", profit: "利益", loss: "損失", margin: "利益率", taxNote: "入金には徴収した税金が含まれており、それは利益ではありません。", basis: "現金主義：支払いと経費を日付で計上。", none: "記録なし", other: "その他すべて" },
  ko: { title: "손익계산서", income: "들어온 돈", refunds: "환불", expenses: "나간 돈", profit: "이익", loss: "손실", margin: "이익률", taxNote: "들어온 돈에는 징수한 세금이 포함되며, 이는 이익이 아니에요.", basis: "현금주의: 결제와 경비를 날짜 기준으로 계산.", none: "기록 없음", other: "기타 전체" },
  zh_Hant: { title: "損益表", income: "收入", refunds: "退款", expenses: "支出", profit: "利潤", loss: "虧損", margin: "利潤率", taxNote: "收入包含已收取的稅款，不屬於利潤。", basis: "現金制：按付款和支出的日期。", none: "沒有紀錄", other: "其他" },
  it: { title: "CONTO ECONOMICO", income: "Entrate", refunds: "Rimborsi", expenses: "Uscite", profit: "Utile", loss: "Perdita", margin: "Margine di utile", taxNote: "Le entrate includono le imposte riscosse, che non sono utile.", basis: "Principio di cassa: pagamenti e spese per data.", none: "Nulla registrato", other: "Tutto il resto" },
  pl: { title: "RACHUNEK ZYSKÓW I STRAT", income: "Wpływy", refunds: "Zwroty", expenses: "Wydatki", profit: "Zysk", loss: "Strata", margin: "Marża zysku", taxNote: "Wpływy obejmują pobrany podatek, który nie jest zyskiem.", basis: "Metoda kasowa: płatności i wydatki według daty.", none: "Brak zapisów", other: "Wszystkie pozostałe" },
  tr: { title: "KÂR VE ZARAR", income: "Gelen para", refunds: "İadeler", expenses: "Giden para", profit: "Kâr", loss: "Zarar", margin: "Kâr marjı", taxNote: "Gelen para, topladığınız vergiyi içerir; bu kâr değildir.", basis: "Nakit esası: ödemeler ve giderler tarihlerine göre.", none: "Kayıt yok", other: "Diğer tümü" },
  id: { title: "LABA RUGI", income: "Uang masuk", refunds: "Pengembalian dana", expenses: "Uang keluar", profit: "Laba", loss: "Rugi", margin: "Margin laba", taxNote: "Uang masuk termasuk pajak yang Anda pungut, yang bukan laba.", basis: "Basis kas: pembayaran dan pengeluaran menurut tanggalnya.", none: "Tidak ada catatan", other: "Lainnya" },
  vi: { title: "LÃI VÀ LỖ", income: "Tiền vào", refunds: "Hoàn tiền", expenses: "Tiền ra", profit: "Lợi nhuận", loss: "Lỗ", margin: "Biên lợi nhuận", taxNote: "Tiền vào bao gồm thuế bạn đã thu, khoản này không phải lợi nhuận.", basis: "Cơ sở tiền mặt: các khoản thanh toán và chi phí theo ngày.", none: "Chưa ghi nhận gì", other: "Tất cả mục khác" },
  hi: { title: "लाभ और हानि", income: "आने वाला पैसा", refunds: "रिफ़ंड", expenses: "जाने वाला पैसा", profit: "मुनाफ़ा", loss: "घाटा", margin: "मुनाफ़े का मार्जिन", taxNote: "आने वाले पैसे में आपका वसूला गया टैक्स शामिल है, जो मुनाफ़ा नहीं है।", basis: "नकद आधार: भुगतान और खर्च उनकी तारीख के अनुसार।", none: "कुछ दर्ज नहीं", other: "बाकी सब" }
};

function profitLossView(transactions, period, today, currency, businessName, lang, locale) {
  const b = periodBreakdown(transactions, period, today, currency, 6);
  if (!b) return null;
  const top = (rows, n) => {
    const shown = rows.slice(0, n).map((r) => ({ name: r.name, minor: r.minor }));
    const rest = rows.slice(n).reduce((s, r) => s + r.minor, 0);
    return { rows: shown, restMinor: rest };
  };
  const inc = top(b.byPayer, 12);
  const exp = top(b.byCategory, 14);
  const money = (m) => formatMoney(m, currency);
  const fmt = (t) => ({ rows: t.rows.map((r) => ({ name: r.name, amount: money(r.minor) })), rest: t.restMinor ? money(t.restMinor) : "" });
  const income = fmt(inc);
  // Refunds come out of money in; showing them as their own line keeps the rows adding up to the total.
  const refundsMinor = b.byPayer.reduce((sum, r) => sum + r.minor, 0) - b.inMinor;
  const pw = PL_WORDS[lang] || PL_WORDS.en;
  if (refundsMinor > 0) income.refunds = { name: pw.refunds, amount: "-" + money(refundsMinor) };
  return {
    business: String(businessName || "").trim() || "Simple Accountz", start: b.start, end: b.end, currency, locale, words: docWords(lang), pw,
    income, expenses: fmt(exp), inMinor: b.inMinor, outMinor: b.outMinor, profitMinor: b.profitMinor,
    in: money(b.inMinor), out: money(b.outMinor), profit: money(Math.abs(b.profitMinor)), margin: b.marginPct, taxMinor: b.taxMinor, tax: money(b.taxMinor)
  };
}

function profitLossPdf(view, givenPen) {
  const W = 612;
  const H = 792;
  const M = 48;
  const pen = givenPen || pdfTextPen(W, H);
  const w = view.words || DOC_WORDS.en;
  const p = view.pw || PL_WORDS.en;
  const date = (iso) => docDate(iso, view.locale);
  const rect = (x, y, wd, h, c) => pen.rect(x, y, wd, h, c);
  const text = (x, y, value, size, bold, c, align) => pen.text(x, y, value, size, bold, c, align);
  const clip = (t, size, bold, width) => penClip(pen, t, size, bold, width);
  const forest = [22, 51, 0];
  const lime = [180, 255, 106];
  const slate = [79, 82, 78];
  rect(0, H - 120, W, 120, forest);
  text(M, H - 62, clip(view.business, 22, true, 330), 22, true, [255, 255, 255]);
  text(M, H - 86, p.title + "  \u00b7  " + date(view.start) + " - " + date(view.end), 11, true, lime);
  text(W - M, H - 62, (view.profitMinor < 0 ? "-" : "") + view.profit, 22, true, [255, 255, 255], "right");
  text(W - M, H - 86, (view.profitMinor < 0 ? p.loss : p.profit) + (view.currency ? "  \u00b7  " + view.currency : ""), 11, false, lime, "right");
  let y = H - 160;
  const section = (label, total, block) => {
    if (y < 160) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = H - 70; }
    rect(M, y - 6, W - M * 2, 24, [238, 241, 236]);
    text(M + 10, y + 2, label, 10, true, slate);
    text(W - M - 10, y + 2, total, 11, true, null, "right");
    y -= 30;
    if (!block.rows.length) { text(M + 10, y, p.none, 11, false, slate); y -= 26; }
    block.rows.forEach((row) => {
      if (y < 110) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = H - 70; }
      text(M + 10, y, clip(row.name, 11, false, 380), 11, false);
      text(W - M - 10, y, row.amount, 11, false, null, "right");
      pen.rule(M, y - 9, W - M);
      y -= 24;
    });
    if (block.rest) {
      text(M + 10, y, p.other, 11, false, slate);
      text(W - M - 10, y, block.rest, 11, false, null, "right");
      pen.rule(M, y - 9, W - M);
      y -= 24;
    }
    if (block.refunds) {
      if (y < 110) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = H - 70; }
      text(M + 10, y, block.refunds.name, 11, false, slate);
      text(W - M - 10, y, block.refunds.amount, 11, false, null, "right");
      pen.rule(M, y - 9, W - M);
      y -= 24;
    }
    y -= 12;
  };
  section(p.income, view.in, view.income);
  section(p.expenses, view.out, view.expenses);
  if (y < 130) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = H - 70; }
  rect(300, y - 12, W - M - 300, 32, forest);
  text(316, y, view.profitMinor < 0 ? p.loss : p.profit, 12, true, lime);
  text(W - M - 10, y, (view.profitMinor < 0 ? "-" : "") + view.profit, 13, true, [255, 255, 255], "right");
  y -= 34;
  if (view.margin != null) { text(W - M - 10, y, p.margin + ": " + view.margin + "%", 10, false, slate, "right"); y -= 16; }
  if (view.taxMinor) text(M, y, p.taxNote + " (" + view.tax + ")", 9, false, slate);
  text(M, 56, p.basis, 9, false, slate);
  if (view.brand !== false) brandFooter(pen, W, M, w.made);
  return pen.finish();
}

function profitLossPdfName(view) {
  return "Profit-and-loss-" + view.start + "-to-" + view.end + ".pdf";
}

// ---- Client statement as a PDF ----
// What one client still owes, invoice by invoice, with how late each is. Made on the device, like an invoice.
const STATEMENT_WORDS = {
  en: { statement: "STATEMENT", asOf: "As of", current: "Current", late: "days late", over: "Over", allPaid: "Nothing is open. Thank you.", invoiceNo: "INVOICE", amount: "AMOUNT", balance: "BALANCE", otherCur: "Also open in" },
  es: { statement: "ESTADO DE CUENTA", asOf: "Al", current: "Vigente", late: "días de retraso", over: "Más de", allPaid: "No hay nada pendiente. Gracias.", invoiceNo: "FACTURA", amount: "IMPORTE", balance: "SALDO", otherCur: "También abierto en" },
  fr: { statement: "RELEVÉ DE COMPTE", asOf: "Au", current: "Non échu", late: "jours de retard", over: "Plus de", allPaid: "Rien n'est dû. Merci.", invoiceNo: "FACTURE", amount: "MONTANT", balance: "SOLDE", otherCur: "Aussi ouvert en" },
  pt: { statement: "EXTRATO", asOf: "Em", current: "A vencer", late: "dias de atraso", over: "Mais de", allPaid: "Nada em aberto. Obrigado.", invoiceNo: "FATURA", amount: "VALOR", balance: "SALDO", otherCur: "Também em aberto em" },
  de: { statement: "KONTOAUSZUG", asOf: "Stand", current: "Nicht fällig", late: "Tage überfällig", over: "Über", allPaid: "Nichts offen. Danke.", invoiceNo: "RECHNUNG", amount: "BETRAG", balance: "OFFEN", otherCur: "Auch offen in" },
  zh: { statement: "对账单", asOf: "截至", current: "未到期", late: "天逾期", over: "超过", allPaid: "没有未付款项。谢谢。", invoiceNo: "发票", amount: "金额", balance: "余额", otherCur: "另有未付款项:" },
  ja: { statement: "取引明細書", asOf: "基準日", current: "期日前", late: "日の延滞", over: "超過", allPaid: "未払いはありません。ありがとうございます。", invoiceNo: "請求書", amount: "金額", balance: "残高", otherCur: "他の通貨でも未払い：" },
  ko: { statement: "거래 명세서", asOf: "기준일", current: "기한 전", late: "일 연체", over: "초과", allPaid: "미결제 항목이 없어요. 감사합니다.", invoiceNo: "청구서", amount: "금액", balance: "잔액", otherCur: "다른 통화로도 미결제:" },
  zh_Hant: { statement: "對帳單", asOf: "截至", current: "未到期", late: "天逾期", over: "超過", allPaid: "沒有未付款項。謝謝。", invoiceNo: "發票", amount: "金額", balance: "餘額", otherCur: "另有未付款項：" },
  it: { statement: "ESTRATTO CONTO", asOf: "Al", current: "Non scaduto", late: "giorni di ritardo", over: "Oltre", allPaid: "Nulla di aperto. Grazie.", invoiceNo: "FATTURA", amount: "IMPORTO", balance: "SALDO", otherCur: "Aperto anche in" },
  pl: { statement: "ZESTAWIENIE", asOf: "Stan na", current: "Bieżące", late: "dni po terminie", over: "Ponad", allPaid: "Nic nie jest otwarte. Dziękujemy.", invoiceNo: "FAKTURA", amount: "KWOTA", balance: "SALDO", otherCur: "Otwarte także w" },
  tr: { statement: "HESAP EKSTRESİ", asOf: "Tarih", current: "Vadesi gelmemiş", late: "gün gecikmiş", over: "En az", allPaid: "Açık bir şey yok. Teşekkürler.", invoiceNo: "FATURA", amount: "TUTAR", balance: "BAKİYE", otherCur: "Şu para birimlerinde de açık:" },
  id: { statement: "LAPORAN TAGIHAN", asOf: "Per", current: "Belum jatuh tempo", late: "hari terlambat", over: "Lebih dari", allPaid: "Tidak ada yang terbuka. Terima kasih.", invoiceNo: "FAKTUR", amount: "JUMLAH", balance: "SALDO", otherCur: "Juga terbuka dalam" },
  vi: { statement: "SAO KÊ", asOf: "Tính đến", current: "Chưa đến hạn", late: "ngày trễ hạn", over: "Trên", allPaid: "Không có khoản nào còn mở. Xin cảm ơn.", invoiceNo: "HÓA ĐƠN", amount: "SỐ TIỀN", balance: "SỐ DƯ", otherCur: "Còn mở bằng" },
  hi: { statement: "स्टेटमेंट", asOf: "स्थिति:", current: "अभी देय नहीं", late: "दिन देरी", over: "कम से कम", allPaid: "कुछ भी बकाया नहीं है। धन्यवाद।", invoiceNo: "इनवॉइस", amount: "राशि", balance: "बैलेंस", otherCur: "इनमें भी बकाया:" }
};

function statementView(docs, name, today, businessName, lang, locale, currency) {
  const day = today || todayIso();
  const key = clientKey(name);
  const mine = (docs || []).filter((doc) => doc && doc.type === "invoice" && clientKey(doc.name) === key);
  const open = mine.filter((doc) => isOpenInvoice(doc));
  const owed = {};
  open.forEach((doc) => { owed[doc.currency] = (owed[doc.currency] || 0) + balanceOf(doc); });
  const cur = currency && owed[currency] ? currency : (Object.keys(owed).sort((a, b) => owed[b] - owed[a])[0] || currency || "USD");
  const rows = open.filter((doc) => doc.currency === cur).sort((a, b) => (a.due || "") < (b.due || "") ? -1 : (a.due || "") > (b.due || "") ? 1 : 0);
  const edges = [0, 30, 60, 90];
  const buckets = [0, 0, 0, 0, 0];
  rows.forEach((doc) => {
    const late = doc.due && doc.due < day ? daysBetween(doc.due, day) : 0;
    const slot = late <= 0 ? 0 : late <= edges[1] ? 1 : late <= edges[2] ? 2 : late <= edges[3] ? 3 : 4;
    buckets[slot] += balanceOf(doc);
  });
  const w = STATEMENT_WORDS[lang] || STATEMENT_WORDS.en;
  const last = mine.slice().reverse().find((doc) => doc.address || doc.email || doc.phone) || {};
  const others = Object.keys(owed).filter((c) => c !== cur && owed[c] > 0).map((c) => formatMoney(owed[c], c)).join(" + ");
  return {
    business: String(businessName || "").trim() || "Simple Accountz", client: String(name || "").trim(), address: last.address || "", email: last.email || "", phone: last.phone || "",
    asOf: day, locale, currency: cur, words: docWords(lang), sw: w,
    rows: rows.map((doc) => ({ number: doc.number || "Invoice", issued: doc.created || "", due: doc.due || "", total: formatMoney(doc.totalMinor || 0, cur), balance: formatMoney(balanceOf(doc), cur), late: doc.due && doc.due < day ? daysBetween(doc.due, day) : 0 })),
    buckets: buckets.map((m) => formatMoney(m, cur)), totalMinor: buckets.reduce((s, m) => s + m, 0), total: formatMoney(buckets.reduce((s, m) => s + m, 0), cur), others
  };
}

function statementPdf(view, givenPen) {
  const W = 612;
  const H = 792;
  const M = 48;
  const pen = givenPen || pdfTextPen(W, H);
  const w = view.words || DOC_WORDS.en;
  const s = view.sw || STATEMENT_WORDS.en;
  const date = (iso) => docDate(iso, view.locale);
  const rect = (x, y, wd, h, c) => pen.rect(x, y, wd, h, c);
  const text = (x, y, value, size, bold, c, align) => pen.text(x, y, value, size, bold, c, align);
  const clip = (t, size, bold, width) => penClip(pen, t, size, bold, width);
  const forest = [22, 51, 0];
  const lime = [180, 255, 106];
  const slate = [79, 82, 78];
  rect(0, H - 120, W, 120, forest);
  text(M, H - 62, clip(view.business, 22, true, 330), 22, true, [255, 255, 255]);
  text(M, H - 86, s.statement + "  \u00b7  " + s.asOf + " " + date(view.asOf), 11, true, lime);
  text(W - M, H - 62, view.total, 22, true, [255, 255, 255], "right");
  text(W - M, H - 86, w.balanceDue + (view.currency ? "  \u00b7  " + view.currency : ""), 11, false, lime, "right");
  let y = H - 160;
  text(M, y, w.billTo, 9, true, slate);
  y -= 18;
  text(M, y, clip(view.client, 13, true, 330), 13, true);
  [view.address, view.email, view.phone].filter(Boolean).forEach((extra) => { y -= 16; text(M, y, clip(extra, 11, false, 330), 11, false, slate); });
  // How late: current, then up to 30, 60, 90 days, and over 90.
  const labels = [s.current, "1-30 " + s.late, "31-60 " + s.late, "61-90 " + s.late, s.over + " 90 " + s.late];
  y -= 34;
  const boxW = (W - M * 2) / 5;
  labels.forEach((label, i) => {
    rect(M + i * boxW, y - 10, boxW - 4, 44, [238, 241, 236]);
    text(M + i * boxW + 8, y + 22, clip(label, 7, true, boxW - 20), 7, true, slate);
    text(M + i * boxW + 8, y + 4, clip(view.buckets[i], 11, true, boxW - 20), 11, true);
  });
  const head = (top) => {
    rect(M, top - 6, W - M * 2, 24, [238, 241, 236]);
    text(M + 10, top + 2, s.invoiceNo, 9, true, slate);
    text(220, top + 2, w.issued, 9, true, slate);
    text(300, top + 2, w.due, 9, true, slate);
    text(450, top + 2, s.amount, 9, true, slate, "right");
    text(W - M - 10, top + 2, s.balance, 9, true, slate, "right");
    return top - 30;
  };
  y = head(y - 40);
  if (!view.rows.length) text(M + 10, y, s.allPaid, 12, false);
  view.rows.forEach((row) => {
    if (y < 110) { text(W - M, 40, w.continued, 9, false, slate, "right"); pen.newPage(); y = head(H - 70); }
    text(M + 10, y, clip(row.number, 11, false, 150), 11, false);
    text(220, y, date(row.issued) || "\u2014", 11, false);
    text(300, y, (date(row.due) || "\u2014") + (row.late ? "  (" + row.late + ")" : ""), 11, false, row.late ? [192, 22, 12] : null);
    text(450, y, row.total, 11, false, null, "right");
    text(W - M - 10, y, row.balance, 11, true, null, "right");
    pen.rule(M, y - 9, W - M);
    y -= 26;
  });
  y -= 8;
  rect(300, y - 12, W - M - 300, 32, forest);
  text(316, y, w.balanceDue, 12, true, lime);
  text(W - M - 10, y, view.total, 13, true, [255, 255, 255], "right");
  if (view.others) text(M, y - 30, s.otherCur + " " + view.others, 10, false, slate);
  text(M, 56, w.thanks, 11, false, slate);
  if (view.brand !== false) brandFooter(pen, W, M, w.made);
  return pen.finish();
}

function statementPdfName(view) {
  const who = String(view.client || "client").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "client";
  return "Statement-" + who + "-" + view.asOf + ".pdf";
}

// A drive becomes an expense: miles times the rate, rounded to the cent.
function mileageExpense(fields) {
  const f = fields || {};
  const milesHundredths = f.milesHundredths;
  if (!Number.isSafeInteger(milesHundredths) || milesHundredths <= 0) return { ok: false, error: "miles" };
  // The rate in tenths of the currency's smallest unit (the IRS's 72.5 cents is 725), so it is exact;
  // a whole-cent rateMinor still works. In the UK the miles past 10,000 in the tax year come as a
  // second part at HMRC's lower rate (mileageParts).
  const rateTenths = Number.isSafeInteger(f.rateTenths) && f.rateTenths > 0 ? f.rateTenths
    : (Number.isSafeInteger(f.rateMinor) && f.rateMinor > 0 ? f.rateMinor * 10 : 0);
  if (!rateTenths) return { ok: false, error: "rate" };
  const given = Array.isArray(f.parts) ? f.parts.filter((p) => Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] > 0 && Number.isSafeInteger(p[1]) && p[1] > 0) : [];
  const parts = given.length && given.reduce((sum, p) => sum + p[0], 0) === milesHundredths ? given : [[milesHundredths, rateTenths]];
  const amountMinor = Number(divRoundHalfUp(parts.reduce((sum, p) => sum + BigInt(p[0]) * BigInt(p[1]), 0n), 1000n));
  const rateMinor = Number(divRoundHalfUp(BigInt(rateTenths), 10n));
  const exact = rateTenths % 10 ? { rateTenths } : {};
  const miles = String(milesHundredths / 100);
  const unit = f.unit === "km" ? "km" : "mi";
  const purpose = String(f.purpose || "").trim().slice(0, 80);
  return {
    ok: true,
    expense: {
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(f.date || "")) ? f.date : todayIso(),
      name: "Mileage: " + miles + " " + unit + (purpose ? " · " + purpose : ""),
      amountMinor,
      currency: f.currency || "USD",
      category: "Car and travel",
      mileage: Object.assign({ milesHundredths, rateMinor, unit }, exact, parts.length > 1 ? { parts } : {}, cleanTrip(f.trip))
    }
  };
}

function cleanPlace(place) {
  if (!place || !Number.isFinite(Number(place.lat)) || !Number.isFinite(Number(place.lon))) return null;
  const lat = roundCoord(Number(place.lat));
  const lon = roundCoord(Number(place.lon));
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

function cleanTrip(trip) {
  if (!trip) return {};
  const out = {};
  const start = cleanPlace(trip.start);
  const end = cleanPlace(trip.end);
  if (start) out.start = start;
  if (end) out.end = end;
  const from = cleanAddress(trip.from);
  const to = cleanAddress(trip.to);
  if (from) out.from = from;
  if (to) out.to = to;
  const route = (Array.isArray(trip.route) ? trip.route : [])
    .map((segment) => (Array.isArray(segment) ? segment : []).map((pt) => cleanPlace({ lat: pt && pt[0], lon: pt && pt[1] })).filter(Boolean).map((pt) => [pt.lat, pt.lon]))
    .filter((segment) => segment.length);
  if (route.length) out.route = route;
  return out;
}

// Tracked time becomes invoice hours, rounded to the nearest six minutes.
function hoursFromMs(ms) {
  const tenths = Math.round(Math.max(0, Number(ms) || 0) / 360000);
  return { tenths, qtyBps: tenths * 1000, text: (tenths / 10).toFixed(1) + " h" };
}

function timerElapsed(timer, nowMs) {
  if (!timer) return 0;
  const base = Math.max(0, Number(timer.accumulatedMs) || 0);
  return timer.startedAt ? base + Math.max(0, nowMs - timer.startedAt) : base;
}

// Money expected in, and likely out, over the next few weeks.
function cashForecast(docs, transactions, today, days, currency) {
  const day = today || todayIso();
  const span = days || 30;
  const end = shiftDate(day, span);
  let inMinor = 0;
  let overdueMinor = 0;
  let count = 0;
  (docs || []).forEach((doc) => {
    if (!isOpenInvoice(doc) || doc.currency !== currency) return;
    const owe = balanceOf(doc);
    if (doc.due && doc.due < day) { overdueMinor += owe; count += 1; return; }
    if (!doc.due || doc.due <= end) { inMinor += owe; count += 1; }
  });
  const since = shiftDate(day, -90);
  let spent = 0;
  (transactions || []).forEach((tx) => {
    if (tx && tx.kind === "out" && tx.currency === currency && tx.date > since && tx.date <= day) spent += tx.amountMinor || 0;
  });
  const outMinor = Number(divRoundHalfUp(BigInt(spent) * BigInt(span), 90n));
  return { days: span, inMinor, overdueMinor, outMinor, netMinor: inMinor + overdueMinor - outMinor, invoices: count };
}

// ---- Every country, its currency, and its usual sales-tax name ----
// Country -> ISO 4217 currency. Decimal places come from the platform (Intl),
// so a currency like JPY or KWD always rounds the way its banks do.
const COUNTRY_CURRENCY = ("AD:EUR AE:AED AF:AFN AG:XCD AL:ALL AM:AMD AO:AOA AR:ARS AT:EUR AU:AUD AZ:AZN BA:BAM BB:BBD BD:BDT BE:EUR BF:XOF BG:BGN BH:BHD BI:BIF BJ:XOF BN:BND BO:BOB BR:BRL BS:BSD BT:BTN BW:BWP BY:BYN BZ:BZD "
  + "CA:CAD CD:CDF CF:XAF CG:XAF CH:CHF CI:XOF CL:CLP CM:XAF CN:CNY CO:COP CR:CRC CU:CUP CV:CVE CY:EUR CZ:CZK DE:EUR DJ:DJF DK:DKK DM:XCD DO:DOP DZ:DZD EC:USD EE:EUR EG:EGP ER:ERN ES:EUR ET:ETB FI:EUR FJ:FJD FM:USD FR:EUR "
  + "GA:XAF GB:GBP GD:XCD GE:GEL GH:GHS GM:GMD GN:GNF GQ:XAF GR:EUR GT:GTQ GW:XOF GY:GYD HK:HKD HN:HNL HR:EUR HT:HTG HU:HUF ID:IDR IE:EUR IL:ILS IN:INR IQ:IQD IR:IRR IS:ISK IT:EUR JM:JMD JO:JOD JP:JPY "
  + "KE:KES KG:KGS KH:KHR KI:AUD KM:KMF KN:XCD KR:KRW KW:KWD KZ:KZT LA:LAK LB:LBP LC:XCD LI:CHF LK:LKR LR:LRD LS:LSL LT:EUR LU:EUR LV:EUR LY:LYD MA:MAD MC:EUR MD:MDL ME:EUR MG:MGA MH:USD MK:MKD ML:XOF MM:MMK MN:MNT MO:MOP MR:MRU MT:EUR MU:MUR MV:MVR MW:MWK MX:MXN MY:MYR MZ:MZN "
  + "NA:NAD NE:XOF NG:NGN NI:NIO NL:EUR NO:NOK NP:NPR NR:AUD NZ:NZD OM:OMR PA:PAB PE:PEN PG:PGK PH:PHP PK:PKR PL:PLN PR:USD PS:ILS PT:EUR PW:USD PY:PYG QA:QAR RO:RON RS:RSD RU:RUB RW:RWF "
  + "SA:SAR SB:SBD SC:SCR SD:SDG SE:SEK SG:SGD SI:EUR SK:EUR SL:SLE SM:EUR SN:XOF SO:SOS SR:SRD SS:SSP ST:STN SV:USD SY:SYP SZ:SZL TD:XAF TG:XOF TH:THB TJ:TJS TL:USD TM:TMT TN:TND TO:TOP TR:TRY TT:TTD TV:AUD TW:TWD TZ:TZS "
  + "UA:UAH UG:UGX US:USD UY:UYU UZ:UZS VA:EUR VC:XCD VE:VES VN:VND VU:VUV WS:WST XK:EUR YE:YER ZA:ZAR ZM:ZMW ZW:USD"
  // Territories Google Play lists on their own, or groups under Denmark, Finland, France, Norway, and the US.
  + " AW:AWG BM:BMD VG:USD KY:KYD GI:GIP TC:USD FO:DKK GL:DKK AX:EUR GF:EUR GP:EUR MQ:EUR YT:EUR RE:EUR BL:EUR MF:EUR PM:EUR PF:XPF NC:XPF WF:XPF SJ:NOK AS:USD GU:USD MP:USD VI:USD UM:USD").split(" ").reduce((map, pair) => {
  const parts = pair.split(":");
  map[parts[0]] = parts[1];
  return map;
}, {});

const GST_COUNTRIES = ["AU", "NZ", "SG", "IN", "MY", "PG", "BT"];
const IVA_COUNTRIES = ["ES", "MX", "BR", "AR", "CL", "CO", "PE", "UY", "PY", "BO", "EC", "VE", "CR", "GT", "HN", "NI", "PA", "SV", "DO", "IT", "PT"];
const NO_VAT_COUNTRIES = ["HK", "KW", "QA", "BN", "MO", "LY", "SO", "KI", "TV", "NR", "MH", "FM", "PW", "TL", "IQ", "SY", "AF", "KP",
  "BM", "KY", "VG", "TC", "GI", "AW", "AS", "GU", "MP", "VI", "UM", "BL", "MF", "PM", "WF", "GL", "SJ", "GF", "YT"];

function currencyDigits(code) {
  return NO_DECIMAL_CURRENCIES.indexOf(code) !== -1 ? 0 : THREE_DECIMAL_CURRENCIES.indexOf(code) !== -1 ? 3 : 2;
}

Object.keys(COUNTRY_CURRENCY).forEach((country) => {
  const code = COUNTRY_CURRENCY[country];
  if (!CURRENCIES[code]) CURRENCIES[code] = { exponent: currencyDigits(code) };
});

// ---- Automatic tax rates ----
// Standard VAT / GST / sales tax rates as of 2026, in basis points (8.25% is 825). Only rates known
// with confidence are listed; anywhere else the app asks for the rate rather than guess. A rate
// pair is [goods, services] where they differ. Rates change: the editor always lets the person
// type their own, and says which rate it used.
const TAX_RATES_ASOF = "2026";
// Changes already made law, with the day each starts: Albania goes from 20% to 21% on January 1, 2027.
const TAX_RATE_CHANGES = { AL: ["2027-01-01", 2100] };
const TAX_RATES = {
  AT: 2000, BE: 2100, BG: 2000, HR: 2500, CY: 1900, CZ: 2100, DK: 2500, EE: 2400, FI: 2550, FR: 2000, DE: 1900,
  GR: 2400, HU: 2700, IE: 2300, IT: 2200, LV: 2100, LT: 2100, LU: 1700, MT: 1800, NL: 2100, PL: 2300, PT: 2300,
  RO: 2100, SK: 2300, SI: 2200, ES: 2100, SE: 2500, GB: 2000, NO: 2500, CH: 810, LI: 810, IS: 2400, MC: 2000,
  AD: 450, RS: 2000, ME: 2100, MK: 1800, AL: 2000, BA: 1700, MD: 2000, UA: 2000, BY: 2000, RU: 2200, GE: 1800,
  AM: 2000, AZ: 1800, TR: 2000, XK: 1800, KZ: 1600, UZ: 1200, KG: 1200,
  MX: 1600, AR: 2100, CL: 1900, CO: 1900, PE: 1800, EC: 1500, UY: 2200, PY: 1000, BO: 1300, CR: 1300, PA: 700,
  DO: 1800, GT: 1200, HN: 1500, SV: 1300, NI: 1500, JM: 1500, TT: 1250, BS: 1000, BB: 1750, PR: 1150,
  AU: 1000, NZ: 1500, SG: 900, JP: 1000, KR: 1000, IN: 1800, ID: 1100, TH: 700, PH: 1200, VN: 1000, TW: 500,
  BD: 1500, LK: 1800, NP: 1300, KH: 1000, LA: 1000, MN: 1000,
  CN: [1300, 600], MY: [1000, 800],
  AE: 500, SA: 1500, BH: 1000, OM: 500, IL: 1800, JO: 1600, EG: 1400, MA: 2000, TN: 1900, DZ: 1900,
  ZA: 1500, NG: 750, KE: 1600, TZ: 1800, UG: 1800, RW: 1800, ET: 1500, ZM: 1600, BW: 1400, NA: 1500, MU: 1500,
  SN: 1800, CI: 1800, CM: 1925, MZ: 1600, AO: 1400,
  FO: 2500, AX: 2550, GP: 850, MQ: 850, RE: 850, PF: 1600, NC: 1100,
  BM: 0, KY: 0, VG: 0, TC: 0, GI: 0, AS: 0, MP: 0, UM: 0, BL: 0, PM: 0, WF: 0, GL: 0, SJ: 0, GF: 0, YT: 0,
  HK: 0, MO: 0, QA: 0, KW: 0
};

// US state rates (the state's own part; cities and counties often add more), in basis points. Four
// states set theirs in thousandths of a percent (Minnesota 6.875%, New Jersey 6.625%, New Mexico
// 4.875%, Missouri 4.225%), so those carry a half basis point and the line tax uses the exact rate.
// The District of Columbia stays at 6% until its delayed move to 7% (now set for October 1, 2027).
// Most states do not tax most services; these four tax services broadly.
const US_STATE_RATES = {
  AL: 400, AK: 0, AZ: 560, AR: 650, CA: 725, CO: 290, CT: 635, DE: 0, DC: 600, FL: 600, GA: 400, HI: 400, ID: 600,
  IL: 625, IN: 700, IA: 600, KS: 650, KY: 600, LA: 500, ME: 550, MD: 600, MA: 625, MI: 600, MN: 687.5, MS: 700,
  MO: 422.5, MT: 0, NE: 550, NV: 685, NH: 0, NJ: 662.5, NM: 487.5, NY: 400, NC: 475, ND: 500, OH: 575, OK: 450, OR: 0,
  PA: 600, RI: 700, SC: 600, SD: 420, TN: 700, TX: 625, UT: 610, VT: 600, VA: 530, WA: 650, WV: 600, WI: 500, WY: 400
};
const US_SERVICE_TAX_STATES = ["HI", "NM", "SD", "WV"];
const US_STATE_NAMES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" };

// Canada: GST or HST for everything; provincial sales tax on goods where a province has its own.
// Quebec's QST also covers services.
const CA_PROVINCE_RATES = {
  AB: { gst: 500 }, NT: { gst: 500 }, NU: { gst: 500 }, YT: { gst: 500 },
  ON: { hst: 1300 }, NB: { hst: 1500 }, NL: { hst: 1500 }, PE: { hst: 1500 }, NS: { hst: 1400 },
  BC: { gst: 500, pst: 7000, pstName: "PST" }, SK: { gst: 500, pst: 6000, pstName: "PST" }, MB: { gst: 500, pst: 7000, pstName: "RST" },
  QC: { gst: 500, pst: 9975, pstName: "QST", pstServices: true }
};
const CA_PROVINCE_NAMES = { AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick", NL: "Newfoundland and Labrador", NS: "Nova Scotia", NT: "Northwest Territories", NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island", QC: "Quebec", SK: "Saskatchewan", YT: "Yukon" };

function taxRegions(country) {
  const names = country === "US" ? US_STATE_NAMES : country === "CA" ? CA_PROVINCE_NAMES : null;
  return names ? Object.keys(names).map((code) => ({ code, name: names[code] })).sort((a, b) => a.name.localeCompare(b.name)) : [];
}

function taxPercentText(bps) {
  return String(Math.round(bps * 10) / 1000) + "%";
}

// The tax to put on a line, worked out for the person: where the business is, whether it is
// registered to charge tax, and whether the line is a service or goods. Always says why, and
// always gives the line's taxes ready to use (none, one, or a federal and a provincial one).
function taxRateFor(settings) {
  const found = taxRateRule(settings);
  if (!found.taxes) found.taxes = found.bps > 0 ? [{ name: defaultTaxName(String((settings || {}).country || "")), bps: found.bps }] : [];
  return found;
}

function taxRateRule(settings) {
  const s = settings || {};
  const country = String(s.country || "");
  const kind = s.kind === "goods" ? "goods" : "service";
  // "Sales tax" reads as "sales tax" mid-sentence; VAT, GST, and IVA stay as they are.
  const name = defaultTaxName(country).replace(/^Sales tax$/, "sales tax").replace(/^Consumption tax$/, "consumption tax");
  if (s.registered === false) return { bps: 0, known: true, label: "No " + name, note: "You are not registered to charge " + name + ", so none is added." };
  if (country === "US") {
    const st = String(s.region || "");
    if (!US_STATE_NAMES[st]) return { bps: 0, known: false, label: "Choose your state", note: "Pick your state and the sales tax is filled in for you." };
    const state = US_STATE_NAMES[st];
    if (!US_STATE_RATES[st]) return { bps: 0, known: true, label: "No sales tax", note: state + " has no state sales tax." };
    if (kind === "service" && US_SERVICE_TAX_STATES.indexOf(st) === -1) return { bps: 0, known: true, label: "Services not taxed", note: state + " does not tax most services. Switch to Goods for materials or products." };
    return { bps: US_STATE_RATES[st], taxes: [Number.isInteger(US_STATE_RATES[st]) ? { name: state + " sales tax", bps: US_STATE_RATES[st] } : { name: state + " sales tax", milli: Math.round(US_STATE_RATES[st] * 10) }], known: true, label: state + " " + taxPercentText(US_STATE_RATES[st]), note: state + "'s state rate. Many cities and counties add more; if yours does, type your full rate." };
  }
  if (country === "CA") {
    const pr = String(s.region || "");
    if (!CA_PROVINCE_RATES[pr]) return { bps: 0, known: false, label: "Choose your province", note: "Pick your province and GST/HST is filled in for you." };
    const p = CA_PROVINCE_RATES[pr];
    const taxes = p.hst ? [{ name: "HST", bps: p.hst }] : [{ name: "GST", bps: p.gst }];
    if (p.pst && (kind === "goods" || p.pstServices)) taxes.push({ name: p.pstName, milli: p.pst });
    const milli = taxes.reduce((sum, t) => sum + taxMilli(t), 0);
    return { bps: milli / 10, taxes, known: true, label: CA_PROVINCE_NAMES[pr] + " " + taxes.map((t) => t.name + " " + taxPercentText(taxMilli(t) / 10)).join(" + "), note: "Federal and provincial tax on " + (kind === "goods" ? "goods" : "services") + " in " + CA_PROVINCE_NAMES[pr] + ", shown separately on the invoice." };
  }
  const change = TAX_RATE_CHANGES[country];
  const changed = Boolean(change) && (isIso(s.date) ? s.date : todayIso()) >= change[0];
  const rate = changed ? change[1] : TAX_RATES[country];
  if (rate == null) return { bps: 0, known: false, label: "Enter your rate", note: "Type your " + name + " rate; Simple Accountz does not have one on file for this country." };
  const bps = Array.isArray(rate) ? rate[kind === "goods" ? 0 : 1] : rate;
  if (!bps) return { bps: 0, known: true, label: "No " + name, note: "There is no " + name + " to add here." };
  return { bps, known: true, label: name + " " + taxPercentText(bps), note: "The standard " + name + " rate (" + (changed ? change[0].slice(0, 4) : TAX_RATES_ASOF) + "). Reduced rates apply to some items; type yours if so." };
}

function defaultTaxName(country) {
  if (TAX_NAMES[country]) return TAX_NAMES[country].en;
  if (country === "US") return "Sales tax";
  if (GST_COUNTRIES.indexOf(country) !== -1) return "GST";
  if (IVA_COUNTRIES.indexOf(country) !== -1) return "IVA";
  if (NO_VAT_COUNTRIES.indexOf(country) !== -1) return "Tax";
  return "VAT";
}

function countryName(code) {
  try {
    const names = new Intl.DisplayNames(["en"], { type: "region" });
    return names.of(code) || code;
  } catch (error) {
    return code;
  }
}

// Every country the app can be set to, sorted by name.
function countryList() {
  return Object.keys(COUNTRY_CURRENCY).map((code) => ({
    code,
    name: countryName(code),
    currency: COUNTRY_CURRENCY[code],
    taxName: defaultTaxName(code)
  })).sort((a, b) => a.name.localeCompare(b.name));
}

// ---- Files other accounting software can import ----
// QuickBooks, Xero, Sage, Wave, FreshBooks, Zoho Books, and MYOB all import
// bank statements as OFX or a Date/Description/Amount CSV. QuickBooks and Xero
// also import sales invoices from their own CSV layouts, written here exactly.

function slashDate(iso, monthFirst) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  if (!m) return "";
  return monthFirst ? m[2] + "/" + m[3] + "/" + m[1] : m[3] + "/" + m[2] + "/" + m[1];
}

function csvLine(cells) {
  // Plain numbers (amounts, quantities, rates) go out as-is so importers read them;
  // everything else goes through the formula guard.
  return cells.map((cell) => {
    const text = cell == null ? "" : String(cell);
    return /^-?\d+(\.\d+)?%?$/.test(text) ? text : csvCell(text);
  }).join(",");
}

function issuedInvoices(docs, start, end, currency) {
  return (docs || []).filter((doc) => {
    if (!doc || doc.type !== "invoice" || doc.currency !== currency) return false;
    if (ISSUED_STORED.indexOf(doc.stored) === -1) return false;
    const day = doc.sentOn || doc.created || "";
    return day >= start && day <= end;
  }).sort((a, b) => ((a.number || "") < (b.number || "") ? -1 : 1));
}

function invoiceRows(doc) {
  const rows = [];
  (doc.lines || []).forEach((line) => {
    if (!line || line.header || line.rateMinor == null) return;
    const amountMinor = divRoundHalfUp(BigInt(line.qtyBps) * BigInt(line.rateMinor), 10000n);
    const taxBps = (Array.isArray(line.taxes) ? line.taxes : []).reduce((t, tax) => t + (taxRateValid(tax) ? taxMilli(tax) / 10 : 0), 0);
    rows.push({
      description: String(line.name || doc.subtitle || "Services"),
      qty: String(line.qtyBps / 10000),
      rateMinor: line.rateMinor,
      amountMinor,
      taxBps
    });
  });
  return rows;
}

function bankRows(transactions, start, end, currency) {
  return (transactions || []).filter((tx) =>
    tx && tx.currency === currency && tx.date >= start && tx.date <= end
    && (tx.kind === "in" || tx.kind === "out" || tx.kind === "refund")
  ).sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : (a.date < b.date ? -1 : 1)));
}

function ofxText(text) {
  return String(text || "").replace(/[<>&]/g, " ").replace(/[\r\n]+/g, " ").trim().slice(0, 32) || "Transaction";
}

const ACCOUNTING_FORMATS = {
  quickbooks: { label: "QuickBooks invoices", ext: "csv" },
  xero: { label: "Xero invoices", ext: "csv" },
  bank: { label: "Bank transactions (any program)", ext: "csv" },
  ofx: { label: "OFX bank statement", ext: "ofx" },
  customers: { label: "Customers", ext: "csv" }
};

function accountingExport(format, docs, transactions, period, today, currency, country, businessName) {
  const spec = ACCOUNTING_FORMATS[format];
  if (!spec) return { ok: false, error: "bad_format" };
  const bounds = periodBounds(period, today);
  if (!bounds) return { ok: false, error: "bad_period" };
  const start = bounds.start;
  const end = bounds.end;
  const monthFirst = country === "US" || country === "PH" || country === "CA";
  const amount = (minor) => decimalAmount(minor, currency);
  const lines = [];
  let count = 0;
  if (format === "quickbooks") {
    lines.push("InvoiceNo,Customer,InvoiceDate,DueDate,Memo,Item(Product/Service),ItemDescription,ItemQuantity,ItemRate,ItemAmount,Taxable,TaxRate,Currency");
    issuedInvoices(docs, start, end, currency).forEach((doc) => {
      count += 1;
      invoiceRows(doc).forEach((row) => lines.push(csvLine([
        doc.number, doc.name, slashDate(doc.sentOn || doc.created, monthFirst), slashDate(doc.due, monthFirst),
        doc.subtitle || "", "Services", row.description, row.qty, amount(row.rateMinor), amount(row.amountMinor),
        row.taxBps ? "Y" : "N", row.taxBps ? (row.taxBps / 100) + "%" : "", currency
      ])));
    });
  } else if (format === "xero") {
    lines.push("*ContactName,EmailAddress,*InvoiceNumber,*InvoiceDate,*DueDate,*Description,*Quantity,*UnitAmount,*AccountCode,*TaxType,Currency");
    issuedInvoices(docs, start, end, currency).forEach((doc) => {
      count += 1;
      invoiceRows(doc).forEach((row) => lines.push(csvLine([
        doc.name, doc.email || "", doc.number, slashDate(doc.sentOn || doc.created, monthFirst), slashDate(doc.due, monthFirst),
        row.description, row.qty, amount(row.rateMinor), "200", row.taxBps ? "Tax on Sales" : "Tax Exempt", currency
      ])));
    });
  } else if (format === "bank") {
    lines.push("Date,Description,Amount,Category");
    bankRows(transactions, start, end, currency).forEach((tx) => {
      count += 1;
      const signed = tx.kind === "in" ? amount(tx.amountMinor) : "-" + amount(tx.amountMinor);
      lines.push(csvLine([slashDate(tx.date, monthFirst), tx.name, signed, tx.category || ""]));
    });
  } else if (format === "customers") {
    lines.push("Name,Email,Phone,Open balance,Currency");
    clientSummaries(docs, today).forEach((row) => {
      count += 1;
      lines.push(csvLine([row.name, row.email, row.phone, amount(row.owed[currency] || 0), currency]));
    });
  } else if (format === "ofx") {
    const rows = bankRows(transactions, start, end, currency);
    count = rows.length;
    const stamp = (iso) => String(iso).replace(/-/g, "") + "120000";
    const body = rows.map((tx) => {
      const signed = tx.kind === "in" ? amount(tx.amountMinor) : "-" + amount(tx.amountMinor);
      return "<STMTTRN><TRNTYPE>" + (tx.kind === "in" ? "CREDIT" : "DEBIT") + "<DTPOSTED>" + stamp(tx.date)
        + "<TRNAMT>" + signed + "<FITID>" + ofxText(tx.id) + "<NAME>" + ofxText(tx.name) + "</STMTTRN>";
    });
    const text = ["OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE", "OLDFILEUID:NONE", "NEWFILEUID:NONE", "",
      "<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>" + stamp(today) + "<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>",
      "<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS><CURDEF>" + currency,
      "<BANKACCTFROM><BANKID>SIMPLEACCOUNTZ<ACCTID>BOOKS<ACCTTYPE>CHECKING</BANKACCTFROM>",
      "<BANKTRANLIST><DTSTART>" + stamp(start) + "<DTEND>" + stamp(end)].concat(body).concat([
      "</BANKTRANLIST><LEDGERBAL><BALAMT>0.00<DTASOF>" + stamp(end) + "</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"
    ]).join("\r\n");
    return { ok: true, format, count, mime: "application/x-ofx", filename: "simple-accountz-" + start + "-to-" + end + ".ofx", text };
  }
  const slug = String(businessName || "simple-accountz").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "simple-accountz";
  return { ok: true, format, count, mime: "text/csv", filename: slug + "-" + format + "-" + start + "-to-" + end + ".csv", text: "﻿" + lines.join("\r\n") + "\r\n" };
}

// ---- Your details (mirrors the server's rules, so mistakes show before sending) ----
const US_STATE_CODES = "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(" ");

function checkDetails(body) {
  const b = body || {};
  const text = (value, max) => String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
  const d = {
    name: text(b.name, 100), street: text(b.street, 120), city: text(b.city, 60),
    state: text(b.state, 2).toUpperCase(), zip: text(b.zip, 10), phone: String(b.phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")
  };
  // Letters of any alphabet: José and Zoë are names too. Street numbers can carry a dash or a grid letter
  // (34-18 Northern Blvd in Queens, W156N8480 Pilgrim Rd in Wisconsin).
  if (!/^\p{L}[\p{L}\p{M} .'\u2019-]{1,99}$/u.test(d.name) || d.name.split(" ").length < 2) return { ok: false, field: "name" };
  if (!/^[NSEW]?\d[\w/-]*\s+\S/i.test(d.street)) return { ok: false, field: "street" };
  if (!/^\p{L}[\p{L}\p{M} .'\u2019-]+$/u.test(d.city)) return { ok: false, field: "city" };
  if (US_STATE_CODES.indexOf(d.state) === -1) return { ok: false, field: "state" };
  if (!/^\d{5}(-\d{4})?$/.test(d.zip)) return { ok: false, field: "zip" };
  if (!/^[2-9]\d{9}$/.test(d.phone)) return { ok: false, field: "phone" };
  return { ok: true, details: d };
}

// ---- Street map maths (Web Mercator, 256-pixel tiles) ----
function mapWorld(lat, lon, zoom) {
  const n = 256 * Math.pow(2, zoom);
  const rad = Math.max(-85, Math.min(85, lat)) * Math.PI / 180;
  return { x: (lon + 180) / 360 * n, y: (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n };
}

function mapLatLon(x, y, zoom) {
  const n = 256 * Math.pow(2, zoom);
  const lon = x / n * 360 - 180;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
  return { lat, lon };
}

// The closest zoom that shows every point, and the middle to centre on.
function fitMap(points, width, height, pad, maxZoom) {
  const pts = (points || []).filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (!pts.length) return null;
  const margin = pad == null ? 40 : pad;
  let zoom = maxZoom == null ? 17 : maxZoom;
  for (; zoom > 2; zoom--) {
    const w = pts.map((p) => mapWorld(p[0], p[1], zoom));
    const spanX = Math.max.apply(null, w.map((q) => q.x)) - Math.min.apply(null, w.map((q) => q.x));
    const spanY = Math.max.apply(null, w.map((q) => q.y)) - Math.min.apply(null, w.map((q) => q.y));
    if (spanX <= width - 2 * margin && spanY <= height - 2 * margin) break;
  }
  const w = pts.map((p) => mapWorld(p[0], p[1], zoom));
  const cx = (Math.max.apply(null, w.map((q) => q.x)) + Math.min.apply(null, w.map((q) => q.x))) / 2;
  const cy = (Math.max.apply(null, w.map((q) => q.y)) + Math.min.apply(null, w.map((q) => q.y))) / 2;
  return { zoom, center: mapLatLon(cx, cy, zoom) };
}

// Directions in the map app the person uses. A typed destination works in all three.
function mapLinks(start, end, destination, origin) {
  const typedFrom = cleanAddress(origin);
  const a = typedFrom ? encodeURIComponent(typedFrom) : placeText(start).replace(" ", "");
  const b = placeText(end).replace(" ", "");
  const dest = cleanAddress(destination);
  const to = dest ? encodeURIComponent(dest) : b;
  if (!to && !a) return null;
  return {
    apple: "https://maps.apple.com/?" + (a ? "saddr=" + a + "&" : "") + (to ? "daddr=" + to + "&" : "") + "dirflg=d",
    google: to
      ? "https://www.google.com/maps/dir/?api=1" + (a ? "&origin=" + a : "") + "&destination=" + to + "&travelmode=driving"
      : "https://www.google.com/maps/search/?api=1&query=" + a,
    waze: dest ? "https://waze.com/ul?q=" + to + "&navigate=yes" : "https://waze.com/ul?ll=" + (b || a) + "&navigate=yes"
  };
}

// ---- Map scale and drives on the map ----
// A scale bar for a street map: the longest round distance (1, 2, or 5 times a power of ten) that
// fits in maxPx, in feet and miles where roads are measured in miles, metres and kilometres
// elsewhere. Web Mercator stretches toward the poles, so the distance per pixel is worked out at
// the latitude in the middle of the map, which keeps the bar true in every country.
function mapScale(lat, zoom, unit, maxPx) {
  const la = Math.max(-85, Math.min(85, Number(lat) || 0));
  const metersPerPixel = 156543.03392 * Math.cos(la * Math.PI / 180) / Math.pow(2, Number(zoom) || 0);
  const limit = (Number(maxPx) > 0 ? Number(maxPx) : 100) * metersPerPixel;
  const steps = unit === "mi"
    ? [[0.3048, "ft", [10, 20, 50, 100, 200, 500, 1000, 2000]], [1609.344, "mi", [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]]]
    : [[1, "m", [5, 10, 20, 50, 100, 200, 500]], [1000, "km", [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]]];
  let best = null;
  steps.forEach((step) => step[2].forEach((n) => {
    const meters = n * step[0];
    if (meters <= limit && (!best || meters > best.meters)) best = { meters, label: n + " " + step[1] };
  }));
  if (!best) best = { meters: steps[0][2][0] * steps[0][0], label: steps[0][2][0] + " " + steps[0][1] };
  return { px: Math.max(1, Math.round(best.meters / metersPerPixel)), label: best.label, metersPerPixel };
}

// Mileage expenses for the last 30 days ("30d"), this calendar year ("year"), or everything
// ("all"), newest first.
function drivesInPeriod(transactions, period, today) {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? String(today) : "";
  let since = "";
  if (t && period === "year") since = t.slice(0, 4) + "-01-01";
  if (t && period === "30d") {
    const p = t.split("-").map(Number);
    since = new Date(Date.UTC(p[0], p[1] - 1, p[2] - 29)).toISOString().slice(0, 10);
  }
  return (transactions || []).filter((tx) => tx && tx.kind === "out" && tx.mileage && (!since || String(tx.date || "") >= since))
    .sort((a, b) => (a.date === b.date ? 0 : (a.date < b.date ? 1 : -1)));
}

// How many drives, how far (miles and kilometres kept apart), and how much they come to. Money in
// another currency than the first drive's is left out rather than added up wrongly.
function drivesSummary(drives) {
  const out = { count: 0, minor: 0, currency: "", mi: 0, km: 0, distance: "" };
  (drives || []).forEach((tx) => {
    if (!tx || !tx.mileage) return;
    const m = tx.mileage;
    out.count += 1;
    if (!out.currency) out.currency = tx.currency || "";
    if ((tx.currency || "") === out.currency) out.minor += Math.abs(Number(tx.amountMinor) || 0);
    if (Number.isSafeInteger(m.milesHundredths) && m.milesHundredths > 0) out[m.unit === "km" ? "km" : "mi"] += m.milesHundredths;
  });
  out.distance = [out.mi ? (out.mi / 100).toFixed(1) + " mi" : "", out.km ? (out.km / 100).toFixed(1) + " km" : ""].filter(Boolean).join(" + ");
  return out;
}

// ---- Cash flow, bills, what is safe to spend, and saying an expense out loud ----
// Adds whole months to a date without drifting: Jan 31 plus one month is Feb 28 (or 29), and plus
// two months it is Mar 31 again.
function addMonthsIso(date, n) {
  const p = String(date).split("-").map(Number);
  const index = p[1] - 1 + n;
  const y = p[0] + Math.floor(index / 12);
  const m = ((index % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return y + "-" + String(m + 1).padStart(2, "0") + "-" + String(Math.min(p[2], last)).padStart(2, "0");
}

// The dates a monthly bill is next expected, from `from` to `to`, counted from its last charge.
function billDates(bill, from, to) {
  const out = [];
  for (let n = 1; n <= 36; n++) {
    const date = addMonthsIso(bill.last, n);
    if (date > to) break;
    if (date >= from) out.push(date);
  }
  return out;
}

// The bills that repeat every month (subscriptions, memberships) and when each is due next.
function upcomingBills(transactions, today, days, currency) {
  const day = today || todayIso();
  const end = shiftDate(day, days || 30);
  const out = [];
  findRecurring(transactions, currency).forEach((bill) => {
    billDates(bill, day, end).forEach((date) => out.push({ name: bill.name, date, minor: bill.monthlyMinor }));
  });
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// The next weeks, week by week. Open invoices land in the week they are due (overdue ones in this
// week, and ones with no due date in the next); repeating bills land on their dates; everything
// else follows what was spent over the last 90 days, less the bills that repeat. Income that
// comes without an invoice (all of it, for a personal account) follows the last 90 days too.
// It is an estimate.
function cashFlowWeeks(docs, transactions, today, weeks, currency, kind) {
  const day = today || todayIso();
  const count = Math.max(1, Math.min(26, Math.floor(Number(weeks)) || 13));
  const horizon = shiftDate(day, count * 7 - 1);
  const since = shiftDate(day, -90);
  let spent = 0;
  let earned = 0;
  let loose = 0;
  (transactions || []).forEach((tx) => {
    if (!tx || tx.currency !== currency || tx.date <= since || tx.date > day) return;
    if (tx.kind === "out") spent += tx.amountMinor || 0;
    else if (tx.kind === "in") { earned += tx.amountMinor || 0; if (!tx.invoiceId) loose += tx.amountMinor || 0; }
  });
  const bills = upcomingBills(transactions, day, count * 7 - 1, currency);
  const repeating = findRecurring(transactions, currency).reduce((sum, bill) => sum + bill.monthlyMinor * 3, 0);
  const weeklyOut = Math.max(0, Math.round((spent - repeating) * 7 / 90));
  // Invoices already cover what is billed, so a business only adds what came in without one.
  const weeklyIn = Math.round((kind === "personal" ? earned : loose) * 7 / 90);
  const rows = [];
  for (let i = 0; i < count; i++) {
    rows.push({ start: shiftDate(day, i * 7), end: shiftDate(day, i * 7 + 6), inMinor: weeklyIn, lateMinor: 0, outMinor: weeklyOut, billsMinor: 0, netMinor: 0, runningMinor: 0 });
  }
  const slot = (date) => Math.min(count - 1, Math.max(0, Math.floor(daysBetween(day, date) / 7)));
  let invoices = 0;
  (docs || []).forEach((doc) => {
    if (!isOpenInvoice(doc) || doc.currency !== currency) return;
    const owe = balanceOf(doc);
    if (!(owe > 0)) return;
    if (doc.due && doc.due < day) { rows[0].inMinor += owe; rows[0].lateMinor += owe; invoices += 1; return; }
    if (doc.due && doc.due > horizon) return;
    rows[doc.due ? slot(doc.due) : Math.min(1, count - 1)].inMinor += owe;
    invoices += 1;
  });
  bills.forEach((bill) => { const row = rows[slot(bill.date)]; row.outMinor += bill.minor; row.billsMinor += bill.minor; });
  let running = 0;
  let low = null;
  const total = { inMinor: 0, outMinor: 0, billsMinor: 0 };
  rows.forEach((row) => {
    row.netMinor = row.inMinor - row.outMinor;
    running += row.netMinor;
    row.runningMinor = running;
    total.inMinor += row.inMinor; total.outMinor += row.outMinor; total.billsMinor += row.billsMinor;
    if (!low || running < low.runningMinor) low = row;
  });
  return { weeks: rows, bills, invoices, inMinor: total.inMinor, outMinor: total.outMinor, billsMinor: total.billsMinor, netMinor: running, lateMinor: rows[0].lateMinor, low: low && low.runningMinor < 0 ? low : null };
}

// What can be spent today without running short this month. With a budget it is what is left of
// the budget, spread over the days left. Without one it is a usual month's income (the larger of
// this month so far and the average of the last three whole months), less what is already spent
// and the repeating bills still to come.
function safeToSpend(state) {
  const s = state || {};
  const today = s.today || LEDGER_TODAY;
  const currency = s.currency || "USD";
  const kind = s.kind === "personal" ? "personal" : "business";
  const txs = Array.isArray(s.transactions) ? s.transactions : [];
  const budget = cleanBudget(s.budget && (s.budget.limits || s.budget.goals) ? s.budget : null);
  const bst = budgetStatus(txs, budget, today, currency, kind);
  const daysLeft = bst.days - bst.day + 1;
  if (bst.hasBudget) {
    const left = bst.totalLimit - bst.budgetedSpent;
    return { basis: "budget", daysLeft, leftMinor: Math.max(0, left), perDayMinor: bst.perDayLeft, over: left < 0 };
  }
  const month = periodTotals(txs, "month", today, currency);
  let usual = month ? month.inMinor : 0;
  let sum = 0;
  let seen = 0;
  for (let back = 1; back <= 3; back++) {
    const start = monthStart(today, back);
    const end = monthEnd(start);
    let inMinor = 0;
    txs.forEach((tx) => {
      if (tx.currency !== currency || tx.date < start || tx.date > end) return;
      if (tx.kind === "in") inMinor += tx.amountMinor;
      else if (tx.kind === "refund") inMinor -= tx.amountMinor;
    });
    if (inMinor > 0) { sum += inMinor; seen += 1; }
  }
  if (seen) usual = Math.max(usual, Math.round(sum / seen));
  if (!(usual > 0)) return { basis: "none", daysLeft, leftMinor: 0, perDayMinor: 0, over: false };
  const lastDay = monthEnd(today.slice(0, 8) + "01");
  const billsLeft = upcomingBills(txs, shiftDate(today, 1), 31, currency).filter((bill) => bill.date <= lastDay).reduce((total, bill) => total + bill.minor, 0);
  const left = usual - (month ? month.outMinor : 0) - billsLeft;
  return { basis: "pace", daysLeft, leftMinor: Math.max(0, left), perDayMinor: Math.max(0, Math.floor(left / Math.max(1, daysLeft))), over: left < 0 };
}

// "I spent $12.50 on lunch yesterday", "paid 45 for gas at Shell", "add an expense: 30 groceries".
// Turns a spoken or typed sentence into an expense ready to confirm, or { ok: false } when it is
// not one (a question about spending is never read as an expense).
const SPOKEN_LEAD = /^(?:(?:please|hey|ok|okay|so)[, ]+)?(?:(?:i|we)(?:\s+have|'ve)?\s+)?(?:just\s+)?(?:spent|paid(?:\s+for)?|bought|purchased|picked\s+up|grabbed)\b|^(?:please\s+)?(?:add|log|record|save)\s+(?:an?\s+|my\s+)?(?:expense|purchase|spend|receipt)\b/i;
const SPOKEN_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function parseSpokenExpense(text, today, currency) {
  const raw = String(text || "").trim().replace(/\s+/g, " ").slice(0, 200);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(today || "")) ? String(today) : todayIso();
  if (!raw || !SPOKEN_LEAD.test(raw)) return { ok: false };
  // "I paid invoice 1042" is a payment on an invoice, not money spent.
  if (/\b(?:invoices?|estimates?|quotes?)\b|#\s*\d/i.test(raw)) return { ok: false };
  let rest = raw.replace(SPOKEN_LEAD, " ").replace(/^[\s,:;-]+/, "");
  let date = day;
  const when = /\b(day before yesterday|yesterday|last night|today|this morning|tonight|(?:last\s+|on\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)|on\s+(\d{4}-\d{2}-\d{2}))\b/i.exec(rest);
  if (when) {
    const word = when[1].toLowerCase();
    if (when[3]) date = when[3];
    else if (when[2]) {
      let back = (new Date(day + "T00:00:00Z").getUTCDay() - SPOKEN_DAYS.indexOf(when[2].toLowerCase()) + 7) % 7;
      if (/^last\s/.test(word) && back === 0) back = 7;
      date = shiftDate(day, -back);
    } else if (word === "day before yesterday") date = shiftDate(day, -2);
    else if (word === "yesterday" || word === "last night") date = shiftDate(day, -1);
    rest = rest.replace(when[0], " ");
  }
  const found = [];
  const re = /(?:([$£€¥₹])\s*)?(\d[\d.,]*\d|\d)(?:\s*(dollars?|bucks?|euros?|pounds?|quid|usd|eur|gbp))?/gi;
  let m;
  // A number of minutes, hours, miles, or items is not the amount.
  const counted = /^\s*(?:minutes?|mins?|hours?|hrs?|miles?|mi|km|kilomet\w*|days?|weeks?|months?|years?|times?|items?|pieces?|pcs|lbs?|kg|gallons?|liters?|litres?)\b/i;
  while ((m = re.exec(rest))) {
    if (!(m[1] || m[3]) && counted.test(rest.slice(m.index + m[0].length))) continue;
    found.push({ text: m[0], num: m[2], at: m.index, marked: !!(m[1] || m[3]), cents: /[.,]\d{2}$/.test(m[2]) });
  }
  if (!found.length) return { ok: false };
  const after = (t) => /\b(?:for|spent|paid|cost|costs|was|total|about|around)\s*$/i.test(rest.slice(Math.max(0, t.at - 14), t.at));
  const pick = found.find((t) => t.marked) || found.find((t) => t.cents) || found.find(after) || found.find((t) => t.at === 0) || found[found.length - 1];
  const amountMinor = withCurrency(currency, () => parseMoneyToken(pick.num));
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100000000000) return { ok: false };
  const left = rest.slice(0, pick.at).replace(/\b(?:for|of|at|about|around|roughly|approximately|total of)\s*$/i, "");
  let name = (left + " " + rest.slice(pick.at + pick.text.length)).replace(/\s+/g, " ").trim();
  name = name.replace(/^(?:on|for|at|to|from|in|the|a|an)\s+/i, "").replace(/[\s,.;:-]+$/, "").replace(/\s+(?:on|for|at|to|from|and|with)$/i, "").trim();
  name = (name.charAt(0).toUpperCase() + name.slice(1)).slice(0, 80) || "Expense";
  return { ok: true, expense: { date, name, amountMinor, currency, category: "" } };
}

// Plain-language tips for the tax packet, from the numbers in the period. They point at things
// worth a second look; they are not tax advice, and a preparer decides what is deductible.
function taxTips(transactions, bounds, currency, kind) {
  const tips = [];
  const list = (transactions || []).filter((tx) => tx && tx.kind === "out" && tx.currency === currency && tx.date >= bounds.start && tx.date <= bounds.end);
  if (!list.length) return tips;
  const money = (minor) => formatMoney(minor, currency);
  const byCategory = {};
  list.forEach((tx) => { const name = categoryOf(tx, kind); byCategory[name] = (byCategory[name] || 0) + tx.amountMinor; });
  const biggest = list.filter((tx) => !tx.mileage).sort((a, b) => b.amountMinor - a.amountMinor).slice(0, 10);
  const bare = biggest.filter((tx) => !tx.receiptPhoto);
  if (bare.length) tips.push({ id: "receipts", title: bare.length + " of your " + biggest.length + " biggest expenses have no receipt photo", body: "The largest is " + bare[0].name + ", " + money(bare[0].amountMinor) + ". A photo is the proof if you are ever asked." });
  const uncategorized = list.filter((tx) => !tx.category && !tx.mileage && categoryOf(tx, kind) === "Other");
  if (uncategorized.length >= 3) tips.push({ id: "uncategorized", title: uncategorized.length + " expenses are filed under Other", body: "Give them a category so you can see what is claimable and what is not." });
  const drives = list.filter((tx) => tx.mileage);
  if (drives.length) {
    const mi = drives.filter((tx) => tx.mileage.unit !== "km").reduce((sum, tx) => sum + (tx.mileage.milesHundredths || 0), 0);
    const km = drives.filter((tx) => tx.mileage.unit === "km").reduce((sum, tx) => sum + (tx.mileage.milesHundredths || 0), 0);
    tips.push({ id: "mileage", title: drives.length + " drive" + (drives.length === 1 ? "" : "s") + " logged, " + [mi ? (mi / 100).toFixed(1) + " mi" : "", km ? (km / 100).toFixed(1) + " km" : ""].filter(Boolean).join(" + "), body: "Mileage is claimed instead of fuel and repairs for the same trips, never as well as them." });
  }
  if (kind !== "personal") {
    if (byCategory.Meals) tips.push({ id: "meals", title: "Meals: " + money(byCategory.Meals), body: "Meals are often only partly deductible (half, in the US). Note who was there and why." });
    if (byCategory.Equipment) tips.push({ id: "equipment", title: "Equipment: " + money(byCategory.Equipment), body: "Larger purchases are sometimes written off over several years instead of at once. Ask your preparer which applies." });
    if (byCategory.Software) tips.push({ id: "software", title: "Software and subscriptions: " + money(byCategory.Software), body: "Check each one is still used for the business, and cancel the rest." });
  } else {
    if (byCategory.Health) tips.push({ id: "health", title: "Health: " + money(byCategory.Health), body: "Some countries let you deduct or claim medical costs once they pass a limit. Keep the receipts." });
    if (byCategory.Savings) tips.push({ id: "savings", title: "Savings: " + money(byCategory.Savings), body: "Money paid into a retirement or pension account can lower your tax in many countries. Ask which of yours qualify." });
  }
  return tips.slice(0, 6);
}

// ---- Card details: everything behind a number on Money, Home, and Reports ----
function monthStart(date, back) {
  const parts = date.split("-").map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1 - back, 1));
  return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0") + "-01";
}

function monthEnd(start) {
  const parts = start.split("-").map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1], 0));
  return start.slice(0, 8) + String(d.getUTCDate()).padStart(2, "0");
}

function previousBounds(period, today) {
  const end = today || LEDGER_TODAY;
  if (period === "month") {
    const start = monthStart(end, 1);
    const day = Math.min(Number(end.slice(8, 10)), Number(monthEnd(start).slice(8, 10)));
    return { start, end: start.slice(0, 8) + String(day).padStart(2, "0") };
  }
  if (period === "last_month") { const start = monthStart(end, 2); return { start, end: monthEnd(start) }; }
  if (period === "year") { const y = Number(end.slice(0, 4)) - 1; return { start: y + "-01-01", end: y + end.slice(4) }; }
  if (period === "week") return { start: shiftDate(end, -13), end: shiftDate(end, -7) };
  return null;
}

function sumKind(transactions, start, end, currency) {
  let inMinor = 0, outMinor = 0, taxMinor = 0;
  transactions.forEach((tx) => {
    if (tx.currency !== currency || tx.date < start || tx.date > end) return;
    if (tx.kind === "in") inMinor += tx.amountMinor;
    if (tx.kind === "refund") inMinor -= tx.amountMinor;
    if (tx.kind === "out") outMinor += tx.amountMinor;
    taxMinor += allocatedTax(tx);
  });
  return { inMinor, outMinor, profitMinor: inMinor - outMinor, taxMinor };
}

function changePct(now, before) {
  if (!before) return now ? null : 0;
  return Math.round((now - before) / Math.abs(before) * 1000) / 10;
}

function periodBreakdown(transactions, period, today, currency, monthCount) {
  const txs = Array.isArray(transactions) ? transactions : [];
  const bounds = periodBounds(period, today);
  if (!bounds) return null;
  const now = sumKind(txs, bounds.start, bounds.end, currency);
  const prevB = previousBounds(period, today);
  const prev = prevB ? sumKind(txs, prevB.start, prevB.end, currency) : null;
  const inside = txs.filter((tx) => tx.currency === currency && tx.date >= bounds.start && tx.date <= bounds.end);
  const group = (list, key) => {
    const map = {};
    list.forEach((tx) => {
      const name = key(tx) || "Other";
      if (!map[name]) map[name] = { name, minor: 0, count: 0 };
      map[name].minor += tx.amountMinor;
      map[name].count += 1;
    });
    const rows = Object.keys(map).map((k) => map[k]).sort((a, b) => b.minor - a.minor);
    const total = rows.reduce((sum, row) => sum + row.minor, 0);
    rows.forEach((row) => { row.share = total ? Math.round(row.minor / total * 1000) / 10 : 0; });
    return rows;
  };
  const outs = inside.filter((tx) => tx.kind === "out");
  const ins = inside.filter((tx) => tx.kind === "in");
  const months = [];
  for (let back = Math.max(1, Math.min(12, monthCount || 6)) - 1; back >= 0; back--) {
    const start = monthStart(bounds.end, back);
    const end = back === 0 ? bounds.end : monthEnd(start);
    const totals = sumKind(txs, start, end, currency);
    months.push(Object.assign({ key: start.slice(0, 7), label: monthShort(start) }, totals));
  }
  const drives = outs.filter((tx) => tx.mileage);
  return {
    start: bounds.start, end: bounds.end, prevStart: prevB ? prevB.start : "", prevEnd: prevB ? prevB.end : "",
    inMinor: now.inMinor, outMinor: now.outMinor, profitMinor: now.profitMinor, taxMinor: now.taxMinor,
    prev,
    change: prev ? { in: changePct(now.inMinor, prev.inMinor), out: changePct(now.outMinor, prev.outMinor), profit: changePct(now.profitMinor, prev.profitMinor) } : null,
    marginPct: now.inMinor > 0 ? Math.round(now.profitMinor / now.inMinor * 1000) / 10 : null,
    byCategory: group(outs, (tx) => tx.category || (tx.mileage ? "Mileage" : guessCategory(tx.name)) || "Uncategorized"),
    byPayer: group(ins, (tx) => tx.name),
    biggestOut: outs.slice().sort((a, b) => b.amountMinor - a.amountMinor).slice(0, 5),
    biggestIn: ins.slice().sort((a, b) => b.amountMinor - a.amountMinor).slice(0, 5),
    months,
    counts: { in: ins.length, out: outs.length },
    mileage: { drives: drives.length, minor: drives.reduce((sum, tx) => sum + tx.amountMinor, 0) }
  };
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A month's short name in the person's language (Nov, nov., Nov., 11月), English by default.
function monthShort(iso) {
  const y = Number(String(iso || "").slice(0, 4));
  const m = Number(String(iso || "").slice(5, 7));
  if (!(m >= 1 && m <= 12)) return "";
  if (textLocale) {
    try { return new Date(Date.UTC(y || 2026, m - 1, 1)).toLocaleDateString(textLocale, { month: "short", timeZone: "UTC" }); } catch (error) { /* English below */ }
  }
  return MONTH_NAMES[m - 1];
}

// ---- The assistant's own checks: it looks over the books so the owner does not have to ----
// level: "fixed" (it already put it right), "check" (a person should look), "ok".
function auditBooks(state) {
  const s = state || {};
  const docs = Array.isArray(s.docs) ? s.docs : [];
  const txs = Array.isArray(s.transactions) ? s.transactions : [];
  const today = s.today || LEDGER_TODAY;
  const currency = s.currency || "USD";
  const out = [];
  // 1. Every invoice adds up: its lines, tax, and payments match the stored totals.
  docs.filter((doc) => doc.type === "invoice" && Array.isArray(doc.lines) && doc.lines.length).forEach((doc) => {
    const calc = calculateDocument(doc);
    if (!calc.ok) { out.push({ id: "calc-" + doc.id, level: "check", title: (doc.number || doc.name) + " has a line that cannot be priced", detail: "Open it and fix the quantity or rate.", docId: doc.id }); return; }
    if (doc.totalMinor != null && calc.totalMinor !== doc.totalMinor) {
      out.push({ id: "total-" + doc.id, level: "check", title: (doc.number || doc.name) + " total does not match its lines",
        detail: "Lines and tax come to " + formatMoney(calc.totalMinor, doc.currency) + ", but it says " + formatMoney(doc.totalMinor, doc.currency) + ".", docId: doc.id });
    }
  });
  // 2. Nothing is counted twice.
  const outs = txs.filter((tx) => tx.kind === "out");
  const seen = {};
  outs.slice().sort((a, b) => (a.date < b.date ? -1 : 1)).forEach((tx) => {
    const key = String(tx.name || "").toLowerCase() + "|" + tx.amountMinor + "|" + tx.currency;
    const before = seen[key];
    if (before && Math.abs(Date.parse(tx.date) - Date.parse(before.date)) <= 3 * 86400000 && before.id !== tx.id) {
      out.push({ id: "dup-" + tx.id, level: "check", title: "Possible double expense: " + tx.name,
        detail: formatMoney(tx.amountMinor, tx.currency) + " on " + before.date + " and " + tx.date + ". Delete one if it is the same purchase.", txId: tx.id });
    }
    seen[key] = tx;
  });
  // 3. Unusual amounts are worth a second look (a misread receipt, a typo).
  const amounts = outs.filter((tx) => tx.currency === currency && !tx.mileage).map((tx) => tx.amountMinor).sort((a, b) => a - b);
  if (amounts.length >= 5) {
    const median = amounts[Math.floor(amounts.length / 2)];
    outs.filter((tx) => tx.currency === currency && !tx.mileage && tx.amountMinor > median * 10 && tx.amountMinor > 50000).forEach((tx) => {
      out.push({ id: "big-" + tx.id, level: "check", title: tx.name + " is much bigger than usual", detail: formatMoney(tx.amountMinor, tx.currency) + ". Check it matches the receipt.", txId: tx.id });
    });
  }
  // 4. Expenses get a category, so reports and taxes are right.
  const uncategorized = outs.filter((tx) => !tx.category && !tx.mileage);
  if (uncategorized.length) {
    out.push({ id: "cat", level: "check", title: uncategorized.length + " expense" + (uncategorized.length === 1 ? " has" : "s have") + " no category", detail: "Tap Sort them and I will file each one. You can change any of them later.", fix: "categorize" });
  }
  // 5. Money owed: overdue invoices.
  const overdue = docs.filter((doc) => doc.type === "invoice" && !doc.closed && doc.due && doc.due < today && balanceOf(doc) > 0);
  if (overdue.length) {
    const owed = overdue.reduce((sum, doc) => sum + balanceOf(doc), 0);
    out.push({ id: "overdue", level: "check", title: overdue.length + " overdue invoice" + (overdue.length === 1 ? "" : "s") + ", " + formatMoney(owed, currency), detail: "Reminders are written for you; each one waits for your tap." });
  }
  // 6. Linked account balances.
  (Array.isArray(s.bankItems) ? s.bankItems : []).forEach((item) => {
    (item.accounts || []).forEach((account) => {
      if (!Number.isFinite(account.balanceMinor)) return;
      if (account.balanceMinor < 0 && !/credit|card/i.test(account.type || account.name || "")) {
        out.push({ id: "neg-" + account.id, level: "check", title: (account.name || "An account") + " is overdrawn", detail: "Balance " + formatMoney(account.balanceMinor, account.currency || currency) + "." });
      } else if (account.balanceMinor >= 0 && account.balanceMinor < 10000 && !/credit|card/i.test(account.type || "")) {
        out.push({ id: "low-" + account.id, level: "check", title: (account.name || "An account") + " is running low", detail: "Balance " + formatMoney(account.balanceMinor, account.currency || currency) + "." });
      }
    });
  });
  if (!out.some((row) => row.level === "check")) out.push({ id: "ok", level: "ok", title: "Everything adds up", detail: "Invoice totals, expenses, and balances all check out." });
  return out;
}

// Fills in a category on every expense that has none. Never changes one the owner set.
function categorizeExpenses(transactions, kind) {
  let changed = 0;
  const next = (Array.isArray(transactions) ? transactions : []).map((tx) => {
    if (tx.kind !== "out" || tx.category || tx.mileage) return tx;
    const category = learnedCategory(transactions, tx.name, tx.id) || (kind === "personal" ? guessPersonalCategory(tx.name) : guessCategory(tx.name)) || "Other";
    changed += 1;
    return Object.assign({}, tx, { category });
  });
  return { transactions: next, changed };
}

// ---- Payroll: the people you pay, pay runs, withholding estimates, pay stubs, and year-end forms ----
// Simple Accountz works out the numbers and keeps the records; it never holds or moves money and
// never files with a tax agency. Every tax figure is an estimate from the rules below, to be checked
// against IRS Publication 15-T and your state's own rules before you pay or file.
const PAY_FREQUENCIES = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };
const PAY_FREQUENCY_NAMES = { weekly: "Every week", biweekly: "Every two weeks", semimonthly: "Twice a month", monthly: "Once a month" };
const FILING_STATUSES = ["single", "married", "head"];
// Rates are basis points (620 = 6.2%). Money is in cents. Brackets are [top of bracket, rate].
const PAYROLL_RULES = {
  2026: {
    ssBps: 620, ssBaseMinor: 18450000,
    medicareBps: 145, addlMedicareBps: 90, addlMedicareOverMinor: 20000000,
    futaBps: 60, futaBaseMinor: 700000,
    contractorFormMinor: 200000,
    standard: { single: 1610000, married: 3220000, head: 2415000 },
    brackets: {
      single: [[1240000, 1000], [5040000, 1200], [10570000, 2200], [20177500, 2400], [25622500, 3200], [64060000, 3500], [Infinity, 3700]],
      married: [[2480000, 1000], [10080000, 1200], [21140000, 2200], [40355000, 2400], [51245000, 3200], [76870000, 3500], [Infinity, 3700]],
      head: [[1770000, 1000], [6745000, 1200], [10570000, 2200], [20175000, 2400], [25620000, 3200], [64060000, 3500], [Infinity, 3700]]
    }
  },
  // 2027: IRS Rev. Proc. 2026-35 (brackets, standard deduction, and the $2,100 line for a 1099) and the
  // Social Security Administration's October 14, 2026 notice ($192,300).
  2027: {
    ssBps: 620, ssBaseMinor: 19230000,
    medicareBps: 145, addlMedicareBps: 90, addlMedicareOverMinor: 20000000,
    futaBps: 60, futaBaseMinor: 700000,
    contractorFormMinor: 210000,
    standard: { single: 1660000, married: 3320000, head: 2492500 },
    brackets: {
      single: [[1280000, 1000], [5202500, 1200], [10912500, 2200], [20832500, 2400], [26455000, 3200], [66137500, 3500], [Infinity, 3700]],
      married: [[2560000, 1000], [10405000, 1200], [21825000, 2200], [41665000, 2400], [52910000, 3200], [79365000, 3500], [Infinity, 3700]],
      head: [[1825000, 1000], [6965000, 1200], [10910000, 2200], [20830000, 2400], [26455000, 3200], [66135000, 3500], [Infinity, 3700]]
    }
  }
};

function payrollRules(year) {
  const y = Number(year);
  if (PAYROLL_RULES[y]) return PAYROLL_RULES[y];
  const known = Object.keys(PAYROLL_RULES).map(Number).sort((a, b) => a - b);
  return PAYROLL_RULES[known.filter((k) => k <= y).pop() || known[0]];
}

const centsOf = (value, max) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max || 1e12) : 0;
};
const bpsOf = (value, max) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
};
const isIso = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && Number.isFinite(Date.parse(value));

function cleanPayPerson(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null;
  const name = String(raw.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80);
  if (!name) return null;
  const w = raw.w4 && typeof raw.w4 === "object" ? raw.w4 : {};
  // Earlier stretches of work, kept when someone is rehired: [{ start, end }].
  const history = (Array.isArray(raw.history) ? raw.history : [])
    .filter((h) => h && isIso(h.start)).slice(-20).map((h) => ({ start: h.start, end: isIso(h.end) ? h.end : "" }));
  return Object.assign({
    id: raw.id.slice(0, 60),
    name,
    email: String(raw.email || "").trim().slice(0, 120),
    title: String(raw.title || "").trim().slice(0, 80),
    address: cleanAddress(raw.address),
    kind: raw.kind === "contractor" ? "contractor" : "employee",
    payType: raw.payType === "salary" ? "salary" : "hourly",
    rateMinor: centsOf(raw.rateMinor, 1e10),
    frequency: PAY_FREQUENCIES[raw.frequency] ? raw.frequency : "biweekly",
    w4: {
      filing: FILING_STATUSES.indexOf(w.filing) !== -1 ? w.filing : "single",
      step2: !!w.step2,
      dependentsMinor: centsOf(w.dependentsMinor, 1e9),
      otherIncomeMinor: centsOf(w.otherIncomeMinor, 1e10),
      deductionsMinor: centsOf(w.deductionsMinor, 1e10),
      extraMinor: centsOf(w.extraMinor, 1e9)
    },
    stateBps: bpsOf(raw.stateBps, 6000),
    socialBps: bpsOf(raw.socialBps, 5000),
    retirementBps: bpsOf(raw.retirementBps, 10000),
    healthMinor: centsOf(raw.healthMinor, 1e9),
    ptoPer40Centi: centsOf(raw.ptoPer40Centi, 4000),
    ptoStartCenti: centsOf(raw.ptoStartCenti, 1e6),
    perms: cleanTimePerms(raw.perms),
    pin: cleanPinHash(raw.pin),
    // "" follows the business default; "manual" or "clock" overrides it for this one person.
    hoursSource: raw.hoursSource === "manual" || raw.hoursSource === "clock" ? raw.hoursSource : "",
    start: isIso(raw.start) ? raw.start : "",
    active: raw.active !== false,
    updated: Number(raw.updated) || 0,
    onboard: cleanChecklist(raw.onboard, ONBOARD_STEPS),
    offboard: cleanChecklist(raw.offboard, OFFBOARD_STEPS),
    certs: cleanCerts(raw.certs)
  },
  // The last day worked, earlier stretches, and "deleted but has pay history" only when there are any.
  raw.active === false && isIso(raw.end) ? { end: raw.end } : {},
  history.length ? { history } : {},
  raw.removed === true ? { removed: true, active: false } : {});
}

// ---- Pay dates, worked out for the pay schedule ----
// Weekly is Monday to Sunday and biweekly is two of those weeks. Twice a month is the 1st to the 15th
// and the 16th to the last day. Monthly is the whole calendar month. The pay date is the last day of
// the period (weekly and biweekly: five days after it), moved back to the Friday before if it lands on
// a weekend. Pay after a run starts the day after that run's period ended, so periods never overlap or skip.
function monthEndIso(iso) {
  const p = String(iso).split("-").map(Number);
  const last = new Date(Date.UTC(p[0], p[1], 0)).getUTCDate();
  return p[0] + "-" + String(p[1]).padStart(2, "0") + "-" + String(last).padStart(2, "0");
}
function weekdayOf(iso) {
  const p = String(iso).split("-").map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}
function payPeriodFrom(freq, start) {
  const f = PAY_FREQUENCIES[freq] ? freq : "biweekly";
  if (f === "weekly") return { start, end: shiftDate(start, 6) };
  if (f === "biweekly") return { start, end: shiftDate(start, 13) };
  const day = Number(String(start).slice(8, 10));
  if (f === "semimonthly") return { start, end: day < 16 ? start.slice(0, 8) + "15" : monthEndIso(start) };
  return day === 1 ? { start, end: monthEndIso(start) } : { start, end: shiftDate(addMonthsIso(start, 1), -1) };
}
function payPeriodLatest(freq, today) {
  const f = PAY_FREQUENCIES[freq] ? freq : "biweekly";
  const dow = weekdayOf(today);
  const lastSunday = shiftDate(today, dow === 0 ? -7 : -dow);
  if (f === "weekly") return { start: shiftDate(lastSunday, -6), end: lastSunday };
  if (f === "biweekly") return { start: shiftDate(lastSunday, -13), end: lastSunday };
  const day = Number(String(today).slice(8, 10));
  if (f === "semimonthly") return day >= 16 ? { start: today.slice(0, 8) + "01", end: today.slice(0, 8) + "15" } : (() => { const prev = shiftDate(today.slice(0, 8) + "01", -1); return { start: prev.slice(0, 8) + "16", end: prev }; })();
  const prevEnd = shiftDate(today.slice(0, 8) + "01", -1);
  return { start: prevEnd.slice(0, 8) + "01", end: prevEnd };
}
// Banks are shut on weekends, New Year's Day, and Christmas Day, so no one is paid on those days.
function payClosed(iso) {
  const dow = weekdayOf(iso);
  const md = String(iso).slice(5);
  return dow === 6 || dow === 0 || md === "01-01" || md === "12-25";
}
function payWorkday(iso, step) {
  let day = iso;
  for (let i = 0; i < 7 && payClosed(day); i++) day = shiftDate(day, step);
  return day;
}
// A federal tax date on a weekend or a legal holiday moves to the next working day. Only the holidays that
// can meet the 15th or a month's end matter: Martin Luther King Day, Presidents' Day, and Emancipation Day.
function taxDueDay(iso) {
  const shut = (day) => {
    const dow = weekdayOf(day);
    const md = day.slice(5);
    return payClosed(day) || (dow === 1 && ((md >= "01-15" && md <= "01-21") || (md >= "02-15" && md <= "02-21")))
      || md === "04-16" || (md === "04-15" && dow === 5) || (md === "04-17" && dow === 1);
  };
  let day = iso;
  for (let i = 0; i < 7 && shut(day); i++) day = shiftDate(day, 1);
  return day;
}
function payDayFor(freq, periodEnd) {
  const lag = freq === "weekly" || freq === "biweekly" ? 5 : 0;
  return payWorkday(shiftDate(periodEnd, lag), -1);
}
// The dates for the next pay run: after the latest run's period if there is one, else the latest finished period.
function nextPayDates(runs, freq, today) {
  const f = PAY_FREQUENCIES[freq] ? freq : "biweekly";
  const list = cleanPayRuns(runs).filter((r) => isIso(r.periodEnd));
  let period;
  if (list.length) {
    const lastEnd = list.map((r) => r.periodEnd).sort().pop();
    period = payPeriodFrom(f, shiftDate(lastEnd, 1));
  } else period = payPeriodLatest(f, today);
  const payDate = payDayFor(f, period.end);
  // Nobody can be paid on a day already gone: a late period is paid today (a weekend moves to Monday) and says it is late.
  const late = payDate < today;
  const nextWorkday = payWorkday(today, 1);
  return { periodStart: period.start, periodEnd: period.end, payDate: late ? nextWorkday : payDate, frequency: f, late: late && list.length > 0 };
}
// The schedule most of the current employees are on (biweekly when there is no one yet).
function commonPayFrequency(people) {
  const count = {};
  cleanPayPeople(people).filter((p) => p.active && p.kind !== "contractor").forEach((p) => { count[p.frequency] = (count[p.frequency] || 0) + 1; });
  const keys = Object.keys(count).sort((a, b) => count[b] - count[a]);
  return keys.length ? keys[0] : "biweekly";
}

// Someone stops working here. Their pay runs, stubs, and year-end figures are all kept.
function payPersonEnded(person, endDate) {
  const p = cleanPayPerson(person);
  if (!p) return null;
  return cleanPayPerson(Object.assign({}, p, { active: false, end: isIso(endDate) ? endDate : todayIso(), updated: Date.now() }));
}

// Someone comes back: the earlier stretch of work moves into their history, and they start again.
function payPersonRehired(person, startDate) {
  const p = cleanPayPerson(person);
  if (!p) return null;
  const start = isIso(startDate) ? startDate : todayIso();
  const history = (p.history || []).concat(p.start ? [{ start: p.start, end: p.end || start }] : []);
  const next = Object.assign({}, p, { active: true, start, history, updated: Date.now() });
  delete next.end;
  delete next.removed;
  return cleanPayPerson(next);
}

// True when anyone was ever paid through payroll under this person.
function payPersonHasHistory(runs, personId) {
  return cleanPayRuns(runs).some((run) => run.lines.some((l) => l.personId === personId));
}

// Deleting someone: with no pay history they are gone; with pay history they leave every list but the
// record stays (hidden), because pay stubs and W-2 and 1099 figures still need their name and address.
function removePayPerson(people, runs, personId) {
  const list = cleanPayPeople(people);
  const p = list.find((x) => x.id === personId);
  if (!p) return { people: list, gone: false, kept: false };
  if (!payPersonHasHistory(runs, personId)) return { people: list.filter((x) => x.id !== personId), gone: true, kept: false };
  const kept = cleanPayPerson(Object.assign({}, p, { removed: true, active: false, end: p.end || todayIso(), updated: Date.now() }));
  return { people: list.map((x) => (x.id === personId ? kept : x)), gone: false, kept: true };
}

function cleanPayPeople(list) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map(cleanPayPerson).filter((p) => p && !seen[p.id] && (seen[p.id] = true)).slice(0, 500);
}

function newPayPerson(fields) {
  return cleanPayPerson(Object.assign({}, fields || {}, { id: uniqueId("person"), updated: Date.now() }));
}

function cleanPayRun(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !isIso(raw.payDate) || !Array.isArray(raw.lines)) return null;
  const lines = raw.lines.filter((l) => l && typeof l.personId === "string").slice(0, 500).map((l) => {
    const out = { personId: l.personId, name: String(l.name || "").slice(0, 80), kind: l.kind === "contractor" ? "contractor" : "employee" };
    ["rateMinor", "hoursCenti", "overtimeCenti", "overtimeBps", "ptoCenti", "ptoAccruedCenti", "regularMinor", "overtimeMinor", "ptoMinor", "bonusMinor", "reimburseMinor", "grossMinor",
      "retirementMinor", "healthMinor", "ssMinor", "medicareMinor", "fitMinor", "stateMinor", "netMinor", "employerSsMinor", "employerMedicareMinor",
      "futaMinor", "sutaMinor", "ssWagesMinor", "medicareWagesMinor", "futaWagesMinor", "sutaWagesMinor", "fitWagesMinor"].forEach((key) => { out[key] = centsOf(l[key], 1e12); });
    return out;
  });
  if (!lines.length) return null;
  return {
    id: raw.id.slice(0, 60),
    payDate: raw.payDate,
    periodStart: isIso(raw.periodStart) ? raw.periodStart : raw.payDate,
    periodEnd: isIso(raw.periodEnd) ? raw.periodEnd : raw.payDate,
    currency: typeof raw.currency === "string" ? raw.currency.slice(0, 3) : "USD",
    country: /^[A-Z]{2}$/.test(String(raw.country || "")) ? raw.country : "US",
    sutaBps: bpsOf(raw.sutaBps, 2000),
    created: Number(raw.created) || 0,
    lines
  };
}

function cleanPayRuns(list) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map(cleanPayRun).filter((r) => r && !seen[r.id] && (seen[r.id] = true))
    .sort((a, b) => (a.payDate < b.payDate ? 1 : a.payDate > b.payDate ? -1 : 0)).slice(0, 2000);
}

function cleanPaySettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  return { sutaBps: bpsOf(s.sutaBps, 2000), sutaBaseMinor: centsOf(s.sutaBaseMinor, 1e9) || 700000, depositor: s.depositor === "semiweekly" ? "semiweekly" : "monthly",
    country: /^[A-Z]{2}$/.test(String(s.country || "")) ? s.country : "US", employerSocialBps: bpsOf(s.employerSocialBps, 6000), filed: cleanFiled(s.filed),
    // Whether a new pay run fills hourly employees' hours from the time clock by default; a person can override this.
    autoHours: s.autoHours === true,
    // When a person last saved these, so the newer choice wins when two devices meet.
    updated: Number.isSafeInteger(s.updated) && s.updated > 0 ? s.updated : 0 };
}

// "manual" (the employer types the hours) or "clock" (a pay run fills them from the time clock):
// the person's own choice if they have one, else the business's default.
function effectiveHoursSource(paySettings, person) {
  const p = cleanPayPerson(person);
  if (p && p.hoursSource) return p.hoursSource;
  return cleanPaySettings(paySettings).autoHours ? "clock" : "manual";
}

// Which returns the person says they have filed: { "941-2026-1": { date, conf } }.
function cleanFiled(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  Object.keys(raw).filter((k) => /^(941-\d{4}-[1-4]|940-\d{4})$/.test(k)).slice(0, 80).forEach((k) => {
    const v = raw[k];
    if (v && isIso(v.date)) out[k] = { date: v.date, conf: String(v.conf || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40) };
  });
  return out;
}

function markFiled(settings, key, date, conf) {
  const cur = cleanPaySettings(settings);
  const filed = Object.assign({}, cur.filed);
  if (date) filed[key] = { date, conf };
  else delete filed[key];
  return cleanPaySettings(Object.assign({}, cur, { filed }));
}

// The payroll returns for a year: each quarter's Form 941 lines, the year's Form 940, and the W-2 and 1099-NEC
// figures, with due dates and what has been marked filed. These are worksheets to fill the real forms from;
// Simple Accountz does not file anything with a tax agency.
function taxFilingPlan(people, runs, settings, year, today) {
  const st = cleanPaySettings(settings);
  const list = cleanPayRuns(runs);
  const quarters = [1, 2, 3, 4].map((q) => {
    const t = payrollQuarter(list, year, q);
    const due = taxDueDay(q === 4 ? (year + 1) + "-01-31" : year + "-" + ["04-30", "07-31", "10-31"][q - 1]);
    const end = year + "-" + ["03-31", "06-30", "09-30", "12-31"][q - 1];
    const filed = st.filed["941-" + year + "-" + q] || null;
    const wages = t.wagesMinor;
    return { q, due, end, filed, wagesMinor: wages, fitMinor: t.fitMinor, ssMinor: t.ssMinor, medicareMinor: t.medicareMinor, totalTaxMinor: t.fitMinor + t.ssMinor + t.medicareMinor, stateMinor: t.stateMinor, sutaMinor: t.sutaMinor,
      status: !wages ? "none" : filed ? "filed" : today > due ? "late" : today > end ? "due" : "upcoming" };
  });
  let futaWages = 0, futa = 0, wages = 0;
  list.filter((r) => r.payDate.slice(0, 4) === String(year)).forEach((r) => r.lines.forEach((l) => { if (l.kind !== "contractor") { futaWages += l.futaWagesMinor; futa += l.futaMinor; wages += l.grossMinor; } }));
  const due940 = taxDueDay((year + 1) + "-01-31");
  const filed940 = st.filed["940-" + year] || null;
  return { year, quarters, form940: { wagesMinor: wages, futaWagesMinor: futaWages, futaMinor: futa, due: due940, filed: filed940, status: !wages ? "none" : filed940 ? "filed" : today > due940 ? "late" : "upcoming" },
    forms: payrollYearEnd(people, list, year, st.country) };
}

function filingCsv(plan) {
  const lines = [["Return", "Period", "Due", "Wages", "Federal income tax withheld", "Social Security tax (both shares)", "Medicare tax (both shares)", "Total taxes", "Status"].map(csvCell).join(",")];
  const m = (v) => (v / 100).toFixed(2);
  plan.quarters.forEach((q) => lines.push(["Form 941", plan.year + " Q" + q.q, q.due, m(q.wagesMinor), m(q.fitMinor), m(q.ssMinor), m(q.medicareMinor), m(q.totalTaxMinor), q.status].map(csvCell).join(",")));
  const f = plan.form940;
  lines.push(["Form 940", String(plan.year), f.due, m(f.wagesMinor), "", "", "", m(f.futaMinor), f.status].map(csvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}

// W-2 and 1099-NEC figures, one line each, with no Social Security number (that is never kept here).
function yearEndCsv(plan) {
  const m = (v) => (v == null ? "" : (v / 100).toFixed(2));
  const lines = [["Form", "Name", "Box 1", "Box 2 federal tax", "Box 3 SS wages", "Box 4 SS tax", "Box 5 Medicare wages", "Box 6 Medicare tax", "Box 12 D retirement", "Box 16/17 state tax"].map(csvCell).join(",")];
  plan.forms.forEach((f) => lines.push([f.form, f.name, m(f.box1Minor), m(f.box2Minor), m(f.box3Minor), m(f.box4Minor), m(f.box5Minor), m(f.box6Minor), m(f.box12dMinor), m(f.box17Minor)].map(csvCell).join(",")));
  return lines.join("\r\n") + "\r\n";
}

// State quarterly wage report figures per person: gross wages, state tax withheld, and unemployment-taxable wages.
function stateWageCsv(runs, year, quarter) {
  const months = [(quarter - 1) * 3 + 1, (quarter - 1) * 3 + 3];
  const by = {};
  cleanPayRuns(runs).forEach((r) => {
    const mo = Number(r.payDate.slice(5, 7));
    if (r.payDate.slice(0, 4) !== String(year) || mo < months[0] || mo > months[1]) return;
    r.lines.filter((l) => l.kind !== "contractor").forEach((l) => {
      const o = (by[l.personId] = by[l.personId] || { name: l.name, gross: 0, state: 0, suta: 0 });
      o.gross += l.grossMinor; o.state += l.stateMinor; o.suta += l.sutaWagesMinor;
    });
  });
  const lines = [["Name", "Gross wages", "State tax withheld", "Unemployment-taxable wages"].map(csvCell).join(",")];
  Object.keys(by).forEach((id) => lines.push([by[id].name, (by[id].gross / 100).toFixed(2), (by[id].state / 100).toFixed(2), (by[id].suta / 100).toFixed(2)].map(csvCell).join(",")));
  return lines.join("\r\n") + "\r\n";
}

// What the employer's app tells the clock server about each employee. Pay is shared only for people allowed to see it.
function clockRoster(people, runs, today, currency) {
  return cleanPayPeople(people).filter((p) => p.kind === "employee" && !p.removed).slice(0, 500).map((p) => {
    const mine = cleanPayRuns(runs).filter((r) => r.lines.some((l) => l.personId === p.id)).sort((a, b) => (a.payDate < b.payDate ? 1 : -1));
    const line = mine.length ? mine[0].lines.find((l) => l.personId === p.id) : null;
    const out = { id: p.id, name: p.name, title: p.title, active: p.active, perms: p.perms };
    if (p.perms.pay) {
      out.pay = { payType: p.payType, rateMinor: p.rateMinor, lastDate: mine.length ? mine[0].payDate : "", lastNetMinor: line ? line.netMinor : 0, lastGrossMinor: line ? line.grossMinor : 0, currency: currency || "USD",
        ytdGrossMinor: mine.filter((r) => r.payDate.slice(0, 4) === String(today).slice(0, 4)).reduce((a, r) => a + r.lines.filter((l) => l.personId === p.id).reduce((b, l) => b + l.grossMinor, 0), 0) };
    }
    if (p.perms.timeOff) out.ptoBalanceCenti = ptoBalanceCenti(p, runs);
    return out;
  });
}


// The person with the newer edit wins; runs are kept from both devices.
function mergePayPeople(mine, theirs) {
  const byId = {};
  cleanPayPeople(theirs).concat(cleanPayPeople(mine)).forEach((p) => { if (!byId[p.id] || p.updated >= byId[p.id].updated) byId[p.id] = p; });
  return Object.keys(byId).map((id) => byId[id]);
}

function bracketTax(taxable, brackets) {
  let tax = 0;
  let floor = 0;
  for (let i = 0; i < brackets.length && taxable > floor; i++) {
    const [top, bps] = brackets[i];
    tax += (Math.min(taxable, top) - floor) * bps / 10000;
    floor = top;
  }
  return tax;
}

// Federal income tax for one paycheck, by the 2020-and-later W-4 (annualized percentage method).
function federalWithholding(person, wagesMinor, periods, year) {
  const r = payrollRules(year);
  const w = (person && person.w4) || {};
  const status = FILING_STATUSES.indexOf(w.filing) !== -1 ? w.filing : "single";
  let standard = r.standard[status];
  let brackets = r.brackets[status];
  if (w.step2) {
    standard = Math.round(standard / 2);
    brackets = brackets.map(([top, bps]) => [top === Infinity ? Infinity : Math.round(top / 2), bps]);
  }
  const annual = wagesMinor * periods + (w.otherIncomeMinor || 0) - (w.deductionsMinor || 0);
  const tax = Math.max(0, bracketTax(Math.max(0, annual - standard), brackets) - (w.dependentsMinor || 0));
  return Math.max(0, Math.round(tax / periods) + (w.extraMinor || 0));
}

// What each person has been paid so far this year, from earlier pay runs. Two runs on one day are told apart
// by when they were made; with no date, it is every run that year.
const payRunBefore = (run, date, created) => run.payDate < date || (run.payDate === date && run.created < created);
function payYearToDate(runs, personId, year, beforeDate, beforeCreated) {
  const out = { grossMinor: 0, netMinor: 0, fitMinor: 0, ssMinor: 0, medicareMinor: 0, stateMinor: 0, retirementMinor: 0, healthMinor: 0,
    ssWagesMinor: 0, medicareWagesMinor: 0, futaWagesMinor: 0, sutaWagesMinor: 0, fitWagesMinor: 0, ptoAccruedCenti: 0, ptoCenti: 0, reimburseMinor: 0 };
  cleanPayRuns(runs).forEach((run) => {
    if (run.payDate.slice(0, 4) !== String(year) || (beforeDate && !payRunBefore(run, beforeDate, beforeCreated))) return;
    run.lines.forEach((l) => { if (l.personId === personId) Object.keys(out).forEach((k) => { out[k] += l[k] || 0; }); });
  });
  return out;
}

// One person's pay for one run. entry: { hoursCenti, overtimeCenti, ptoCenti, bonusMinor, reimburseMinor, amountMinor }.
function payLine(person, entry, ytd, year, settings) {
  const p = cleanPayPerson(person);
  const e = entry || {};
  const r = payrollRules(year);
  const s = cleanPaySettings(settings);
  const y = ytd || payYearToDate([], "", year);
  if (!p) return { ok: false, error: "person" };
  const line = { personId: p.id, name: p.name, kind: p.kind, hoursCenti: centsOf(e.hoursCenti, 1e6), overtimeCenti: centsOf(e.overtimeCenti, 1e6), ptoCenti: centsOf(e.ptoCenti, 1e6),
    bonusMinor: centsOf(e.bonusMinor), reimburseMinor: centsOf(e.reimburseMinor) };
  if (p.kind === "contractor") {
    const amount = centsOf(e.amountMinor) || (p.payType === "hourly" ? Math.round(p.rateMinor * line.hoursCenti / 100) : 0);
    Object.assign(line, { grossMinor: amount + line.bonusMinor, netMinor: amount + line.bonusMinor + line.reimburseMinor });
    return { ok: true, line };
  }
  const periods = PAY_FREQUENCIES[p.frequency];
  if (p.payType === "salary") line.regularMinor = Math.round(p.rateMinor / periods);
  else {
    line.rateMinor = p.rateMinor;
    line.regularMinor = Math.round(p.rateMinor * line.hoursCenti / 100);
    // Time and a half, unless the time clock rules set another rate.
    const otBps = Math.min(Math.max(Math.round(Number(e.overtimeBps)) || 15000, 10000), 30000);
    if (line.overtimeCenti) line.overtimeBps = otBps;
    line.overtimeMinor = Math.round(p.rateMinor * otBps * line.overtimeCenti / 1000000);
    line.ptoMinor = Math.round(p.rateMinor * line.ptoCenti / 100);
  }
  const gross = (line.regularMinor || 0) + (line.overtimeMinor || 0) + (line.ptoMinor || 0) + line.bonusMinor;
  line.grossMinor = gross;
  line.healthMinor = Math.min(gross, p.healthMinor);
  line.retirementMinor = Math.min(gross - line.healthMinor, Math.round(gross * p.retirementBps / 10000));
  const ficaWages = gross - line.healthMinor;
  line.ptoAccruedCenti = Math.floor((line.hoursCenti + line.overtimeCenti) * p.ptoPer40Centi / 4000);
  if (s.country !== "US") {
    // Outside the United States no country's rules are built in, so nothing is guessed: only the
    // income tax and social contribution percentages the owner enters from their own rules are used.
    line.fitWagesMinor = gross - line.healthMinor - line.retirementMinor;
    line.ssWagesMinor = ficaWages;
    line.ssMinor = Math.round(ficaWages * p.socialBps / 10000);
    line.stateMinor = Math.round(line.fitWagesMinor * p.stateBps / 10000);
    line.employerSsMinor = Math.round(ficaWages * s.employerSocialBps / 10000);
    const netAbroad = gross - line.healthMinor - line.retirementMinor - line.ssMinor - line.stateMinor;
    if (netAbroad < 0) return { ok: false, error: "negative", line };
    line.netMinor = netAbroad + line.reimburseMinor;
    return { ok: true, line };
  }
  line.ssWagesMinor = Math.min(ficaWages, Math.max(0, r.ssBaseMinor - y.ssWagesMinor));
  line.ssMinor = Math.round(line.ssWagesMinor * r.ssBps / 10000);
  line.medicareWagesMinor = ficaWages;
  const overBefore = Math.max(0, y.medicareWagesMinor - r.addlMedicareOverMinor);
  const overAfter = Math.max(0, y.medicareWagesMinor + ficaWages - r.addlMedicareOverMinor);
  line.medicareMinor = Math.round(ficaWages * r.medicareBps / 10000) + Math.round((overAfter - overBefore) * r.addlMedicareBps / 10000);
  line.fitWagesMinor = gross - line.healthMinor - line.retirementMinor;
  line.fitMinor = federalWithholding(p, line.fitWagesMinor, periods, year);
  line.stateMinor = Math.round(line.fitWagesMinor * p.stateBps / 10000);
  line.employerSsMinor = line.ssMinor;
  line.employerMedicareMinor = Math.round(ficaWages * r.medicareBps / 10000);
  line.futaWagesMinor = Math.min(ficaWages, Math.max(0, r.futaBaseMinor - y.futaWagesMinor));
  line.futaMinor = Math.round(line.futaWagesMinor * r.futaBps / 10000);
  line.sutaWagesMinor = Math.min(ficaWages, Math.max(0, s.sutaBaseMinor - y.sutaWagesMinor));
  line.sutaMinor = Math.round(line.sutaWagesMinor * s.sutaBps / 10000);
  const net = gross - line.healthMinor - line.retirementMinor - line.ssMinor - line.medicareMinor - line.fitMinor - line.stateMinor;
  if (net < 0) return { ok: false, error: "negative", line };
  line.netMinor = net + line.reimburseMinor;
  return { ok: true, line };
}

function payRunTotals(run) {
  const t = { grossMinor: 0, netMinor: 0, employeeTaxMinor: 0, employerTaxMinor: 0, benefitsMinor: 0, contractorMinor: 0, reimburseMinor: 0, costMinor: 0, people: 0 };
  ((run && run.lines) || []).forEach((l) => {
    t.people += 1;
    t.netMinor += l.netMinor || 0;
    t.reimburseMinor += l.reimburseMinor || 0;
    if (l.kind === "contractor") { t.contractorMinor += l.grossMinor || 0; return; }
    t.grossMinor += l.grossMinor || 0;
    t.employeeTaxMinor += (l.ssMinor || 0) + (l.medicareMinor || 0) + (l.fitMinor || 0) + (l.stateMinor || 0);
    t.employerTaxMinor += (l.employerSsMinor || 0) + (l.employerMedicareMinor || 0) + (l.futaMinor || 0) + (l.sutaMinor || 0);
    t.benefitsMinor += (l.retirementMinor || 0) + (l.healthMinor || 0);
  });
  t.costMinor = t.grossMinor + t.employerTaxMinor + t.contractorMinor + t.reimburseMinor;
  return t;
}

// Builds a pay run from what was entered for each person. Nobody is paid by this: it is the record.
function createPayRun(people, runs, input, currency, settings) {
  const i = input || {};
  if (!isIso(i.payDate)) return { ok: false, error: "date" };
  const year = i.payDate.slice(0, 4);
  const entries = i.entries && typeof i.entries === "object" ? i.entries : {};
  const lines = [];
  const problems = [];
  cleanPayPeople(people).filter((p) => p.active && entries[p.id]).forEach((p) => {
    // Every run already made this year counts toward the yearly limits (Social Security, unemployment),
    // whichever order they were entered in and even on the same day.
    const got = payLine(p, Object.assign({ overtimeBps: i.overtimeBps }, entries[p.id]), payYearToDate(runs, p.id, year), year, settings);
    if (!got.ok) { problems.push(p.name); return; }
    if (got.line.grossMinor > 0 || got.line.reimburseMinor > 0) lines.push(got.line);
  });
  if (problems.length) return { ok: false, error: "negative", names: problems };
  if (!lines.length) return { ok: false, error: "empty" };
  const run = cleanPayRun({ id: uniqueId("payrun"), payDate: i.payDate, periodStart: i.periodStart, periodEnd: i.periodEnd, currency: currency || "USD",
    country: cleanPaySettings(settings).country, sutaBps: cleanPaySettings(settings).sutaBps, created: Date.now(), lines });
  return { ok: true, run, runs: cleanPayRuns([run].concat(runs || [])) };
}

// The pay run as expenses in the books: wages, the employer's share of taxes, contractors, and reimbursements.
function payRunTransactions(run) {
  const r = cleanPayRun(run);
  if (!r) return [];
  const out = [];
  const add = (key, name, amountMinor, category) => {
    if (amountMinor > 0) out.push({ id: "pay-" + r.id + "-" + key, kind: "out", name, amountMinor, currency: r.currency, date: r.payDate, category, payrollRunId: r.id });
  };
  r.lines.forEach((l) => {
    if (l.kind === "contractor") add(l.personId, "Contractor: " + l.name, l.grossMinor, "Contractors");
    else add(l.personId, "Wages: " + l.name, l.grossMinor, "Payroll");
    add(l.personId + "-re", "Reimbursed: " + l.name, l.reimburseMinor, "Reimbursed expenses");
  });
  add("tax", "Payroll taxes (employer share)", payRunTotals(r).employerTaxMinor, "Payroll taxes");
  return out;
}

// ---- Time clock: clock in, lunch, clock out, timesheets, time off, and the employer's dashboard ----
// Employees do not sign in to Simple Accountz. They clock in on a device the employer sets up, with a PIN the
// employer gave them; every punch is a record in the employer's books. The employer decides, per person,
// which features that person can use.
const TIME_PERMS = ["clock", "lunch", "hours", "pay", "timeOff", "fixes"];
const TIME_PERM_DEFAULTS = { clock: true, lunch: true, hours: true, pay: false, timeOff: true, fixes: true };
const TIME_OFF_KINDS = ["pto", "sick", "unpaid"];
const TIME_PUNCH_MAX = 6000;
const TC_MIN = 60 * 1000;

function cleanTimePerms(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const out = {};
  TIME_PERMS.forEach((k) => { out[k] = typeof r[k] === "boolean" ? r[k] : TIME_PERM_DEFAULTS[k]; });
  return out;
}

function cleanPinHash(value) {
  return /^[0-9a-f]{64}$/.test(String(value || "")) ? String(value) : "";
}

function cleanTimeSettings(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const pick = (v, list, d) => (list.indexOf(Number(v)) !== -1 ? Number(v) : d);
  return {
    enabled: r.enabled !== false,
    // Weekly hours after which overtime starts; 0 turns overtime off.
    overtimeAfterMin: Math.min(Math.round(Number(r.overtimeAfterMin) || 0), 100 * 60) || (r.overtimeAfterMin === 0 ? 0 : 40 * 60),
    overtimeBps: Math.min(Math.max(Math.round(Number(r.overtimeBps)) || 15000, 10000), 30000),
    lunchPaid: r.lunchPaid === true,
    // Taken off shifts of six hours or more with no lunch punched.
    autoLunchMin: Math.min(Math.max(Math.round(Number(r.autoLunchMin)) || 0, 0), 120),
    roundMin: pick(r.roundMin, [0, 5, 10, 15], 0),
    maxShiftHours: Math.min(Math.max(Math.round(Number(r.maxShiftHours)) || 16, 4), 24),
    pinRequired: r.pinRequired !== false,
    // Employees' own devices check where they are against these sites: off, warn the employer, or require.
    geoMode: r.geoMode === "warn" || r.geoMode === "require" ? r.geoMode : "off",
    sites: cleanWorkSites(r.sites),
    updated: Number(r.updated) || 0
  };
}

function cleanWorkSites(list) {
  return (Array.isArray(list) ? list : []).slice(0, 20).map((s) => {
    const lat = Number(s && s.lat), lng = Number(s && s.lng);
    return { name: String((s && s.name) || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60), lat, lng, radiusM: Math.min(Math.max(Math.round(Number(s && s.radiusM)) || 100, 25), 5000) };
  }).filter((s) => s.name && Number.isFinite(s.lat) && Number.isFinite(s.lng) && Math.abs(s.lat) <= 90 && Math.abs(s.lng) <= 180);
}

function cleanTimePunch(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.personId !== "string") return null;
  const inAt = Math.round(Number(raw.inAt));
  if (!Number.isFinite(inAt) || inAt <= 0 || !isIso(raw.day)) return null;
  const outAt = Math.round(Number(raw.outAt));
  const out = Number.isFinite(outAt) && outAt >= inAt ? outAt : 0;
  const breaks = (Array.isArray(raw.breaks) ? raw.breaks : []).slice(0, 8).map((b) => {
    const s = Math.round(Number(b && b.s));
    const e = Math.round(Number(b && b.e));
    if (!Number.isFinite(s) || s < inAt) return null;
    return { s, e: Number.isFinite(e) && e >= s ? e : 0 };
  }).filter(Boolean);
  const geo = {};
  ["in", "out"].forEach((k) => {
    const g = raw.geo && raw.geo[k];
    if (g && typeof g === "object") geo[k] = { ok: g.ok !== false, site: String(g.site || "").slice(0, 60), distM: Math.min(Math.max(Math.round(Number(g.distM)) || 0, 0), 99999999), reason: String(g.reason || "").slice(0, 20) };
  });
  return {
    id: raw.id.slice(0, 60), personId: raw.personId.slice(0, 60), day: raw.day, inAt, outAt: out, breaks, geo,
    note: String(raw.note || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200),
    by: raw.by === "employer" ? "employer" : "employee",
    edited: raw.edited === true, auto: raw.auto === true, approved: raw.approved === true,
    // The employee's own word that a finished shift is right. Correcting it (noteTimePunch) clears this.
    confirmed: raw.confirmed === true,
    updated: Number(raw.updated) || 0
  };
}

function cleanTimePunches(list) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map(cleanTimePunch).filter((p) => p && !seen[p.id] && (seen[p.id] = true))
    .sort((a, b) => a.inAt - b.inAt).slice(-TIME_PUNCH_MAX);
}

function mergeTimePunches(mine, theirs) {
  const byId = {};
  cleanTimePunches(theirs).concat(cleanTimePunches(mine)).forEach((p) => { if (!byId[p.id] || p.updated >= byId[p.id].updated) byId[p.id] = p; });
  return cleanTimePunches(Object.keys(byId).map((id) => byId[id]));
}

function cleanTimeOffItem(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.personId !== "string") return null;
  if (!isIso(raw.start)) return null;
  const end = isIso(raw.end) && raw.end >= raw.start ? raw.end : raw.start;
  return {
    id: raw.id.slice(0, 60), personId: raw.personId.slice(0, 60), start: raw.start, end,
    kind: TIME_OFF_KINDS.indexOf(raw.kind) !== -1 ? raw.kind : "pto",
    hoursCenti: centsOf(raw.hoursCenti, 100000),
    note: String(raw.note || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200),
    status: raw.status === "approved" || raw.status === "declined" ? raw.status : "pending",
    updated: Number(raw.updated) || 0
  };
}

function cleanTimeOff(list) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map(cleanTimeOffItem).filter((p) => p && !seen[p.id] && (seen[p.id] = true))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)).slice(-1500);
}

function mergeTimeOff(mine, theirs) {
  const byId = {};
  cleanTimeOff(theirs).concat(cleanTimeOff(mine)).forEach((p) => { if (!byId[p.id] || p.updated >= byId[p.id].updated) byId[p.id] = p; });
  return cleanTimeOff(Object.keys(byId).map((id) => byId[id]));
}

// Day arithmetic on YYYY-MM-DD strings, safe across time zones and daylight saving.
function tcDayMs(day) { return Date.parse(day + "T00:00:00Z"); }
function tcAddDays(day, n) { return new Date(tcDayMs(day) + n * 86400000).toISOString().slice(0, 10); }
// Weeks run Monday to Sunday.
function tcWeekStart(day) { const dow = (new Date(tcDayMs(day)).getUTCDay() + 6) % 7; return tcAddDays(day, -dow); }
function tcWorkdays(start, end) {
  let n = 0;
  for (let d = start, i = 0; d <= end && i < 400; d = tcAddDays(d, 1), i++) { const w = new Date(tcDayMs(d)).getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return n;
}

function timeOpenPunch(punches, personId) {
  const mine = (Array.isArray(punches) ? punches : []).filter((p) => p.personId === personId && !p.outAt);
  return mine.length ? mine[mine.length - 1] : null;
}

// Minutes worked in one shift: lunch is taken off unless the employer pays for it.
function punchMinutes(punch, settings, now) {
  const s = cleanTimeSettings(settings);
  const end = punch.outAt || now || punch.inAt;
  let total = Math.max(0, (end - punch.inAt) / TC_MIN);
  let lunch = 0;
  punch.breaks.forEach((b) => { lunch += Math.max(0, ((b.e || end) - b.s) / TC_MIN); });
  if (!lunch && s.autoLunchMin && total >= 360) lunch = s.autoLunchMin;
  if (!s.lunchPaid) total = Math.max(0, total - lunch);
  total = Math.round(total);
  return s.roundMin ? Math.round(total / s.roundMin) * s.roundMin : total;
}

// What the person is doing now: "in", "lunch", or "out".
function timeStatus(punches, personId) {
  const open = timeOpenPunch(punches, personId);
  if (!open) return { state: "out", since: 0 };
  const lunch = open.breaks.length && !open.breaks[open.breaks.length - 1].e ? open.breaks[open.breaks.length - 1] : null;
  return lunch ? { state: "lunch", since: lunch.s, shiftSince: open.inAt } : { state: "in", since: open.inAt, shiftSince: open.inAt };
}

// The actions a person may take right now, with the employer's switches applied.
function timeActions(person, punches) {
  const p = cleanPayPerson(person);
  if (!p || !p.active || p.kind !== "employee") return [];
  const state = timeStatus(punches, p.id).state;
  const out = [];
  if (state === "out" && p.perms.clock) out.push("in");
  if (state === "in") { if (p.perms.lunch) out.push("lunchStart"); if (p.perms.clock) out.push("out"); }
  if (state === "lunch") { out.push("lunchEnd"); if (p.perms.clock) out.push("out"); }
  return out;
}

// Clock in, start or end lunch, or clock out. Returns the new list of punches or an error code.
function clockAction(punches, person, action, nowMs, day, settings) {
  const s = cleanTimeSettings(settings);
  const p = cleanPayPerson(person);
  const list = cleanTimePunches(punches);
  if (!p || p.kind !== "employee" || !p.active) return { ok: false, error: "not-employee" };
  if (!s.enabled) return { ok: false, error: "off" };
  if (!isIso(day) || !Number.isFinite(nowMs) || nowMs <= 0) return { ok: false, error: "time" };
  let closedStale = false;
  // A shift left open for too long was forgotten; close it at a normal day's length so it cannot grow without end.
  let open = timeOpenPunch(list, p.id);
  if (open && nowMs - open.inAt > s.maxShiftHours * 3600000) {
    const end = open.inAt + Math.min(8, s.maxShiftHours) * 3600000;
    const fixed = Object.assign({}, open, { outAt: end, auto: true, updated: nowMs, breaks: open.breaks.map((b) => (b.e ? b : { s: b.s, e: Math.min(Math.max(b.s, end), end) })) });
    list[list.indexOf(open)] = fixed;
    closedStale = true;
    open = null;
  }
  const state = open ? timeStatus([open], p.id).state : "out";
  const allowed = (open ? timeActions(p, list) : timeActions(p, list));
  if (action === "in") {
    if (!p.perms.clock) return { ok: false, error: "not-allowed" };
    if (state !== "out") return { ok: false, error: "already-in" };
    const punch = cleanTimePunch({ id: uniqueId("punch"), personId: p.id, day, inAt: nowMs, outAt: 0, breaks: [], by: "employee", updated: nowMs });
    return { ok: true, punches: cleanTimePunches(list.concat(punch)), punch, closedStale };
  }
  if (!open) return { ok: false, error: closedStale ? "was-stale" : "not-in", punches: closedStale ? cleanTimePunches(list) : undefined, closedStale };
  if (action === "lunchStart") {
    if (!p.perms.lunch) return { ok: false, error: "not-allowed" };
    if (state === "lunch") return { ok: false, error: "on-lunch" };
    const next = Object.assign({}, open, { breaks: open.breaks.concat({ s: nowMs, e: 0 }), updated: nowMs });
    list[list.indexOf(open)] = next;
    return { ok: true, punches: cleanTimePunches(list), punch: next };
  }
  if (action === "lunchEnd") {
    if (state !== "lunch") return { ok: false, error: "not-on-lunch" };
    const breaks = open.breaks.map((b, i) => (i === open.breaks.length - 1 ? { s: b.s, e: Math.max(nowMs, b.s) } : b));
    const next = Object.assign({}, open, { breaks, updated: nowMs });
    list[list.indexOf(open)] = next;
    return { ok: true, punches: cleanTimePunches(list), punch: next };
  }
  if (action === "out") {
    if (!p.perms.clock) return { ok: false, error: "not-allowed" };
    const end = Math.max(nowMs, open.inAt);
    const breaks = open.breaks.map((b) => (b.e ? b : { s: b.s, e: end }));
    const next = Object.assign({}, open, { outAt: end, breaks, updated: nowMs });
    list[list.indexOf(open)] = next;
    return { ok: true, punches: cleanTimePunches(list), punch: next };
  }
  void allowed;
  return { ok: false, error: "action" };
}

// The employer adds or corrects a shift. Times are in milliseconds; lunchMin is a number of minutes.
function employerPunch(punches, personId, fields, nowMs) {
  const f = fields || {};
  const list = cleanTimePunches(punches);
  const inAt = Math.round(Number(f.inAt));
  const outAt = Math.round(Number(f.outAt));
  if (!Number.isFinite(inAt) || !Number.isFinite(outAt) || outAt <= inAt || outAt - inAt > 24 * 3600000) return { ok: false, error: "times" };
  const lunch = Math.min(Math.max(Math.round(Number(f.lunchMin)) || 0, 0), 240);
  const breaks = lunch ? [{ s: inAt + Math.floor((outAt - inAt) / 2) - lunch * TC_MIN / 2, e: inAt + Math.floor((outAt - inAt) / 2) + lunch * TC_MIN / 2 }].filter((b) => b.s >= inAt && b.e <= outAt) : [];
  const base = f.id ? list.find((p) => p.id === f.id) : null;
  const next = cleanTimePunch(Object.assign({}, base || {}, {
    id: base ? base.id : uniqueId("punch"), personId: base ? base.personId : personId, day: isIso(f.day) ? f.day : (base ? base.day : ""),
    inAt, outAt, breaks, note: f.note !== undefined ? f.note : (base ? base.note : ""), by: "employer", edited: !!base, approved: false, confirmed: false, auto: false, updated: nowMs
  }));
  if (!next) return { ok: false, error: "times" };
  return { ok: true, punches: cleanTimePunches(list.filter((p) => p.id !== next.id).concat(next)), punch: next };
}

function approveTimesheet(punches, personId, start, end, nowMs) {
  return cleanTimePunches(punches).map((p) => (p.personId === personId && p.day >= start && p.day <= end && p.outAt && !p.approved
    ? Object.assign({}, p, { approved: true, updated: nowMs }) : p));
}

// One person's hours between two days: by day, with the overtime the weekly threshold makes.
function timesheet(punches, personId, start, end, settings, now) {
  const s = cleanTimeSettings(settings);
  const mine = cleanTimePunches(punches).filter((p) => p.personId === personId && p.day >= start && p.day <= end);
  const days = {};
  const weeks = {};
  let total = 0;
  mine.forEach((p) => {
    const m = punchMinutes(p, s, now);
    (days[p.day] = days[p.day] || { day: p.day, minutes: 0, punches: [] });
    days[p.day].minutes += m;
    days[p.day].punches.push(p);
    const w = tcWeekStart(p.day);
    weeks[w] = (weeks[w] || 0) + m;
    total += m;
  });
  let overtime = 0;
  if (s.overtimeAfterMin) Object.keys(weeks).forEach((w) => { overtime += Math.max(0, weeks[w] - s.overtimeAfterMin); });
  return {
    days: Object.keys(days).sort().map((d) => days[d]), totalMin: total, overtimeMin: overtime, regularMin: total - overtime,
    unapproved: mine.filter((p) => p.outAt && !p.approved).length, open: mine.some((p) => !p.outAt)
  };
}

const tcCenti = (min) => Math.round(min * 100 / 60);

// Hours for a pay run, in hundredths: regular, overtime, and the paid time off the employer approved.
function hoursForPayRun(punches, timeOff, person, start, end, settings, now) {
  const p = cleanPayPerson(person);
  if (!p || p.kind !== "employee") return { hoursCenti: 0, overtimeCenti: 0, ptoCenti: 0, unapproved: 0 };
  const sheet = timesheet(punches, p.id, start, end, settings, now);
  let pto = 0;
  cleanTimeOff(timeOff).filter((t) => t.personId === p.id && t.status === "approved" && t.kind === "pto" && t.end >= start && t.start <= end).forEach((t) => {
    const a = t.start < start ? start : t.start;
    const b = t.end > end ? end : t.end;
    const wanted = t.hoursCenti && a === t.start && b === t.end ? t.hoursCenti : tcWorkdays(a, b) * 800;
    pto += wanted;
  });
  return { hoursCenti: tcCenti(sheet.regularMin), overtimeCenti: tcCenti(sheet.overtimeMin), ptoCenti: pto, unapproved: sheet.unapproved };
}

// A person asks for time off, if the employer let them.
function requestTimeOff(list, person, fields, nowMs) {
  const p = cleanPayPerson(person);
  if (!p || p.kind !== "employee" || !p.active) return { ok: false, error: "not-employee" };
  if (!p.perms.timeOff) return { ok: false, error: "not-allowed" };
  const f = fields || {};
  if (!isIso(f.start)) return { ok: false, error: "dates" };
  const item = cleanTimeOffItem({ id: uniqueId("off"), personId: p.id, start: f.start, end: f.end, kind: f.kind, hoursCenti: f.hoursCenti, note: f.note, status: "pending", updated: nowMs });
  if (!item || (isIso(f.end) && f.end < f.start)) return { ok: false, error: "dates" };
  return { ok: true, timeOff: cleanTimeOff(cleanTimeOff(list).concat(item)), item };
}

function decideTimeOff(list, id, status, nowMs) {
  if (status !== "approved" && status !== "declined" && status !== "pending") return cleanTimeOff(list);
  return cleanTimeOff(list).map((t) => (t.id === id ? Object.assign({}, t, { status, updated: nowMs }) : t));
}

// What one employee may see on the time clock. Anything the employer switched off is left out.
// A person adds a note to one of their own shifts (a forgotten punch, say) for the employer to see, if allowed.
function noteTimePunch(punches, person, punchId, text, nowMs) {
  const p = cleanPayPerson(person);
  const list = cleanTimePunches(punches);
  const hit = p && list.find((x) => x.id === punchId && x.personId === p.id);
  if (!p || !hit) return { ok: false, error: "not-found" };
  if (!p.perms.fixes) return { ok: false, error: "not-allowed" };
  const next = cleanTimePunch(Object.assign({}, hit, { note: text, approved: false, confirmed: false, updated: nowMs }));
  return { ok: true, punches: cleanTimePunches(list.map((x) => (x.id === punchId ? next : x))) };
}

// The employee says a finished shift of their own is right (ok: true), or flags it for a correction
// (ok: false, with perms.fixes), which asks the employer to look again.
function confirmShift(punches, person, punchId, ok, text, nowMs) {
  const p = cleanPayPerson(person);
  const list = cleanTimePunches(punches);
  const hit = p && list.find((x) => x.id === punchId && x.personId === p.id);
  if (!p || !hit) return { ok: false, error: "not-found" };
  if (!hit.outAt) return { ok: false, error: "open" };
  if (ok === false) return noteTimePunch(punches, person, punchId, text || hit.note, nowMs);
  const next = cleanTimePunch(Object.assign({}, hit, { confirmed: true, updated: nowMs }));
  return { ok: true, punches: cleanTimePunches(list.map((x) => (x.id === punchId ? next : x))) };
}

// A person's own finished shifts from sinceDay on that they have not yet confirmed, oldest first.
// Older shifts (including every shift from before confirming existed) are never asked about.
function unconfirmedShifts(punches, personId, sinceDay) {
  const from = isIso(sinceDay) ? sinceDay : "";
  return cleanTimePunches(punches).filter((p) => p.personId === personId && p.outAt && !p.confirmed && p.day >= from).slice(-60);
}

function employeeTimeView(person, punches, timeOff, settings, now, today, runs) {
  const p = cleanPayPerson(person);
  if (!p) return null;
  const status = timeStatus(punches, p.id);
  const week = tcWeekStart(today);
  const view = { id: p.id, name: p.name, state: status.state, since: status.since, shiftSince: status.shiftSince || 0, actions: timeActions(p, punches), perms: p.perms };
  if (p.perms.hours) {
    const t = timesheet(punches, p.id, today, today, settings, now);
    const w = timesheet(punches, p.id, week, tcAddDays(week, 6), settings, now);
    view.todayMin = t.totalMin;
    view.weekMin = w.totalMin;
    view.weekOvertimeMin = w.overtimeMin;
    view.recent = cleanTimePunches(punches).filter((x) => x.personId === p.id && x.outAt).slice(-6).reverse()
      .map((x) => ({ id: x.id, day: x.day, minutes: punchMinutes(x, settings, now), inAt: x.inAt, outAt: x.outAt, note: x.note, approved: x.approved, confirmed: x.confirmed }));
    view.unconfirmed = unconfirmedShifts(punches, p.id, tcAddDays(today, -13)).map((x) => ({ id: x.id, day: x.day, minutes: punchMinutes(x, settings, now), inAt: x.inAt, outAt: x.outAt }));
  }
  if (p.perms.pay) {
    const mine = cleanPayRuns(runs).filter((r) => r.lines.some((l) => l.personId === p.id)).sort((a, b) => (a.payDate < b.payDate ? 1 : -1));
    const line = mine.length ? mine[0].lines.find((l) => l.personId === p.id) : null;
    view.pay = { rateMinor: p.rateMinor, payType: p.payType, lastDate: mine.length ? mine[0].payDate : "", lastNetMinor: line ? line.netMinor : 0, lastGrossMinor: line ? line.grossMinor : 0,
      ytdGrossMinor: mine.filter((r) => r.payDate.slice(0, 4) === String(today).slice(0, 4)).reduce((sum, r) => sum + r.lines.filter((l) => l.personId === p.id).reduce((a, l) => a + l.grossMinor, 0), 0) };
  }
  if (p.perms.timeOff) view.timeOff = cleanTimeOff(timeOff).filter((t) => t.personId === p.id && t.end >= tcAddDays(today, -30)).slice(-8);
  return view;
}

// The employer's dashboard: everyone, right now and over time.
function timeDashboard(people, punches, timeOff, settings, now, today) {
  const s = cleanTimeSettings(settings);
  const staff = cleanPayPeople(people).filter((p) => p.active && !p.removed && p.kind === "employee");
  const list = cleanTimePunches(punches);
  const offs = cleanTimeOff(timeOff);
  const week = tcWeekStart(today);
  const weekEnd = tcAddDays(week, 6);
  const since14 = tcAddDays(today, -13);
  const flags = [];
  const rows = staff.map((p) => {
    const status = timeStatus(list, p.id);
    const t = timesheet(list, p.id, today, today, s, now);
    const w = timesheet(list, p.id, week, weekEnd, s, now);
    const f = timesheet(list, p.id, since14, today, s, now);
    const leave = offs.find((o) => o.personId === p.id && o.status === "approved" && o.start <= today && o.end >= today);
    const hourly = p.payType === "hourly";
    const rate = p.rateMinor;
    const labor = hourly
      ? Math.round(w.regularMin * rate / 60 + w.overtimeMin * rate * s.overtimeBps / 10000 / 60)
      : Math.round(rate / 52);
    const open = timeOpenPunch(list, p.id);
    if (open && now - open.inAt > s.maxShiftHours * 3600000) flags.push({ personId: p.id, name: p.name, kind: "open-long" });
    if (s.overtimeAfterMin && w.totalMin >= s.overtimeAfterMin - 300 && w.overtimeMin === 0) flags.push({ personId: p.id, name: p.name, kind: "near-overtime" });
    if (w.overtimeMin > 0) flags.push({ personId: p.id, name: p.name, kind: "overtime" });
    if (list.some((x) => x.personId === p.id && x.auto && x.day >= since14)) flags.push({ personId: p.id, name: p.name, kind: "auto-closed" });
    const unconfirmed = unconfirmedShifts(list, p.id, since14).filter((x) => !x.approved);
    if (unconfirmed.some((x) => x.day < tcAddDays(today, -1))) flags.push({ personId: p.id, name: p.name, kind: "unconfirmed" });
    return {
      personId: p.id, name: p.name, title: p.title, state: leave && status.state === "out" ? "leave" : status.state, since: status.since,
      todayMin: t.totalMin, weekMin: w.totalMin, overtimeMin: w.overtimeMin, daysWorked14: f.days.length, minutes14: f.totalMin,
      laborMinor: labor, unapproved: w.unapproved, unconfirmed: unconfirmed.length, pendingOff: offs.filter((o) => o.personId === p.id && o.status === "pending").length,
      hasPin: !!p.pin, perms: p.perms, off: Object.keys(p.perms).filter((k) => !p.perms[k])
    };
  });
  const chart = [];
  for (let i = 13; i >= 0; i--) {
    const d = tcAddDays(today, -i);
    chart.push({ day: d, minutes: rows.reduce((sum, r) => sum + timesheet(list, r.personId, d, d, s, now).totalMin, 0) });
  }
  const sum = (key) => rows.reduce((a, r) => a + r[key], 0);
  const shifts14 = list.filter((x) => x.day >= since14 && x.outAt && rows.some((r) => r.personId === x.personId));
  return {
    rows, flags, chart,
    totals: {
      people: rows.length,
      in: rows.filter((r) => r.state === "in").length,
      lunch: rows.filter((r) => r.state === "lunch").length,
      out: rows.filter((r) => r.state === "out").length,
      leave: rows.filter((r) => r.state === "leave").length,
      todayMin: sum("todayMin"), weekMin: sum("weekMin"), overtimeMin: sum("overtimeMin"), laborMinor: sum("laborMinor"),
      unapproved: sum("unapproved"), unconfirmed: sum("unconfirmed"),
      avgShiftMin: shifts14.length ? Math.round(shifts14.reduce((a, x) => a + punchMinutes(x, s, now), 0) / shifts14.length) : 0,
      noPin: rows.filter((r) => !r.hasPin).length
    },
    pendingOff: offs.filter((o) => o.status === "pending" && rows.some((r) => r.personId === o.personId)),
    upcomingOff: offs.filter((o) => o.status === "approved" && o.end >= today && o.start <= tcAddDays(today, 14) && rows.some((r) => r.personId === o.personId))
  };
}

// A spreadsheet of one pay period's hours, one line per person per day.
function timesheetCsv(people, punches, start, end, settings, now) {
  const s = cleanTimeSettings(settings);
  const lines = [["Name", "Date", "Clock in", "Clock out", "Lunch (min)", "Hours", "Approved"].map(csvCell).join(",")];
  cleanPayPeople(people).filter((p) => p.kind === "employee" && !p.removed).forEach((p) => {
    timesheet(punches, p.id, start, end, s, now).days.forEach((d) => d.punches.forEach((x) => {
      let lunch = 0;
      x.breaks.forEach((b) => { lunch += Math.max(0, ((b.e || x.outAt || now) - b.s) / TC_MIN); });
      lines.push([p.name, x.day, new Date(x.inAt).toISOString(), x.outAt ? new Date(x.outAt).toISOString() : "", Math.round(lunch),
        (punchMinutes(x, s, now) / 60).toFixed(2), x.approved ? "yes" : "no"].map(csvCell).join(","));
    }));
  });
  return lines.join("\r\n") + "\r\n";
}

// Paid-time-off hours left for a person.
function ptoBalanceCenti(person, runs) {
  const p = cleanPayPerson(person);
  if (!p) return 0;
  let balance = p.ptoStartCenti;
  cleanPayRuns(runs).forEach((run) => run.lines.forEach((l) => { if (l.personId === p.id) balance += (l.ptoAccruedCenti || 0) - (l.ptoCenti || 0); }));
  return balance;
}

// What the quarter's Form 941 would show, as an estimate.
function payrollQuarter(runs, year, quarter) {
  const months = [(quarter - 1) * 3 + 1, (quarter - 1) * 3 + 3];
  const out = { wagesMinor: 0, fitMinor: 0, ssMinor: 0, medicareMinor: 0, depositMinor: 0, futaMinor: 0, stateMinor: 0, sutaMinor: 0 };
  cleanPayRuns(runs).forEach((run) => {
    const m = Number(run.payDate.slice(5, 7));
    if (run.payDate.slice(0, 4) !== String(year) || m < months[0] || m > months[1]) return;
    run.lines.forEach((l) => {
      if (l.kind === "contractor") return;
      out.wagesMinor += l.grossMinor;
      out.fitMinor += l.fitMinor;
      out.ssMinor += l.ssMinor + l.employerSsMinor;
      out.medicareMinor += l.medicareMinor + l.employerMedicareMinor;
      out.futaMinor += l.futaMinor;
      out.stateMinor += l.stateMinor;
      out.sutaMinor += l.sutaMinor;
    });
  });
  out.depositMinor = out.fitMinor + out.ssMinor + out.medicareMinor;
  return out;
}

const payMonthShift = (iso, n) => {
  const [y, m] = iso.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

// The payroll tax dates coming up, with what is owed where the books know it.
function payrollDeadlines(runs, today) {
  const t = isIso(today) ? today : todayIso();
  const year = Number(t.slice(0, 4));
  const list = [];
  // The dates below are the IRS's: they apply only to pay runs made under United States rules.
  const runsNow = cleanPayRuns(runs).filter((run) => run.country === "US");
  if (!runsNow.length) return list;
  if (runsNow.length) {
    // Monthly depositors pay each month's withholding and FICA by the 15th of the next month.
    for (let back = 1; back >= 0; back--) {
      const month = payMonthShift(t, -back);
      let owed = 0;
      runsNow.forEach((run) => {
        if (run.payDate.slice(0, 7) !== month) return;
        run.lines.forEach((l) => { if (l.kind !== "contractor") owed += l.fitMinor + l.ssMinor + l.employerSsMinor + l.medicareMinor + l.employerMedicareMinor; });
      });
      const due = taxDueDay(payMonthShift(month + "-01", 1) + "-15");
      if (owed > 0 && due >= t) list.push({ date: due, title: "Federal tax deposit for " + month, detail: "Withheld income tax, Social Security, and Medicare (EFTPS)", amountMinor: owed });
    }
  }
  [[year, "01-31", "Form 941 for October to December, Form 940, W-2s, and 1099-NECs", year - 1, 4],
    [year, "04-30", "Form 941 for January to March", year, 1], [year, "07-31", "Form 941 for April to June", year, 2],
    [year, "10-31", "Form 941 for July to September", year, 3], [year + 1, "01-31", "Form 941 for October to December, Form 940, W-2s, and 1099-NECs", year, 4]]
    .forEach(([y, md, title, qy, q]) => {
      const date = taxDueDay(y + "-" + md);
      if (date < t) return;
      const qt = payrollQuarter(runsNow, qy, q);
      list.push({ date, title, detail: "Filing is done with the IRS, by you or your accountant", amountMinor: qt.depositMinor || 0 });
    });
  return list.sort((a, b) => (a.date < b.date ? -1 : 1)).slice(0, 5);
}

// Year-end figures for each W-2 and 1099-NEC. They are worksheets to fill the real forms from.
function payrollYearEnd(people, runs, year, country) {
  if (country && country !== "US") return [];
  const r = payrollRules(year);
  return cleanPayPeople(people).map((p) => {
    const y = payYearToDate(runs, p.id, year);
    if (!y.grossMinor && !y.reimburseMinor) return null;
    if (p.kind === "contractor") {
      return { personId: p.id, name: p.name, form: "1099-NEC", box1Minor: y.grossMinor, needed: y.grossMinor >= r.contractorFormMinor };
    }
    return { personId: p.id, name: p.name, form: "W-2", box1Minor: y.fitWagesMinor, box2Minor: y.fitMinor, box3Minor: y.ssWagesMinor, box4Minor: y.ssMinor,
      box5Minor: y.medicareWagesMinor, box6Minor: y.medicareMinor, box12dMinor: y.retirementMinor, box17Minor: y.stateMinor, needed: true };
  }).filter(Boolean);
}

// A one-page earnings statement as a PDF, laid out the way payroll statements usually are: who and
// when at the top; earnings with rate, hours, this period, and year to date; statutory and other
// deductions; net pay; a side panel for time off, employer cost, and notes; and a non-negotiable pay
// advice at the foot of the page.
// The written amount on the pay advice, the way a sample stub writes the dollars.
function stubAmountWords(minor) {
  const small = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
  const chunk = (n) => n < 20 ? small[n] : n < 100 ? tens[Math.floor(n / 10)] + (n % 10 ? "-" + small[n % 10] : "") : small[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + chunk(n % 100) : "");
  const dollars = Math.max(0, Math.floor(Math.abs(Number(minor) || 0) / 100));
  const cents = String(Math.abs(Number(minor) || 0) % 100).padStart(2, "0");
  const millions = Math.floor(dollars / 1000000);
  const thousands = Math.floor((dollars % 1000000) / 1000);
  const rest = dollars % 1000;
  let said = "";
  if (millions) said += chunk(millions) + " million ";
  if (thousands) said += chunk(thousands) + " thousand ";
  said += (rest || !said) ? chunk(rest) : "";
  said = said.trim();
  return said.charAt(0).toUpperCase() + said.slice(1) + " and " + cents + "/100";
}

function payStubPdf(view, givenPen) {
  const v = view || {};
  const W = 612, H = 792, M = 32;
  const pen = givenPen || pdfTextPen(W, H);
  const w = Object.assign({}, DOC_WORDS.en, v.words || {});
  const cur = CURRENCIES[v.currency] ? v.currency : "USD";
  const exp = CURRENCIES[cur].exponent;
  const date = (iso) => docDate(iso, v.locale) || "";
  const money = (minor) => formatMoney(minor || 0, cur);
  const minus = (minor) => (minor ? "-" + money(minor) : money(0));
  const rateText = (tenths) => {
    if (!tenths) return "";
    if (tenths % 10 === 0) return money(tenths / 10);
    return new Intl.NumberFormat("en", { style: "currency", currency: cur, currencyDisplay: "narrowSymbol", minimumFractionDigits: exp + 1, maximumFractionDigits: exp + 1 }).format(tenths / 10 / 10 ** exp);
  };
  const forest = [22, 51, 0];
  const lime = [196, 232, 154];
  const ink = [20, 24, 18];
  const slate = [90, 98, 92];
  const band = [236, 238, 232];
  const white = [255, 255, 255];
  const text = (x, y, value, size, bold, c, align) => pen.text(x, y, value, size, bold, c || ink, align);
  const clip = (t, size, bold, width) => penClip(pen, t, size, bold, width);
  const wrap = (t, size, width) => {
    const out = [];
    let row = "";
    String(t || "").split(/\s+/).filter(Boolean).forEach((word) => {
      const next = row ? row + " " + word : word;
      if (row && pen.measure(next, size, false) > width) { out.push(row); row = word; } else row = next;
    });
    if (row) out.push(row);
    return out;
  };
  const contractor = v.kind === "contractor";
  const hoursText = (n) => n ? Number(n).toFixed(2) : "";

  // A dark band, company on the left, the statement name on the right.
  pen.rect(0, H - 52, W, 52, forest);
  text(M, H - 32, clip(v.business || w.stub, 15, true, 340), 15, true, white);
  text(W - M, H - 32, contractor ? w.paymentStatement : w.earningsStatement, 12, true, white, "right");

  // Employee on the left. Period, pay date, and filing status on the right.
  text(M, H - 74, clip(v.name || "", 13, true, 300), 13, true);
  if (v.title) text(M, H - 88, clip(v.title, 9, false, 300), 9, false, slate);
  wrap(v.address, 8.5, 300).slice(0, 2).forEach((row, i) => text(M, H - 102 - i * 11, row, 8.5, false, slate));
  const facts = [[w.periodBegin, date(v.periodStart)], [w.periodEnd, date(v.periodEnd)], [w.payDate, date(v.payDate)]];
  if (v.adviceNo) facts.push([w.adviceNo, v.adviceNo]);
  facts.forEach((pair, i) => {
    text(372, H - 74 - i * 13, pair[0] + ":", 8, false, slate);
    text(W - M, H - 74 - i * 13, String(pair[1] || ""), 8, true, null, "right");
  });
  if (v.filing && w["filing" + v.filing]) text(372, H - 74 - facts.length * 13, w.filingStatus + ": " + w["filing" + v.filing], 8, false, slate);

  // One table: earnings with rate and hours, then deductions, each with this period and the year.
  const C = { rate: 292, hours: 352, now: 468, ytd: W - M };
  let y = H - 156;
  pen.rect(M, y - 4, W - M * 2, 16, band);
  text(M + 6, y, w.earnings, 8, true);
  if (!contractor) { text(C.rate, y, w.stubRate, 8, true, slate, "right"); text(C.hours, y, w.stubHours, 8, true, slate, "right"); }
  text(C.now, y, w.thisPeriod, 8, true, slate, "right");
  text(C.ytd, y, w.ytd, 8, true, slate, "right");
  y -= 18;
  const row = (label, cells, bold, fill) => {
    if (fill) pen.rect(M, y - 3, W - M * 2, 14, fill);
    text(M + 6, y, clip(label, 9, !!bold, 210), 9, !!bold);
    if (cells.rate) text(C.rate, y, cells.rate, 8.5, false, null, "right");
    if (cells.hours) text(C.hours, y, cells.hours, 8.5, false, null, "right");
    text(C.now, y, cells.now, 9, !!bold, null, "right");
    text(C.ytd, y, cells.ytd == null ? "" : cells.ytd, 9, false, slate, "right");
    y -= 15;
  };
  (v.earnings || []).forEach((e) => row(e.label, { rate: rateText(e.rateTenths), hours: hoursText(e.hours), now: money(e.minor), ytd: e.ytdMinor == null ? null : money(e.ytdMinor) }));
  row(w.gross, { now: money(v.grossMinor), ytd: v.ytd ? money(v.ytd.grossMinor) : null }, true, band);
  y -= 8;
  pen.rect(M, y - 4, W - M * 2, 16, band);
  text(M + 6, y, w.statutory, 8, true);
  text(C.now, y, w.thisPeriod, 8, true, slate, "right");
  text(C.ytd, y, w.ytd, 8, true, slate, "right");
  y -= 18;
  (v.statutory || []).forEach((d) => row(d.label, { now: minus(d.minor), ytd: minus(d.ytdMinor) }));
  const other = (v.other || []).map((d) => ({ label: d.label, now: minus(d.minor), ytd: minus(d.ytdMinor) }));
  if (v.reimburseMinor) other.push({ label: w.reimb, now: money(v.reimburseMinor), ytd: v.ytd ? money(v.ytd.reimburseMinor) : null });
  if (other.length) {
    y -= 2;
    text(M + 6, y, w.otherDed, 8, true, slate);
    y -= 14;
    other.forEach((d) => row(d.label, { now: d.now, ytd: d.ytd }));
  }
  row(w.net, { now: money(v.netMinor), ytd: v.ytd ? money(v.ytd.netMinor) : null }, true, lime);

  // The four totals a sample stub prints under the table. Net pay is the dark one.
  y -= 10;
  const taxNow = (v.statutory || []).reduce((sum, d) => sum + (Number(d.minor) || 0), 0);
  const boxes = [[w.gross, money(v.grossMinor)], [w.statutory, minus(taxNow)], [w.net, money(v.netMinor)], [w.ytd, v.ytd ? money(v.ytd.netMinor) : ""]];
  const gap = 6;
  const bw = (W - M * 2 - gap * 3) / 4;
  boxes.forEach((box, i) => {
    const x = M + i * (bw + gap);
    const dark = i === 2;
    pen.rect(x, y - 30, bw, 38, dark ? forest : band);
    text(x + 8, y + 1, box[0], 7, false, dark ? lime : slate);
    text(x + 8, y - 16, box[1], 11, true, dark ? white : ink);
  });

  // Benefits stay on the statement. The employer cost is named so it is not mistaken for a deduction.
  y -= 48;
  text(M, y, w.benefitsInfo, 8, true);
  y -= 12;
  if (v.ptoBalance != null) { text(M, y, clip(fill(w.ptoLeft, v.ptoBalance), 8, false, W - M * 2), 8, false, slate); y -= 11; }
  if ((v.employer || []).length) {
    text(M, y, w.employerCost, 8, true);
    y -= 12;
    (v.employer || []).slice(0, 4).forEach((item) => {
      text(M + 8, y, clip(item.label, 8, false, 360), 8, false, slate);
      text(W - M, y, money(item.minor), 8, false, null, "right");
      y -= 11;
    });
  }
  if (y > 268) {
    text(M, y, w.notes, 8, true);
    y -= 11;
    wrap(contractor ? w.contractorNote : w.estimateNote, 8, W - M * 2).slice(0, 2).forEach((row) => { text(M, y, row, 8, false, slate); y -= 10; });
  }

  // The pay advice under a perforated line. It records the amount. It is not a check.
  const top = 236;
  for (let x = M; x < W - M; x += 8) pen.rect(x, top + 10, 4, 0.7, slate);
  pen.rect(M, top, W - M * 2, 1.4, forest);
  pen.rect(M, 44, W - M * 2, 1.2, forest);
  pen.rect(M, 44, 1.2, top - 44, forest);
  pen.rect(W - M - 1.2, 44, 1.2, top - 44, forest);
  text(M + 12, top - 20, clip(v.business || "", 11, true, 280), 11, true);
  text(W - M - 12, top - 20, w.advice, 11, true, null, "right");
  if (v.adviceNo) text(W - M - 12, top - 34, w.adviceNo + ": " + v.adviceNo, 8, false, slate, "right");
  text(W - M - 12, top - 46, w.payDate + ": " + date(v.payDate), 8, false, slate, "right");
  text(M + 12, top - 62, w.payTo, 8, false, slate);
  text(M + 12, top - 78, clip(v.name || "", 12, true, 300), 12, true);
  pen.rect(W - M - 156, top - 92, 144, 30, band);
  text(W - M - 148, top - 72, w.net, 7, false, slate);
  text(W - M - 20, top - 86, money(v.netMinor), 13, true, null, "right");
  const written = cur === "USD" && w.earningsStatement === DOC_WORDS.en.earningsStatement ? stubAmountWords(v.netMinor || 0) : money(v.netMinor);
  text(M + 12, top - 108, clip(written, 9, true, W - M * 2 - 28), 9, true);
  text(M + 12, top - 132, w.nonNegotiable, 12, true, forest);
  text(M + 12, 58, clip(w.confidential, 8, false, 380), 8, false, slate);
  text(W - M - 12, 58, w.made, 8, false, slate, "right");
  return pen.finish();
}


// What a pay stub shows for one person in one run, with year-to-date figures through that run.
function payStubView(run, personId, people, runs, business, lang, locale) {
  const w = docWords(lang);
  const r = cleanPayRun(run);
  if (!r) return null;
  const l = r.lines.find((x) => x.personId === personId);
  if (!l) return null;
  const person = cleanPayPeople(people).find((p) => p.id === personId) || null;
  const before = payYearToDate(runs, personId, r.payDate.slice(0, 4), r.payDate, r.created);
  const ytd = {};
  Object.keys(before).forEach((k) => { ytd[k] = before[k] + (l[k] || 0); });
  // Year to date for each kind of earning, through this run (earlier runs this year, then this one).
  const kinds = { regularMinor: 0, overtimeMinor: 0, ptoMinor: 0, bonusMinor: 0 };
  cleanPayRuns(runs).forEach((run) => {
    if (run.payDate.slice(0, 4) !== r.payDate.slice(0, 4) || !payRunBefore(run, r.payDate, r.created)) return;
    run.lines.forEach((x) => { if (x.personId === personId) Object.keys(kinds).forEach((k) => { kinds[k] += x[k] || 0; }); });
  });
  Object.keys(kinds).forEach((k) => { kinds[k] += l[k] || 0; });
  // The hourly rate paid: kept on the line since this version; for older lines, worked out only when exact.
  const hourly = l.rateMinor || (l.hoursCenti && (l.regularMinor * 100) % l.hoursCenti === 0 ? (l.regularMinor * 100) / l.hoursCenti : 0);
  const earnings = [];
  if (l.kind === "contractor") earnings.push({ label: w.payment, minor: l.grossMinor - l.bonusMinor, ytdMinor: null });
  else {
    const salaried = person && person.payType === "salary" && !l.rateMinor;
    if (l.regularMinor) earnings.push({ label: salaried ? w.salary : w.regularPlain, rateTenths: salaried ? 0 : hourly * 10, hours: salaried ? 0 : l.hoursCenti / 100, minor: l.regularMinor, ytdMinor: kinds.regularMinor });
    if (l.overtimeMinor) earnings.push({ label: w.overtimePlain, rateTenths: Math.round(hourly * (l.overtimeBps || 15000) / 1000), hours: l.overtimeCenti / 100, minor: l.overtimeMinor, ytdMinor: kinds.overtimeMinor });
    if (l.ptoMinor) earnings.push({ label: w.ptoPlain, rateTenths: hourly * 10, hours: l.ptoCenti / 100, minor: l.ptoMinor, ytdMinor: kinds.ptoMinor });
  }
  if (l.bonusMinor) earnings.push({ label: w.bonus, minor: l.bonusMinor, ytdMinor: kinds.bonusMinor });
  const us = r.country === "US";
  const pick = (pairs) => pairs.filter(([, key]) => l[key]).map(([label, key]) => ({ label, minor: l[key], ytdMinor: ytd[key] }));
  const statutory = pick([[w.fit, "fitMinor"], [us ? w.ss : w.social, "ssMinor"], [w.medicare, "medicareMinor"], [us ? w.stateTax : w.incomeTax, "stateMinor"]]);
  const other = pick([[w.retirement, "retirementMinor"], [w.health, "healthMinor"]]);
  const deductions = statutory.concat(other);
  const employer = [];
  [[us ? w.ss : w.social, "employerSsMinor"], [w.medicare, "employerMedicareMinor"], ["FUTA", "futaMinor"], ["SUTA", "sutaMinor"]].forEach(([label, key]) => {
    if (l[key]) employer.push({ label: label + " \u00b7 " + w.employerShare, minor: l[key] });
  });
  return {
    business: business || "", name: l.name, title: person ? person.title : "", kind: l.kind, currency: r.currency, words: w, locale: locale || "",
    address: person ? person.address : "", filing: us && l.kind !== "contractor" && person ? person.w4.filing : "",
    adviceNo: String(r.id).replace(/[^A-Za-z0-9]/g, "").slice(-8).toUpperCase(),
    payDate: r.payDate, periodStart: r.periodStart, periodEnd: r.periodEnd, earnings, deductions, statutory, other,
    grossMinor: l.grossMinor, netMinor: l.netMinor, reimburseMinor: l.reimburseMinor, ytd, employer,
    ptoBalance: person && l.kind !== "contractor" && (person.ptoPer40Centi || person.ptoStartCenti) ? ptoBalanceCenti(person, runs) / 100 : null
  };
}

function payStubName(view) {
  const who = String((view && view.name) || "person").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "person";
  return "Pay-stub-" + who + "-" + ((view && view.payDate) || "") + ".pdf";
}


// ---- Security: watching for unusual activity, a checkup, and a scam check ----
// Everything here reads the books on the device. Nothing is sent anywhere, and nothing is changed:
// each finding says what was seen and what to do, and the person decides.

function merchantKey(name) {
  return String(name || "").toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .replace(/\b(pos|debit|purchase|card|ach|online|payment|pmt|inc|llc|ltd|co|the)\b/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 24);
}

function medianMinor(list) {
  if (!list.length) return 0;
  const sorted = list.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function unitMinor(currency) {
  const exponent = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  return Math.pow(10, exponent);
}

// Charges and invoices that deserve a second look: far bigger than usual at the same place, a large
// first payment to somewhere new, a burst of tiny "test" charges (how stolen cards are often tried
// out), and the same invoice made twice. Plain double expenses are already in auditBooks.
function securityWatch(state) {
  const s = state || {};
  const txs = Array.isArray(s.transactions) ? s.transactions : [];
  const docs = Array.isArray(s.docs) ? s.docs : [];
  const today = s.today || LEDGER_TODAY;
  const now = Date.parse(today);
  const DAY = 86400000;
  const out = [];
  if (!Number.isFinite(now)) return out;
  const when = (tx) => Date.parse(tx.date);
  const recent = (tx, days) => now - when(tx) <= days * DAY && when(tx) <= now + DAY;
  const outs = txs.filter((tx) => tx && tx.kind === "out" && !tx.mileage && Number(tx.amountMinor) > 0 && Number.isFinite(when(tx)))
    .slice().sort((a, b) => when(a) - when(b));
  const flagged = {};
  // 1. Far bigger than usual at the same merchant (three or more earlier charges to compare with).
  const history = {};
  outs.forEach((tx) => {
    const key = merchantKey(tx.name) + "|" + tx.currency;
    const prior = history[key] || (history[key] = []);
    if (merchantKey(tx.name) && recent(tx, 30) && prior.length >= 3) {
      const usual = medianMinor(prior);
      if (usual > 0 && tx.amountMinor >= usual * 3 && tx.amountMinor - usual >= 50 * unitMinor(tx.currency)) {
        flagged[tx.id] = true;
        out.push({ id: "sec-big-" + tx.id, level: "warn", kind: "unusual", txId: tx.id,
          title: "Unusually large charge at " + tx.name,
          detail: formatMoney(tx.amountMinor, tx.currency) + " on " + tx.date + ", about " + Math.round(tx.amountMinor / usual) + " times your usual " + formatMoney(usual, tx.currency) + " there. If it is not yours, call your bank or card company." });
      }
    }
    prior.push(tx.amountMinor);
  });
  // 2. A large first payment to a merchant never paid before.
  const typical = {};
  outs.filter((tx) => recent(tx, 120)).forEach((tx) => { (typical[tx.currency] = typical[tx.currency] || []).push(tx.amountMinor); });
  const seen = {};
  outs.forEach((tx) => {
    const key = merchantKey(tx.name);
    if (!key) return;
    const first = !seen[key];
    seen[key] = true;
    const list = typical[tx.currency] || [];
    const usual = medianMinor(list);
    if (first && !flagged[tx.id] && recent(tx, 14) && list.length >= 5 && usual > 0
      && tx.amountMinor >= Math.max(usual * 5, 250 * unitMinor(tx.currency))) {
      flagged[tx.id] = true;
      out.push({ id: "sec-new-" + tx.id, level: "warn", kind: "new", txId: tx.id,
        title: "Large first payment to " + tx.name,
        detail: formatMoney(tx.amountMinor, tx.currency) + " on " + tx.date + " is the first charge from them, and much bigger than your usual spending. If you do not recognize it, call your bank or card company." });
    }
  });
  // 3. Several tiny charges in a week.
  const tiny = outs.filter((tx) => recent(tx, 7) && tx.amountMinor < 2 * unitMinor(tx.currency));
  if (tiny.length >= 3) {
    out.push({ id: "sec-tiny", level: "warn", kind: "tiny",
      title: tiny.length + " tiny charges this week",
      detail: "Charges under " + formatMoney(2 * unitMinor(tiny[0].currency), tiny[0].currency) + " (" + tiny.slice(0, 3).map((tx) => tx.name).join(", ") + (tiny.length > 3 ? ", and more" : "") + ") are sometimes how a stolen card is tested. If they are not yours, call your card company." });
  }
  // 4. The same invoice made twice: same client and total within a week, both still open.
  const invoices = docs.filter((doc) => doc && doc.type === "invoice" && !doc.closed && Number(doc.totalMinor) > 0 && doc.created)
    .slice().sort((a, b) => (a.created < b.created ? -1 : 1));
  const byKey = {};
  invoices.forEach((doc) => {
    const key = String(doc.name || "").trim().toLowerCase() + "|" + doc.totalMinor + "|" + doc.currency;
    const before = byKey[key];
    if (before && Math.abs(Date.parse(doc.created) - Date.parse(before.created)) <= 7 * DAY) {
      out.push({ id: "sec-dupinv-" + doc.id, level: "check", kind: "dupinvoice", docId: doc.id,
        title: "Two invoices look the same: " + (before.number || "") + " and " + (doc.number || ""),
        detail: doc.name + ", " + formatMoney(doc.totalMinor, doc.currency) + ", made within a week of each other. Delete one if it is a copy, so the client is not billed twice." });
    }
    byKey[key] = doc;
  });
  return out;
}

// The account's protections, as steps: what is on, what is missing, and what to do next.
function securityCheckup(account) {
  const a = account || {};
  const steps = [];
  if (!a.signedIn) {
    steps.push({ id: "backup", level: "warn", title: "Your books are only on this device", detail: "Create a free account to back them up and sync them. A lost or broken phone then loses nothing.", op: "openSecurity" });
  } else {
    steps.push({ id: "backup", level: "ok", title: "Backed up and synced", detail: "Your books are saved to your account." });
    steps.push(a.totpEnabled
      ? { id: "2fa", level: "ok", title: "Two-factor sign-in is on", detail: "A stolen password alone cannot get into your account." }
      : { id: "2fa", level: "warn", title: "Two-factor sign-in is off", detail: "Turn it on so a stolen password alone cannot get into your account. It takes a minute with any authenticator app.", op: "openSecurity" });
    steps.push({ id: "recovery", level: a.recoverySaved ? "ok" : "check", title: a.recoverySaved ? "Recovery code saved" : "Save your recovery code", detail: a.recoverySaved ? "You can get back in if you lose your phone." : "Keep the recovery QR somewhere safe, so losing your phone never locks you out.", op: a.recoverySaved ? "" : "openSecurity" });
  }
  steps.push({ id: "phish", level: "ok", title: "How Simple Accountz contacts you", detail: "It never asks for your password, a sign-in code, or bank details by email, text, or phone. Anyone who does is not Simple Accountz." });
  return steps;
}

const SCAM_SIGNS = [
  ["pressure", /\b(urgent|immediately|right away|within \d+ (?:hours?|minutes?)|act now|final notice|last warning|suspend\w*|deactivat\w*|locked out|will be closed)\b/i, "It rushes you or threatens to close something."],
  ["payment", /\b(gift ?cards?|itunes|google play card|steam card|wire (?:it|the money|transfer)|western union|moneygram|bitcoin|crypto\w*|usdt|cash app me|zelle me)\b/i, "It asks for payment in a way that cannot be undone or traced (gift cards, wires, crypto)."],
  ["bank", /\b(new (?:bank|account|banking) (?:details|info\w*)|changed? (?:our|my|the) bank|update (?:your|the|our) (?:payment|bank\w*) (?:details|info\w*)|routing number|send (?:it|payment) to (?:this|a new) account)\b/i, "It changes where money should be sent: call the person on a number you already know before paying."],
  ["secrets", /\b(verify your (?:account|identity)|confirm your (?:password|login|details)|enter your (?:password|pin|ssn|social security)|(?:one[- ]time|verification|security|sign[- ]in) code|send (?:me|us) the code|log ?in to (?:avoid|keep|restore))\b/i, "It asks for a password, a sign-in code, or private details."],
  ["prize", /\b(you(?:'ve| have) won|winner|lottery|prize|inheritance|refund (?:is )?(?:pending|waiting)|you (?:were|have been) overpaid|claim your)\b/i, "It promises money you were not expecting."],
  ["threat", /\b(arrest|warrant|lawsuit|legal action|police|irs agent|deport\w*)\b/i, "It threatens legal trouble. Real agencies write by post first."]
];

// Reads a pasted email or text for the usual signs of a scam, including links that pretend to be
// someone else. Says what it found and why; it never says a message is safe for certain.
function scamCheck(text) {
  const t = String(text || "").slice(0, 4000);
  const reasons = [];
  SCAM_SIGNS.forEach(([id, re, why]) => { if (re.test(t)) reasons.push({ id, why }); });
  const links = t.match(/\b(?:https?:\/\/|www\.)[^\s<>"')]+/gi) || [];
  let badLink = "";
  links.forEach((link) => {
    const host = link.replace(/^https?:\/\//i, "").split(/[\/?#:]/)[0].toLowerCase();
    if (!host || badLink) return;
    const official = /(^|\.)simpleaccountz\.com$/.test(host);
    if (!official && /simple.?accoun/.test(host)) badLink = host + " pretends to be Simple Accountz. The only real site is simpleaccountz.com.";
    else if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) badLink = host + " is a bare number, not a real company address.";
    else if (/(^|\.)xn--/.test(host)) badLink = host + " uses look-alike letters to copy a real address.";
    else if (/^(bit\.ly|tinyurl\.com|t\.co|is\.gd|cutt\.ly|rb\.gy|ow\.ly|shorturl\.at)$/.test(host)) badLink = host + " hides where the link really goes.";
    else if (/(paypa1|amaz0n|app1e|g00gle|micros0ft|-secure-|-verify|-login|account-update)/.test(host)) badLink = host + " looks like a copy of a well-known company's address.";
  });
  if (badLink) reasons.push({ id: "link", why: badLink });
  const n = reasons.length;
  const verdict = n >= 3 ? "Very likely a scam" : n === 2 ? "This looks suspicious" : n === 1 ? "One warning sign" : "No common scam signs found";
  const advice = n
    ? "Do not tap its links, pay, or reply with any code. Contact the sender on a phone number or website you already know."
    : "That does not prove it is safe. If it asks for money or private details, check with the sender another way first.";
  return { score: n, verdict, reasons, advice };
}

// ---- Reports in plain words: ask a question, get the numbers ----
const REPORT_INTENTS = [
  ["payroll", /\b(payroll|pay ?run|paychecks?|pay stubs?|wages|employees?|staff|contractors?|withholding|w-?2s?|w-?4|1099s?|941|940|time off|pto)\b/i],
  ["today", /\b(what should i do|what needs (?:my )?attention|where do i start)\b/i],
  ["statement", /\b(bank statement|reconcil|unmatched|match(?:ing)? (?:my |the )?statement)\b/i],
  ["jobs", /\b(my jobs|open jobs|unbilled|billable)\b/i],
  ["scam", /\b(scam|phishing|is this (?:real|legit\w*|safe|genuine)|suspicious (?:email|text|message|call|link))\b/i],
  ["security", /\b(security|secure|fraud\w*|unusual|suspicious|hack\w*|stolen|two[- ]?factor|2fa|password|unauthori[sz]ed|not mine|didn'?t make|double[- ]?charged|charged twice)\b/i],
  ["setlimit", /\b(?:set|make|change|raise|lower)\b.*\bbudget\b.*\b(?:to|at)\b\s*\$?\s*\d/i],
  ["afford", /\b(afford|can i buy|can i spend|should i buy|splurge)\b/i],
  ["forecast", /\b(forecast|cash ?flow|runway|projection|projected|coming weeks|next (?:30|60|90) days|next (?:few )?(?:weeks|months))\b/i],
  ["safe", /\b(safe to spend|spend today|spend per day|daily allowance|allowance)\b/i],
  ["subscriptions", /\b(subscriptions?|recurring|memberships?|cancel)\b/i],
  ["goal", /\b(goals?|emergency fund|saving for)\b/i],
  ["budget", /\b(budgets?|on track|left to spend|how much can i spend|overspend\w*|over budget)\b/i],
  ["save", /\b(save money|saving money|how (?:can|do) i save|cut costs?|cut back|reduce (?:my )?(?:spending|expenses|costs?)|lower (?:my )?(?:spending|costs?)|trim|cheaper|tips?|advice|suggest\w*|ideas?|coach|help me)\b/i],
  // "Account balances" before "check", so "check my account balances" shows the balances.
  ["balance", /\b(account balances?|bank balances?|balances|bank|accounts|cash on hand|checking account|savings)\b/i],
  ["check", /\b(check|audit|accura\w*|mistakes?|errors?|wrong|add up|verify|review)\b/i],
  ["mileage", /\b(mile|miles|mileage|drive|drives|driving|trip)\b/i],
  ["tax", /\b(tax|taxes|sales tax|vat|gst)\b/i],
  ["owed", /\b(owed|owes?|owing|overdue|unpaid|outstanding|receivables?|late|balance due)\b/i],
  ["clients", /\b(client|clients|customer|customers|who paid|top payer)\b/i],
  ["categories", /\b(category|categories|spend on|spent on|where.*money|biggest expense)\b/i],
  ["expenses", /\b(expense|expenses|spend|spent|spending|costs?|out)\b/i],
  ["income", /\b(income|revenue|sales|earned|made|in)\b/i],
  ["profit", /\b(profit|net|margin|doing|summary|report|overview|how.*business)\b/i]
];

function reportIntent(question) {
  const q = String(question || "");
  for (let i = 0; i < REPORT_INTENTS.length; i++) if (REPORT_INTENTS[i][1].test(q)) return REPORT_INTENTS[i][0];
  return "profit";
}

function askPeriod(question) {
  const q = String(question || "").toLowerCase();
  if (/last month/.test(q)) return "last_month";
  if (/\byear\b|annual|ytd|this year/.test(q)) return "year";
  if (/\bweek\b/.test(q)) return "week";
  return "month";
}

function signed(pct) {
  if (pct == null) return "new this period";
  if (pct === 0) return "no change";
  return (pct > 0 ? "up " : "down ") + Math.abs(pct) + "% from the period before";
}

function answerReport(question, state) {
  const s = state || {};
  const currency = s.currency || "USD";
  const period = askPeriod(question);
  const intent = reportIntent(question);
  const b = periodBreakdown(s.transactions || [], period, s.today || LEDGER_TODAY, currency);
  const money = (minor) => formatMoney(minor, currency);
  const when = { month: "This month", last_month: "Last month", year: "This year", week: "This week" }[period];
  const lines = [];
  const actions = [];
  let follow = ["How is my budget?", "How can I save money?", "Check my books"];
  let title = "";
  const kind = s.kind === "personal" ? "personal" : "business";
  const today = s.today || LEDGER_TODAY;
  const budget = cleanBudget(s.budget && (s.budget.limits || s.budget.goals) ? s.budget : null);
  const exponent = CURRENCIES[currency] ? CURRENCIES[currency].exponent : 2;
  const bst = budgetStatus(s.transactions || [], budget, today, currency, kind);
  // A sentence like "I spent $12.50 on lunch" is an expense to confirm, not a question.
  const spoken = parseSpokenExpense(question, today, currency);
  if (spoken.ok) {
    const e = spoken.expense;
    return { intent: "logexpense", period, title: "Add this expense?", lines: [money(e.amountMinor) + " \u00b7 " + e.name + " \u00b7 " + e.date, "Tap Add it and it goes in your books."], breakdown: b, actions: [{ op: "addExpense", label: "Add it", expense: e }], followUps: ["How is my budget?", "What did I spend this month?"] };
  }
  if (intent === "payroll") {
    const pay = s.payroll || {};
    const people = cleanPayPeople(pay.people).filter((p) => p.active);
    const runs = cleanPayRuns(pay.runs);
    const year = today.slice(0, 4);
    const thisYear = runs.filter((r) => r.payDate.slice(0, 4) === year);
    if (!people.length) {
      return { intent, period, title: "Payroll is ready when you are", lines: ["Add the people you pay (employees or contractors) and I will work out each paycheck: federal and state tax, Social Security, Medicare, retirement and health deductions, overtime, and time off.", "Every pay run makes PDF pay stubs, adds the costs to your books, and puts the tax dates on your calendar."], breakdown: b, actions: [{ op: "openPayroll", label: "Set up payroll" }], followUps: ["Security checkup", "How's business?"] };
    }
    let wages = 0, taxes = 0;
    thisYear.forEach((r) => { const t = payRunTotals(r); wages += t.grossMinor + t.contractorMinor; taxes += t.employeeTaxMinor + t.employerTaxMinor; });
    title = "Payroll in " + year;
    lines.push(people.length + " " + (people.length === 1 ? "person" : "people") + " on payroll \u00b7 " + money(wages) + " paid this year, " + money(taxes) + " in payroll taxes.");
    if (runs[0]) lines.push("Last pay run: " + runs[0].payDate + ", " + money(payRunTotals(runs[0]).costMinor) + " total cost.");
    const next = payrollDeadlines(runs, today)[0];
    const hasEmployees = people.some((p) => p.kind !== "contractor");
    if (hasEmployees) { const pd = nextPayDates(runs, commonPayFrequency(pay.people), today); lines.push("Next payday: " + pd.payDate + ", for " + pd.periodStart + " to " + pd.periodEnd + "."); }
    if (next) lines.push("Next tax date: " + next.date + ", " + next.title + (next.amountMinor ? " (" + money(next.amountMinor) + ")" : "") + ".");
    const forms = payrollYearEnd(pay.people, runs, year).filter((f) => f.needed);
    if (forms.length) lines.push("Year-end: " + forms.filter((f) => f.form === "W-2").length + " W-2 and " + forms.filter((f) => f.form === "1099-NEC").length + " 1099-NEC figures are ready on the Payroll screen.");
    lines.push("Tax amounts are estimates. Check them with IRS Publication 15-T or your accountant.");
    return { intent, period, title, lines, breakdown: b, actions: [{ op: "runPayroll", label: "Run payroll" }, { op: "openPayroll", label: "Open payroll" }], followUps: ["Security checkup", "How's business?"] };
  }
  if (intent === "today") {
    const owedDocs = (s.docs || []).filter((doc) => doc.type === "invoice" && !doc.closed && balanceOf(doc) > 0);
    const late = owedDocs.filter((doc) => doc.due && doc.due < today);
    const watch = securityWatch(s);
    const unmarked = (s.transactions || []).filter((tx) => tx && !tx.reconciled && (tx.kind === "in" || tx.kind === "out" || tx.kind === "refund")).length;
    const open = openJobs(s.jobs || []).length;
    title = "What to do next";
    if (late.length) lines.push(late.length + " overdue invoice" + (late.length === 1 ? "" : "s") + ", " + money(late.reduce((sum, doc) => sum + balanceOf(doc), 0)) + " still to collect.");
    if (watch.length) lines.push(watch[0].title + ". " + watch[0].detail);
    if (unmarked) lines.push(unmarked + " book line" + (unmarked === 1 ? " is" : "s are") + " not matched to a statement yet.");
    if (open) lines.push(open + " open job" + (open === 1 ? "" : "s") + ".");
    if (!lines.length) lines.push("Nothing urgent. No overdue invoices, unusual charges, or open jobs.");
    if (late.length) actions.push({ op: "openCashFlow", label: "See who owes you" });
    if (unmarked) actions.push({ op: "openReconcile", label: "Match your statement" });
    if (watch.length) actions.push({ op: "openSecurity", label: "Security checkup" });
    follow = ["Who owes me money?", "How is my budget?", "Match my statement"];
    const seenToday = {};
    return { intent, period, title, lines, breakdown: b, actions: actions.filter((a) => { if (seenToday[a.op]) return false; seenToday[a.op] = true; return true; }).slice(0, 4), followUps: follow };
  }
  if (intent === "statement") {
    const rows = (s.transactions || []).filter((tx) => tx && (tx.kind === "in" || tx.kind === "out" || tx.kind === "refund") && Number.isSafeInteger(tx.amountMinor));
    const waiting = rows.filter((tx) => !tx.reconciled);
    const marked = rows.length - waiting.length;
    title = "Match your statement";
    lines.push(waiting.length + " line" + (waiting.length === 1 ? "" : "s") + " still to match" + (marked ? ", and " + marked + " already marked." : "."));
    lines.push("Type the ending balance from your statement and tick each line that is on it. When the difference is zero, they match. Nothing is moved, and nothing is sent to the bank.");
    return { intent, period, title, lines, breakdown: b, actions: [{ op: "openReconcile", label: "Match your statement" }], followUps: ["What should I do?", "Check my books"] };
  }
  if (intent === "jobs") {
    const list = openJobs(s.jobs || []);
    title = list.length ? list.length + " open job" + (list.length === 1 ? "" : "s") : "No open jobs";
    if (!list.length) lines.push("Add a job when work should keep its own invoices and costs.");
    list.slice(0, 6).forEach((job) => {
      const sum = jobSummary(job, s.docs || [], s.transactions || []);
      lines.push(job.name + ": " + money(sum.owedMinor) + " still owed" + (sum.unbilledCosts ? ", " + money(sum.unbilledMinor) + " in costs not billed yet" : "") + ".");
    });
    return { intent, period, title, lines, breakdown: b, actions: [{ op: "openJobs", label: "Open jobs" }], followUps: ["Who owes me money?", "How's business?"] };
  }
  if (intent === "scam") {
    const pasted = String(question || "").replace(/^[\s\S]*?\b(?:scam|phishing|real|legit\w*|safe|genuine|message|email|text)\b\??\s*[:\-]?\s*/i, "");
    if (pasted.trim().length < 20) {
      return { intent, period, title: "Paste the message to check", lines: ["Type \u201cIs this a scam:\u201d and paste the email or text after it. I will look for the usual warning signs, right here on your device."], breakdown: b, actions: [], followUps: ["Security checkup"] };
    }
    const c = scamCheck(pasted);
    return { intent, period, title: c.verdict, lines: c.reasons.map((r) => "\u2022 " + r.why).concat([c.advice]), breakdown: b, actions: [], followUps: ["Security checkup", "Any unusual charges?"] };
  }
  if (intent === "security") {
    const watch = securityWatch(s);
    const steps = securityCheckup(s.account);
    title = watch.length ? watch.length + " thing" + (watch.length === 1 ? "" : "s") + " to look at" : "Security checkup";
    if (!watch.length) lines.push("No unusual charges, test charges, or copied invoices found.");
    watch.slice(0, 5).forEach((row) => lines.push("\u26a0 " + row.title + ". " + row.detail));
    steps.forEach((row) => lines.push((row.level === "ok" ? "\u2713 " : "\u2022 ") + row.title + ". " + row.detail));
    if (steps.some((row) => row.op === "openSecurity")) actions.push({ op: "openSecurity", label: "Open sign-in and security" });
    follow = ["Is this a scam?", "Check my books", "How is my budget?"];
    const seenA = {};
    return { intent, period, title, lines, breakdown: b, actions: actions.filter((a) => { if (seenA[a.op]) return false; seenA[a.op] = true; return true; }), followUps: follow };
  }
  if (intent === "forecast") {
    const f = cashFlowWeeks(s.docs || [], s.transactions || [], today, 13, currency, kind);
    const net = (f.netMinor < 0 ? "-" : "") + money(Math.abs(f.netMinor));
    return { intent, period, title: "The next 13 weeks", lines: [money(f.inMinor) + " coming in, " + money(f.outMinor) + " going out, " + net + " net.", f.low ? "Money gets tight the week of " + f.low.start + ": you would be " + money(-f.low.runningMinor) + " behind." : "No tight week ahead.", f.bills.length ? f.bills.length + " repeating bill" + (f.bills.length === 1 ? "" : "s") + " are due, " + money(f.billsMinor) + " in all." : ""].filter(Boolean), breakdown: b, actions: [{ op: "openCashFlow", label: "Open the forecast" }], followUps: ["How is my budget?", "Who owes me money?"] };
  }
  if (intent === "safe") {
    const sp = safeToSpend(s);
    const lines = sp.basis === "none" ? ["I need some income or a budget to work this out. Set a budget, or record what comes in."]
      : sp.over ? ["You are over this month's plan, so nothing is safe to spend until it resets."]
      : [money(sp.perDayMinor) + " a day is safe to spend, with " + money(sp.leftMinor) + " left for the " + sp.daysLeft + " days to go.", sp.basis === "budget" ? "That is from your budget." : "That is a usual month's income, less what is spent and the bills still to come."];
    return { intent, period, title: "Safe to spend today", lines, breakdown: b, actions: [{ op: "openBudget", label: "Open the budget" }], followUps: ["How is my budget?", "How can I save money?"] };
  }
  if (intent === "setlimit") {
    const m = /(?:set|make|change|raise|lower)\s+(?:my\s+|the\s+)?(.+?)\s+budget\s+(?:to|at)\s+\$?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(question) || /budget\s+(?:for|on)\s+(.+?)\s+(?:to|at)\s+\$?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(question);
    const amount = m ? parseDecimalToScale(m[2].replace(/,/g, ""), exponent) : { ok: false };
    if (!m || !amount.ok || amount.value <= 0) {
      title = "Set a budget line";
      lines.push("Tell me the category and the amount, like: set Dining budget to $300.");
    } else {
      const typed = m[1].trim().toLowerCase();
      const known = budgetCategories(kind).concat(Object.keys(budget.limits), bst.rows.map((row) => row.name));
      const name = known.filter((c) => c.toLowerCase() === typed)[0] || known.filter((c) => c.toLowerCase().indexOf(typed) === 0)[0] || (typed.charAt(0).toUpperCase() + typed.slice(1)).slice(0, 40);
      title = "Set " + name + " to " + money(amount.value) + "?";
      lines.push((budget.limits[name] ? "It is " + money(budget.limits[name]) + " now. " : "") + "So far this month you have spent " + money((bst.rows.filter((row) => row.name === name)[0] || { spent: 0 }).spent) + " on " + name + ".");
      actions.push({ op: "setLimit", arg: name, amount: amount.value, label: "Yes, set " + name + " to " + money(amount.value) });
    }
    follow = ["How is my budget?", "Set budgets for me"];
  } else if (intent === "afford") {
    const m = /\$?\s*([\d,]+(?:\.\d{1,2})?)/.exec(question);
    const amount = m ? parseDecimalToScale(m[1].replace(/,/g, ""), exponent) : { ok: false };
    title = "Can you afford it?";
    if (!amount.ok || amount.value <= 0) lines.push("Tell me the price, like: can I afford $250?");
    else {
      const verdict = canAfford(s.transactions || [], budget, today, currency, kind, amount.value);
      if (!verdict.known) { lines.push("I need a budget to answer that well. Set one and I will tell you straight away."); actions.push({ op: "autoBudget", label: "Set budgets for me" }); }
      else if (verdict.fits) lines.push("Yes. " + money(verdict.left) + " is left in this month's budget. After " + money(amount.value) + " you would have " + money(verdict.after) + ", about " + money(verdict.perDayAfter) + " a day for the last " + (bst.daysLeft + 1) + " days.");
      else lines.push("Not this month without going over. You have " + money(Math.max(0, verdict.left)) + " left and it costs " + money(amount.value) + ", so you would be " + money(-verdict.after) + " over. Waiting until next month, or trimming " + money(-verdict.after) + " from a flexible category, would fix it.");
    }
    follow = ["How is my budget?", "How can I save money?"];
  } else if (intent === "subscriptions") {
    const found = findRecurring(s.transactions || [], currency);
    title = "Recurring charges";
    if (!found.length) lines.push("I do not see any charge that repeats every month yet. I need two or more months of expenses to spot them.");
    else {
      found.slice(0, 8).forEach((item) => lines.push(item.name + ": " + money(item.monthlyMinor) + " a month, seen " + item.count + " months"));
      const total = found.reduce((sum, item) => sum + item.monthlyMinor, 0);
      lines.push("Together: " + money(total) + " a month, " + money(total * 12) + " a year. Cancel anything you no longer use.");
    }
    follow = ["How can I save money?", "How is my budget?"];
  } else if (intent === "goal") {
    title = "Your goals";
    if (!budget.goals.length) { lines.push("You have no savings goals yet. A goal with a date lets me tell you how much to save each week."); actions.push({ op: "newGoal", label: "Add a goal" }); }
    else budget.goals.forEach((goal) => {
      const g = goalProgress(goal, today);
      lines.push(goal.name + ": " + money(goal.savedMinor) + " of " + money(goal.targetMinor) + " (" + g.pct + "%)" + (g.done ? ", reached" : g.perWeek ? ", save " + money(g.perWeek) + " a week" : ""));
    });
    actions.push({ op: "openBudget", label: "Open budget and goals" });
    follow = ["How is my budget?", "How can I save money?"];
  } else if (intent === "budget") {
    title = (kind === "personal" ? "Your budget" : "Your business budget");
    if (!bst.hasBudget) {
      const proposal = suggestBudget(s.transactions || [], today, currency, kind);
      const names = Object.keys(proposal).sort((a, b) => proposal[b] - proposal[a]);
      if (!names.length) lines.push("There is nothing to build a budget from yet. Add a few expenses and ask me again.");
      else {
        lines.push("You have no budget yet. From what you spend, I would set:");
        names.slice(0, 6).forEach((name) => lines.push(name + ": " + money(proposal[name]) + " a month"));
        actions.push({ op: "autoBudget", label: "Set these budgets" });
      }
    } else {
      lines.push("You have spent " + money(bst.budgetedSpent) + " of " + money(bst.totalLimit) + " (" + Math.round(bst.budgetedSpent / bst.totalLimit * 100) + "%) with " + bst.daysLeft + " days left. About " + money(bst.perDayLeft) + " a day keeps you inside it.");
      bst.rows.filter((row) => row.budgeted && row.status !== "ok").forEach((row) => lines.push(row.name + ": " + money(row.spent) + " of " + money(row.limit) + (row.status === "over" ? " (over)" : " (heading over)")));
      if (!bst.rows.some((row) => row.budgeted && row.status !== "ok")) lines.push("Every line is on track.");
      actions.push({ op: "openBudget", label: "Open budget" });
    }
    follow = ["Can I afford $100?", "How can I save money?", "What are my subscriptions?"];
  } else if (intent === "save") {
    const tips = budgetCoach({ transactions: s.transactions || [], budget, today, currency, kind });
    title = "Ways to spend smarter";
    if (!tips.length) lines.push("Nothing stands out right now. Keep adding expenses and I will keep watching.");
    tips.filter((tip) => tip.level !== "good").slice(0, 4).forEach((tip) => { lines.push(tip.title + ". " + tip.detail); if (tip.action) actions.push(tip.action); });
    if (tips.some((tip) => tip.level === "good")) lines.push(tips.filter((tip) => tip.level === "good")[0].title + ".");
    actions.push({ op: "openBudget", label: "Open budget" });
    follow = ["How is my budget?", "What are my subscriptions?", "Set a savings goal"];
  } else if (intent === "check") {
    const found = auditBooks(s);
    title = "I checked your books";
    found.forEach((row) => lines.push((row.level === "check" ? "Look: " : row.level === "fixed" ? "Done: " : "") + row.title + ". " + row.detail));
  } else if (intent === "balance") {
    title = "Linked account balances";
    const items = Array.isArray(s.bankItems) ? s.bankItems : [];
    items.forEach((item) => (item.accounts || []).forEach((a) => lines.push((a.name || "Account") + (a.mask ? " ••" + a.mask : "") + ": " + formatMoney(a.balanceMinor || 0, a.currency || currency))));
    if (!lines.length) lines.push("No bank or card is linked yet. Link one under Linked accounts (after the one-time ID check) and I will watch the balances for you.");
  } else if (intent === "mileage") {
    title = when + ": drives";
    lines.push(b.mileage.drives + " drive" + (b.mileage.drives === 1 ? "" : "s") + " logged, worth " + money(b.mileage.minor) + " as a mileage expense.");
  } else if (intent === "tax") {
    title = when + ": tax collected";
    lines.push(money(b.taxMinor) + " in tax collected on payments received.");
  } else if (intent === "owed") {
    title = "Money owed to you";
    const owed = (s.docs || []).filter((doc) => doc.type === "invoice" && !doc.closed && balanceOf(doc) > 0);
    const late = owed.filter((doc) => doc.due && doc.due < (s.today || LEDGER_TODAY));
    lines.push(owed.length + " open invoice" + (owed.length === 1 ? "" : "s") + " totalling " + money(owed.reduce((sum, doc) => sum + balanceOf(doc), 0)) + ".");
    if (late.length) lines.push(late.length + " overdue: " + late.map((doc) => (doc.number || doc.name) + " " + money(balanceOf(doc))).join(", ") + ".");
  } else if (intent === "clients") {
    title = when + ": who paid you";
    b.byPayer.slice(0, 5).forEach((row) => lines.push(row.name + ": " + money(row.minor) + " (" + row.share + "%)"));
    if (!b.byPayer.length) lines.push("No payments in this period yet.");
  } else if (intent === "categories" || intent === "expenses") {
    title = when + ": spending";
    lines.push(money(b.outMinor) + " spent, " + signed(b.change && b.change.out) + ".");
    b.byCategory.slice(0, 5).forEach((row) => lines.push(row.name + ": " + money(row.minor) + " (" + row.share + "%)"));
  } else if (intent === "income") {
    title = when + ": money in";
    lines.push(money(b.inMinor) + " received, " + signed(b.change && b.change.in) + ".");
  } else {
    title = when + ": profit";
    lines.push(money(b.inMinor) + " in, " + money(b.outMinor) + " out, " + money(b.profitMinor) + " rough profit (" + signed(b.change && b.change.profit) + ").");
    if (b.marginPct != null) lines.push("You keep " + b.marginPct + " cents of every dollar that comes in.");
    if (b.byCategory[0]) lines.push("Biggest cost: " + b.byCategory[0].name + ", " + money(b.byCategory[0].minor) + ".");
  }
  const seen = {};
  const unique = actions.filter((a) => { const key = a.op + "|" + (a.arg || ""); if (seen[key]) return false; seen[key] = true; return true; });
  return { intent, period, title, lines, breakdown: b, actions: unique.slice(0, 4), followUps: follow };
}

// ---- Budgeting: limits, progress, goals, and a coach that reads the books ----
// A budget is a monthly limit per category, kept separately for the business and personal books.
// Everything here works on plain data, so the same rules run in the browser and in the store apps.

const PERSONAL_CATEGORIES = ["Groceries", "Dining", "Transport", "Housing", "Utilities", "Health", "Shopping", "Entertainment", "Subscriptions", "Insurance", "Savings", "Other"];
const BUSINESS_CATEGORIES = ["Materials", "Supplies", "Travel", "Car and travel", "Utilities", "Insurance", "Software", "Marketing", "Meals", "Equipment", "Fees", "Other"];
// Things people can usually cut back. The rest (rent, insurance, utilities, health) mostly cannot.
const FIXED_CATEGORIES = ["Housing", "Insurance", "Utilities"];
const FLEXIBLE_CATEGORIES = ["Dining", "Shopping", "Entertainment", "Subscriptions", "Marketing", "Meals", "Software", "Other"];

const PERSONAL_RULES = [
  [/netflix|spotify|hulu|disney\+?|hbo|youtube|apple\.com\/bill|icloud|prime video|audible|patreon|subscription/i, "Subscriptions"],
  [/whole foods|trader joe|kroger|safeway|aldi|publix|wegmans|shoprite|stop & shop|grocer|supermarket|food lion|giant|costco|sam'?s club|h-?e-?b/i, "Groceries"],
  [/starbucks|dunkin|mcdonald|chipotle|subway|panera|wendy|burger|taco|pizza|domino|chick-?fil|doordash|grubhub|uber eats|restaurant|diner|cafe|coffee|bar & grill|kitchen/i, "Dining"],
  [/shell|exxon|chevron|sunoco|speedway|wawa|sheetz|gas station|fuel|uber|lyft|septa|transit|metro|parking|toll|amtrak/i, "Transport"],
  [/rent|mortgage|landlord|hoa|property/i, "Housing"],
  [/electric|gas bill|water|sewer|comcast|xfinity|verizon|t-?mobile|at&t|internet|utility|phone/i, "Utilities"],
  [/cvs|walgreens|rite aid|pharmacy|doctor|dental|clinic|hospital|health|medical|vision/i, "Health"],
  [/insurance|geico|progressive|state farm|allstate/i, "Insurance"],
  [/amazon|target|walmart|best buy|ikea|home depot|lowe'?s|tj ?maxx|marshalls|kohl|macy|old navy|nike/i, "Shopping"],
  [/cinema|amc|movie|steam|playstation|xbox|nintendo|ticketmaster|concert|museum|zoo|bowling|golf|gym/i, "Entertainment"],
  [/savings|transfer to savings|401k|ira|invest/i, "Savings"]
];

function guessPersonalCategory(name) {
  const text = String(name || "");
  for (let i = 0; i < PERSONAL_RULES.length; i++) if (PERSONAL_RULES[i][0].test(text)) return PERSONAL_RULES[i][1];
  return "";
}

function categoryOf(tx, kind) {
  if (tx.category) return tx.category;
  if (tx.mileage) return "Car and travel";
  return (kind === "personal" ? guessPersonalCategory(tx.name) : guessCategory(tx.name)) || "Other";
}

// ---- Photo quality ----
// Looks at a small grey copy of a photo (one byte per pixel) and says what is wrong with it, so a
// scan that cannot be read can say why instead of just failing: too dark, too bright, glare, or blurry.
function photoQuality(gray, width, height) {
  const n = width * height;
  if (!gray || !n || gray.length < n) return { ok: false, tips: [], blur: 0, mean: 0, glare: 0 };
  let sum = 0, bright = 0;
  for (let i = 0; i < n; i++) { const v = gray[i]; sum += v; if (v > 245) bright += 1; }
  const mean = sum / n;
  // Sharpness: how much neighbouring pixels differ (a blurry photo has smooth, small differences).
  let edge = 0, count = 0;
  for (let y = 1; y < height - 1; y += 2) {
    for (let x = 1; x < width - 1; x += 2) {
      const i = y * width + x;
      const lap = Math.abs(4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - width] - gray[i + width]);
      edge += lap * lap; count += 1;
    }
  }
  const blur = count ? Math.sqrt(edge / count) : 0;
  const glare = bright / n;
  const tips = [];
  if (mean < 70) tips.push("too_dark");
  else if (mean > 225 && glare > 0.5) tips.push("washed_out");
  if (glare > 0.12 && glare <= 0.5) tips.push("glare");
  if (blur < 9) tips.push("blurry");
  return { ok: tips.length === 0, tips, blur: Math.round(blur * 10) / 10, mean: Math.round(mean), glare: Math.round(glare * 100) / 100 };
}

const SCAN_TIPS = {
  too_dark: "It is too dark. Turn on the flash or move into the light.",
  washed_out: "It is too bright. Move away from direct light.",
  glare: "There is glare on the page. Tilt it slightly or move away from the light.",
  blurry: "It looks blurry. Hold the phone steady and let it focus before the shot."
};

// The reason a photo was not read, in plain words, ready to show.
function scanAdvice(quality) {
  const tips = (quality && quality.tips) || [];
  if (!tips.length) return "I could not read this photo clearly. Retake it closer and steady with the whole page in the box, or type the details in.";
  return "I could not read this photo. " + tips.map((t) => SCAN_TIPS[t]).filter(Boolean).join(" ") + " Retake it, or type the details in.";
}

// ---- Search everything ----
// One box over invoices, receipts, scans, clients, jobs, files, and trips. A word matches the
// text; a number such as 1042 or 129.90 matches an invoice number or an amount.
function searchBooks(query, data) {
  const q = String(query || "").trim().toLowerCase();
  const d = data || {};
  if (q.length < 2) return [];
  const amount = /^[$£€¥]?\s*[\d,]+(?:\.\d{1,2})?$/.test(q) ? parseMoneyToken(q) : null;
  const hit = (...fields) => fields.some((f) => String(f == null ? "" : f).toLowerCase().indexOf(q) !== -1);
  const money = (minor) => amount != null && Number.isSafeInteger(minor) && Math.abs(minor) === amount;
  const out = [];
  (d.docs || []).forEach((doc) => {
    if (!doc) return;
    const total = doc.totalMinor != null ? doc.totalMinor : doc.balanceMinor;
    if (hit(doc.number, doc.name, doc.email, doc.subtitle) || money(total)) out.push({ kind: doc.scan ? "scan" : "invoice", id: doc.id, title: (doc.number ? doc.number + " \u00b7 " : "") + (doc.name || "Invoice"), amountMinor: total, currency: doc.currency, sub: doc.display || doc.stored || "" });
  });
  (d.transactions || []).forEach((t) => {
    if (!t || t.kind !== "out") return;
    const items = Array.isArray(t.items) ? t.items.map((it) => it && it.name) : [];
    if (hit(t.name, t.category, t.memo, ...items) || money(t.amountMinor)) {
      const item = items.find((n) => String(n || "").toLowerCase().indexOf(q) !== -1);
      out.push({ kind: "receipt", id: t.id, title: t.name || "Expense", amountMinor: Math.abs(t.amountMinor), currency: t.currency, sub: (t.date || "") + (t.category ? " \u00b7 " + t.category : "") + (item ? " \u00b7 " + item : "") });
    }
  });
  (d.clients || []).forEach((c) => { if (hit(c.name, c.email, c.phone)) out.push({ kind: "client", id: c.key || c.name, title: c.name, sub: c.email || c.phone || "Client" }); });
  (d.jobs || []).forEach((j) => { if (hit(j.name, j.client)) out.push({ kind: "job", id: j.id, title: j.name, sub: j.client || "" }); });
  (d.uploads || []).forEach((f) => { if (hit(f.name)) out.push({ kind: "file", id: f.id, title: f.name, sub: f.type }); });
  (d.itinerary || []).forEach((t) => { if (hit(t.destination, t.confirmation, t.notes)) out.push({ kind: "trip", id: t.id, title: "Trip: " + t.destination, sub: t.startDate }); });
  return out.slice(0, 60);
}

// ---- Industries ----
// The same books fit any line of work; the industry only changes the words (job, matter, project),
// the expense categories offered, the hints in the invoice editor, and whether a new line starts as
// a service or as goods. Nothing about the math changes.
const INDUSTRIES = {
  general: { name: "Any business", job: "Job", jobs: "Jobs", unit: "Hours or items", lineHint: "What you did or sold", kind: "service", categories: [] },
  trades: { name: "Construction and trades", job: "Job", jobs: "Jobs", unit: "Hours, days, or items", lineHint: "Labor, materials, or the job", kind: "service", categories: ["Tools", "Subcontractors", "Permits and licenses", "Fuel", "Safety gear", "Equipment rental", "Vehicle repairs"] },
  legal: { name: "Legal and professional services", job: "Matter", jobs: "Matters", unit: "Hours", lineHint: "Work done, for example Draft motion", kind: "service", categories: ["Court and filing fees", "Bar and license dues", "Research subscriptions", "Expert and witness fees", "Client costs advanced", "Continuing education"] },
  freelance: { name: "Freelance and creative", job: "Project", jobs: "Projects", unit: "Hours or deliverables", lineHint: "Project or deliverable", kind: "service", categories: ["Stock and assets", "Contractors", "Hosting and domains", "Coworking", "Printing", "Courses and education"] },
  health: { name: "Health and wellness", job: "Client file", jobs: "Client files", unit: "Sessions or visits", lineHint: "Session or service", kind: "service", categories: ["Medical supplies", "Professional liability insurance", "Licenses and certification", "Lab fees", "Laundry and linens", "Continuing education"] },
  retail: { name: "Retail and food", job: "Order", jobs: "Orders", unit: "Items", lineHint: "Item sold", kind: "goods", categories: ["Inventory", "Packaging", "Food and ingredients", "Rent", "Payment processing fees", "Shipping"] },
  property: { name: "Real estate and property", job: "Property", jobs: "Properties", unit: "Months or services", lineHint: "Rent, repair, or service", kind: "service", categories: ["Repairs and maintenance", "Property management", "Mortgage interest", "Property tax", "Cleaning", "Listing and advertising"] },
  transport: { name: "Transport and delivery", job: "Route", jobs: "Routes", unit: "Miles, hours, or deliveries", lineHint: "Delivery or trip", kind: "service", categories: ["Fuel", "Tolls", "Vehicle repairs", "Parking", "Vehicle lease", "Cargo insurance"] },
  education: { name: "Teaching and training", job: "Client", jobs: "Clients", unit: "Sessions or hours", lineHint: "Lesson or session", kind: "service", categories: ["Curriculum and books", "Classroom supplies", "Venue hire", "Certifications", "Online platform fees"] },
  music: { name: "Music artists and performers", job: "Project", jobs: "Projects", unit: "Shows, songs, or hours", lineHint: "Show, feature, beat, or session", kind: "service", categories: ["Studio time", "Mixing and mastering", "Beats and samples", "Instruments and gear", "Travel and touring", "Band and crew pay", "Manager and booking agent fees", "Distribution and streaming fees", "Marketing and promotion", "Merch", "Wardrobe and styling"] },
  label: { name: "Record labels and music companies", job: "Release", jobs: "Releases", unit: "Units, licenses, or hours", lineHint: "License, distribution, or service", kind: "service", categories: ["Artist advances", "Royalties paid to artists", "Recording and studio", "Mixing and mastering", "Distribution fees", "Marketing and promotion", "Music videos", "Pressing and manufacturing", "Sync and licensing fees", "Legal and clearances", "Publishing administration", "Tour support"] },
  nonprofit: { name: "Nonprofit and HR teams", job: "Program", jobs: "Programs", unit: "Items or hours", lineHint: "Item or service", kind: "service", categories: ["Payroll and benefits", "Recruiting", "Training", "Events", "Grants and donations", "Reimbursed expenses"] }
};
let activeIndustry = "general";
function setIndustry(id) { activeIndustry = INDUSTRIES[id] ? id : "general"; return activeIndustry; }
function industryOf(id) { return INDUSTRIES[id] || INDUSTRIES[activeIndustry] || INDUSTRIES.general; }
function businessCategoriesFor(id) {
  const extra = industryOf(id).categories;
  const base = BUSINESS_CATEGORIES.filter((name) => name !== "Other");
  const seen = {};
  return base.concat(extra, ["Other"]).filter((name) => { const key = name.toLowerCase(); if (seen[key]) return false; seen[key] = true; return true; });
}
function budgetCategories(kind) { return kind === "personal" ? PERSONAL_CATEGORIES : businessCategoriesFor(activeIndustry); }

function cleanBudget(raw) {
  const out = { limits: {}, goals: [], items: [] };
  if (!raw || typeof raw !== "object") return out;
  const limits = raw.limits && typeof raw.limits === "object" ? raw.limits : {};
  Object.keys(limits).slice(0, 40).forEach((name) => {
    const minor = limits[name];
    const label = String(name).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40);
    if (label && Number.isSafeInteger(minor) && minor > 0 && minor < 1e12) out.limits[label] = minor;
  });
  (Array.isArray(raw.goals) ? raw.goals : []).slice(0, 20).forEach((goal) => {
    if (!goal || typeof goal.id !== "string" || typeof goal.name !== "string") return;
    if (!Number.isSafeInteger(goal.targetMinor) || goal.targetMinor <= 0) return;
    out.goals.push({
      id: goal.id.slice(0, 60), name: goal.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60),
      targetMinor: goal.targetMinor, savedMinor: Number.isSafeInteger(goal.savedMinor) && goal.savedMinor >= 0 ? goal.savedMinor : 0,
      due: /^\d{4}-\d{2}-\d{2}$/.test(String(goal.due || "")) ? goal.due : "", createdAt: String(goal.createdAt || "").slice(0, 10)
    });
  });
  out.items = cleanNetItems(raw.items);
  const scores = cleanScores(raw.scores);
  if (scores.length) out.scores = scores;
  const history = cleanNetHistory(raw.history);
  if (history.length) out.history = history;
  return out;
}

// ---- Trips: a manual travel itinerary (destination, dates, confirmation, cost) kept with the
// books, so it syncs the same way everything else does. "Trip" elsewhere in this file means a
// recorded drive; to keep the two apart this one is always called an itinerary entry.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function cleanItineraryEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !raw.id || raw.id.length > 120) return null;
  const destination = String(raw.destination || "").trim().slice(0, 140);
  if (!destination) return null;
  const startDate = ISO_DATE.test(raw.startDate) ? raw.startDate : "";
  if (!startDate) return null;
  const endDate = ISO_DATE.test(raw.endDate) && raw.endDate >= startDate ? raw.endDate : startDate;
  const out = { id: raw.id, destination, startDate, endDate };
  const notes = String(raw.notes || "").trim().slice(0, 500);
  if (notes) out.notes = notes;
  const confirmation = String(raw.confirmation || "").trim().slice(0, 80);
  if (confirmation) out.confirmation = confirmation;
  if (Number.isSafeInteger(raw.costMinor) && raw.costMinor > 0) {
    out.costMinor = raw.costMinor;
    out.currency = CURRENCIES[raw.currency] ? raw.currency : "USD";
  }
  if (typeof raw.expenseId === "string" && raw.expenseId) out.expenseId = raw.expenseId;
  return out;
}

// Every entry the two devices have between them, newest first, capped so a device can't be made
// to hold an unbounded list.
function cleanItinerary(raw) {
  const seen = {};
  return (Array.isArray(raw) ? raw : [])
    .map(cleanItineraryEntry)
    .filter((entry) => {
      if (!entry || seen[entry.id]) return false;
      seen[entry.id] = true;
      return true;
    })
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0))
    .slice(-500);
}

function mergeItinerary(mine, theirs) {
  return cleanItinerary(unionById(mine, theirs));
}

function newItineraryEntry(destination, startDate, endDate, notes, confirmation, costMinor, currency, now) {
  return cleanItineraryEntry({
    id: uniqueId("trip"), destination, startDate, endDate: endDate || startDate, notes, confirmation,
    costMinor: Number.isFinite(costMinor) && costMinor > 0 ? Math.round(costMinor) : undefined, currency,
    createdAt: now || Date.now()
  });
}

// Trips from today onward (an in-progress trip whose end date has not passed yet still counts).
function upcomingItinerary(itinerary, today) {
  const day = today || todayIso();
  return cleanItinerary(itinerary).filter((entry) => entry.endDate >= day);
}

// Opens each site's own search for the destination and dates; nothing is booked by this app.
function travelSearchLinks(destination, startDate, endDate) {
  const place = cleanAddress(destination);
  if (!place) return null;
  const q = encodeURIComponent(place);
  const checkin = ISO_DATE.test(startDate) ? startDate : "";
  const checkout = ISO_DATE.test(endDate) && endDate > checkin ? endDate : "";
  return {
    flights: "https://www.google.com/travel/flights?q=" + encodeURIComponent("Flights to " + place) + (checkin ? "%20on%20" + checkin : ""),
    hotels: "https://www.booking.com/searchresults.html?ss=" + q + (checkin ? "&checkin=" + checkin : "") + (checkout ? "&checkout=" + checkout : ""),
    airbnb: "https://www.airbnb.com/s/" + q + "/homes" + (checkin ? "?checkin=" + checkin + (checkout ? "&checkout=" + checkout : "") : "")
  };
}

// ---- Calendar: what's coming up, built from invoices due and trips, as plain .ics text any
// phone calendar can import. server/calendar.ts builds the very same file (a test holds them equal),
// because a phone's browser can only hand an .ics to its calendar from a real web address.
function icsEscape(text) {
  return String(text == null ? "" : text).replace(/\r/g, "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
}

function icsDate(iso) {
  return ISO_DATE.test(iso) ? iso.replace(/-/g, "") : "";
}

// Long lines are folded with CRLF + space, as the format requires, so strict readers (Outlook) accept them.
function icsFold(line) {
  if (line.length <= 74) return line;
  const parts = [];
  for (let i = 0; i < line.length; i += 74) parts.push(line.slice(i, i + 74));
  return parts.join("\r\n ");
}

// One all-day VEVENT block. ics "DTEND" is exclusive, so a one-day event ends the next day.
function icsEvent(entry) {
  const start = icsDate(entry.date);
  if (!start || !entry.id || !entry.title || shiftDate(entry.date, 0) !== entry.date) return "";
  const days = Math.min(366, Math.max(1, Math.floor(Number(entry.days) || 1)));
  const end = icsDate(shiftDate(entry.date, days));
  const stamp = (entry.stamp || new Date().toISOString()).replace(/[-:]/g, "").slice(0, 15) + "Z";
  const lines = [
    "BEGIN:VEVENT",
    "UID:" + icsEscape(String(entry.id).slice(0, 120)) + "@simpleaccountz.com",
    "DTSTAMP:" + stamp,
    "DTSTART;VALUE=DATE:" + start,
    "DTEND;VALUE=DATE:" + end,
    "SUMMARY:" + icsEscape(String(entry.title).slice(0, 200))
  ];
  if (entry.notes) lines.push("DESCRIPTION:" + icsEscape(String(entry.notes).slice(0, 500)));
  lines.push("END:VEVENT");
  return lines.map(icsFold).join("\r\n");
}

// Folds a list of calendar entries into one .ics file a phone calendar can import.
function icsCalendar(entries, calName) {
  const events = (entries || []).slice(0, CALENDAR_MAX).map(icsEvent).filter(Boolean);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Simple Accountz//Calendar//EN",
    "CALSCALE:GREGORIAN",
    icsFold("X-WR-CALNAME:" + icsEscape(String(calName || "").slice(0, 80) || "Simple Accountz")),
    ...events,
    "END:VCALENDAR"
  ].join("\r\n") + "\r\n";
}

// Google Calendar's and Outlook.com's own "new event" pages, filled in, where the person can still
// change anything before saving. Both work in any browser, signed in to that account.
function googleCalendarLink(e) {
  if (!e || !ISO_DATE.test(e.date) || shiftDate(e.date, 0) !== e.date) return "";
  const days = Math.min(366, Math.max(1, Math.floor(Number(e.days) || 1)));
  return "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(String(e.title || "").slice(0, 200))
    + "&dates=" + icsDate(e.date) + "/" + icsDate(shiftDate(e.date, days))
    + (e.notes ? "&details=" + encodeURIComponent(String(e.notes).slice(0, 500)) : "");
}

function outlookCalendarLink(e) {
  if (!e || !ISO_DATE.test(e.date) || shiftDate(e.date, 0) !== e.date) return "";
  const days = Math.min(366, Math.max(1, Math.floor(Number(e.days) || 1)));
  return "https://outlook.live.com/calendar/0/deeplink/compose?path=%2Fcalendar%2Faction%2Fcompose&rru=addevent&allday=true"
    + "&subject=" + encodeURIComponent(String(e.title || "").slice(0, 200))
    + "&startdt=" + e.date + "&enddt=" + shiftDate(e.date, days)
    + (e.notes ? "&body=" + encodeURIComponent(String(e.notes).slice(0, 500)) : "");
}

// Gmail's and Outlook.com's own compose pages, for a computer or browser with no mail app set up.
function gmailComposeLink(to, subject, body) {
  const addr = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(String(to || "")) ? to : "";
  return "https://mail.google.com/mail/?view=cm&fs=1&to=" + encodeURIComponent(addr) + "&su=" + encodeURIComponent(subject || "") + "&body=" + encodeURIComponent(body || "");
}

function outlookComposeLink(to, subject, body) {
  const addr = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(String(to || "")) ? to : "";
  return "https://outlook.live.com/mail/0/deeplink/compose?to=" + encodeURIComponent(addr) + "&subject=" + encodeURIComponent(subject || "") + "&body=" + encodeURIComponent(body || "");
}

// The address that turns these events into a file the phone's own calendar opens. The events
// ride in the query string (base64url JSON), which Railway's request log does not record.
const CALENDAR_MAX = 100;
function calendarFileLink(base, entries, calName) {
  const list = (entries || []).slice(0, CALENDAR_MAX).map((e) => ({ id: e.id, date: e.date, days: e.days || 1, title: e.title, notes: e.notes || "" }));
  if (!list.length) return "";
  const packed = binaryToBase64(utf8Binary(JSON.stringify(list))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return base + "?n=" + encodeURIComponent(String(calName || "").slice(0, 80)) + "&e=" + packed;
}

// ---- Reading a booking confirmation someone pasted in: the destination, the dates, the
// confirmation code, and the total. No travel site lets another app read a traveler's account,
// so the confirmation email itself is the link. Everything here runs on the device.
const BOOKING_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

function bookingDates(text, today) {
  const day = today || todayIso();
  const found = [];
  const add = (y, m, d, at) => {
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return;
    let year = y;
    if (!year) {
      // No year written: the next time that date comes round, allowing for a trip that just started.
      year = Number(day.slice(0, 4));
      const guess = year + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
      if (guess < shiftDate(day, -7)) year += 1;
    }
    if (year < 100) year += 2000;
    const iso = year + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
    if (shiftDate(iso, 0) === iso) found.push({ iso, at });
  };
  // Whole month names or their usual short forms only, so "Market 12" is never March 12.
  const month = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
  let m;
  const isoRe = /\b(20\d\d)-(\d\d)-(\d\d)\b/g;
  while ((m = isoRe.exec(text))) add(Number(m[1]), Number(m[2]), Number(m[3]), m.index);
  const mdy = new RegExp("\\b" + month + "\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?", "gi");
  while ((m = mdy.exec(text))) add(m[3] ? Number(m[3]) : 0, BOOKING_MONTHS[m[1].toLowerCase().slice(0, 3)], Number(m[2]), m.index);
  const dmy = new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+" + month + "\\b(?:,?\\s+(\\d{4})\\b)?", "gi");
  while ((m = dmy.exec(text))) add(m[3] ? Number(m[3]) : 0, BOOKING_MONTHS[m[2].toLowerCase().slice(0, 3)], Number(m[1]), m.index);
  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/g;
  while ((m = slash.exec(text))) add(Number(m[3]), Number(m[1]), Number(m[2]), m.index);
  return found.sort((a, b) => a.at - b.at);
}

function parseBookingText(raw, today) {
  const text = String(raw || "").slice(0, 20000);
  const out = { destination: "", startDate: "", endDate: "", confirmation: "", costMinor: 0, currency: "", kind: "", fields: 0 };
  if (!text.trim()) return out;
  const lower = text.toLowerCase();
  out.kind = /airbnb|your host|hosted by/.test(lower) ? "stay"
    : /\bflight\b|airline|boarding|record locator|\b[a-z]{3}\s*(?:→|->)\s*[a-z]{3}\b/.test(lower) ? "flight"
    : /hotel|check-?in|check-?out|\broom\b|resort|\binn\b|suites?\b|staying at|\bnights?\b/.test(lower) ? "hotel" : "trip";

  // The first candidate that looks like a real code: it has a digit, or is a six-letter airline
  // record locator. "Booking confirmed" and the like are skipped, not taken as the code.
  const codeRe = /(?:confirmation|booking|reservation|record locator|itinerary|PNR)\s*(?:number|no\.?|#|code|id)?\s*(?:is)?\s*[:#]?\s*(?=([A-Za-z0-9][A-Za-z0-9.\-]{4,16}))/gi;
  let hit;
  while (!out.confirmation && (hit = codeRe.exec(text))) {
    const candidate = hit[1].replace(/[.\-]+$/, "");
    const bare = candidate.replace(/[.\-]/g, "");
    if (bare.length >= 5 && bare.length <= 14 && (/\d/.test(bare) || /^[A-Z]{6}$/.test(bare))) out.confirmation = bare.toUpperCase();
  }

  const dates = bookingDates(text, today);
  const labelled = (re) => {
    const hit = re.exec(text);
    if (!hit) return "";
    const after = dates.filter((d) => d.at >= hit.index && d.at - hit.index < 120);
    return after.length ? after[0].iso : "";
  };
  out.startDate = labelled(/check-?\s?in|arriv(?:e|al|ing)|depart(?:ure|s|ing)?|outbound|leaving|start/i) || (dates[0] ? dates[0].iso : "");
  out.endDate = labelled(/check-?\s?out|return(?:ing)?|inbound|end/i);
  if (!out.endDate) {
    const later = dates.map((d) => d.iso).filter((iso) => iso > out.startDate);
    out.endDate = later.length ? later[0] : out.startDate;
  }
  if (out.endDate < out.startDate || daysBetween(out.startDate, out.endDate) > 120) out.endDate = out.startDate;

  // Words of a place name are joined by spaces only, never across a line break.
  const place = /(?:trip|stay|reservation|booking|flight|vacation|getaway|journey)s?[ \t]+(?:to|in|at)[ \t]+([A-Z][A-Za-z.'-]+(?:[ \t]+[A-Z][A-Za-z.'-]+){0,3}(?:,[ \t]*[A-Z][A-Za-z.'-]+(?:[ \t]+[A-Z][A-Za-z.'-]+)?)?)/.exec(text)
    || /(?:destination|hotel|property|staying at|address)\s*[:\-]\s*([^\n,]{3,60}(?:,\s*[^\n,]{2,40})?)/i.exec(text)
    || /\b[A-Z]{3}\s*(?:→|->|–|—|-|to)\s*([A-Z]{3})\b/.exec(text);
  if (place) out.destination = cleanAddress(place[1].replace(/\s+(?:on|from|for|with)\b.*$/i, ""));

  const money = /\b(?:grand total|total (?:price|cost|charged|paid|amount)|amount (?:paid|charged)|total)\s*(?:\([^)]*\))?\s*[:\-]?\s*(US\$|C\$|A\$|\$|€|£|USD|EUR|GBP|CAD|AUD)?\s*([0-9][0-9,]*(?:\.[0-9]{2})?)\s*(USD|EUR|GBP|CAD|AUD)?/i.exec(text);
  // A bare whole number ("Total: 3 nights") is not money; it needs a currency or cents.
  if (money && (money[1] || money[3] || /\.\d{2}$/.test(money[2]))) {
    const sign = (money[1] || money[3] || "").toUpperCase();
    out.currency = { "$": "USD", "US$": "USD", "USD": "USD", "€": "EUR", "EUR": "EUR", "£": "GBP", "GBP": "GBP", "C$": "CAD", "CAD": "CAD", "A$": "AUD", "AUD": "AUD" }[sign] || "";
    const parsed = parseDecimalToScale(money[2].replace(/,/g, ""), 2);
    if (parsed.ok && parsed.value > 0) out.costMinor = parsed.value;
  }
  out.fields = ["destination", "startDate", "confirmation"].filter((k) => out[k]).length + (out.costMinor ? 1 : 0);
  return out;
}

// Open invoices past due, open invoices due soon, and trips, as one sorted list for the Calendar screen.
function calendarEntries(docs, itinerary, today, country, payRuns, payPeople) {
  const day = today || todayIso();
  const out = [];
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    if (doc.type !== "invoice" || !isOpenInvoice(doc) || !doc.due) return;
    out.push({ id: "due-" + doc.id, date: doc.due, days: 1, title: (doc.due < day ? "Overdue: " : "Due: ") + (doc.number || "Invoice") + " \u00b7 " + doc.name, notes: "Balance: " + formatMoney(balanceOf(doc), doc.currency), kind: "invoice" });
  });
  cleanItinerary(itinerary).filter((entry) => entry.endDate >= day).forEach((entry) => {
    const days = Math.max(1, daysBetween(entry.startDate, entry.endDate) + 1);
    out.push({ id: "trip-" + entry.id, date: entry.startDate, days, title: "Trip: " + entry.destination, notes: entry.notes, kind: "trip" });
  });
  if (country) taxDueEntries(country, day, 2).forEach((entry) => out.push(entry));
  if (Array.isArray(payRuns) && payRuns.length) {
    payrollDeadlines(payRuns, day).forEach((d) => out.push({ id: "payroll-" + d.date + "-" + d.title.slice(0, 12).replace(/\W+/g, ""), date: d.date, days: 1, title: "Payroll: " + d.title,
      notes: (d.amountMinor ? formatMoney(d.amountMinor, "USD") + ". " : "") + d.detail, kind: "payroll" }));
  }
  // The next three paydays, from the pay schedule the employees are on and the last pay run.
  if (cleanPayPeople(payPeople).some((p) => p.active && p.kind !== "contractor")) {
    const first = nextPayDates(payRuns, commonPayFrequency(payPeople), day);
    let period = { start: first.periodStart, end: first.periodEnd };
    for (let i = 0; i < 3; i++) {
      const payDate = i === 0 ? first.payDate : payDayFor(first.frequency, period.end);
      if (payDate >= day) out.push({ id: "payday-" + payDate, date: payDate, days: 1, title: "Payday", notes: "Paid " + PAY_FREQUENCY_NAMES[first.frequency].toLowerCase() + ". Pay period " + period.start + " to " + period.end + ". Open Payroll, then Run payroll.", kind: "payroll" });
      period = payPeriodFrom(first.frequency, shiftDate(period.end, 1));
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// ---- Jobs (called Matters for lawyers) ----
// Every invoice, expense, and drive can be tagged to a job; each job then shows money in, money
// out, profit, its budget, and (for a lawyer's retainer) what is left. Kept with the books.
function cleanJob(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id || raw.id.length > 120) return null;
  const name = String(raw.name || "").trim().slice(0, 80);
  if (!name) return null;
  const money = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
  return {
    id: raw.id, name,
    client: String(raw.client || "").trim().slice(0, 80),
    budgetMinor: money(raw.budgetMinor),
    retainerMinor: money(raw.retainerMinor),
    markupBps: Number.isSafeInteger(raw.markupBps) && raw.markupBps >= 0 && raw.markupBps <= 10000 ? raw.markupBps : 0,
    status: raw.status === "closed" ? "closed" : "open",
    created: ISO_DATE.test(raw.created) ? raw.created : ""
  };
}

function cleanJobs(raw) {
  const seen = {};
  return (Array.isArray(raw) ? raw : []).map(cleanJob).filter((j) => {
    if (!j || seen[j.id]) return false;
    seen[j.id] = true;
    return true;
  }).slice(0, 2000);
}

function mergeJobs(mine, theirs) {
  return cleanJobs(unionById(mine, theirs));
}

function newJob(fields, today) {
  const f = fields || {};
  return cleanJob(Object.assign({}, f, { id: uniqueId("job"), status: "open", created: today || todayIso() }));
}

function openJobs(jobs) {
  return cleanJobs(jobs).filter((j) => j.status === "open");
}

// Money in, money out, and what is left, for one job. Drafts are not billed yet.
function jobSummary(job, docs, transactions) {
  const invoices = (docs || []).filter((d) => d && d.type === "invoice" && d.jobId === job.id && !d.closed && ISSUED_STORED.indexOf(d.stored) !== -1);
  const calcs = invoices.map((d) => calculateDocument(d)).filter((c) => c.ok);
  const billedMinor = calcs.reduce((sum, c) => sum + c.totalMinor, 0);
  // Tax collected belongs to the tax office, not the business: profit is worked out before tax.
  const netBilledMinor = calcs.reduce((sum, c) => sum + c.totalMinor - c.taxMinor - (c.shippingTaxMinor || 0), 0);
  const paidMinor = invoices.reduce((sum, d) => sum + (Number.isSafeInteger(d.paidMinor) ? d.paidMinor : 0), 0);
  const costs = (transactions || []).filter((t) => t && t.kind === "out" && t.jobId === job.id && Number.isSafeInteger(t.amountMinor));
  const costMinor = costs.reduce((sum, t) => sum + Math.abs(t.amountMinor), 0);
  const unbilled = costs.filter((t) => !t.billedDocId);
  const out = {
    invoices: invoices.length, billedMinor, netBilledMinor, paidMinor, owedMinor: Math.max(0, billedMinor - paidMinor),
    costMinor, unbilledCosts: unbilled.length, unbilledMinor: unbilled.reduce((sum, t) => sum + Math.abs(t.amountMinor), 0),
    profitMinor: netBilledMinor - costMinor,
    budgetUsedPct: job.budgetMinor ? Math.round((costMinor * 100) / job.budgetMinor) : null,
    retainerLeftMinor: job.retainerMinor ? job.retainerMinor - billedMinor : null
  };
  out.overBudget = !!job.budgetMinor && costMinor > job.budgetMinor;
  out.retainerLow = !!job.retainerMinor && out.retainerLeftMinor < Math.round(job.retainerMinor / 5);
  return out;
}

// A job's unbilled costs as invoice lines, at cost plus the job's markup (materials passed on).
function jobCostLines(job, transactions) {
  const markup = job.markupBps || 0;
  return (transactions || []).filter((t) => t && t.kind === "out" && t.jobId === job.id && !t.billedDocId && Number.isSafeInteger(t.amountMinor) && t.amountMinor !== 0)
    .map((t) => ({
      txId: t.id,
      name: String(t.name || "Materials").slice(0, 120) + (markup ? " (+" + taxPercentText(markup) + ")" : ""),
      qtyBps: 10000,
      rateMinor: divRoundHalfUp(BigInt(Math.abs(t.amountMinor)) * BigInt(10000 + markup), 10000n)
    }));
}

// ---- Setting money aside for income tax ----
// The share of this quarter's money in to keep for tax. A plain estimate the person sets; it is
// not tax advice, and the app says so.
const SET_ASIDE_DEFAULT_BPS = 2500;
function quarterBounds(today) {
  const day = today || todayIso();
  const y = Number(day.slice(0, 4));
  const q = Math.floor((Number(day.slice(5, 7)) - 1) / 3);
  const start = y + "-" + String(q * 3 + 1).padStart(2, "0") + "-01";
  return { start, end: shiftDate(addMonths(start, 3), -1) };
}

function taxSetAside(transactions, today, bps) {
  const rate = Number.isSafeInteger(bps) && bps >= 0 && bps <= 6000 ? bps : SET_ASIDE_DEFAULT_BPS;
  const { start, end } = quarterBounds(today);
  const inMinor = (transactions || []).filter((t) => t && t.kind === "in" && Number.isSafeInteger(t.amountMinor) && t.date >= start && t.date <= end)
    .reduce((sum, t) => sum + Math.abs(t.amountMinor), 0);
  return { start, end, bps: rate, inMinor, setAsideMinor: divRoundHalfUp(BigInt(inMinor) * BigInt(rate), 10000n) };
}

// When income tax payments fall due, for the countries where they are fixed dates every year.
const TAX_DUE_DATES = {
  US: { name: "Estimated tax payment (IRS Form 1040-ES)", dates: ["01-15", "04-15", "06-15", "09-15"] },
  CA: { name: "Income tax instalment (CRA)", dates: ["03-15", "06-15", "09-15", "12-15"] },
  GB: { name: "Self Assessment payment (HMRC)", dates: ["01-31", "07-31"] },
  AU: { name: "Quarterly BAS due (ATO)", dates: ["02-28", "04-28", "07-28", "10-28"] }
};

function taxDueEntries(country, today, count) {
  const row = TAX_DUE_DATES[country];
  if (!row) return [];
  const day = today || todayIso();
  const y = Number(day.slice(0, 4));
  const all = [];
  [y, y + 1].forEach((year) => row.dates.forEach((md) => { const d = year + "-" + md; if (d >= day) all.push(d); }));
  return all.sort().slice(0, count || 2).map((date) => ({ id: "tax-" + country + "-" + date, date, days: 1, title: row.name, notes: "A due date from Simple Accountz. If it falls on a weekend or holiday it may move; check with your tax office.", kind: "tax" }));
}

// ---- Paying people back (HR, and anyone who bought something for the business) ----
function reimbursementsOwed(transactions) {
  const owed = (transactions || []).filter((t) => t && t.kind === "out" && t.reimburse && t.reimburse.status === "owed" && Number.isSafeInteger(t.amountMinor));
  const byPerson = {};
  owed.forEach((t) => { const who = String(t.reimburse.to || "Someone").slice(0, 80); byPerson[who] = (byPerson[who] || 0) + Math.abs(t.amountMinor); });
  return { items: owed, totalMinor: owed.reduce((sum, t) => sum + Math.abs(t.amountMinor), 0), byPerson };
}

function cleanBudgets(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  return { business: cleanBudget(value.business), personal: cleanBudget(value.personal) };
}

// Two devices' budgets: every limit and goal from both, this device's winning where they disagree.
function mergeBudgets(mine, theirs) {
  const a = cleanBudgets(mine);
  const b = cleanBudgets(theirs);
  const one = (x, y) => cleanBudget({ limits: Object.assign({}, y.limits, x.limits), goals: unionById(x.goals, y.goals), items: unionById(x.items, y.items),
    scores: unionById(x.scores || [], y.scores || []), history: (y.history || []).concat(x.history || []) });
  return { business: one(a.business, b.business), personal: one(a.personal, b.personal) };
}

function daysInMonthOf(date) {
  const parts = date.split("-").map(Number);
  return new Date(Date.UTC(parts[0], parts[1], 0)).getUTCDate();
}

// Spending this month against the limits: how much is used, what is left, and where each line is heading.
function budgetStatus(transactions, budget, today, currency, kind) {
  const limits = (budget && budget.limits) || {};
  const start = today.slice(0, 8) + "01";
  const day = Number(today.slice(8, 10));
  const days = daysInMonthOf(today);
  const spent = {};
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency || tx.date < start || tx.date > today) return;
    const name = categoryOf(tx, kind);
    spent[name] = (spent[name] || 0) + tx.amountMinor;
  });
  const names = Object.keys(limits).concat(Object.keys(spent).filter((name) => !(name in limits)));
  const rows = names.map((name) => {
    const limit = limits[name] || 0;
    const used = spent[name] || 0;
    // Rent, insurance, and utilities arrive in lumps, so they are not projected from the pace.
    const projected = FIXED_CATEGORIES.indexOf(name) !== -1 ? used : Math.round(used / Math.max(1, day) * days);
    let status = "ok";
    if (limit) status = used > limit ? "over" : (FIXED_CATEGORIES.indexOf(name) !== -1 ? "ok" : (projected > limit * 1.05 || used > limit * 0.85 ? "watch" : "ok"));
    return { name, limit, spent: used, left: limit - used, pct: limit ? Math.round(used / limit * 100) : 0, projected, status, flexible: FLEXIBLE_CATEGORIES.indexOf(name) !== -1, budgeted: !!limit };
  }).sort((a, b) => (b.spent - a.spent) || (b.limit - a.limit));
  const totalLimit = Object.keys(limits).reduce((sum, name) => sum + limits[name], 0);
  const totalSpent = rows.reduce((sum, row) => sum + row.spent, 0);
  const budgetedSpent = rows.filter((row) => row.budgeted).reduce((sum, row) => sum + row.spent, 0);
  return {
    month: today.slice(0, 7), day, days, daysLeft: days - day, totalLimit, totalSpent, budgetedSpent,
    projected: rows.reduce((sum, row) => sum + row.projected, 0), rows, hasBudget: totalLimit > 0,
    // What can still be spent per day without going over the whole budget.
    perDayLeft: totalLimit ? Math.max(0, Math.floor((totalLimit - budgetedSpent) / Math.max(1, days - day + 1))) : 0
  };
}

function roundUpTo(minor, step) { return Math.ceil(minor / step) * step; }

// A budget worked out from what was actually spent: the average of the last three months
// (this month's pace if there is less history), with a small trim on things people can cut.
function suggestBudget(transactions, today, currency, kind) {
  const totals = {};
  const monthsSeen = {};
  const thisMonth = today.slice(0, 7);
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency) return;
    const key = tx.date.slice(0, 7);
    if (key >= thisMonth) return;
    if (key < monthStart(today, 3).slice(0, 7)) return;
    const name = categoryOf(tx, kind);
    totals[name] = (totals[name] || 0) + tx.amountMinor;
    monthsSeen[key] = true;
  });
  let months = Object.keys(monthsSeen).length;
  if (!months) {
    // No finished months yet: use this month's pace.
    const day = Math.max(1, Number(today.slice(8, 10)));
    const days = daysInMonthOf(today);
    (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
      if (tx.kind !== "out" || tx.currency !== currency || tx.date.slice(0, 7) !== thisMonth) return;
      const name = categoryOf(tx, kind);
      totals[name] = (totals[name] || 0) + Math.round(tx.amountMinor / day * days);
    });
    months = 1;
  }
  const limits = {};
  Object.keys(totals).forEach((name) => {
    let avg = totals[name] / months;
    if (FLEXIBLE_CATEGORIES.indexOf(name) !== -1) avg *= 0.92;
    const rounded = roundUpTo(Math.round(avg), avg >= 50000 ? 2500 : 500);
    if (rounded > 0) limits[name] = rounded;
  });
  return limits;
}

// Charges that come back: the same name, about the same amount, in two or more different months.
function findRecurring(transactions, currency) {
  const groups = {};
  (Array.isArray(transactions) ? transactions : []).forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency || tx.mileage) return;
    const key = String(tx.name || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 14);
    if (key.length < 3) return;
    (groups[key] = groups[key] || []).push(tx);
  });
  const found = [];
  Object.keys(groups).forEach((key) => {
    const list = groups[key].sort((a, b) => (a.date < b.date ? -1 : 1));
    const months = {};
    list.forEach((tx) => { months[tx.date.slice(0, 7)] = tx; });
    const keys = Object.keys(months).sort();
    if (keys.length < 2) return;
    const amounts = keys.map((k) => months[k].amountMinor);
    const avg = amounts.reduce((a, b) => a + b, 0) / amounts.length;
    if (amounts.some((a) => Math.abs(a - avg) > avg * 0.05)) return;
    // Rent, insurance, and utilities repeat, but they are not things to cancel.
    if (/rent|mortgage|landlord|insurance|electric|water|sewer|gas bill|internet|phone|hoa/i.test(months[keys[0]].name)) return;
    found.push({ name: months[keys[keys.length - 1]].name, monthlyMinor: Math.round(avg), count: keys.length, last: months[keys[keys.length - 1]].date });
  });
  return found.sort((a, b) => b.monthlyMinor - a.monthlyMinor);
}

// ---- Smart money: a small forecasting and anomaly engine over a person's own transactions ----
// Everything here runs on the device from the books it is given: a day-by-day spending forecast
// that knows which weekdays you spend on and which bills are still to come, charges that are far
// out of character for the place they came from (a robust median-and-spread test, so one big
// purchase does not hide the next), likely double charges, subscriptions that quietly cost more,
// and a 0-100 money health score with the reason for every point.
function smartKey(name) {
  return String(name || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 14);
}

function smartMoney(transactions, today, currency, kind, budget) {
  const day = isIso(today) ? today : todayIso();
  const cur = currency || "USD";
  const isPersonal = kind === "personal";
  const txs = (Array.isArray(transactions) ? transactions : []).filter((tx) => tx && tx.currency === cur
    && Number.isSafeInteger(tx.amountMinor) && tx.amountMinor > 0 && isIso(tx.date) && tx.date <= day && !tx.mileage);
  const outs = txs.filter((tx) => tx.kind === "out");
  const ins = txs.filter((tx) => tx.kind === "in");
  const monthKey = day.slice(0, 7);
  const dom = Number(day.slice(8, 10));
  const dim = daysInMonthOf(day);
  const sum = (list) => list.reduce((total, tx) => total + tx.amountMinor, 0);

  // What repeats every month (once a month, near the same amount), and when it next lands.
  const groups = {};
  outs.forEach((tx) => { const k = smartKey(tx.name); if (k.length >= 3) (groups[k] = groups[k] || []).push(tx); });
  const series = findRecurring(txs, cur);
  const billKeys = {};
  const monthly = [];
  Object.keys(groups).forEach((k) => {
    const list = groups[k].slice().sort((a, b) => (a.date < b.date ? -1 : 1));
    const months = {};
    list.forEach((tx) => { months[tx.date.slice(0, 7)] = (months[tx.date.slice(0, 7)] || 0) + 1; });
    const keys = Object.keys(months);
    if (keys.length < 2 || keys.some((m) => months[m] > 1)) return;
    const med = medianMinor(list.map((tx) => tx.amountMinor));
    if (list.some((tx) => Math.abs(tx.amountMinor - med) > med * 0.4)) return;
    const last = list[list.length - 1];
    billKeys[k] = true;
    monthly.push({ name: last.name, amountMinor: last.amountMinor, dayOfMonth: Number(last.date.slice(8, 10)), paidThisMonth: last.date.slice(0, 7) === monthKey });
  });
  const upcoming = monthly.filter((b) => !b.paidThisMonth && b.dayOfMonth > dom && b.dayOfMonth <= dim)
    .map((b) => ({ name: b.name, amountMinor: b.amountMinor, date: monthKey + "-" + String(b.dayOfMonth).padStart(2, "0") }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const upcomingMinor = upcoming.reduce((total, b) => total + b.amountMinor, 0);

  // The forecast: spending so far, plus each remaining day at what that weekday usually costs.
  const spentMonth = sum(outs.filter((tx) => tx.date.slice(0, 7) === monthKey));
  const windowStart = shiftDate(day, -56);
  const everyday = outs.filter((tx) => tx.date >= windowStart && tx.date < day && !billKeys[smartKey(tx.name)]);
  // Recent weeks count more than old ones (the weight halves every four weeks), and each weekday keeps
  // its own average and spread, so the forecast follows habits as they change and says how sure it is.
  const dayTotals = {};
  everyday.forEach((tx) => { dayTotals[tx.date] = (dayTotals[tx.date] || 0) + tx.amountMinor; });
  const wSum = [0, 0, 0, 0, 0, 0, 0];
  const wMean = [0, 0, 0, 0, 0, 0, 0];
  const wVar = [0, 0, 0, 0, 0, 0, 0];
  const samples = [[], [], [], [], [], [], []];
  for (let i = 1; i <= 56; i++) {
    const date = shiftDate(day, -i);
    const w = weekdayOf(date);
    samples[w].push({ x: dayTotals[date] || 0, weight: Math.pow(0.5, (i - 1) / 28) });
  }
  samples.forEach((list, w) => {
    list.forEach((o) => { wSum[w] += o.weight; wMean[w] += o.weight * o.x; });
    wMean[w] = wSum[w] ? wMean[w] / wSum[w] : 0;
    list.forEach((o) => { wVar[w] += o.weight * (o.x - wMean[w]) * (o.x - wMean[w]); });
    wVar[w] = wSum[w] ? wVar[w] / wSum[w] : 0;
  });
  const firstDay = outs.length ? outs.reduce((min, tx) => (tx.date < min ? tx.date : min), day) : day;
  const historyDays = daysBetween(firstDay, day) + 1;
  let restEveryday = 0;
  let restVar = 0;
  for (let d = dom + 1; d <= dim; d++) {
    const w = weekdayOf(monthKey + "-" + String(d).padStart(2, "0"));
    restEveryday += Math.round(wMean[w]);
    restVar += wVar[w];
  }
  // An 80% range for the days still to come (independent days: the spreads add as variances).
  const spread = Math.round(1.28 * Math.sqrt(restVar));
  let projectedMinor;
  let confidence = "good";
  if (historyDays < 21) {
    // Too little history for weekday habits: use the plain pace.
    projectedMinor = Math.round(spentMonth / Math.max(1, dom) * dim);
    confidence = "low";
  } else {
    projectedMinor = spentMonth + restEveryday + upcomingMinor;
  }
  // What comes in: the usual month (middle of the last three full months), or this month so far.
  const byMonth = {};
  ins.forEach((tx) => { const k = tx.date.slice(0, 7); byMonth[k] = (byMonth[k] || 0) + tx.amountMinor; });
  const pastMonths = Object.keys(byMonth).filter((k) => k < monthKey).sort().slice(-3).map((k) => byMonth[k]);
  const incomeSoFar = byMonth[monthKey] || 0;
  // Steady pay is planned on at its usual size; uneven pay is planned on cautiously, at its lowest recent month.
  let incomeSteady = true;
  let usualIncome = pastMonths.length ? medianMinor(pastMonths) : 0;
  if (pastMonths.length >= 3) {
    const mean = pastMonths.reduce((a, b) => a + b, 0) / pastMonths.length;
    const sd = Math.sqrt(pastMonths.reduce((a, b) => a + (b - mean) * (b - mean), 0) / pastMonths.length);
    if (mean > 0 && sd / mean > 0.25) { incomeSteady = false; usualIncome = Math.min.apply(null, pastMonths); }
  }
  const expectedIncomeMinor = Math.max(incomeSoFar, usualIncome);
  const daysLeft = dim - dom + 1;
  const freeMinor = expectedIncomeMinor ? expectedIncomeMinor - spentMonth - upcomingMinor : null;
  const forecast = {
    spentMinor: spentMonth, projectedMinor, confidence, lowMinor: Math.max(spentMonth, projectedMinor - (confidence === "low" ? 0 : spread)), highMinor: projectedMinor + (confidence === "low" ? 0 : spread), incomeSteady, upcoming, upcomingMinor, expectedIncomeMinor, daysLeft,
    freeMinor, perDayMinor: freeMinor == null ? null : Math.max(0, Math.floor(freeMinor / daysLeft))
  };

  // Unusual charges: far above what that place usually charges you.
  const recentFrom = shiftDate(day, -14);
  const unusual = [];
  Object.keys(groups).forEach((k) => {
    const list = groups[k].slice().sort((a, b) => (a.date < b.date ? -1 : 1));
    list.filter((tx) => tx.date >= recentFrom).forEach((tx) => {
      const before = list.filter((o) => o !== tx && o.date <= tx.date).map((o) => o.amountMinor);
      if (before.length < 3) return;
      const med = medianMinor(before);
      const mad = medianMinor(before.map((a) => Math.abs(a - med)));
      const scale = Math.max(mad * 1.4826, med * 0.15, 100);
      if (tx.amountMinor >= 2000 && tx.amountMinor >= med * 1.5 && tx.amountMinor > med + 3.5 * scale) {
        unusual.push({ id: tx.id || "", name: tx.name, date: tx.date, amountMinor: tx.amountMinor, usualMinor: med });
      }
    });
  });
  unusual.sort((a, b) => (a.date < b.date ? 1 : -1));

  // Possible double charges: the same place and amount, within two days of each other.
  const dupFrom = shiftDate(day, -30);
  const duplicates = [];
  const seenPair = {};
  const recentOuts = outs.filter((tx) => tx.date >= dupFrom && tx.amountMinor >= 500).sort((a, b) => (a.date < b.date ? -1 : 1));
  recentOuts.forEach((tx, i) => {
    const k = smartKey(tx.name);
    if (k.length < 3) return;
    for (let j = i + 1; j < recentOuts.length; j++) {
      const other = recentOuts[j];
      if (daysBetween(tx.date, other.date) > 2) break;
      if (smartKey(other.name) !== k || other.amountMinor !== tx.amountMinor || billKeys[k]) continue;
      const mark = k + tx.amountMinor + tx.date;
      if (seenPair[mark]) continue;
      seenPair[mark] = true;
      duplicates.push({ name: tx.name, amountMinor: tx.amountMinor, dates: [tx.date, other.date] });
    }
  });

  // A monthly charge that went up: the latest is 5%+ above a steady earlier amount.
  const priceChanges = [];
  Object.keys(groups).forEach((k) => {
    const byMon = {};
    groups[k].forEach((tx) => { byMon[tx.date.slice(0, 7)] = tx; });
    const months = Object.keys(byMon).sort();
    if (months.length < 3 || !billKeys[k]) return;
    const c = byMon[months[months.length - 1]];
    const b = byMon[months[months.length - 2]];
    const a = byMon[months[months.length - 3]];
    if (Math.abs(a.amountMinor - b.amountMinor) > b.amountMinor * 0.05) return;
    if (c.amountMinor >= b.amountMinor * 1.05 && c.amountMinor - b.amountMinor >= 50 && c.date >= shiftDate(day, -45)) {
      priceChanges.push({ name: c.name, fromMinor: b.amountMinor, toMinor: c.amountMinor, date: c.date });
    }
  });

  const subscriptions = series.map((s) => ({ name: s.name, monthlyMinor: s.monthlyMinor, yearlyMinor: s.monthlyMinor * 12, last: s.last }));
  const subscriptionsYearlyMinor = subscriptions.reduce((total, s) => total + s.yearlyMinor, 0);

  // The health score: four things that matter, each with its own reason.
  const from90 = shiftDate(day, -89);
  const in90 = sum(ins.filter((tx) => tx.date >= from90));
  const out90 = sum(outs.filter((tx) => tx.date >= from90));
  const parts = [];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  if (in90 > 0) {
    const rate = (in90 - out90) / in90;
    parts.push({ id: "saving", name: isPersonal ? "Saving" : "Keeping profit", max: 40, points: Math.round(clamp(rate / 0.2, 0, 1) * 40),
      note: rate >= 0.2 ? "You kept " + Math.round(rate * 100) + "% of what came in over 90 days." : rate > 0 ? "You kept " + Math.round(rate * 100) + "% of what came in. Aiming for 20% earns full points." : "You spent more than came in over the last 90 days." });
  } else {
    parts.push({ id: "saving", name: isPersonal ? "Saving" : "Keeping profit", max: 40, points: 20, note: "Add your income so this can be scored." });
  }
  const status = budgetStatus(txs, budget, day, cur, kind);
  if (status.hasBudget && status.totalLimit) {
    const ratio = status.projected / status.totalLimit;
    parts.push({ id: "budget", name: "Staying in budget", max: 25, points: Math.round(clamp(1 - Math.max(0, ratio - 1) * 2, 0, 1) * 25),
      note: ratio <= 1 ? "You are on pace to finish the month inside your budget." : "You are on pace to be " + Math.round((ratio - 1) * 100) + "% over your budget." });
  } else {
    parts.push({ id: "budget", name: "Staying in budget", max: 25, points: 12, note: "Set a budget to be scored on it." });
  }
  const weekly = [];
  for (let w = 0; w < 8; w++) {
    const end = shiftDate(day, -7 * w);
    const start = shiftDate(day, -7 * w - 6);
    weekly.push(sum(outs.filter((tx) => tx.date >= start && tx.date <= end && !billKeys[smartKey(tx.name)])));
  }
  if (historyDays >= 28) {
    const mean = weekly.reduce((a, b) => a + b, 0) / weekly.length;
    const sd = Math.sqrt(weekly.reduce((a, b) => a + (b - mean) * (b - mean), 0) / weekly.length);
    const cv = mean > 0 ? sd / mean : 0;
    parts.push({ id: "steady", name: "Steady spending", max: 15, points: Math.round(clamp(1 - cv, 0, 1) * 15),
      note: cv < 0.3 ? "Your spending is steady from week to week." : "Your weekly spending jumps around, which makes it hard to plan." });
  } else {
    parts.push({ id: "steady", name: "Steady spending", max: 15, points: 8, note: "Needs about four weeks of spending to score." });
  }
  const goals = cleanBudget(budget).goals;
  if (goals.length) {
    const pct = goals.reduce((total, g) => total + Math.min(100, Math.round(g.savedMinor / g.targetMinor * 100)), 0) / goals.length;
    parts.push({ id: "goals", name: "Goals", max: 20, points: Math.round(pct / 100 * 20), note: "Your goals are " + Math.round(pct) + "% funded on average." });
  } else {
    parts.push({ id: "goals", name: "Goals", max: 20, points: 10, note: "Add a savings goal to be scored on it." });
  }
  const score = clamp(parts.reduce((total, p) => total + p.points, 0), 0, 100);
  const health = { score, label: score >= 80 ? "Strong" : score >= 60 ? "Steady" : score >= 40 ? "Needs attention" : "Stretched", parts };

  // Where the money went in the last 30 days, set against the 30 before.
  const lastFrom = shiftDate(day, -29);
  const prevFrom = shiftDate(day, -59);
  const lastOuts = outs.filter((tx) => tx.date >= lastFrom);
  const prevOuts = outs.filter((tx) => tx.date >= prevFrom && tx.date < lastFrom);
  const catTotals = {};
  const catPrev = {};
  lastOuts.forEach((tx) => { const c = categoryOf(tx, kind); catTotals[c] = (catTotals[c] || 0) + tx.amountMinor; });
  prevOuts.forEach((tx) => { const c = categoryOf(tx, kind); catPrev[c] = (catPrev[c] || 0) + tx.amountMinor; });
  const categories = Object.keys(catTotals).map((name) => ({ name, minor: catTotals[name], prevMinor: catPrev[name] || 0,
    changePct: catPrev[name] ? Math.round((catTotals[name] - catPrev[name]) / catPrev[name] * 100) : null })).sort((a, b) => b.minor - a.minor).slice(0, 6);
  const merchTotals = {};
  lastOuts.forEach((tx) => { const k = smartKey(tx.name); if (k.length < 3) return; const m = merchTotals[k] || (merchTotals[k] = { name: tx.name, minor: 0, count: 0 }); m.minor += tx.amountMinor; m.count += 1; });
  const merchants = Object.keys(merchTotals).map((k) => merchTotals[k]).sort((a, b) => b.minor - a.minor).slice(0, 5);
  // Small wins: how much rounding every purchase up to the next whole unit would have set aside, and
  // how many of the last 30 days had no spending at all.
  const unit = unitMinor(cur);
  const roundUpMinor = lastOuts.reduce((total, tx) => total + ((unit - (tx.amountMinor % unit)) % unit), 0);
  const spentDays = {};
  lastOuts.forEach((tx) => { spentDays[tx.date] = true; });
  const trackedDays = Math.min(30, historyDays);
  const trends = { last30Minor: sum(lastOuts), prev30Minor: sum(prevOuts), categories, merchants, roundUpMinor, noSpendDays: Math.max(0, trackedDays - Object.keys(spentDays).length), trackedDays };

  return { today: day, currency: cur, trends, forecast, unusual: unusual.slice(0, 10), duplicates: duplicates.slice(0, 10), priceChanges: priceChanges.slice(0, 10), subscriptions, subscriptionsYearlyMinor, health };
}

// ---- Net worth, debt payoff, and the emergency fund: what you own and owe, kept by hand with the
// budget (so it syncs and merges the same way), and worked out on the device. ----
const OWNED_PRESETS = [
  { id: "home", name: "Home", kind: "asset" },
  { id: "vehicle", name: "Vehicle", kind: "asset" },
  { id: "retirement", name: "Retirement", kind: "asset" },
  { id: "savings", name: "Savings", kind: "cash" },
  { id: "student", name: "Student loan", kind: "debt" }
];
function ownedPreset(id) {
  const found = OWNED_PRESETS.find((row) => row.id === id);
  return found ? { id: found.id, name: found.name, kind: found.kind } : null;
}

const NET_KINDS = ["cash", "asset", "debt"];
function cleanNetItems(raw) {
  const out = [];
  (Array.isArray(raw) ? raw : []).slice(0, 200).forEach((item) => {
    if (!item || typeof item.id !== "string" || typeof item.name !== "string" || NET_KINDS.indexOf(item.kind) === -1) return;
    const name = item.name.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 60);
    if (!name || !Number.isSafeInteger(item.balanceMinor) || item.balanceMinor < 0 || item.balanceMinor >= 1e12) return;
    const apr = Number.isSafeInteger(item.aprBps) && item.aprBps >= 0 && item.aprBps <= 10000 ? item.aprBps : 0;
    const min = Number.isSafeInteger(item.minMinor) && item.minMinor >= 0 && item.minMinor < 1e12 ? item.minMinor : 0;
    const limit = Number.isSafeInteger(item.limitMinor) && item.limitMinor > 0 && item.limitMinor < 1e12 ? item.limitMinor : 0;
    const clean = { id: item.id.slice(0, 60), name, kind: item.kind, balanceMinor: item.balanceMinor, aprBps: item.kind === "debt" ? apr : 0, minMinor: item.kind === "debt" ? min : 0, limitMinor: item.kind === "debt" ? limit : 0 };
    // A saved rate for a linked account: its balance always comes from the bank, never from here.
    if (typeof item.linkId === "string" && item.linkId) clean.linkId = item.linkId.slice(0, 80);
    if (item.linked === true) clean.linked = true;
    out.push(clean);
  });
  return out;
}

// Linked bank, card, and loan accounts as net-worth lines, in one currency: cards, loans, and mortgages
// are owed; investment and retirement accounts are owned; an overdrawn account is owed.
function linkedNetItems(rows, currency) {
  const out = [];
  (Array.isArray(rows) ? rows : []).forEach((r) => {
    if (!r || r.id == null || r.balanceMinor == null || !Number.isFinite(Number(r.balanceMinor))) return;
    if (currency && r.currency && r.currency !== currency) return;
    const type = String(r.type || "");
    const owed = /credit|loan|mortgage/i.test(type);
    const invest = /invest|brokerage|retire|401|ira|pension/i.test(type);
    const bal = Math.round(Number(r.balanceMinor));
    const kind = owed ? (bal < 0 ? "cash" : "debt") : bal < 0 ? "debt" : invest ? "asset" : "cash";
    const name = String(r.name || "Account").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 48) + (r.mask ? " \u2022\u2022" + String(r.mask).slice(-4) : "");
    if (Math.abs(bal) >= 1e12) return;
    out.push({ id: ("link-" + String(r.id)).slice(0, 60), linkId: String(r.id).slice(0, 80), name: name.slice(0, 60), kind, balanceMinor: Math.abs(bal), aprBps: 0, minMinor: 0, limitMinor: 0, linked: true });
  });
  return out;
}

// What the person typed by hand, plus every linked account (with any rate they saved for it).
function netItemsWithLinked(items, rows, currency) {
  const manual = cleanNetItems(items);
  const saved = manual.filter((i) => i.linkId);
  const linked = linkedNetItems(rows, currency).map((l) => {
    const o = saved.find((x) => x.linkId === l.linkId);
    return o && l.kind === "debt" ? Object.assign({}, l, { aprBps: o.aprBps, minMinor: o.minMinor, limitMinor: o.limitMinor }) : l;
  });
  return manual.filter((i) => !i.linkId).concat(linked);
}

// Net worth over time: one line a day (the latest wins), the last 400 days.
function cleanNetHistory(raw) {
  const byDay = {};
  (Array.isArray(raw) ? raw : []).forEach((h) => {
    if (!h || !isIso(h.day) || !Number.isSafeInteger(h.netMinor) || Math.abs(h.netMinor) >= 1e13) return;
    byDay[h.day] = { day: h.day, netMinor: h.netMinor, assetsMinor: Number.isSafeInteger(h.assetsMinor) && h.assetsMinor >= 0 ? h.assetsMinor : 0, debtsMinor: Number.isSafeInteger(h.debtsMinor) && h.debtsMinor >= 0 ? h.debtsMinor : 0 };
  });
  return Object.keys(byDay).sort().slice(-400).map((d) => byDay[d]);
}
function recordNetWorth(history, day, items) {
  const t = netWorth(items);
  const list = cleanNetHistory(history).filter((h) => h.day !== day);
  if (!t.count || !isIso(day)) return cleanNetHistory(history);
  return cleanNetHistory(list.concat([{ day, netMinor: t.netMinor, assetsMinor: t.assetsMinor, debtsMinor: t.debtsMinor }]));
}
// The change from the closest line on or before daysBack ago, to the newest line.
function netWorthChange(history, today, daysBack) {
  const list = cleanNetHistory(history);
  if (list.length < 2 || !isIso(today)) return null;
  const from = tcAddDays(today, -daysBack);
  const before = list.filter((h) => h.day <= from);
  const start = before.length ? before[before.length - 1] : list[0];
  const end = list[list.length - 1];
  if (start.day === end.day) return null;
  return { fromDay: start.day, toDay: end.day, changeMinor: end.netMinor - start.netMinor };
}

// Credit scores the person saw on a bureau's or their bank's own site and typed in. Never pulled or guessed.
const SCORE_SOURCES = ["equifax", "experian", "transunion", "bank", "other"];
function cleanScores(raw) {
  const out = [];
  (Array.isArray(raw) ? raw : []).slice(-200).forEach((x) => {
    if (!x || typeof x.id !== "string" || !isIso(x.day) || !Number.isSafeInteger(x.score) || x.score < 250 || x.score > 900) return;
    out.push({ id: x.id.slice(0, 60), day: x.day, score: x.score, source: SCORE_SOURCES.indexOf(x.source) !== -1 ? x.source : "other",
      model: String(x.model || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40) });
  });
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}
// The usual US ranges (FICO's names). Other scoring models and countries use other ranges.
function scoreBand(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return "";
  return n >= 800 ? "Exceptional" : n >= 740 ? "Very good" : n >= 670 ? "Good" : n >= 580 ? "Fair" : "Poor";
}

function netWorth(items) {
  const list = cleanNetItems(items);
  const cashMinor = list.filter((i) => i.kind === "cash").reduce((t, i) => t + i.balanceMinor, 0);
  const otherMinor = list.filter((i) => i.kind === "asset").reduce((t, i) => t + i.balanceMinor, 0);
  const debtsMinor = list.filter((i) => i.kind === "debt").reduce((t, i) => t + i.balanceMinor, 0);
  const cards = list.filter((i) => i.kind === "debt" && i.limitMinor > 0);
  const limits = cards.reduce((t, i) => t + i.limitMinor, 0);
  const assets = cashMinor + otherMinor;
  return { cashMinor, otherMinor, assetsMinor: assets, debtsMinor, netMinor: assets - debtsMinor, count: list.length,
    // Debts as a share of what is owned, and card balances as a share of their limits (in basis points).
    debtToAssetBps: assets > 0 ? Math.round(debtsMinor / assets * 10000) : null,
    utilizationBps: limits > 0 ? Math.round(cards.reduce((t, i) => t + i.balanceMinor, 0) / limits * 10000) : null };
}

// Months to be debt-free, and the interest paid on the way, if the minimums plus a fixed extra amount
// go to the debts in a chosen order: "avalanche" (highest rate first, the least interest) or
// "snowball" (smallest balance first, the quickest wins). months is null if it never ends.
function debtPayoff(items, extraMinor, strategy) {
  const run = payoffRun(items, extraMinor, strategy);
  const base = payoffRun(items, 0, "minimums");
  const debts = cleanNetItems(items).filter((i) => i.kind === "debt" && i.balanceMinor > 0);
  return Object.assign(run, {
    minimumOnly: { months: base.months, interestMinor: base.interestMinor },
    savedMinor: run.months != null && base.months != null ? Math.max(0, base.interestMinor - run.interestMinor) : null,
    monthsSooner: run.months != null && base.months != null ? Math.max(0, base.months - run.months) : null,
    noRate: debts.filter((i) => !i.aprBps).length
  });
}
function payoffRun(items, extraMinor, strategy) {
  const extra = Number.isSafeInteger(extraMinor) && extraMinor > 0 ? extraMinor : 0;
  // A minimum the person typed is kept as it is. Without one, the usual card formula is used and
  // worked out again every month: that month's interest plus 1% of the balance, at least 25.00.
  const minimumOf = (d) => Math.min(d.balance, d.fixed || Math.max(2500, Math.round(d.balance * d.rate) + Math.ceil(d.balance * 0.01)));
  const debts = cleanNetItems(items).filter((i) => i.kind === "debt" && i.balanceMinor > 0).map((i) => ({
    name: i.name, balance: i.balanceMinor, rate: i.aprBps / 10000 / 12, fixed: i.minMinor || 0
  }));
  if (!debts.length) return { months: 0, interestMinor: 0, order: [], paidMinor: 0, timeline: [] };
  // "minimums": each debt gets only its own minimum, month by month. Any other strategy keeps paying the
  // same total every month (the first month's minimums plus the extra), so a paid-off debt's payment rolls on.
  const minimumsOnly = strategy === "minimums";
  const budget = debts.reduce((t, d) => t + minimumOf(d), 0) + extra;
  const rank = strategy === "snowball" ? (a, b) => a.balance - b.balance : (a, b) => (b.rate - a.rate) || (a.balance - b.balance);
  const order = [];
  let interest = 0;
  let paid = 0;
  let months = 0;
  const timeline = [debts.reduce((t, d) => t + d.balance, 0)];
  while (debts.some((d) => d.balance > 0) && months < 600) {
    months += 1;
    const due = debts.map((d) => (d.balance > 0 ? minimumOf(d) : 0));
    debts.forEach((d) => { if (d.balance > 0) { const add = Math.round(d.balance * d.rate); d.balance += add; interest += add; } });
    let left = minimumsOnly ? Infinity : budget;
    debts.forEach((d, n) => { if (d.balance > 0) { const pay = Math.min(d.balance, due[n], left); d.balance -= pay; left -= pay; paid += pay; } });
    if (!minimumsOnly) debts.filter((d) => d.balance > 0).sort(rank).forEach((d) => { const pay = Math.min(d.balance, left); d.balance -= pay; left -= pay; paid += pay; });
    debts.forEach((d) => { if (d.balance === 0 && order.indexOf(d.name) === -1) order.push(d.name); });
    timeline.push(debts.reduce((t, d) => t + d.balance, 0));
  }
  const done = !debts.some((d) => d.balance > 0);
  return { months: done ? months : null, interestMinor: interest, order, paidMinor: paid, timeline };
}

// How many months of ordinary spending the cash on hand would cover, against the usual 3-month target.
function emergencyFund(items, monthlySpendMinor) {
  const cash = netWorth(items).cashMinor;
  const spend = Number.isSafeInteger(monthlySpendMinor) && monthlySpendMinor > 0 ? monthlySpendMinor : 0;
  return { cashMinor: cash, monthlySpendMinor: spend, months: spend ? Math.round(cash / spend * 10) / 10 : null, targetMinor: spend * 3, shortMinor: Math.max(0, spend * 3 - cash) };
}

// ---- Credit readiness: NOT a credit score. A score comes only from a credit bureau. This is a plain
// 0-100 reading of the habits lenders look at (how much of your limits you use, late fees, how much of
// your income goes to debt, your cushion, and for a business how reliably its customers pay), worked out
// on the device from the books, with what would improve each part. ----
const CREDIT_FEE_WORDS = /late fee|late charge|late payment|overdraft|\bnsf\b|returned (?:check|payment|item)|insufficient funds/i;
function creditReadiness(input) {
  const s = input || {};
  const day = isIso(s.today) ? s.today : todayIso();
  const cur = s.currency || "USD";
  const business = s.kind !== "personal";
  const items = cleanNetItems(s.items);
  const txs = (Array.isArray(s.transactions) ? s.transactions : []).filter((tx) => tx && tx.currency === cur && Number.isSafeInteger(tx.amountMinor) && isIso(tx.date) && tx.date <= day);
  const docs = Array.isArray(s.docs) ? s.docs : [];
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const money = (minor) => formatMoney(minor, cur);
  const factors = [];
  const add = (id, name, max, points, note, tip) => factors.push({ id, name, max, points: Math.round(clamp(points, 0, max)), note, tip: tip || "" });
  const from90 = shiftDate(day, -89);
  const in90 = txs.filter((tx) => tx.kind === "in" && tx.date >= from90).reduce((t, tx) => t + tx.amountMinor, 0);
  const out90 = txs.filter((tx) => tx.kind === "out" && tx.date >= from90).reduce((t, tx) => t + tx.amountMinor, 0);
  const monthlyIncome = Math.round(in90 / 3);

  if (business) {
    const open = docs.filter((d) => isOpenInvoice(d) && d.currency === cur);
    const owed = open.reduce((t, d) => t + balanceOf(d), 0);
    const late = open.filter((d) => d.due && d.due < day).reduce((t, d) => t + balanceOf(d), 0);
    if (owed > 0) {
      const share = late / owed;
      add("customers", "Customers paying on time", 35, 35 * (1 - clamp(share / 0.5, 0, 1)), share === 0 ? "None of the " + money(owed) + " owed to you is late." : Math.round(share * 100) + "% of the " + money(owed) + " owed to you is past due.", share > 0.05 ? "Send reminders for overdue invoices and ask for deposits on big jobs." : "");
    } else {
      add("customers", "Customers paying on time", 35, 20, "No open invoices to judge this on.", "");
    }
  } else {
    const cards = items.filter((i) => i.kind === "debt" && i.limitMinor > 0);
    if (cards.length) {
      const limit = cards.reduce((t, i) => t + i.limitMinor, 0);
      const used = cards.reduce((t, i) => t + i.balanceMinor, 0);
      const u = used / limit;
      const pts = u <= 0.1 ? 35 : u <= 0.3 ? 35 - (u - 0.1) / 0.2 * 10 : u <= 0.5 ? 25 - (u - 0.3) / 0.2 * 10 : u <= 0.9 ? 15 - (u - 0.5) / 0.4 * 15 : 0;
      add("utilization", "How much of your limits you use", 35, pts, "You use " + Math.round(u * 100) + "% of " + money(limit) + " in limits.", u > 0.3 ? "Paying cards down to under 30% of their limits helps most, and under 10% is best. About " + money(Math.max(0, Math.round(used - limit * 0.3))) + " would get you under 30%." : "");
    } else {
      add("utilization", "How much of your limits you use", 35, 20, "Add your credit card limits under Net worth and debt to score this.", "Add each card as a debt with its credit limit.");
    }
  }

  const fees = txs.filter((tx) => tx.kind === "out" && tx.date >= shiftDate(day, -180) && CREDIT_FEE_WORDS.test(String(tx.name || ""))).length;
  add("fees", "Late and overdraft fees", 25, fees === 0 ? 25 : fees === 1 ? 15 : fees === 2 ? 8 : 0, fees === 0 ? "No late or overdraft fees in your records over six months." : fees + " late or overdraft fee" + (fees === 1 ? "" : "s") + " in the last six months.", fees ? "Set up automatic minimum payments and a low-balance alert so nothing is missed." : "");

  const debts = items.filter((i) => i.kind === "debt");
  const payments = debts.reduce((t, i) => t + (i.minMinor || 0), 0);
  if (!debts.length) add("load", "Debt compared with income", 20, 20, "You have no debts listed.", "");
  else if (!monthlyIncome) add("load", "Debt compared with income", 20, 10, "Add your income to score this.", "");
  else {
    const r = payments / monthlyIncome;
    add("load", "Debt compared with income", 20, r <= 0.1 ? 20 : r <= 0.2 ? 14 : r <= 0.36 ? 8 : 0, "Debt payments are about " + Math.round(r * 100) + "% of your income.", r > 0.2 ? "Lenders like debt payments under about 36% of income, and lower is better. Paying off the smallest or highest-rate debt first frees up cash." : "");
  }

  if (business) {
    const margin = in90 > 0 ? (in90 - out90) / in90 : null;
    add("margin", "Profit kept", 15, margin == null ? 5 : clamp(margin / 0.2, 0, 1) * 15, margin == null ? "Needs some income recorded to score." : "You kept " + Math.round(margin * 100) + "% of what came in over 90 days.", margin != null && margin < 0.1 ? "Lenders look for steady profit: trim costs or raise prices." : "");
  } else {
    const spend30 = txs.filter((tx) => tx.kind === "out" && tx.date >= shiftDate(day, -29)).reduce((t, tx) => t + tx.amountMinor, 0);
    const fund = emergencyFund(items, spend30);
    add("cushion", "Savings cushion", 15, fund.months == null ? 5 : clamp(fund.months / 3, 0, 1) * 15, fund.months == null ? "Add your cash and some spending to score this." : "Your cash covers about " + fund.months + " months of spending.", fund.shortMinor ? "Building " + money(fund.shortMinor) + " more reaches a 3-month cushion." : "");
  }

  const first = txs.length ? txs.reduce((m, tx) => (tx.date < m ? tx.date : m), day) : day;
  const history = daysBetween(first, day);
  add("record", "Length of your records", 5, clamp(history / 180, 0, 1) * 5, history >= 180 ? "You have six months or more of records." : "You have " + history + " days of records so far.", "");

  const score = clamp(factors.reduce((t, f) => t + f.points, 0), 0, 100);
  const tips = factors.filter((f) => f.tip && f.points < f.max * 0.8).sort((a, b) => (a.points / a.max) - (b.points / b.max)).slice(0, 3).map((f) => f.tip);
  return { score, label: score >= 80 ? "Strong" : score >= 65 ? "Good" : score >= 50 ? "Fair" : "Building", kind: business ? "business" : "personal", factors, tips };
}

// ---- QR codes, made on the device: byte mode, error correction level M (about 15% of the code can be
// damaged and still scan), versions 1 to 10 (up to 213 bytes, plenty for a link). The standard's own
// steps: data and padding, Reed-Solomon error correction in interleaved blocks, the fixed patterns, the
// zigzag placement, and the mask with the lowest penalty. ----
const QR_ECC_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const QR_BLOCKS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
function qrRawModules(ver) {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
}
function qrMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}
function qrDivisor(degree) {
  const r = new Array(degree).fill(0);
  r[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = qrMul(r[j], root);
      if (j + 1 < r.length) r[j] ^= r[j + 1];
    }
    root = qrMul(root, 0x02);
  }
  return r;
}
function qrRemainder(data, divisor) {
  const r = divisor.map(() => 0);
  data.forEach((b) => {
    const f = b ^ r.shift();
    r.push(0);
    divisor.forEach((c, i) => { r[i] ^= qrMul(c, f); });
  });
  return r;
}
function qrCode(text, forceMask) {
  const bytes = Array.from(new TextEncoder().encode(String(text == null ? "" : text)));
  let ver = 0;
  for (let v = 1; v <= 10; v++) {
    const cap = (Math.floor(qrRawModules(v) / 8) - QR_ECC_M[v] * QR_BLOCKS_M[v]) * 8;
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap) { ver = v; break; }
  }
  if (!ver) return null;
  const size = ver * 4 + 17;
  const dataLen = Math.floor(qrRawModules(ver) / 8) - QR_ECC_M[ver] * QR_BLOCKS_M[ver];
  // The data: mode, length, bytes, terminator, then padding to fill every data codeword.
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4);
  put(bytes.length, ver < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, dataLen * 8 - bits.length));
  put(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xec; bits.length < dataLen * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  // Error correction, block by block, then interleaved.
  const numBlocks = QR_BLOCKS_M[ver];
  const eccLen = QR_ECC_M[ver];
  const raw = Math.floor(qrRawModules(ver) / 8);
  const numShort = numBlocks - raw % numBlocks;
  const shortLen = Math.floor(raw / numBlocks);
  const div = qrDivisor(eccLen);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    const ecc = qrRemainder(dat, div);
    if (i < numShort) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  const codewords = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => { if (i !== shortLen - eccLen || j >= numShort) codewords.push(block[i]); });
  }
  // The fixed patterns.
  const mods = [];
  const fixed = [];
  for (let y = 0; y < size; y++) { mods.push(new Array(size).fill(false)); fixed.push(new Array(size).fill(false)); }
  const setF = (x, y, dark) => { mods[y][x] = dark; fixed[y][x] = true; };
  for (let i = 0; i < size; i++) { setF(6, i, i % 2 === 0); setF(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      const x = cx + dx, y = cy + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) setF(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const align = [];
  if (ver > 1) {
    const n = Math.floor(ver / 7) + 2;
    const step = Math.floor((ver * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
    align.push(6);
    for (let pos = size - 7; align.length < n; pos -= step) align.splice(1, 0, pos);
  }
  align.forEach((ay, i) => align.forEach((ax, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setF(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const bit = (v, i) => ((v >>> i) & 1) !== 0;
  const format = (mask) => {
    const d = mask; // level M is 00
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const b = ((d << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setF(8, i, bit(b, i));
    setF(8, 7, bit(b, 6)); setF(8, 8, bit(b, 7)); setF(7, 8, bit(b, 8));
    for (let i = 9; i < 15; i++) setF(14 - i, 8, bit(b, i));
    for (let i = 0; i < 8; i++) setF(size - 1 - i, 8, bit(b, i));
    for (let i = 8; i < 15; i++) setF(8, size - 15 + i, bit(b, i));
    setF(8, size - 8, true);
  };
  format(0);
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const b = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + i % 3, c = Math.floor(i / 3); setF(a, c, bit(b, i)); setF(c, a, bit(b, i)); }
  }
  // The codewords, in the zigzag from the bottom right.
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!fixed[y][x] && i < codewords.length * 8) { mods[y][x] = bit(codewords[i >>> 3], 7 - (i & 7)); i++; }
      }
    }
  }
  // The mask that gives the fewest confusing patterns.
  const flip = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      let inv;
      switch (mask) {
        case 0: inv = (x + y) % 2 === 0; break;
        case 1: inv = y % 2 === 0; break;
        case 2: inv = x % 3 === 0; break;
        case 3: inv = (x + y) % 3 === 0; break;
        case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: inv = (x * y) % 2 + (x * y) % 3 === 0; break;
        case 6: inv = ((x * y) % 2 + (x * y) % 3) % 2 === 0; break;
        default: inv = ((x + y) % 2 + (x * y) % 3) % 2 === 0;
      }
      if (inv && !fixed[y][x]) mods[y][x] = !mods[y][x];
    }
  };
  const penalty = () => {
    let score = 0;
    const lineScore = (get) => {
      for (let a = 0; a < size; a++) {
        let color = false, run = 0;
        const hist = [0, 0, 0, 0, 0, 0, 0];
        const addHist = (len) => { if (hist[0] === 0) len += size; hist.pop(); hist.unshift(len); };
        const count = () => {
          const n = hist[1];
          const core = n > 0 && hist[2] === n && hist[3] === n * 3 && hist[4] === n && hist[5] === n;
          return (core && hist[0] >= n * 4 && hist[6] >= n ? 1 : 0) + (core && hist[6] >= n * 4 && hist[0] >= n ? 1 : 0);
        };
        for (let b = 0; b < size; b++) {
          if (get(a, b) === color) {
            run++;
            if (run === 5) score += 3; else if (run > 5) score++;
          } else {
            addHist(run);
            if (!color) score += count() * 40;
            color = get(a, b);
            run = 1;
          }
        }
        if (color) { addHist(run); run = 0; }
        run += size;
        addHist(run);
        score += count() * 40;
      }
    };
    lineScore((a, b) => mods[a][b]);
    lineScore((a, b) => mods[b][a]);
    let dark = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (mods[y][x]) dark++;
      if (y < size - 1 && x < size - 1) {
        const c = mods[y][x];
        if (c === mods[y][x + 1] && c === mods[y + 1][x] && c === mods[y + 1][x + 1]) score += 3;
      }
    }
    const total = size * size;
    score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return score;
  };
  let best = 0, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    if (Number.isInteger(forceMask) && forceMask >= 0 && forceMask < 8 && m !== forceMask) continue;
    flip(m); format(m);
    const s = penalty();
    if (s < bestScore) { best = m; bestScore = s; }
    flip(m);
  }
  flip(best); format(best);
  return { version: ver, size, mask: best, modules: mods };
}

// The code as a picture: black squares on white with the four-square quiet border scanners need.
function qrSvg(text) {
  const qr = qrCode(text);
  if (!qr) return "";
  const n = qr.size + 8;
  let path = "";
  qr.modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += "M" + (x + 4) + " " + (y + 4) + "h1v1h-1z"; }));
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + " " + n + '" shape-rendering="crispEdges"><rect width="' + n + '" height="' + n + '" fill="#fff"/><path d="' + path + '" fill="#000"/></svg>';
}

function goalProgress(goal, today) {
  const left = Math.max(0, goal.targetMinor - goal.savedMinor);
  const pct = Math.min(100, Math.round(goal.savedMinor / goal.targetMinor * 100));
  let weeks = 0;
  if (goal.due) weeks = Math.max(0, Math.ceil((Date.parse(goal.due + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / (7 * 86400000)));
  return { left, pct, weeks, perWeek: goal.due && weeks > 0 ? Math.ceil(left / weeks) : 0, done: left === 0, late: !!goal.due && weeks === 0 && left > 0 };
}

// The coach: plain advice drawn from the numbers. Each item says what it saw, and some offer a button.
function budgetCoach(state) {
  const s = state || {};
  const kind = s.kind === "personal" ? "personal" : "business";
  const today = s.today || LEDGER_TODAY;
  const currency = s.currency || "USD";
  const txs = Array.isArray(s.transactions) ? s.transactions : [];
  const budget = cleanBudget(s.budget);
  const money = (minor) => formatMoney(minor, currency);
  const status = budgetStatus(txs, budget, today, currency, kind);
  const tips = [];
  const add = (id, level, title, detail, action) => tips.push({ id, level, title, detail, action: action || null });

  if (!status.hasBudget) {
    const spentAny = txs.some((tx) => tx.kind === "out" && tx.currency === currency);
    add("start", "tip", "Set a budget", spentAny ? "I can work one out from what you actually spend, in one tap. You can change any line." : "Add a few expenses and I will build a budget from them.", spentAny ? { op: "autoBudget", label: "Set budgets for me" } : null);
  } else {
    status.rows.filter((row) => row.budgeted && row.status === "over").forEach((row) => {
      add("over-" + row.name, "warn", row.name + " is over budget", money(row.spent) + " spent of " + money(row.limit) + ". " + (row.flexible ? "This one is easy to trim: aim to spend nothing more here this month." : "This is an essential, so it is harder to cut. If the limit was set too low, raise it to match real life."), { op: "openBudget", label: "Open budget" });
    });
    status.rows.filter((row) => row.budgeted && row.status === "watch").forEach((row) => {
      add("watch-" + row.name, "tip", row.name + " is on track to go over", "At this pace you will spend about " + money(row.projected) + " against " + money(row.limit) + ". " + (row.limit - row.spent > 0 ? "About " + money(Math.floor((row.limit - row.spent) / Math.max(1, status.daysLeft + 1))) + " a day keeps you inside it." : "It is already used up, so hold off here until next month."));
    });
    if (status.projected > status.totalLimit * 1.05 && status.totalLimit) {
      add("pace", "warn", "You are on pace to overspend", "About " + money(status.projected) + " by month end against a budget of " + money(status.totalLimit) + ". " + (status.perDayLeft > 0 ? "Spending " + money(status.perDayLeft) + " a day from here keeps you within it." : "The budget is already used up, so hold off on anything flexible until next month."));
    } else if (status.totalLimit && status.day >= 10 && status.budgetedSpent < status.totalLimit * (status.day / status.days) * 0.8) {
      add("under", "good", "You are under budget", "You have used " + money(status.budgetedSpent) + " of " + money(status.totalLimit) + ", ahead of where you need to be. The leftover could go to a goal.");
    }
    status.rows.filter((row) => !row.budgeted && row.spent >= 5000).forEach((row) => {
      add("nolimit-" + row.name, "tip", row.name + " has no limit", money(row.spent) + " spent here this month with no budget line.", { op: "setLimit", arg: row.name, amount: roundUpTo(row.spent, 500), label: "Limit it to " + money(roundUpTo(row.spent, 500)) });
    });
  }

  // A category that jumped against last month.
  const lastStart = monthStart(today, 1);
  const lastEnd = monthEnd(lastStart);
  const before = {};
  txs.forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency || tx.date < lastStart || tx.date > lastEnd) return;
    const name = categoryOf(tx, kind);
    before[name] = (before[name] || 0) + tx.amountMinor;
  });
  const sameDay = Math.min(status.day, Number(lastEnd.slice(8, 10)));
  const priorToDate = {};
  txs.forEach((tx) => {
    if (tx.kind !== "out" || tx.currency !== currency || tx.date < lastStart || tx.date > lastStart.slice(0, 8) + String(sameDay).padStart(2, "0")) return;
    const name = categoryOf(tx, kind);
    priorToDate[name] = (priorToDate[name] || 0) + tx.amountMinor;
  });
  status.rows.forEach((row) => {
    const prev = priorToDate[row.name] || 0;
    if (prev >= 2000 && row.spent > prev * 1.25 && row.spent - prev >= 3000 && status.day >= 5) {
      add("jump-" + row.name, "tip", row.name + " is up " + Math.round((row.spent - prev) / prev * 100) + "%", money(row.spent) + " so far, against " + money(prev) + " by this point last month.");
    }
  });

  // Charges that repeat every month.
  const recurring = findRecurring(txs, currency);
  if (recurring.length) {
    const total = recurring.reduce((sum, item) => sum + item.monthlyMinor, 0);
    add("recurring", "tip", recurring.length + " recurring charge" + (recurring.length === 1 ? "" : "s") + ", " + money(total) + " a month", recurring.slice(0, 5).map((item) => item.name + " " + money(item.monthlyMinor)).join(" · ") + ". Cancel anything you no longer use: " + money(total * 12) + " a year.");
  }

  // The biggest saving available, if the flexible spending were trimmed 10%.
  const flexible = status.rows.filter((row) => row.flexible && row.spent > 0);
  const flexTotal = flexible.reduce((sum, row) => sum + row.spent, 0);
  if (flexTotal >= 5000 && status.day >= 10) {
    const projectedFlex = Math.round(flexTotal / status.day * status.days);
    add("trim", "tip", "Trimming flexible spending by 10% saves " + money(Math.round(projectedFlex * 0.1)) + " a month", "That is " + money(Math.round(projectedFlex * 1.2)) + " over a year. Biggest: " + flexible.sort((a, b) => b.spent - a.spent).slice(0, 2).map((row) => row.name).join(" and ") + ".");
  }

  // Money in, for both kinds of books.
  const period = periodBreakdown(txs, "month", today, currency);
  if (period && period.inMinor > 0 && status.day >= 7) {
    const rate = Math.round(period.profitMinor / period.inMinor * 100);
    if (kind === "business") {
      if (period.profitMinor > 0) add("taxes", "tip", "Set aside for taxes", "A common rule is 25% to 30% of profit. On " + money(period.profitMinor) + " that is about " + money(Math.round(period.profitMinor * 0.27)) + " this month. This is a rule of thumb, not tax advice.");
      if (rate < 10 && period.inMinor >= 20000) add("margin", "warn", "Thin margin: you keep " + rate + "% of what comes in", "Your biggest cost is " + ((period.byCategory[0] && period.byCategory[0].name) || "expenses") + ". A price rise of 5% would add " + money(Math.round(period.inMinor * 0.05)) + " a month.");
      if (period.byCategory[0] && period.byCategory[0].share >= 45 && period.outMinor >= 20000) add("concentration", "tip", period.byCategory[0].name + " is " + period.byCategory[0].share + "% of your costs", "One category carrying that much is the first place to look for savings or a better supplier.");
    } else if (rate >= 20) add("savings", "good", "You are saving " + rate + "% of what comes in", "That is " + money(period.profitMinor) + " this month. Putting it toward a goal makes it stick.");
    else if (period.profitMinor < 0) add("deficit", "warn", "You spent " + money(-period.profitMinor) + " more than came in", "Look at the flexible categories first.");
  }

  // Business expenses with no receipt are harder to defend later.
  if (kind === "business") {
    const bare = txs.filter((tx) => tx.kind === "out" && !tx.receiptPhoto && !tx.mileage && tx.currency === currency && tx.date >= start3(today)).length;
    if (bare >= 3) add("receipts", "tip", bare + " recent expenses have no receipt", "A photo of each one keeps your deductions safe if you are ever asked. Open an expense and add it.");
  }

  // Goals.
  budget.goals.forEach((goal) => {
    const g = goalProgress(goal, today);
    if (g.done) add("goal-done-" + goal.id, "good", "Goal reached: " + goal.name, "You saved " + money(goal.targetMinor) + ". Time for the next one?");
    else if (g.late) add("goal-late-" + goal.id, "warn", goal.name + " is past its date", money(g.left) + " still to go. Move the date or add to it.");
    else if (g.perWeek) add("goal-" + goal.id, "tip", goal.name + ": save " + money(g.perWeek) + " a week", money(goal.savedMinor) + " of " + money(goal.targetMinor) + " saved, " + g.weeks + " weeks to go.");
  });
  if (!budget.goals.length && status.hasBudget) add("goal-start", "tip", "Give your savings a job", kind === "personal" ? "An emergency fund of three months of spending is a solid first goal: about " + money(status.totalLimit * 3) + "." : "A cash cushion of two months of costs protects the business: about " + money(status.totalLimit * 2) + ".", { op: "newGoal", label: "Add a goal" });

  const order = { warn: 0, tip: 1, good: 2 };
  return tips.sort((a, b) => order[a.level] - order[b.level]);
}

function start3(today) { return monthStart(today, 2); }

// Can a purchase fit? Against what is left in the whole budget, and the flexible categories.
function canAfford(transactions, budget, today, currency, kind, amountMinor) {
  const status = budgetStatus(transactions, budget, today, currency, kind);
  if (!status.hasBudget) return { known: false, status };
  const left = status.totalLimit - status.budgetedSpent;
  return { known: true, fits: amountMinor <= left, left, after: left - amountMinor, status, perDayAfter: Math.max(0, Math.floor((left - amountMinor) / Math.max(1, status.daysLeft + 1))) };
}

// ---- Plans: what each one includes, when the free plan runs out, and how to say so ----
// One place for every limit, so changing what Free gets is a one-line edit.
const PLAN_ORDER = ["free", "essentials", "plus", "premium"];
const PLAN_NAMES = { free: "Free", essentials: "Essentials", plus: "Plus", premium: "Premium", owner: "Owner" };
const PLAN_LIMITS = {
  free: { scans: 8, budgetLines: 4, goals: 1, tips: 2, chartMonths: 3, questions: 8, exportBooks: false, jobs: 2, jobBilling: false },
  essentials: { scans: 40, budgetLines: 8, goals: 3, tips: 5, chartMonths: 6, questions: 40, exportBooks: true, jobs: 10, jobBilling: false },
  plus: { scans: 200, budgetLines: 99, goals: 10, tips: 99, chartMonths: 12, questions: 999, exportBooks: true, jobs: 999, jobBilling: true },
  premium: { scans: 9999, budgetLines: 99, goals: 20, tips: 99, chartMonths: 12, questions: 9999, exportBooks: true, jobs: 9999, jobBilling: true },
  // The owner's own account: everything Premium has, without limits, plus the admin area.
  owner: { scans: Infinity, budgetLines: Infinity, goals: Infinity, tips: Infinity, chartMonths: 12, questions: Infinity, exportBooks: true, jobs: Infinity, jobBilling: true }
};
// Extras that can be bought on their own, once store purchases are connected.
const ADDONS = [
  { id: "scanpack", name: "Receipt scan pack", detail: "50 more auto-filled receipts and invoices", minor: 299, product: "com.simpleaccountz.app.scanpack50" },
  { id: "taxpass", name: "Tax-season pass", detail: "30 days of spreadsheet, CSV, and accounting exports", minor: 499, product: "com.simpleaccountz.app.taxpass30" },
  { id: "coachpass", name: "Budget coach pass", detail: "30 days of the full coach, goals, and 12-month charts", minor: 399, product: "com.simpleaccountz.app.coachpass30" }
];

function planLimits(tier) { return PLAN_LIMITS[tier] || PLAN_LIMITS.free; }

// Can this tier do it? `used` is how many have been used (or how many exist, for budget lines and goals).
// When it cannot, `need` is the cheapest plan that can.
function planGate(tier, feature, used, extra) {
  if (tier === "owner") return { ok: true, limit: Infinity, need: "owner" };
  const have = planLimits(tier);
  const bonus = Number(extra) || 0;
  const allowedAt = (name) => {
    const limits = planLimits(name);
    return typeof limits[feature] === "boolean" ? limits[feature] : (used || 0) < limits[feature] + bonus;
  };
  if (allowedAt(tier)) return { ok: true, limit: typeof have[feature] === "boolean" ? 0 : have[feature] + bonus, need: tier };
  const need = PLAN_ORDER.filter((name) => PLAN_ORDER.indexOf(name) > PLAN_ORDER.indexOf(tier) && allowedAt(name))[0] || "premium";
  return { ok: false, limit: typeof have[feature] === "boolean" ? 0 : have[feature] + bonus, need };
}

// Two months free on the annual price, worked out from the real prices.
function annualSaving(tier) {
  const price = PLAN_MINOR[tier];
  if (!price) return { minor: 0, months: 0 };
  const minor = price.monthly * 12 - price.annual;
  return { minor, months: Math.round(minor / price.monthly * 10) / 10 };
}

function trialDaysLeft(plan, at) {
  if (!plan || plan.source !== "trial" || !plan.until) return 0;
  return Math.max(0, Math.ceil((plan.until - at) / 86400000));
}

// What to tell someone who has hit a limit. Each message says what they hit, what they get, and what it costs.
function upgradeCopy(reason, context) {
  const c = context || {};
  const plus = PLAN_MINOR.plus;
  const price = formatMoney(plus.monthly, "USD") + " a month";
  const copy = {
    scans: {
      title: "You have used your " + (c.limit || 8) + " free auto-fills this month",
      body: "Your photos are still saved, and you can type the details yourself. Plus reads receipts and invoices for you, up to " + planLimits("plus").scans + " a month.",
      bullets: ["Auto-fill from every receipt and invoice", "A full budget with goals and the whole coach", "Spreadsheet and accounting exports"]
    },
    jobs: {
      title: "More jobs are on " + (c.need === "essentials" ? "Essentials" : "Plus"),
      body: "You have " + (c.limit || 2) + " open jobs on Free. Track every job's billed, costs, and profit with a paid plan, or close a finished job to make room.",
      bullets: ["Profit for every job and matter", "Bill materials at cost plus your markup", "Retainer balances with a low-balance warning"]
    },
    jobBilling: {
      title: "Bill a job's costs in one tap with Plus",
      body: "Plus turns a job's receipts into an invoice at cost plus your markup, with the tax worked out, and marks them billed so nothing is charged twice.",
      bullets: ["Materials billed at cost plus markup", "Tax filled in for you", "Nothing billed twice"]
    },
    budgetLines: {
      title: "A fuller budget is on Plus",
      body: "Free covers your " + (c.limit || 4) + " biggest lines. Plus lets you budget every category, so nothing slips by.",
      bullets: ["A line for every category", "Up to " + planLimits("plus").goals + " savings goals", "The full coach, not just the top " + planLimits("free").tips + " tips"]
    },
    goals: {
      title: "More savings goals are on Plus",
      body: "Free keeps " + (c.limit || 1) + " goal. Plus keeps " + planLimits("plus").goals + ", each with a weekly amount worked out for you.",
      bullets: ["Up to " + planLimits("plus").goals + " goals", "A weekly amount for each", "The full coach"]
    },
    tips: {
      title: (c.hidden || "More") + " more insight" + (c.hidden === 1 ? "" : "s") + " waiting",
      body: "Free shows the top " + (c.limit || 2) + ". Plus shows everything the coach found, including recurring charges, month-on-month jumps, and what to set aside for taxes.",
      bullets: ["Every insight, every month", "Recurring charges and where to cut", "Savings and tax set-aside guidance"]
    },
    questions: {
      title: "You have used your " + (c.limit || 8) + " free questions this month",
      body: "Plus answers as many questions about your books as you like, and the answers use your whole history.",
      bullets: ["Unlimited questions to the assistant", "Budget help, can-I-afford-it, and savings ideas", "12 months of charts"]
    },
    exportBooks: {
      title: "Exports are on paid plans",
      body: "Spreadsheet, CSV, and accounting-software files save hours at tax time. Essentials includes them.",
      bullets: ["Spreadsheet and CSV", "QuickBooks, Xero, and bank files", "Everything for your accountant in one tap"]
    },
    brand: {
      title: "Send invoices with only your name on them",
      body: "On Free, each invoice PDF ends with a small \u201cMade with Simple Accountz\u201d line. Any paid plan lets you turn it off.",
      bullets: ["Invoices that carry only your business", "Auto-fill from every receipt and invoice", "Spreadsheet and accounting exports"]
    },
    chart: {
      title: "See a longer history on Plus",
      body: "Free shows the last " + planLimits("free").chartMonths + " months. Plus shows a full year, so seasons and trends stand out.",
      bullets: ["12 months of charts", "Month-on-month changes", "The full coach"]
    },
    general: {
      title: "Get more from Simple Accountz",
      body: "Plus adds the full budget coach, savings goals, unlimited questions, 12 months of charts, and exports.",
      bullets: ["The full coach and goals", "Auto-fill for receipts and invoices", "Exports for your accountant"]
    }
  };
  const item = copy[reason] || copy.general;
  return Object.assign({ price, saving: annualSaving("plus") }, item);
}

// ---- Checklists: onboarding and offboarding steps, and certifications that expire ----
const ONBOARD_STEPS = ["idCheck", "directDeposit", "offerSigned", "w4"];
const OFFBOARD_STEPS = ["finalPay", "accessRemoved", "equipmentReturned"];

function cleanChecklist(raw, steps) {
  const r = raw && typeof raw === "object" ? raw : {};
  return steps.reduce((o, s) => { o[s] = !!r[s]; return o; }, {});
}
function setChecklistStep(people, id, steps, step, on) {
  if (steps.indexOf(step) === -1) return people || [];
  return (people || []).map((p) => (p.id !== id ? p : Object.assign({}, p, {
    onboard: steps === ONBOARD_STEPS ? Object.assign({}, p.onboard, { [step]: !!on }) : p.onboard,
    offboard: steps === OFFBOARD_STEPS ? Object.assign({}, p.offboard, { [step]: !!on }) : p.offboard
  })));
}
function checklistProgress(checklist, steps) {
  const c = checklist && typeof checklist === "object" ? checklist : {};
  return { done: steps.filter((s) => c[s]).length, total: steps.length };
}
function cleanCert(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !isIso(raw.expires)) return null;
  const name = String(raw.name || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80);
  if (!name) return null;
  return { id: raw.id.slice(0, 60), name, expires: raw.expires };
}
function cleanCerts(list) {
  return (Array.isArray(list) ? list : []).map(cleanCert).filter(Boolean).slice(0, 30);
}
function setCerts(people, id, certs) {
  return (people || []).map((p) => (p.id !== id ? p : Object.assign({}, p, { certs: cleanCerts(certs) })));
}
// Expiring within the window, nearest first; already-expired ones are included and flagged.
function certsExpiring(people, today, withinDays) {
  const win = Number.isSafeInteger(withinDays) && withinDays > 0 ? withinDays : 30;
  const day = today || LEDGER_TODAY;
  const cutoff = shiftDate(day, win);
  const out = [];
  (Array.isArray(people) ? people : []).filter((p) => p && p.active).forEach((p) => {
    (Array.isArray(p.certs) ? p.certs : []).forEach((c) => {
      if (c.expires <= cutoff) out.push({ personId: p.id, name: p.name, certId: c.id, certName: c.name, expires: c.expires, expired: c.expires < day });
    });
  });
  return out.sort((a, b) => (a.expires < b.expires ? -1 : a.expires > b.expires ? 1 : 0));
}

// Anyone over their weekly overtime threshold in the current week, for the payroll screen's warning.
function overtimeThisPeriod(punches, people, settings, today) {
  const s = cleanTimeSettings(settings);
  const week = tcWeekStart(today || LEDGER_TODAY);
  const out = [];
  cleanPayPeople(people).filter((p) => p.kind === "employee" && p.active && p.perms.hours).forEach((p) => {
    const w = timesheet(punches, p.id, week, tcAddDays(week, 6), s, Date.now());
    if (w.overtimeMin > 0) out.push({ personId: p.id, name: p.name, overtimeMin: w.overtimeMin });
  });
  return out;
}

// ---- Receivables: reminders due, collections, days sales outstanding, payment plans, late-payer history ----
const REMINDER_SCHEDULE = [{ kind: "before", days: -3 }, { kind: "due", days: 0 }, { kind: "15", days: 15 }, { kind: "30", days: 30 }];

// The reminder kinds (in order) an invoice has crossed the threshold for but has not been reminded of yet.
function reminderKindsDue(doc, today) {
  if (!doc || !isOpenInvoice(doc) || !doc.due || !doc.email) return [];
  const days = daysBetween(doc.due, today || LEDGER_TODAY);
  const already = Array.isArray(doc.remindedKinds) ? doc.remindedKinds : [];
  return REMINDER_SCHEDULE.filter((r) => days >= r.days && already.indexOf(r.kind) === -1).map((r) => r.kind);
}
function remindersDue(docs, today) {
  const out = [];
  (Array.isArray(docs) ? docs : []).forEach((doc) => {
    const kinds = reminderKindsDue(doc, today);
    if (kinds.length) out.push({ docId: doc.id, kind: kinds[kinds.length - 1] });
  });
  return out;
}
function markReminded(docs, id, kind) {
  return (docs || []).map((doc) => (doc.id !== id ? doc : Object.assign({}, doc, {
    remindedKinds: (Array.isArray(doc.remindedKinds) ? doc.remindedKinds : []).concat([kind]).slice(-8)
  })));
}

function setCollectionStatus(docs, id, on) {
  return (docs || []).map((doc) => {
    if (doc.id !== id) return doc;
    if (!on) { const copy = Object.assign({}, doc); delete copy.collections; return copy; }
    return Object.assign({}, doc, { collections: true });
  });
}
function addCollectionNote(docs, id, text, when) {
  const note = String(text || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 300);
  if (!note) return docs || [];
  return (docs || []).map((doc) => (doc.id !== id ? doc : Object.assign({}, doc, {
    collectionNotes: (Array.isArray(doc.collectionNotes) ? doc.collectionNotes : []).concat([{ at: when || Date.now(), text: note }]).slice(-50)
  })));
}

// Average days from when a paid invoice was sent to its last payment, over invoices sent within the window.
function daysSalesOutstanding(docs, transactions, today, windowDays) {
  const win = Number.isSafeInteger(windowDays) && windowDays > 0 ? windowDays : 90;
  const since = shiftDate(today || LEDGER_TODAY, -win);
  const paid = (Array.isArray(docs) ? docs : []).filter((d) => d.type === "invoice" && d.stored === "paid" && isIso(d.sentOn) && d.sentOn >= since);
  if (!paid.length) return null;
  let totalDays = 0, n = 0;
  paid.forEach((doc) => {
    const pays = (Array.isArray(transactions) ? transactions : []).filter((t) => t && t.invoiceId === doc.id && t.kind === "in");
    if (!pays.length) return;
    const last = pays.reduce((max, t) => (t.date > max ? t.date : max), pays[0].date);
    totalDays += Math.max(0, daysBetween(doc.sentOn, last));
    n += 1;
  });
  return n ? { days: Math.round(totalDays / n), count: n } : null;
}

// An even split of a total into `count` installments spaced `everyDays` apart; the remainder goes on the last one.
function planInstallments(totalMinor, count, firstDue, everyDays) {
  const n = Math.min(Math.max(Math.round(count) || 0, 2), 24);
  if (!isIso(firstDue) || !Number.isSafeInteger(totalMinor) || totalMinor <= 0) return null;
  const every = Math.min(Math.max(Math.round(everyDays) || 30, 1), 365);
  const base = Math.floor(totalMinor / n);
  const sched = [];
  let used = 0;
  for (let i = 0; i < n; i++) {
    const amt = i === n - 1 ? totalMinor - used : base;
    used += amt;
    sched.push({ due: shiftDate(firstDue, i * every), amountMinor: amt });
  }
  return sched;
}
// Installments replace the single due date with a schedule; the invoice's own "due" becomes the last one,
// so existing aging and totals keep working, while currentInstallment below finds the nearer one to show.
function setInstallments(docs, id, installments) {
  return (docs || []).map((doc) => {
    if (doc.id !== id) return doc;
    if (!installments || !installments.length) { const copy = Object.assign({}, doc); delete copy.installments; return copy; }
    return Object.assign({}, doc, { installments, due: installments[installments.length - 1].due });
  });
}
// Which installment is next: payments made so far are applied against the schedule in order.
function currentInstallment(doc, today) {
  const sched = doc && Array.isArray(doc.installments) ? doc.installments : null;
  if (!sched || !sched.length) return null;
  const calc = calculateDocument(doc);
  const total = calc.ok ? calc.totalMinor : (doc.totalMinor || 0);
  const paidSoFar = Math.max(0, total - balanceOf(doc));
  let used = 0;
  for (let i = 0; i < sched.length; i++) {
    const amt = sched[i].amountMinor;
    if (used + amt > paidSoFar) {
      return { index: i, n: sched.length, due: sched[i].due, amountMinor: amt, remainingMinor: used + amt - paidSoFar, overdue: sched[i].due < (today || LEDGER_TODAY) };
    }
    used += amt;
  }
  return null;
}

// How often a client's invoices have run late: paid after their due date, or still open and overdue now.
function clientLateHistory(docs, transactions, clientName, today) {
  const key = String(clientName || "").trim().toLowerCase();
  if (!key) return { total: 0, lateCount: 0 };
  let total = 0, lateCount = 0;
  (Array.isArray(docs) ? docs : []).filter((d) => d.type === "invoice" && String(d.name || "").trim().toLowerCase() === key && (OPEN_STORED.indexOf(d.stored) !== -1 || d.stored === "paid") && isIso(d.due)).forEach((d) => {
    total += 1;
    if (d.stored === "paid") {
      const pays = (Array.isArray(transactions) ? transactions : []).filter((t) => t && t.invoiceId === d.id && t.kind === "in");
      const last = pays.length ? pays.reduce((max, t) => (t.date > max ? t.date : max), pays[0].date) : null;
      if (last && last > d.due) lateCount += 1;
    } else if (isOpenInvoice(d) && d.due < (today || LEDGER_TODAY)) lateCount += 1;
  });
  return { total, lateCount };
}

// Applies a late fee to every open invoice that has crossed the grace period and has none yet.
function autoApplyLateFees(docs, today, rateBps) {
  let next = Array.isArray(docs) ? docs : [];
  let changed = 0;
  next.slice().forEach((doc) => {
    if (doc.type !== "invoice") return;
    const quote = lateFeeQuote(doc, today, rateBps);
    if (quote.ok && quote.feeMinor > 0) {
      const applied = applyLateFee(next, doc.id, today, rateBps);
      if (applied.applied) { next = applied.docs; changed += 1; }
    }
  });
  return { docs: next, changed };
}

const SA = {
  CURRENCIES,
  switchAccountBooks,
  expenseAccountId,
  forgetDeletedDocs,
  cleanChecklist,
  setChecklistStep,
  checklistProgress,
  ONBOARD_STEPS,
  OFFBOARD_STEPS,
  cleanCert,
  cleanCerts,
  setCerts,
  certsExpiring,
  overtimeThisPeriod,
  reminderKindsDue,
  remindersDue,
  markReminded,
  setCollectionStatus,
  addCollectionNote,
  daysSalesOutstanding,
  planInstallments,
  setInstallments,
  currentInstallment,
  clientLateHistory,
  autoApplyLateFees,
  BOOKS_KEY,
  todayIso,
  shiftDate,
  nextInvoiceNumber, setInvoiceNumbering, cleanNumbering, mergeTimePunches, mergeTimeOff, cleanWorkSites, taxFilingPlan, filingCsv, yearEndCsv, stateWageCsv, markFiled, clockRoster, effectiveHoursSource, confirmShift, unconfirmedShifts, TIME_PERMS, cleanTimePerms, cleanTimeSettings, cleanTimePunches, cleanTimeOff, clockAction, employerPunch, approveTimesheet, timesheet, hoursForPayRun, requestTimeOff, decideTimeOff, employeeTimeView, noteTimePunch, timeDashboard, timeStatus, timeActions, punchMinutes, timesheetCsv, tcAddDays, tcWeekStart, smartMoney, qrCode, qrSvg, cleanNetItems, linkedNetItems, netItemsWithLinked, cleanNetHistory, recordNetWorth, netWorthChange, cleanScores, scoreBand, SCORE_SOURCES, creditReadiness, netWorth, debtPayoff, emergencyFund,
  statusFor,
  createInvoice, canEditInvoice, updateInvoice, duplicateInvoice, claimDraft, voidInvoice, writeOffInvoice, respondEstimate, convertEstimate, nextEstimateNumber,
  markSent,
  refreshStatuses,
  invoiceText,
  reminderText,
  mailtoLink,
  emptyBooks,
  serializeBooks,
  restoreBooks,
  hasBooksData,
  clockUploads,
  deletedOf,
  uniqueId,
  otsuThreshold,
  findDocumentQuad,
  quadArea,
  quadIsSteady,
  solveHomography,
  applyHomography,
  straightenedSize,
  parseMoneyToken,
  findMoney,
  parseLooseDate,
  parseReceiptText,
  parseInvoiceText,
  ACTIVITY_MAX,
  ACTIVITY_KINDS,
  cleanActivity,
  addActivity,
  activityEntry,
  overdueActivity,
  unseenActivity,
  applyBankEvents,
  bankTransactions,
  addBankTransactions,
  linkedBalance,
  reconcileStatement,
  bankEventText,
  cleanPhone,
  formatPhone,
  smsLink,
  invoiceSms,
  invoiceView,
  invoicePdf,
  invoicePdfName,
  binaryToBase64,
  printLink,
  planSync,
  mergeBooks,
  mergeDeleted,
  guessCategory,
  autopilot,
  csvCell,
  PLAN_MINOR,
  LEDGER_TODAY,
  SAMPLE_TRANSACTIONS,
  PERSONAL_TRANSACTIONS,
  SAMPLE_SUBSCRIPTIONS,
  ACCOUNT_KINDS,
  RECEIPT_PHOTO_MAX,
  formatMoney,
  divRoundHalfUp,
  allocateLargestRemainder,
  calculateDocument,
  balanceOf,
  isOpenInvoice,
  outstandingByCurrency, invoiceAging,
  balanceSheet, firstBankRule, applyBankRules, sumByTag, minorText, newItem, GIG_KINDS, GIG_STATE_WORDS, newGig, gigState, artistShare, gigInvoice, gigSummary, BILL_STATE_WORDS, BILL_REPEATS, newBill, billState, payBill, billsSummary, fundingSummary, DESK_LISTS, stockMove, nextBillDate, batchExpenses, booksKpi, booksDoesNot,
  creditMinorOf, issueCreditNote, clientPortal, PROPOSAL_STATES, proposalMark, salesTaxByPlace, billAging, cashFlowStatement, personalYearPacket, profitByClient, convertMinor, fxOpen, contractorPay, recurEvery, stockShort, productOnHand, handoffPacket, emailInvoiceDraft, bookEdit, bookkeeperSeat, bookkeeperPacket,
  LINK_KINDS, looksLikeOwnMove, suggestOwnTransfers, markOwnTransfer, unmarkOwnTransfer, applyOwnTransfers, OWNED_PRESETS, ownedPreset,
  cleanDesk, mergeDesk,
  formatOutstanding,
  expenseTotal,
  filterDocuments,
  applyDepositMatch,
  payInvoice,
  planAmount,
  visibleBusinesses,
  grantPlatformAdmin,
  replyFor,
  FEATURES,
  SHELLS,
  languageForCountry,
  shippedLanguage,
  regionFromDevice,
  SHIPPED_LANGUAGES,
  featuresFor,
  shellsShareFeatures,
  featuresForAccount,
  linkFinancialAccount,
  taxName,
  customerInvoiceView,
  paymentMethods,
  saveDraft,
  syncDrafts,
  pullRefresh,
  confirmTwoFactor,
  recoverAccount,
  periodTotals,
  expensesFromLedger,
  stageReceiptPhoto,
  stageInvoiceScan,
  invoiceFromScan,
  stageUpload,
  addUpload,
  addExpense,
  linkDeposit,
  suggestDepositMatch,
  recordCustomerPayment,
  parseDecimalToScale, decimalMarkFor, plainTypedNumber, parseTypedNumber, boxText, boxScaled, boxMoney,
  formatQty,
  LATE_FEE_BPS,
  daysBetween,
  addMonths,
  lateFeeQuote,
  applyLateFee,
  depositRequest,
  applyDepositRequest,
  recurInvoice,
  duplicateWarning,
  weeklyOwedNote,
  confirmWeeklyNote,
  taxPacket,
  exportBooks,
  exportWorkbook,
  decimalAmount,
  crc32,
  zipArchive,
  buildWorkbook,
  utf8Binary,
  platformRevenue,
  subscriptionCharges,
  clientKey,
  clientSummaries,
  owedText,
  clientStatement,
  mileageExpense,
  hoursFromMs,
  timerElapsed,
  cashForecast,
  COUNTRY_CURRENCY,
  countryList,
  countryName,
  defaultTaxName,
  currencyDigits,
  prettyDate,
  digestWordsMissing,
  ACCOUNTING_FORMATS,
  accountingExport,
  distanceUnit,
  distanceMeters,
  newDrive,
  driveStep,
  driveDistance,
  buildOds,
  quadLooksLikePage,
  quadForScan,
  quadForStill,
  pageFillsFrame,
  addRoutePoint,
  pauseDrive,
  resumeDrive,
  driveRecord,
  routePaths,
  routeMapView, TILE_BASE, cleanAddress, quadConsensus,
  PLAN_ORDER, PLAN_NAMES, PLAN_LIMITS, ADDONS, planLimits, planGate, annualSaving, trialDaysLeft, upgradeCopy,
  PERSONAL_CATEGORIES, BUSINESS_CATEGORIES, FLEXIBLE_CATEGORIES, budgetCategories, guessPersonalCategory, categoryOf, cleanBudget, cleanBudgets, budgetStatus, suggestBudget, findRecurring, goalProgress, budgetCoach, canAfford, mergeBudgets,
  textLooksReadable, mergeScans, scanIsComplete, fixLabelWords, consistentTotal,
  checkDetails, mapWorld, mapLatLon, fitMap, mapLinks, periodBreakdown, previousBounds, auditBooks, setTextLocale, receiptItems, paymentLabel, receiptExtras, cleanItems, itemsCheck, shopKey, learnedCategory, updateExpense, itemsToText, itemsFromText, cashAndChange, DIGEST_WORDS, digestWords, cleanNotifyPrefs, DOC_WORDS, docWords, printWords, paperFor, monthShort, docDate, receiptBankMatch, attachReceipt, sameShop, daysApart, cleanStripe, mergeStripe, stripeBookEntries, linkStripePayments, markPayouts, stripeDashboard, pdfCanEncode, pdfTextPen, imagePdf, PAY_FREQUENCIES, PAY_FREQUENCY_NAMES, payrollRules, cleanPayPerson, cleanPayPeople, newPayPerson, profitLossView, profitLossPdf, profitLossPdfName, receiptView, receiptPdf, receiptPdfName, recordPartialPayment, recordRefund, statementView, statementPdf, statementPdfName, payPersonEnded, payPersonRehired, monthEndIso, weekdayOf, payPeriodFrom, payPeriodLatest, payDayFor, nextPayDates, commonPayFrequency, payPersonHasHistory, removePayPerson, cleanPayRuns, cleanPaySettings, federalWithholding, payYearToDate, payLine, payRunTotals, createPayRun, payRunTransactions, ptoBalanceCenti, payrollQuarter, payrollDeadlines, payrollYearEnd, payStubPdf, payStubView, payStubName, securityWatch, securityCheckup, scamCheck, merchantKey, categorizeExpenses, answerReport, reportIntent, askPeriod,
  padQuad,
  repairAmounts,
  placeText,
  mapLink,
  cleanTrip,
  cleanItineraryEntry, cleanItinerary, mergeItinerary, newItineraryEntry, upcomingItinerary, travelSearchLinks,
  icsEscape, icsDate, icsFold, icsEvent, icsCalendar, calendarEntries, calendarFileLink, parseBookingText, CALENDAR_MAX, googleCalendarLink, outlookCalendarLink, gmailComposeLink, outlookComposeLink, pointInQuad, orderQuad, reduceHull, paperCore, addMonthsIso, billDates, upcomingBills, cashFlowWeeks, safeToSpend, parseSpokenExpense, taxTips, mapScale, drivesInPeriod, drivesSummary, mileRateFor, isOfficialMileRate, mileRateCatchUp, ukTaxYearStart, mileageSoFar, mileageParts, MILE_RATE_TABLE, photoQuality, scanAdvice, searchBooks, INDUSTRIES, setIndustry, industryOf, businessCategoriesFor, taxRateFor, taxRegions, taxPercentText, taxMilli, cleanJob, cleanJobs, mergeJobs, newJob, openJobs, jobSummary, jobCostLines, quarterBounds, taxSetAside, taxDueEntries, reimbursementsOwed, SET_ASIDE_DEFAULT_BPS, TAX_RATES, US_STATE_RATES, CA_PROVINCE_RATES,
  convexHull,
  minAreaRect,
  DEMO_AUTH_CODE,
  RECOVERY_TOKEN
};

if (typeof module !== "undefined" && module.exports) module.exports = SA;
if (typeof window !== "undefined") window.SA = SA;
