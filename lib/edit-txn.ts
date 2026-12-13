import type Database from "better-sqlite3-multiple-ciphers";
import { db } from "./db";

// Edit a transaction from the ⋯ menu (replaces the old Rename). Every row can
// be renamed (writes `merchant`, which the display COALESCE prefers). The
// amount can change on any row. A manual entry's amount is rewritten in
// place; a bank row's goes to `amount_override`, because a Plaid "modified"
// event (pending → settled) rewrites `amount` — setting it back to the
// bank's figure clears the override. Disk sign is kept — Plaid convention,
// positive = money out — so the user types plain dollars and income stays
// negative.

export class TxnEditError extends Error {}

const MAX_AMOUNT = 1_000_000_000;

export interface TxnEdit {
  label: string;
  amount?: number; // positive dollars
}

export function editTxn(d: Database.Database = db(), id: number, edit: TxnEdit): void {
  const row = d
    .prepare(`SELECT amount, account_id, plaid_txn_id FROM transactions WHERE id = ?`)
    .get(id) as { amount: number; account_id: number | null; plaid_txn_id: string | null } | undefined;
  if (!row) throw new TxnEditError("transaction not found");

  const label = typeof edit.label === "string" ? edit.label.trim() : "";
  if (!label || label.length > 80) throw new TxnEditError("Label must be 1–80 characters");

  if (edit.amount === undefined) {
    d.prepare(`UPDATE transactions SET merchant = ? WHERE id = ?`).run(label, id);
    return;
  }

  const amount = Math.round(edit.amount * 100) / 100;
  if (!Number.isFinite(amount) || amount < 0.01 || amount > MAX_AMOUNT) {
    throw new TxnEditError("Amount must be between 0.01 and 1,000,000,000");
  }
  const signed = row.amount < 0 ? -amount : amount;
  if (row.account_id !== null || row.plaid_txn_id !== null) {
    // equal to the bank's figure = no override (reset), else store the edit
    const override = signed === row.amount ? null : signed;
    d.prepare(`UPDATE transactions SET merchant = ?, amount_override = ? WHERE id = ?`).run(label, override, id);
    return;
  }
  d.prepare(`UPDATE transactions SET merchant = ?, amount = ? WHERE id = ?`).run(label, signed, id);
}
