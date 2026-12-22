"""Fill a database with FAKE demo data for local development.

Usage:  BUDGET_DB_PATH=data/demo.db python -m scripts.seed_demo [--force]

Refuses to touch a database that already contains transactions unless --force
is given, so it cannot pollute real budget data by accident.
"""

from __future__ import annotations

import argparse
import datetime as dt
import random

from app.config import load_config
from app.db import connect, init_db


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true", help="wipe existing data first")
    args = parser.parse_args()

    config = load_config()
    init_db(config.db_path)
    conn = connect(config.db_path)
    n = conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0]
    if n and not args.force:
        raise SystemExit(f"{config.db_path} already has {n} transactions; use --force to wipe it")
    conn.executescript("DELETE FROM budgets; DELETE FROM transactions; DELETE FROM transfers; "
                       "DELETE FROM accounts; DELETE FROM exchange_rates;")

    # name: (currency, opening balance, group, colour, icon)
    accounts = {
        "Main account": ("EUR", 250000, "regular", "#6366f1", "bank"),
        "Credit card": ("EUR", 0, "regular", "#ef4444", "card"),
        "PLN wallet": ("PLN", 600000, "regular", "#f97316", "cash"),
        "US card": ("USD", 30000, "regular", "#0ea5e9", "globe"),
        "Savings": ("EUR", 1200000, "savings", "#22c55e", "piggy"),
        "Holiday fund": ("EUR", 180000, "savings", "#14b8a6", "plane"),
        "Old bank": ("EUR", 4250, "regular", "#64748b", "briefcase"),
    }
    acc_ids = {}
    for name, (cur, start, kind, color, icon) in accounts.items():
        acc_ids[name] = conn.execute(
            "INSERT INTO accounts (name, currency, starting_balance, kind, color, icon) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (name, cur, start, kind, color, icon),
        ).lastrowid
    conn.executemany(
        "INSERT INTO exchange_rates (from_currency, to_currency, rate) VALUES (?, ?, ?)",
        [("PLN", "EUR", 0.234), ("EUR", "USD", 1.08)],
    )
    cats = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM categories")}

    rnd = random.Random(42)
    today = dt.date.today()
    rows = []
    for back in range(30):  # about 2½ years of history
        y, m = today.year, today.month - back
        while m < 1:
            y, m = y - 1, m + 12
        def day(d: int) -> str:
            date = dt.date(y, m, min(d, 28))
            return min(date, today).isoformat()
        rows.append((day(1), acc_ids["Main account"], cats["Salary"], "income", 420000, "Monthly salary"))
        rows.append((day(3), acc_ids["Main account"], cats["Housing"], "expense", 115000, "Rent"))
        rows.append((day(10), acc_ids["Main account"], cats["Utilities"], "expense", rnd.randint(9000, 16000), "Electricity & internet"))
        rows.append((day(5), acc_ids["Savings"], cats["Other income"], "income", rnd.randint(2000, 4000), "Interest"))
        for _ in range(rnd.randint(6, 10)):
            rows.append((day(rnd.randint(1, 28)), acc_ids["Main account"], cats["Groceries"], "expense", rnd.randint(1500, 9000), None))
        for _ in range(rnd.randint(2, 5)):
            rows.append((day(rnd.randint(1, 28)), acc_ids["Main account"], cats["Eating out"], "expense", rnd.randint(1200, 6000), None))
        rows.append((day(rnd.randint(1, 28)), acc_ids["Main account"], cats["Transport"], "expense", rnd.randint(3000, 9000), "Fuel"))
        for _ in range(rnd.randint(2, 4)):
            rows.append((day(rnd.randint(1, 28)), acc_ids["PLN wallet"], cats["Groceries"], "expense", rnd.randint(3000, 25000), "Market"))
        rows.append((day(rnd.randint(1, 28)), acc_ids["PLN wallet"], cats["Entertainment"], "expense", rnd.randint(4000, 15000), "Cinema"))
        rows.append((day(rnd.randint(1, 28)), acc_ids["Credit card"], cats["Eating out"], "expense", rnd.randint(2000, 8000), "Dinner"))
        if back == 6:
            rows.append((day(15), acc_ids["Old bank"], cats["Utilities"], "expense", 1500, "Account fee"))
        if back % 2 == 0:
            rows.append((day(rnd.randint(1, 28)), acc_ids["US card"], cats["Entertainment"], "expense", rnd.randint(999, 2999), "Streaming"))
        if rnd.random() < 0.4:
            rows.append((day(rnd.randint(1, 28)), acc_ids["Main account"], cats["Health"], "expense", rnd.randint(2000, 12000), "Pharmacy"))
    # Most transactions are in the account's currency...
    currency_of = {acc_ids[name]: cur for name, (cur, *_rest) in accounts.items()}
    full_rows = [(d, a, c, t, amt, currency_of[a], amt, note) for d, a, c, t, amt, note in rows]
    # ...plus a few card payments abroad, charged to EUR accounts at a slightly worse rate.
    for back in range(3):
        y, m = today.year, today.month - back
        while m < 1:
            y, m = y - 1, m + 12
        date = min(dt.date(y, m, 12), today).isoformat()
        usd = rnd.randint(1500, 9000)
        full_rows.append((date, acc_ids["Main account"], cats["Eating out"], "expense",
                          usd, "USD", round(usd / 1.08 * 1.015), "Trip: dinner in USD"))
        pln = rnd.randint(5000, 30000)
        full_rows.append((date, acc_ids["Credit card"], cats["Groceries"], "expense",
                          pln, "PLN", round(pln * 0.234 * 1.01), "Shopping in Poland"))
    conn.executemany(
        "INSERT INTO transactions (date, account_id, category_id, type, amount, currency, account_amount, note) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        full_rows,
    )
    # Transfers: monthly saving and card payoff, plus occasional PLN top-ups and holiday saving.
    transfers = []
    for back in range(30):
        y, m = today.year, today.month - back
        while m < 1:
            y, m = y - 1, m + 12
        date = lambda d: min(dt.date(y, m, d), today).isoformat()  # noqa: E731
        transfers.append((date(2), acc_ids["Main account"], acc_ids["Savings"], 50000, 50000, "Monthly saving"))
        card = rnd.randint(8000, 20000)
        transfers.append((date(25), acc_ids["Main account"], acc_ids["Credit card"], card, card, "Card repayment"))
        if back % 3 == 0:
            eur = 20000
            transfers.append((date(8), acc_ids["Main account"], acc_ids["PLN wallet"], eur, round(eur / 0.234 * 0.98), "Cash for Poland"))
            transfers.append((date(20), acc_ids["Savings"], acc_ids["Holiday fund"], 30000, 30000, None))
    conn.executemany(
        "INSERT INTO transfers (date, from_account_id, to_account_id, from_amount, to_amount, note) VALUES (?, ?, ?, ?, ?, ?)",
        transfers,
    )
    conn.execute("UPDATE accounts SET archived = 1 WHERE id = ?", (acc_ids["Old bank"],))
    # Monthly budgets (in EUR) for the last six months, including the current one.
    plan = {"Groceries": 60000, "Housing": 115000, "Utilities": 15000, "Eating out": 20000,
            "Transport": 8000, "Entertainment": 7000}
    for back in range(6):
        y, m = today.year, today.month - back
        while m < 1:
            y, m = y - 1, m + 12
        for name, amount in plan.items():
            if name in cats:
                conn.execute("INSERT INTO budgets (category_id, month, amount, currency) VALUES (?, ?, ?, 'EUR')",
                             (cats[name], f"{y:04d}-{m:02d}", amount))
    conn.commit()
    conn.close()
    print(f"seeded {len(full_rows)} fake transactions and {len(transfers)} transfers into {config.db_path}")


if __name__ == "__main__":
    main()
