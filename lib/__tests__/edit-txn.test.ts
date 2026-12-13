import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { addManualTxn } from "../add-manual-txn";
import { editTxn, TxnEditError } from "../edit-txn";

function makeDb(): Database.Database {
  const d = new Database(":memory:");
  d.exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, sort INTEGER DEFAULT 0, grp TEXT, icon TEXT);
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY, account_id INTEGER, plaid_txn_id TEXT UNIQUE,
      date TEXT, name TEXT, merchant TEXT, amount REAL, category_id INTEGER,
      pending INTEGER DEFAULT 0, txn_class TEXT, pfc TEXT, date_override TEXT
    );
  `);
  return d;
}
const row = (d: Database.Database, id: number) =>
  d.prepare(`SELECT * FROM transactions WHERE id = ?`).get(id) as Record<string, unknown>;
const bank = (d: Database.Database) =>
  d.prepare(`INSERT INTO transactions (id, account_id, plaid_txn_id, date, name, amount, txn_class)
             VALUES (7, 1, 'p-1', '2026-10-01', 'COFFEE', 4, 'expense')`).run();

describe("editTxn", () => {
  let d: Database.Database;
  beforeEach(() => { d = makeDb(); });

  it("renames any transaction via merchant", () => {
    bank(d);
    editTxn(d, 7, { label: "  Blue Bottle " });
    expect(row(d, 7).merchant).toBe("Blue Bottle");
    expect(row(d, 7).amount).toBe(4);
  });

  it("changes a manual expense amount, keeping money-out positive", () => {
    const id = addManualTxn(d, { kind: "expense", date: "2026-10-12", label: "Lunch", amount: 20 });
    editTxn(d, id, { label: "Lunch", amount: 12.5 });
    expect(row(d, id).amount).toBe(12.5);
  });

  it("changes a manual income amount, keeping income negative", () => {
    const id = addManualTxn(d, { kind: "income", date: "2026-10-12", label: "Friend repaid", amount: 40 });
    editTxn(d, id, { label: "Friend repaid", amount: 25 });
    expect(row(d, id).amount).toBe(-25);
  });

  it("refuses an amount change on a bank row (sync would overwrite it)", () => {
    bank(d);
    expect(() => editTxn(d, 7, { label: "Coffee", amount: 9 })).toThrow(TxnEditError);
    expect(row(d, 7).amount).toBe(4);
    expect(row(d, 7).merchant ?? null).toBeNull();
  });

  it("rejects bad labels and amounts without changing the row", () => {
    const id = addManualTxn(d, { kind: "expense", date: "2026-10-12", label: "Lunch", amount: 20 });
    expect(() => editTxn(d, id, { label: "  " })).toThrow(TxnEditError);
    expect(() => editTxn(d, id, { label: "x".repeat(81) })).toThrow(TxnEditError);
    expect(() => editTxn(d, id, { label: "Lunch", amount: 0 })).toThrow(TxnEditError);
    expect(() => editTxn(d, id, { label: "Lunch", amount: Number.NaN })).toThrow(TxnEditError);
    expect(row(d, id).amount).toBe(20);
  });

  it("rejects an unknown id", () => {
    expect(() => editTxn(d, 999, { label: "x" })).toThrow(TxnEditError);
  });
});
