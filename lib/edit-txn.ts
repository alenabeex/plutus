import type Database from "better-sqlite3-multiple-ciphers";
import { db } from "./db";

// Edit a transaction from the ⋯ menu (replaces the old Rename). Every row can
// be renamed (writes `merchant`, which the display COALESCE prefers). The
// amount can change only on manual cash entries: a bank row's amount is
// re-written by sync, so an edit there would silently revert. Disk sign is
// kept — Plaid convention, positive = money out — so the user types plain
// dollars and income stays negative.

export class TxnEditError extends Error {}

const MAX_AMOUNT = 1_000_000_000;

export interface TxnEdit {
  label: string;
  amount?: number; // positive dollars; manual entries only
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

  if (row.account_id !== null || row.plaid_txn_id !== null) {
    throw new TxnEditError("Only manual entries can change amount — bank amounts come from the bank");
  }
  const amount = Math.round(edit.amount * 100) / 100;
  if (!Number.isFinite(amount) || amount < 0.01 || amount > MAX_AMOUNT) {
    throw new TxnEditError("Amount must be between 0.01 and 1,000,000,000");
  }
  const signed = row.amount < 0 ? -amount : amount;
  d.prepare(`UPDATE transactions SET merchant = ?, amount = ? WHERE id = ?`).run(label, signed, id);
}
