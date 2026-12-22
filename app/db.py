"""SQLite access: schema, connections, backup."""

from __future__ import annotations

import sqlite3
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id               INTEGER PRIMARY KEY,
    name             TEXT    NOT NULL UNIQUE,
    currency         TEXT    NOT NULL,
    -- Hidden opening offset: current balance = starting_balance + income - expenses.
    -- The UI only shows and edits the current balance; adjusting it rewrites this offset.
    starting_balance INTEGER NOT NULL DEFAULT 0,
    kind             TEXT    NOT NULL DEFAULT 'regular' CHECK (kind IN ('regular', 'savings')),
    archived         INTEGER NOT NULL DEFAULT 0,
    color            TEXT    NOT NULL DEFAULT '#6366f1',
    icon             TEXT    NOT NULL DEFAULT 'wallet'
);

CREATE TABLE IF NOT EXISTS categories (
    id    INTEGER PRIMARY KEY,
    name  TEXT NOT NULL,
    color TEXT NOT NULL,
    type  TEXT NOT NULL CHECK (type IN ('income', 'expense')),
    icon  TEXT NOT NULL DEFAULT 'tag',
    UNIQUE (name, type)
);

CREATE TABLE IF NOT EXISTS transactions (TX_COLUMNS);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category_id);

-- Money moved between two of the user's own accounts. Not income or expense, so it never
-- appears in the summary or budgets. from_amount / to_amount are in each account's currency.
CREATE TABLE IF NOT EXISTS transfers (
    id              INTEGER PRIMARY KEY,
    date            TEXT    NOT NULL,
    from_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    to_account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    from_amount     INTEGER NOT NULL CHECK (from_amount > 0),
    to_amount       INTEGER NOT NULL CHECK (to_amount > 0),
    note            TEXT,
    CHECK (from_account_id <> to_account_id)
);
CREATE INDEX IF NOT EXISTS idx_transfer_date ON transfers(date);

CREATE TABLE IF NOT EXISTS exchange_rates (
    id            INTEGER PRIMARY KEY,
    from_currency TEXT NOT NULL,
    to_currency   TEXT NOT NULL,
    rate          REAL NOT NULL CHECK (rate > 0),
    UNIQUE (from_currency, to_currency)
);

-- Monthly budget per expense category, stored in the base currency active when it was set.
CREATE TABLE IF NOT EXISTS budgets (
    id          INTEGER PRIMARY KEY,
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    month       TEXT    NOT NULL,
    amount      INTEGER NOT NULL CHECK (amount > 0),
    currency    TEXT    NOT NULL,
    UNIQUE (category_id, month)
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

# Transaction columns, shared by the schema and the migration that rebuilds older tables.
# amount/currency: the transaction itself (what was paid or received).
# account_amount: what it changed the account by, in the account's currency. Equal to
# amount when currency is the account's currency. The exchange rate is implied by the two.
TX_COLUMNS = """
    id             INTEGER PRIMARY KEY,
    date           TEXT    NOT NULL,
    account_id     INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    category_id    INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    type           TEXT    NOT NULL CHECK (type IN ('income', 'expense')),
    amount         INTEGER NOT NULL CHECK (amount > 0),
    currency       TEXT    NOT NULL,
    account_amount INTEGER NOT NULL CHECK (account_amount > 0),
    note           TEXT
"""
SCHEMA = SCHEMA.replace("TX_COLUMNS", TX_COLUMNS)

DEFAULT_CATEGORIES = [
    ("Salary", "#22c55e", "income", "briefcase"),
    ("Other income", "#14b8a6", "income", "coins"),
    ("Groceries", "#f97316", "expense", "cart"),
    ("Housing", "#6366f1", "expense", "home"),
    ("Utilities", "#0ea5e9", "expense", "bolt"),
    ("Transport", "#eab308", "expense", "bus"),
    ("Eating out", "#ec4899", "expense", "utensils"),
    ("Health", "#ef4444", "expense", "pill"),
    ("Entertainment", "#a855f7", "expense", "film"),
    ("Other", "#64748b", "expense", "tag"),
]


def connect(db_path: Path) -> sqlite3.Connection:
    # FastAPI may open the per-request connection in one worker thread and run the
    # endpoint in another; each connection is still used by only one request at a time.
    conn = sqlite3.connect(db_path, timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db(db_path: Path) -> None:
    """Create the schema; on a brand-new database also add defaults."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = connect(db_path)
    try:
        conn.executescript(SCHEMA)
        migrate(conn)
        if conn.execute("SELECT 1 FROM settings WHERE key = 'base_currency'").fetchone() is None:
            conn.execute("INSERT INTO settings (key, value) VALUES ('base_currency', 'EUR')")
            if conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0] == 0:
                conn.executemany(
                    "INSERT INTO categories (name, color, type, icon) VALUES (?, ?, ?, ?)", DEFAULT_CATEGORIES
                )
        conn.commit()
    finally:
        conn.close()


# Columns added after v1: (table, column, definition). Applied to older databases.
ADDED_COLUMNS = [
    ("accounts", "kind", "TEXT NOT NULL DEFAULT 'regular' CHECK (kind IN ('regular', 'savings'))"),
    ("accounts", "archived", "INTEGER NOT NULL DEFAULT 0"),
    ("accounts", "color", "TEXT NOT NULL DEFAULT '#6366f1'"),
    ("accounts", "icon", "TEXT NOT NULL DEFAULT 'wallet'"),
    ("categories", "icon", "TEXT NOT NULL DEFAULT 'tag'"),
]


def migrate(conn: sqlite3.Connection) -> None:
    """Add columns missing from databases created by older versions (additive only)."""
    for table, column, definition in ADDED_COLUMNS:
        existing = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        if column not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
            if (table, column) == ("categories", "icon"):
                # Give the built-in categories their usual icons; others keep 'tag'.
                conn.executemany(
                    "UPDATE categories SET icon = ? WHERE name = ? AND type = ?",
                    [(icon, name, type_) for name, _color, type_, icon in DEFAULT_CATEGORIES],
                )

    # Transactions before multi-currency support had a single `amount` in the account's
    # currency. Rebuild the table, copying it into both amount pairs.
    tx_columns = {r[1] for r in conn.execute("PRAGMA table_info(transactions)")}
    if "account_amount" not in tx_columns:
        conn.commit()
        conn.executescript(f"""
            BEGIN;
            CREATE TABLE transactions_new ({TX_COLUMNS});
            INSERT INTO transactions_new
                (id, date, account_id, category_id, type, amount, currency, account_amount, note)
            SELECT t.id, t.date, t.account_id, t.category_id, t.type, t.amount, a.currency, t.amount, t.note
            FROM transactions t JOIN accounts a ON a.id = t.account_id;
            DROP TABLE transactions;
            ALTER TABLE transactions_new RENAME TO transactions;
            CREATE INDEX idx_tx_date ON transactions(date);
            CREATE INDEX idx_tx_account ON transactions(account_id);
            CREATE INDEX idx_tx_category ON transactions(category_id);
            COMMIT;
        """)


def backup_to(db_path: Path, dest: Path) -> None:
    """Consistent online copy using SQLite's backup API (safe while the app runs)."""
    src = sqlite3.connect(db_path)
    dst = sqlite3.connect(dest)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
