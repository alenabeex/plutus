import { NextRequest, NextResponse } from "next/server";
import { requireUnlocked, withRefreshedSession, withJsonErrors } from "@/lib/auth";
import { db } from "@/lib/db";
import { addManualTxn, ManualTxnError, type ManualTxnInput } from "@/lib/add-manual-txn";
import { deleteManualTxn, ManualTxnDeleteError } from "@/lib/delete-manual-txn";
import { editTxn, TxnEditError } from "@/lib/edit-txn";
import { setTxnDate, TxnDateError } from "@/lib/set-txn-date";
import { uncategorizeTxn } from "@/lib/category-ops";
import { isValidMonthKey } from "@/lib/format";

export const runtime = "nodejs";

// The write paths the read-only Cash Flow redesign allows (spec 2026-07-27's
// own rule: edit the transaction, never the sheet). PUT edits one existing
// transaction; POST (bottom of file) adds a manual cash entry. PUT actions:
//  - "category": recategorize one transaction, then learn a category_rules
//    row for its merchant (derive.ts:83's design — "corrections made in the
//    app become new rows in category_rules and win over these") so future
//    transactions from that merchant categorize themselves on the next sync.
//  - "dispute": mark a transaction excluded from Cash Flow entirely (wrong
//    charge, refunded in cash, etc.) — no undo UI yet, see report.
//  - "move": reclassify a transaction into a different Cash Flow area —
//    income, saved (money that became investments), expense, or disputed
//    (the visible folder at the bottom of Expenses; stored as
//    txn_class='excluded', same value "dispute" always wrote, so old rows
//    and new ones are one population). Moving to expense takes an optional
//    categoryId so the txn lands in a real category instead of
//    Uncategorized. classifyTransactions only fills NULL txn_class rows,
//    so a manual move sticks across syncs. "transfer" (2026-11-14) is the
//    Transfer folder under Disputed — own-account money the classifier
//    took for income or spending; stored as 'transfer_manual', never the
//    classifier's 'transfer', whose legacy upgrade passes would re-decide it.
//  - "date": re-date the transaction so it counts as an entry for that
//    date's month (lib/set-txn-date — the tested seam). The bank's date is
//    untouched; setting it back to the bank date clears the edit.
//  - "edit": change the display label (writes `merchant`, which the display
//    COALESCE prefers, so future rule-learning keys on the name the user
//    recognizes) and the amount (an override on bank rows, in place on
//    manual ones). lib/edit-txn is the tested seam.
type Body =
  | { id: number; action: "category"; categoryId: number }
  | { id: number; action: "dispute" }
  | { id: number; action: "move"; to: "income" | "saved" | "expense" | "disputed" | "transfer"; categoryId?: number | null }
  | { id: number; action: "date"; date: string }
  | { id: number; action: "edit"; label: string; amount?: number };

export const PUT = withJsonErrors(async (req: NextRequest) => {
  const locked = requireUnlocked(req);
  if (locked) return locked;

  const body = (await req.json()) as Partial<Body>;
  if (typeof body.id !== "number") {
    return NextResponse.json({ ok: false, error: "id is required" }, { status: 400 });
  }

  const d = db();
  const txn = d.prepare(`SELECT id, merchant FROM transactions WHERE id = ?`).get(body.id) as
    { id: number; merchant: string | null } | undefined;
  if (!txn) {
    return NextResponse.json({ ok: false, error: "transaction not found" }, { status: 400 });
  }

  if (body.action === "category") {
    const categoryId = (body as { categoryId?: number }).categoryId;
    if (typeof categoryId !== "number") {
      return NextResponse.json({ ok: false, error: "categoryId is required" }, { status: 400 });
    }
    const category = d.prepare(`SELECT id FROM categories WHERE id = ?`).get(categoryId);
    if (!category) {
      return NextResponse.json({ ok: false, error: "category not found" }, { status: 400 });
    }

    d.prepare(`UPDATE transactions SET category_id = ?, no_auto_category = 0 WHERE id = ?`).run(categoryId, body.id);

    // Rule-learning: only merchants (a name-only txn has nothing stable to
    // pattern-match on). Update an existing exact-pattern rule rather than
    // duplicating it — categorizeTransactions matches longest pattern first,
    // so a duplicate would just be dead weight, not a correctness bug.
    const merchant = txn.merchant?.trim();
    if (merchant) {
      const pattern = merchant.toLowerCase();
      const existingRule = d
        .prepare(`SELECT id FROM category_rules WHERE field = 'merchant' AND pattern = ?`)
        .get(pattern) as { id: number } | undefined;
      if (existingRule) {
        d.prepare(`UPDATE category_rules SET category_id = ? WHERE id = ?`).run(categoryId, existingRule.id);
      } else {
        d.prepare(`INSERT INTO category_rules (pattern, field, category_id) VALUES (?, 'merchant', ?)`)
          .run(pattern, categoryId);
      }
    }

    return withRefreshedSession(req, { ok: true });
  }

  if (body.action === "move") {
    const to = (body as { to?: string }).to;
    if (to !== "income" && to !== "saved" && to !== "expense" && to !== "disputed" && to !== "transfer") {
      return NextResponse.json({ ok: false, error: "bad destination" }, { status: 400 });
    }
    if (to === "disputed") {
      // keep category_id: the row leaves Cash Flow, it isn't re-categorized.
      // (The picker always sends a categoryId on the way back, so the kept
      // one only matters to a caller that moves to expense without one.)
      d.prepare(`UPDATE transactions SET txn_class = 'excluded' WHERE id = ?`).run(body.id);
    } else if (to === "transfer") {
      // same as disputed: category_id is left as it was
      d.prepare(`UPDATE transactions SET txn_class = 'transfer_manual' WHERE id = ?`).run(body.id);
    } else if (to === "expense") {
      const categoryId = (body as { categoryId?: number | null }).categoryId;
      if (categoryId === null) {
        // explicit null = the picker's Uncategorized chip: file it there on
        // purpose and keep the rule engine from putting it back
        uncategorizeTxn(d, body.id);
      } else if (typeof categoryId === "number") {
        const category = d.prepare(`SELECT id FROM categories WHERE id = ?`).get(categoryId);
        if (!category) {
          return NextResponse.json({ ok: false, error: "category not found" }, { status: 400 });
        }
        d.prepare(`UPDATE transactions SET txn_class = 'expense', category_id = ?, no_auto_category = 0 WHERE id = ?`)
          .run(categoryId, body.id);
      } else {
        d.prepare(`UPDATE transactions SET txn_class = 'expense' WHERE id = ?`).run(body.id);
      }
    } else {
      // income/saved don't use categories — clear any stale one
      d.prepare(`UPDATE transactions SET txn_class = ?, category_id = NULL WHERE id = ?`)
        .run(to, body.id);
    }
    return withRefreshedSession(req, { ok: true });
  }

  if (body.action === "date") {
    try {
      setTxnDate(d, body.id, (body as { date?: unknown }).date);
    } catch (e) {
      if (e instanceof TxnDateError) {
        return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
      }
      throw e;
    }
    return withRefreshedSession(req, { ok: true });
  }

  if (body.action === "edit") {
    const { label, amount } = body as { label?: unknown; amount?: unknown };
    if (typeof label !== "string" || (amount !== undefined && typeof amount !== "number")) {
      return NextResponse.json({ ok: false, error: "invalid label or amount" }, { status: 400 });
    }
    try {
      editTxn(d, body.id, { label, amount });
    } catch (e) {
      if (e instanceof TxnEditError) {
        return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
      }
      throw e;
    }
    return withRefreshedSession(req, { ok: true });
  }

  if (body.action === "dispute") {
    // cashflowView's query filters txn_class IN ('income','expense'), so an
    // 'excluded' txn drops out of rows AND totals on the next GET. classify-
    // Transactions only fills NULL txn_class rows, so this sticks.
    d.prepare(`UPDATE transactions SET txn_class = 'excluded' WHERE id = ?`).run(body.id);
    return withRefreshedSession(req, { ok: true });
  }

  return NextResponse.json({ ok: false, error: "unknown action" }, { status: 400 });
});

// Manual cash entry (Alena 2026-10-30): a cash income, cash expense, or
// saving with no linked account behind it, added from the Cash Flow cards.
// Validation and the sign convention live in lib/add-manual-txn.ts (the
// tested seam). Only its ManualTxnError becomes a 400 — anything else (DB
// open, lock, disk) falls through to withJsonErrors' generic 500 so driver
// text never reaches the client.
export const POST = withJsonErrors(async (req: NextRequest) => {
  const locked = requireUnlocked(req);
  if (locked) return locked;

  const raw = await req.json().catch(() => null);
  if (typeof raw !== "object" || raw === null) {
    return NextResponse.json({ ok: false, error: "invalid body" }, { status: 400 });
  }
  const body = raw as Partial<ManualTxnInput>;
  if (body.kind !== "income" && body.kind !== "expense" && body.kind !== "saved") {
    return NextResponse.json({ ok: false, error: "bad kind" }, { status: 400 });
  }
  if (typeof body.date !== "string" || typeof body.label !== "string" || typeof body.amount !== "number") {
    return NextResponse.json({ ok: false, error: "invalid date, label or amount" }, { status: 400 });
  }
  if (body.month !== undefined && !isValidMonthKey(body.month)) {
    return NextResponse.json({ ok: false, error: "bad-month" }, { status: 400 });
  }
  const d = db();
  try {
    const id = addManualTxn(d, {
      kind: body.kind, date: body.date, label: body.label, amount: body.amount,
      categoryId: typeof body.categoryId === "number" ? body.categoryId : undefined,
      month: body.month,
    });
    return withRefreshedSession(req, { ok: true, id });
  } catch (e) {
    if (e instanceof ManualTxnError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
    }
    throw e;
  }
});

// Delete a manual cash entry (⋯ menu → Delete). lib/delete-manual-txn is the
// tested seam; bank-synced rows are refused there (400), not deleted.
export const DELETE = withJsonErrors(async (req: NextRequest) => {
  const locked = requireUnlocked(req);
  if (locked) return locked;

  const raw = await req.json().catch(() => null);
  const id = typeof raw === "object" && raw !== null ? (raw as { id?: unknown }).id : undefined;
  if (typeof id !== "number") {
    return NextResponse.json({ ok: false, error: "id is required" }, { status: 400 });
  }
  try {
    deleteManualTxn(db(), id);
    return withRefreshedSession(req, { ok: true });
  } catch (e) {
    if (e instanceof ManualTxnDeleteError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: 400 });
    }
    throw e;
  }
});
