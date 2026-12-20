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
    conn.executescript("DELETE FROM transactions; DELETE FROM accounts; DELETE FROM exchange_rates;")

    accounts = {
        "Main account": ("EUR", 250000),
        "Savings": ("EUR", 1200000),
        "PLN wallet": ("PLN", 600000),
        "US card": ("USD", 30000),
    }
    acc_ids = {}
    for name, (cur, start) in accounts.items():
        acc_ids[name] = conn.execute(
            "INSERT INTO accounts (name, currency, starting_balance) VALUES (?, ?, ?)", (name, cur, start)
        ).lastrowid
    conn.executemany(
        "INSERT INTO exchange_rates (from_currency, to_currency, rate) VALUES (?, ?, ?)",
        [("PLN", "EUR", 0.234), ("EUR", "USD", 1.08)],
    )
    cats = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM categories")}

    rnd = random.Random(42)
    today = dt.date.today()
    rows = []
    for back in range(7):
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
        if back % 2 == 0:
            rows.append((day(rnd.randint(1, 28)), acc_ids["US card"], cats["Entertainment"], "expense", rnd.randint(999, 2999), "Streaming"))
        if rnd.random() < 0.4:
            rows.append((day(rnd.randint(1, 28)), acc_ids["Main account"], cats["Health"], "expense", rnd.randint(2000, 12000), "Pharmacy"))
    conn.executemany(
        "INSERT INTO transactions (date, account_id, category_id, type, amount, note) VALUES (?, ?, ?, ?, ?, ?)",
        rows,
    )
    conn.commit()
    conn.close()
    print(f"seeded {len(rows)} fake transactions into {config.db_path}")


if __name__ == "__main__":
    main()
