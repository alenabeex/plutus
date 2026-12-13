import type Database from "better-sqlite3-multiple-ciphers";
import { db } from "./db";
import type { CashflowRow, CashflowTxn, CategoryGroup } from "./types";

// Derivation layer: linked-connection data → the three views.
// - Net worth: already derived (accounts+balances → latestBalances).
// - Cash Flow (plan §Phase 4, derivation contract 2026-07-25):
//     classify every transaction income/expense/transfer by account role,
//     then Income = income txns, Needs = need-category expenses itemized by
//     merchant, Wants = want-category sums (+ Uncategorized so Savings math
//     never overstates), Savings = Income − Needs − Wants.
// - Subscriptions: recurring-charge detection over transactions (this file).
// Runs at the end of every Plaid sync AND lazily from the budget route
// (demo/no-sync installs); everything is idempotent.

/* ── transaction classification (income / expense / transfer) ───────────── */

// Transfer fingerprints: credit-card payments and own-account moves. These
// must vanish from BOTH sides of Cash Flow or income and expenses double.
const TRANSFER_PATTERNS = [
  "payment thank you", "autopay", "auto pay", "automatic payment",
  "credit crd", "crd epay", "card payment", "e-payment", "epay",
  "online transfer", "transfer to", "transfer from", "internal transfer",
  "ach transfer", "cashout", "cash out",
];

const isTransferText = (hay: string) => TRANSFER_PATTERNS.some((p) => hay.includes(p));
const isTransferPfc = (pfc: string | null) =>
  !!pfc && (pfc.startsWith("TRANSFER_") || pfc.includes("CREDIT_CARD_PAYMENT"));

// Income fingerprints for inflows that the transfer patterns would otherwise
// swallow (audit 2026-08-19: "missing income numbers"). Two real-world traps:
// - Plaid tags cash/ATM/check deposits TRANSFER_IN_DEPOSIT, so the blanket
//   TRANSFER_ prefix match above erased them from income.
// - Payroll often arrives with bank text like "ACH TRANSFER from EMPLOYER",
//   which hits the text patterns even when pfc says INCOME_WAGES.
const DEPOSIT_PATTERNS = [
  "cash deposit", "atm deposit", "check deposit", "mobile deposit",
  "remote deposit", "counter deposit", "branch deposit", "deposit at",
  "direct deposit", "direct dep", "mobile check",
];
const isIncomePfc = (pfc: string | null) => !!pfc && pfc.startsWith("INCOME");
// TRANSFER_IN_DEPOSIT is a WEAK signal: Plaid uses it for real deposits, but
// banks also tag own-account pulls with it. It never outranks explicit
// transfer/saved text — see incomeSignal.
const isDepositPfc = (pfc: string | null) => pfc === "TRANSFER_IN_DEPOSIT";

// Saved fingerprints: money leaving a cash account FOR an investment or
// savings destination. These are income that became investments — they get
// their own 'saved' class (and Cash Flow section) instead of vanishing as
// generic transfers. Only the cash-account side matches; the investment
// account's own mirror row keeps role "exclude" → transfer, so nothing
// double-counts.
const SAVED_PATTERNS = [
  "robinhood", "vanguard", "fidelity", "schwab", "wealthfront", "betterment",
  "acorns", "coinbase", "etrade", "e*trade", "webull", "sofi invest",
  "brokerage", "401k", "401(k)", "roth ira", "ira contribution",
  "hysa", "high yield sav", "to savings", "savings transfer",
];
const isSavedText = (hay: string) => SAVED_PATTERNS.some((p) => hay.includes(p));

/** Is this INFLOW income, and on what evidence? One decision point shared by
 *  the classifier, its legacy-upgrade pass, and the audit CLI, so all three
 *  can never disagree (review 2026-08-19).
 *
 *  Precedence, strongest first:
 *   1. pfc INCOME_* — Plaid says wages/interest/dividend. Beats everything;
 *      this is the payroll-through-a-"transfer"-description case.
 *   2. saved/transfer text — "internal transfer from vanguard", "online
 *      transfer from savings", "venmo cashout". These are own-account pulls,
 *      NOT income: the outbound leg was already booked (often as 'saved'), so
 *      calling the return leg income double-counts it. This is why the weak
 *      deposit signals below must never outrank them.
 *   3. deposit pfc / deposit text — cash, ATM, check, mobile deposits. */
function incomeSignal(pfc: string | null, hay: string): { income: boolean; reason: string } {
  if (isIncomePfc(pfc)) return { income: true, reason: `pfc ${pfc}` };

  // Precedence note: the bare-pfc fallthrough at the bottom is why the
  // text checks here must run first — a TRANSFER_IN pfc never outranks them.
  const savedPat = SAVED_PATTERNS.find((p) => hay.includes(p));
  if (savedPat) return { income: false, reason: `saved text "${savedPat}"` };
  const transferPat = TRANSFER_PATTERNS.find((p) => hay.includes(p));
  if (transferPat) return { income: false, reason: `transfer text "${transferPat}"` };

  if (isDepositPfc(pfc)) return { income: true, reason: "pfc TRANSFER_IN_DEPOSIT" };
  const depositPat = DEPOSIT_PATTERNS.find((p) => hay.includes(p));
  if (depositPat) return { income: true, reason: `text "${depositPat}"` };

  // Rule (Alena 2026-10-30): income is every cash-account inflow that is not
  // a transfer or a card payment. A bare TRANSFER_IN_* pfc is not evidence of
  // an own-account move — Plaid puts it on Zelle receipts and refunds too —
  // so with no transfer/saved text above, only a card-payment pfc benches it.
  if (pfc && pfc.includes("CREDIT_CARD_PAYMENT")) return { income: false, reason: `pfc ${pfc}` };
  return { income: true, reason: pfc ? `pfc ${pfc}, no transfer fingerprint` : "no transfer fingerprint" };
}

/** Account's role in cash flow. Explicit accounts.cashflow_role wins; else:
 *  P2P wallets (Venmo/Cash App/PayPal) spend but never earn — their inflows
 *  are reimbursements; cash accounts do both (income in, spending out);
 *  credit cards spend; investment/manual sit outside cash flow. */
function roleFor(a: { kind: string; institution: string | null; name: string; cashflow_role: string | null }): string {
  if (a.cashflow_role) return a.cashflow_role;
  const label = `${a.institution ?? ""} ${a.name}`.toLowerCase();
  if (/venmo|cash app|paypal/.test(label)) return "spending";
  if (a.kind === "cash") return "both";
  if (a.kind === "credit") return "spending";
  return "exclude";
}

/** Fill txn_class for every unclassified, settled transaction. Idempotent —
 *  only NULL rows are touched, so a manual correction is never clobbered. */
export function classifyTransactions(d: Database.Database = db()): number {
  const rows = d.prepare(
    `SELECT t.id, t.name, t.merchant, t.amount, t.pfc,
            a.kind, a.institution, a.name AS acct_name, a.cashflow_role
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.txn_class IS NULL AND t.pending = 0`,
  ).all() as {
    id: number; name: string | null; merchant: string | null; amount: number;
    pfc: string | null; kind: string; institution: string | null;
    acct_name: string; cashflow_role: string | null;
  }[];

  const upd = d.prepare(`UPDATE transactions SET txn_class = ? WHERE id = ?`);
  let n = 0;
  for (const t of rows) {
    const role = roleFor({ kind: t.kind, institution: t.institution, name: t.acct_name, cashflow_role: t.cashflow_role });
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    const transferish = isTransferPfc(t.pfc) || isTransferText(hay);

    const savedish = isSavedText(hay);

    let klass: string;
    if (role === "exclude") klass = "transfer";
    // saved wins over the generic transfer fingerprints: "transfer to
    // vanguard" is savings, not noise — but only for money leaving a cash
    // account. Card payments/P2P stay transfers.
    else if (savedish && (role === "both" || role === "income") && t.amount > 0) klass = "saved";
    // income fingerprints on the inflow side: payroll wins outright, deposits
    // win only when no transfer/saved text contradicts them (see incomeSignal).
    else if (t.amount < 0 && (role === "both" || role === "income") && incomeSignal(t.pfc, hay).income) klass = "income";
    // P2P wallet payments-out ARE the spending — but Plaid tags every wallet
    // send TRANSFER_OUT_*, so the pfc alone must not bench them. Only explicit
    // own-account text (cashout, transfer to bank) does. Credit cards keep the
    // old rule: their transferish outflows are balance transfers, not spending.
    else if (role === "spending" && t.kind !== "credit" && t.amount > 0 && !isTransferText(hay)) klass = "expense";
    else if (transferish) klass = "transfer";
    else if (t.amount > 0) klass = "expense"; // money out
    else if (role === "both" || role === "income") klass = "income"; // money into a cash account
    else klass = "transfer"; // inflow to a card/P2P wallet: refund-adjacent, not income
    // refund exception: money back onto a credit card offsets spending
    if (klass === "transfer" && role === "spending" && t.kind === "credit" && t.amount < 0 && !transferish) {
      klass = "expense";
    }
    upd.run(klass, t.id);
    n++;
  }

  // One-time upgrade for rows classed before 'saved' existed: machine-made
  // 'transfer' rows that match the saved fingerprints become 'saved'. Safe
  // because manual moves write income/saved/expense/transfer_manual — never
  // 'transfer' — so
  // this can only ever touch auto-classified rows. Idempotent: after the
  // flip, the row no longer matches txn_class='transfer'.
  const legacy = d.prepare(
    `SELECT t.id, t.name, t.merchant, t.amount,
            a.kind, a.institution, a.name AS acct_name, a.cashflow_role
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.txn_class = 'transfer' AND t.pending = 0 AND t.amount > 0`,
  ).all() as {
    id: number; name: string | null; merchant: string | null; amount: number;
    kind: string; institution: string | null; acct_name: string; cashflow_role: string | null;
  }[];
  for (const t of legacy) {
    const role = roleFor({ kind: t.kind, institution: t.institution, name: t.acct_name, cashflow_role: t.cashflow_role });
    if (role !== "both" && role !== "income") continue;
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    if (!isSavedText(hay)) continue;
    upd.run("saved", t.id);
    n++;
  }

  // One-time upgrade for wallet spending benched before the P2P rule above
  // existed (2026-10-30): machine-made 'transfer' outflows on a spending-role
  // wallet become 'expense', unless own-account text keeps them transfers.
  // Safe for the same reason as the other passes — manual moves never write
  // 'transfer' — and idempotent: flipped rows stop matching the query.
  const legacyWallet = d.prepare(
    `SELECT t.id, t.name, t.merchant,
            a.kind, a.institution, a.name AS acct_name, a.cashflow_role
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.txn_class = 'transfer' AND t.pending = 0 AND t.amount > 0`,
  ).all() as {
    id: number; name: string | null; merchant: string | null;
    kind: string; institution: string | null; acct_name: string; cashflow_role: string | null;
  }[];
  for (const t of legacyWallet) {
    const role = roleFor({ kind: t.kind, institution: t.institution, name: t.acct_name, cashflow_role: t.cashflow_role });
    if (role !== "spending" || t.kind === "credit") continue;
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    if (isTransferText(hay)) continue;
    upd.run("expense", t.id);
    n++;
  }

  // Same one-time upgrade on the inflow side (audit 2026-08-19): machine-made
  // 'transfer' rows that are really deposits/payroll become 'income'. Safe for
  // the same reason as above — manual moves never write 'transfer' — and
  // idempotent: after the flip, the row no longer matches txn_class='transfer'.
  const legacyIn = d.prepare(
    `SELECT t.id, t.name, t.merchant, t.amount, t.pfc,
            a.kind, a.institution, a.name AS acct_name, a.cashflow_role
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.txn_class = 'transfer' AND t.pending = 0 AND t.amount < 0`,
  ).all() as {
    id: number; name: string | null; merchant: string | null; amount: number; pfc: string | null;
    kind: string; institution: string | null; acct_name: string; cashflow_role: string | null;
  }[];
  for (const t of legacyIn) {
    const role = roleFor({ kind: t.kind, institution: t.institution, name: t.acct_name, cashflow_role: t.cashflow_role });
    if (role !== "both" && role !== "income") continue;
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    if (!incomeSignal(t.pfc, hay).income) continue;
    upd.run("income", t.id);
    n++;
  }
  return n;
}

/* ── income-capture audit (2026-08-19) ──────────────────────────────────── */

export interface IncomeAuditRow {
  id: number; date: string; label: string; amount: number; acct: string;
  pfc: string | null;
  verdict: "will-reclassify" | "review"; // income fingerprint hit vs needs a human
  reason: string;                        // which fingerprint matched / why held back
}

/** Read-only sweep for the "missing income" audit: every settled inflow into
 *  a cash/income-role account that classification benched as 'transfer'.
 *  Rows matching the income fingerprints report the exact match (the upgrade
 *  pass in classifyTransactions will flip them); the rest are listed for
 *  manual review with the transfer fingerprint that caught them, so nothing
 *  disappears silently. Mutates nothing. */
export function auditIncomeCandidates(d: Database.Database = db()): IncomeAuditRow[] {
  const rows = d.prepare(
    `SELECT t.id, t.date, t.name, t.merchant,
            COALESCE(NULLIF(TRIM(t.merchant), ''), t.name, '?') label,
            t.amount, t.pfc,
            a.kind, a.institution, a.name AS acct_name, a.cashflow_role,
            COALESCE(NULLIF(TRIM(a.nickname), ''), a.name) acct
     FROM transactions t JOIN accounts a ON a.id = t.account_id
     WHERE t.txn_class = 'transfer' AND t.pending = 0 AND t.amount < 0
     ORDER BY t.date DESC, t.id DESC`,
  ).all() as {
    id: number; date: string; name: string | null; merchant: string | null;
    label: string; amount: number; pfc: string | null;
    kind: string; institution: string | null; acct_name: string;
    cashflow_role: string | null; acct: string;
  }[];

  const out: IncomeAuditRow[] = [];
  for (const t of rows) {
    const role = roleFor({ kind: t.kind, institution: t.institution, name: t.acct_name, cashflow_role: t.cashflow_role });
    if (role !== "both" && role !== "income") continue;
    // Same haystack AND same predicate the classifier uses — the audit reports
    // the upgrade pass's decision, it never re-derives one (review 2026-08-19).
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    const { income, reason } = incomeSignal(t.pfc, hay);
    out.push({
      id: t.id, date: t.date, label: t.label, amount: t.amount, acct: t.acct, pfc: t.pfc,
      verdict: income ? "will-reclassify" : "review", reason,
    });
  }
  return out;
}

/* ── categorization (plan T4.2) ─────────────────────────────────────────── */

// Starter rules: substring (LIKE) patterns → her 13 categories. Corrections
// made in the app become new rows in category_rules and win over these.
const DEFAULT_RULES: [pattern: string, category: string][] = [
  ["grocery", "Groceries"], ["market", "Groceries"], ["trader joe", "Groceries"],
  ["whole foods", "Groceries"], ["safeway", "Groceries"], ["costco", "Groceries"],
  ["restaurant", "Eat Out"], ["cafe", "Eat Out"], ["coffee", "Eat Out"],
  ["doordash", "Eat Out"], ["ubereats", "Eat Out"], ["grubhub", "Eat Out"],
  ["pizza", "Eat Out"], ["sushi", "Eat Out"], ["taco", "Eat Out"],
  ["cinema", "Events / Ent."], ["theatre", "Events / Ent."], ["ticketmaster", "Events / Ent."],
  ["autozone", "Car Mainten."], ["jiffy lube", "Car Mainten."], ["mechanic", "Car Mainten."],
  ["home depot", "Misc. / Maint / Home"], ["lowes", "Misc. / Maint / Home"], ["ikea", "Misc. / Maint / Home"],
  ["petco", "Pets"], ["petsmart", "Pets"], ["chewy", "Pets"],
  ["shell", "Car Gas"], ["chevron", "Car Gas"], ["exxon", "Car Gas"], ["76 ", "Car Gas"], ["arco", "Car Gas"],
  ["parking", "Travel / Parking"], ["airline", "Travel / Parking"], ["airbnb", "Travel / Parking"],
  ["hotel", "Travel / Parking"], ["lyft", "Travel / Parking"], ["uber", "Travel / Parking"],
  ["amazon", "Shopping / Personal"], ["target", "Shopping / Personal"], ["sephora", "Shopping / Personal"],
  ["udemy", "Education / Training"], ["coursera", "Education / Training"],
  ["spotify", "Apps / Subs"], ["netflix", "Apps / Subs"], ["hulu", "Apps / Subs"],
  ["apple.com", "Apps / Subs"], ["google", "Apps / Subs"], ["openai", "Apps / Subs"],
  ["interest", "Interest Fees / Violations"], ["late fee", "Interest Fees / Violations"],
  ["overdraft", "Interest Fees / Violations"], ["citation", "Interest Fees / Violations"],
  // needs (grp='need' categories — bills and subscriptions)
  // bare "rent" would hit "car rental"; anchor to the payment forms instead
  ["rent ach", "Rent / Housing"], ["rent payment", "Rent / Housing"],
  ["propert", "Rent / Housing"], ["apartment", "Rent / Housing"], ["mortgage", "Rent / Housing"],
  ["pg&e", "Utilities"], ["pgande", "Utilities"], ["edison", "Utilities"],
  ["utility", "Utilities"], ["utilities", "Utilities"], ["electric co", "Utilities"],
  ["water dept", "Utilities"], ["waste management", "Utilities"],
  ["comcast", "Phone / Internet"], ["xfinity", "Phone / Internet"], ["verizon", "Phone / Internet"],
  ["t-mobile", "Phone / Internet"], ["tmobile", "Phone / Internet"], ["at&t", "Phone / Internet"],
  ["spectrum", "Phone / Internet"], ["internet", "Phone / Internet"], ["wireless", "Phone / Internet"],
  ["insurance", "Insurance"], ["geico", "Insurance"], ["state farm", "Insurance"],
  ["progressive", "Insurance"], ["allstate", "Insurance"],
  ["pharmacy", "Medical / Health"], ["cvs", "Medical / Health"], ["walgreens", "Medical / Health"],
  ["clinic", "Medical / Health"], ["dental", "Medical / Health"], ["kaiser", "Medical / Health"],
  ["streamflix", "Apps / Subs"], ["gym", "Apps / Subs"],
];

/** Ensure starter rules exist. Pattern-level idempotent: each missing
 *  pattern is added, so new defaults reach databases that seeded earlier
 *  rule sets. User corrections (their own rows) are never touched. */
function seedDefaultRules(d: Database.Database = db()): void {
  const have = new Set(
    (d.prepare(`SELECT pattern FROM category_rules`).all() as { pattern: string }[])
      .map((r) => r.pattern.toLowerCase()),
  );
  const cat = d.prepare(`SELECT id FROM categories WHERE name = ?`);
  const ins = d.prepare(`INSERT INTO category_rules (pattern, field, category_id) VALUES (?, 'merchant', ?)`);
  for (const [pattern, name] of DEFAULT_RULES) {
    if (have.has(pattern)) continue;
    const row = cat.get(name) as { id: number } | undefined;
    if (row) ins.run(pattern, row.id);
  }
}

/** Apply rules to every uncategorized transaction. Longest pattern wins
 *  (most specific). Returns how many got a category. */
export function categorizeTransactions(d: Database.Database = db()): number {
  seedDefaultRules(d);
  const rules = (d.prepare(
    `SELECT pattern, category_id FROM category_rules ORDER BY LENGTH(pattern) DESC`,
  ).all() as { pattern: string; category_id: number }[]);

  const uncat = d.prepare(
    `SELECT id, name, merchant FROM transactions
     WHERE category_id IS NULL AND pending = 0 AND COALESCE(no_auto_category, 0) = 0`,
  ).all() as { id: number; name: string | null; merchant: string | null }[];

  const upd = d.prepare(`UPDATE transactions SET category_id = ? WHERE id = ?`);
  let hits = 0;
  for (const t of uncat) {
    const hay = `${t.merchant ?? ""} ${t.name ?? ""}`.toLowerCase();
    const rule = rules.find((r) => hay.includes(r.pattern.toLowerCase()));
    if (rule) { upd.run(rule.category_id, t.id); hits++; }
  }
  return hits;
}

/* ── cash-flow derivation (plan T4.2/T4.3) ──────────────────────────────── */

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The date a transaction counts under in Cash Flow: the user's
 *  date_override when they edited it (lib/set-txn-date), else the bank's
 *  date. TXN_MONTH_SQL is that date's month. Every month-scoped Cash Flow
 *  query goes through these — never a raw `date LIKE` — so a re-dated
 *  transaction leaves one month and lands in the other everywhere at once.
 *  Unqualified column names: usable in a single-table query as is; joined
 *  queries spell it out with their alias. */
export const TXN_DATE_SQL = `COALESCE(date_override, date)`;
export const TXN_MONTH_SQL = `substr(${TXN_DATE_SQL}, 1, 7)`;

/** A budget_months row with no stored numbers — a month that only ever
 *  existed to be derived from transactions. */
export function storedMonthIsEmpty(
  row: { total_income?: number | null; total_fixed?: number | null; total_variable?: number | null },
): boolean {
  return !row.total_income && !row.total_fixed && !row.total_variable;
}

/** Whether a non-sheet month renders the live, transaction-derived view.
 *  Counted rows always do. A month whose only rows sit in the Transfer or
 *  Disputed folders does too — otherwise moving a month's last transaction
 *  into a folder would drop the folder itself and strand the row — unless
 *  the month still carries stored numbers, which the live view would hide. */
export function monthShowsDerived(
  v: Pick<DerivedCashflowView, "txnCount" | "transfers" | "disputed">,
  stored: Parameters<typeof storedMonthIsEmpty>[0],
): boolean {
  if (v.txnCount > 0) return true;
  return storedMonthIsEmpty(stored) && (v.transfers !== null || v.disputed !== null);
}

/** Months materialize from transaction dates (plan T4.4), but ONLY the
 *  current month auto-materializes (spec 2026-07-28). Deep backfill (730-day
 *  history at link time) would otherwise dump ~24 months of never-reviewed
 *  data into Cash Flow as if it were settled — past months from backfill sit
 *  gated behind the explicit "Sync Month" action instead, so history never
 *  appears pre-reviewed. Existing budget_months rows (grandfathered) and the
 *  live month are untouched/always materialized respectively. */
export function ensureMonthsFromTransactions(
  d: Database.Database = db(),
  nowMonth: string = new Date().toISOString().slice(0, 7),
): void {
  const months = d.prepare(
    `SELECT DISTINCT ${TXN_MONTH_SQL} m FROM transactions WHERE pending = 0 AND date IS NOT NULL`,
  ).all() as { m: string }[];
  const ins = d.prepare(`INSERT OR IGNORE INTO budget_months (month) VALUES (?)`);
  for (const { m } of months) if (/^\d{4}-\d{2}$/.test(m) && m >= nowMonth) ins.run(m);
}

/* ── recurring detection (plan T5.1) ────────────────────────────────────── */

/** Group by merchant, look for ≥3 charges with ~monthly (25–35d) or ~annual
 *  (330–400d) spacing and amounts within ±15% of their median. New finds are
 *  inserted with status='detected' → they surface in the Subscriptions view's
 *  "Newly Detected" card for confirm/dismiss. Idempotent: names already in
 *  the subscriptions table (any status) are never re-inserted. */
export function detectRecurring(d: Database.Database = db()): number {
  const rows = d.prepare(
    `SELECT COALESCE(NULLIF(TRIM(merchant), ''), name) who, date, amount
     FROM transactions WHERE pending = 0 AND amount > 0 ORDER BY who, date`,
  ).all() as { who: string | null; date: string; amount: number }[];

  const known = new Set(
    (d.prepare(`SELECT name FROM subscriptions`).all() as { name: string }[])
      .map((r) => r.name.toLowerCase()),
  );

  const groups = new Map<string, { date: string; amount: number }[]>();
  for (const r of rows) {
    if (!r.who) continue;
    const k = r.who.trim();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push({ date: r.date, amount: r.amount });
  }

  const ins = d.prepare(
    `INSERT INTO subscriptions (name, amount, day, cadence, kind, renewal, approx, status)
     VALUES (?, ?, ?, ?, 'subscription', ?, ?, 'detected')`,
  );

  let found = 0;
  for (const [who, txns] of groups) {
    if (txns.length < 3 || known.has(who.toLowerCase())) continue;

    const amounts = [...txns.map((t) => t.amount)].sort((a, b) => a - b);
    const median = amounts[Math.floor(amounts.length / 2)];
    if (!txns.every((t) => Math.abs(t.amount - median) <= median * 0.15)) continue;

    const days = txns.map((t) => new Date(t.date).getTime());
    const gaps: number[] = [];
    for (let i = 1; i < days.length; i++) gaps.push((days[i] - days[i - 1]) / 86400000);
    const monthly = gaps.every((g) => g >= 25 && g <= 35);
    const annual = gaps.every((g) => g >= 330 && g <= 400);
    if (!monthly && !annual) continue;

    const lastDate = txns[txns.length - 1].date;
    const dayOfMonth = parseInt(lastDate.slice(8, 10), 10);
    const renewal = annual
      ? ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"][parseInt(lastDate.slice(5, 7), 10) - 1]
      : null;
    const approx = txns.every((t) => t.amount === txns[0].amount) ? 0 : 1;

    ins.run(who, median, dayOfMonth, monthly ? "monthly" : "annual", renewal, approx);
    found++;
  }
  return found;
}

export interface DerivedCashflowView {
  income: CashflowRow[];
  totalIncome: number;
  expenses: CashflowRow[];   // flat, ranked by value desc; 'Uncategorized' bucket included
  totalExpenses: number;
  totalNeeds: number;
  totalWants: number;
  totalBusiness: number;
  savedRows: CashflowRow[];  // txn_class='saved' — income that became investments
  totalSaved: number;
  disputed: CashflowRow | null; // txn_class='excluded', one folder — visible, never counted
  transfers: CashflowRow | null; // txn_class 'transfer_manual' + 'transfer' (cash/card accounts) — one folder, visible, never counted
  txnCount: number;
}

/** The read-only Cash Flow page's data (spec 2026-07-27): expenses grouped by
 *  CATEGORY (merchants live inside each row's txns), income grouped by payer,
 *  needs/wants totals split by categories.grp for the allocation bar.
 *  Plaid sign convention: positive = money out; display values are positive
 *  on both sides. Pending rows never reach this query; the classifier's
 *  'transfer' rows do, and land in the Transfer folder unless their account
 *  is outside cash flow. Dates and the month filter are the effective date
 *  (TXN_DATE_SQL), not necessarily the bank's. */
export function cashflowView(month: string, d: Database.Database = db()): DerivedCashflowView {
  const rows = d.prepare(
    `SELECT t.id, COALESCE(t.date_override, t.date) date,
            CASE WHEN t.date_override IS NOT NULL THEN t.date END bank_date,
            COALESCE(NULLIF(TRIM(t.merchant), ''), t.name, '?') label,
            COALESCE(t.amount_override, t.amount) amount,
            CASE WHEN t.amount_override IS NOT NULL THEN ABS(t.amount) END bank_amount,
            t.txn_class, c.name cat, c.grp, c.icon cat_icon,
            COALESCE(NULLIF(TRIM(a.nickname), ''), a.name) acct, a.mask,
            a.kind, a.institution, a.name acct_name, a.cashflow_role,
            (t.account_id IS NULL AND t.plaid_txn_id IS NULL) is_manual
     FROM transactions t
     LEFT JOIN categories c ON c.id = t.category_id
     LEFT JOIN accounts a ON a.id = t.account_id
     WHERE t.pending = 0 AND substr(COALESCE(t.date_override, t.date), 1, 7) = ?
       AND t.txn_class IN ('income', 'expense', 'saved', 'excluded', 'transfer_manual', 'transfer')
     ORDER BY COALESCE(t.date_override, t.date) DESC, t.id DESC`,
  ).all(month) as {
    id: number; date: string; bank_date: string | null; label: string; amount: number; bank_amount: number | null;
    txn_class: "income" | "expense" | "saved" | "excluded" | "transfer_manual" | "transfer";
    cat: string | null; grp: string | null; cat_icon: string | null;
    acct: string | null; mask: string | null;
    kind: string | null; institution: string | null; acct_name: string | null; cashflow_role: string | null;
    is_manual: number;
  }[];

  const incomeBy = new Map<string, CashflowRow>();
  const expenseBy = new Map<string, CashflowRow>();
  const savedBy = new Map<string, CashflowRow>();
  // Disputed txns collect into ONE folder — visible at the bottom of
  // Expenses so negated charges stay auditable, but never in any total.
  const disputedTxns: CashflowRow["txns"] = [];
  let disputedTotal = 0;
  // Transfers (Alena 2026-11-14) get the same treatment: one folder under
  // Disputed, in no total. It holds both the user's own moves and everything
  // the classifier benched — card payments, own-account moves, and ATM/cash
  // withdrawals (Plaid: TRANSFER_OUT_WITHDRAWAL) — so every settled
  // transaction on a cash or card account is visible somewhere and can be
  // re-filed. Investment/manual accounts (role "exclude") stay out: their
  // buys, sells and dividends are not cash flow. A user's move is stored as
  // 'transfer_manual' — NOT the classifier's 'transfer' — so
  // classifyTransactions' legacy upgrade passes, which re-decide 'transfer'
  // rows by fingerprint, can never undo the user.
  // Money moved between own accounts has no direction: absolute dollars per
  // row. The header is the larger of money-out and money-in, not their sum:
  // a card payment between two linked accounts arrives as two legs, and
  // summing both would show twice what actually moved.
  const transferTxns: CashflowRow["txns"] = [];
  let transferOut = 0;
  let transferIn = 0;
  let totalNeeds = 0;
  let totalBusiness = 0;

  for (const r of rows) {
    // Source account for the drill-down row: nickname/name + masked digits.
    // Empty for manual txns with no account — the view skips the segment.
    const account = r.acct ? `${r.acct}${r.mask ? ` ···${r.mask}` : ""}` : "";
    // bankDate only when the user re-dated the row — lets the UI offer a reset
    const txn = (value: number): CashflowTxn => ({
      id: r.id, date: r.date, label: r.label, value, account,
      ...(r.bank_date ? { bankDate: r.bank_date } : {}),
      ...(r.bank_amount !== null ? { bankAmount: round2(r.bank_amount) } : {}),
      ...(r.is_manual ? { manual: true as const } : {}),
    });
    if (r.txn_class === "excluded") {
      disputedTxns.push(txn(round2(r.amount)));
      disputedTotal = round2(disputedTotal + r.amount);
      continue;
    }
    if (r.txn_class === "transfer" && r.kind !== null && roleFor({
      kind: r.kind, institution: r.institution, name: r.acct_name ?? "", cashflow_role: r.cashflow_role,
    }) === "exclude") continue;
    if (r.txn_class === "transfer_manual" || r.txn_class === "transfer") {
      transferTxns.push(txn(round2(Math.abs(r.amount))));
      if (r.amount > 0) transferOut = round2(transferOut + r.amount);
      else transferIn = round2(transferIn - r.amount);
      continue;
    }
    if (r.txn_class === "income") {
      const row = incomeBy.get(r.label) ?? { label: r.label, value: 0, txns: [] };
      row.value = round2(row.value + -r.amount);
      row.txns.push(txn(round2(-r.amount)));
      incomeBy.set(r.label, row);
    } else if (r.txn_class === "saved") {
      // grouped by destination (merchant/name). Sign-agnostic on purpose:
      // an outflow to Vanguard (+) and an income txn moved here (−) are both
      // "money that became savings" — display both as positive dollars saved.
      const v = round2(Math.abs(r.amount));
      const row = savedBy.get(r.label) ?? { label: r.label, value: 0, txns: [] };
      row.value = round2(row.value + v);
      row.txns.push(txn(v));
      savedBy.set(r.label, row);
    } else {
      const key = r.cat ?? "Uncategorized";
      const grp: CategoryGroup = r.grp === "need" ? "need" : r.grp === "business" ? "business" : "want";
      const row = expenseBy.get(key) ?? { label: key, value: 0, txns: [], grp, ...(r.cat_icon ? { icon: r.cat_icon } : {}) };
      row.value = round2(row.value + r.amount);
      row.txns.push(txn(round2(r.amount)));
      expenseBy.set(key, row);
      if (grp === "need") totalNeeds = round2(totalNeeds + r.amount);
      if (grp === "business") totalBusiness = round2(totalBusiness + r.amount);
    }
  }

  const income = [...incomeBy.values()].sort((a, b) => b.value - a.value);
  const expenses = [...expenseBy.values()].sort((a, b) => b.value - a.value);
  const savedRows = [...savedBy.values()].sort((a, b) => b.value - a.value);
  const totalIncome = round2(income.reduce((s, r) => s + r.value, 0));
  const totalExpenses = round2(expenses.reduce((s, r) => s + r.value, 0));
  const totalSaved = round2(savedRows.reduce((s, r) => s + r.value, 0));

  return {
    income, totalIncome, expenses, totalExpenses,
    totalNeeds, totalBusiness, totalWants: round2(totalExpenses - totalNeeds - totalBusiness),
    savedRows, totalSaved,
    disputed: disputedTxns.length > 0
      ? { label: "Disputed", value: disputedTotal, txns: disputedTxns }
      : null,
    transfers: transferTxns.length > 0
      ? { label: "Transfer", value: Math.max(transferOut, transferIn), txns: transferTxns }
      : null,
    // active classes only — disputed/transfers must not make an otherwise-
    // empty month look like it has cash flow
    txnCount: [...incomeBy.values(), ...expenseBy.values(), ...savedBy.values()]
      .reduce((n, r) => n + r.txns.length, 0),
  };
}

/** Full post-sync derivation pass. */
export function deriveAll(d: Database.Database = db()): { classified: number; categorized: number; detected: number } {
  const classified = classifyTransactions(d);
  const categorized = categorizeTransactions(d);
  ensureMonthsFromTransactions(d);
  const detected = detectRecurring(d);
  return { classified, categorized, detected };
}
