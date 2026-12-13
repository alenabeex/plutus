import type Database from "better-sqlite3-multiple-ciphers";
import { db } from "./db";

// Delete a manual cash entry (the ⋯ menu's Delete). Only rows addManualTxn
// made qualify — no account and no plaid_txn_id. A bank-synced row would
// come straight back on the next sync, so those get Dispute instead.

/** Caller asked for something not allowed — the route answers with a 400. */
export class ManualTxnDeleteError extends Error {}

export function deleteManualTxn(d: Database.Database = db(), id: number): void {
  const r = d
    .prepare(`DELETE FROM transactions WHERE id = ? AND account_id IS NULL AND plaid_txn_id IS NULL`)
    .run(id);
  if (r.changes === 0) {
    throw new ManualTxnDeleteError("Only manual entries can be deleted — bank transactions can be disputed instead");
  }
}
