import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3-multiple-ciphers";
import { addManualTxn } from "../add-manual-txn";
import { deleteManualTxn, ManualTxnDeleteError } from "../delete-manual-txn";
import { cashflowView } from "../derive";

function makeDb(): Database.Database {
  const d = new Database(":memory:");
  d.exec(`
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, sort INTEGER DEFAULT 0, grp TEXT, icon TEXT
    );
    CREATE TABLE transactions (
      id INTEGER PRIMARY KEY, account_id INTEGER, plaid_txn_id TEXT UNIQUE,
      date TEXT, name TEXT, merchant TEXT, amount REAL, category_id INTEGER,
      pending INTEGER DEFAULT 0, txn_class TEXT, pfc TEXT, date_override TEXT, amount_override REAL
    );
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, nickname TEXT, name TEXT, mask TEXT, kind TEXT, institution TEXT, cashflow_role TEXT);
  `);
  return d;
}

const count = (d: Database.Database) =>
  (d.prepare(`SELECT COUNT(*) AS n FROM transactions`).get() as { n: number }).n;

describe("deleteManualTxn", () => {
  let d: Database.Database;
  beforeEach(() => { d = makeDb(); });

  it("removes a manual cash entry", () => {
    const id = addManualTxn(d, { kind: "income", date: "2026-10-12", label: "Cash tips", amount: 80 });
    deleteManualTxn(d, id);
    expect(count(d)).toBe(0);
  });

  it("drops the entry out of the month's totals", () => {
    const id = addManualTxn(d, { kind: "income", date: "2026-10-12", label: "Cash tips", amount: 80 });
    deleteManualTxn(d, id);
    expect(cashflowView("2026-10", d).totalIncome).toBe(0);
  });

  it("refuses a bank-synced row (sync would just re-add it)", () => {
    d.prepare(`INSERT INTO transactions (id, account_id, plaid_txn_id, date, name, amount, txn_class)
               VALUES (7, 1, 'plaid-1', '2026-10-01', 'Coffee', 4, 'expense')`).run();
    expect(() => deleteManualTxn(d, 7)).toThrow(ManualTxnDeleteError);
    expect(count(d)).toBe(1);
  });

  it("refuses an id that does not exist", () => {
    expect(() => deleteManualTxn(d, 999)).toThrow(ManualTxnDeleteError);
  });
});
