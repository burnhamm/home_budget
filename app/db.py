"""SQLite access: schema, connections, backup."""

from __future__ import annotations

import sqlite3
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id               INTEGER PRIMARY KEY,
    name             TEXT    NOT NULL UNIQUE,
    currency         TEXT    NOT NULL,
    starting_balance INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS categories (
    id    INTEGER PRIMARY KEY,
    name  TEXT NOT NULL,
    color TEXT NOT NULL,
    type  TEXT NOT NULL CHECK (type IN ('income', 'expense')),
    UNIQUE (name, type)
);

CREATE TABLE IF NOT EXISTS transactions (
    id          INTEGER PRIMARY KEY,
    date        TEXT    NOT NULL,
    account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    type        TEXT    NOT NULL CHECK (type IN ('income', 'expense')),
    amount      INTEGER NOT NULL CHECK (amount > 0),
    note        TEXT
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category_id);

CREATE TABLE IF NOT EXISTS exchange_rates (
    id            INTEGER PRIMARY KEY,
    from_currency TEXT NOT NULL,
    to_currency   TEXT NOT NULL,
    rate          REAL NOT NULL CHECK (rate > 0),
    UNIQUE (from_currency, to_currency)
);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

DEFAULT_CATEGORIES = [
    ("Salary", "#22c55e", "income"),
    ("Other income", "#14b8a6", "income"),
    ("Groceries", "#f97316", "expense"),
    ("Housing", "#6366f1", "expense"),
    ("Utilities", "#0ea5e9", "expense"),
    ("Transport", "#eab308", "expense"),
    ("Eating out", "#ec4899", "expense"),
    ("Health", "#ef4444", "expense"),
    ("Entertainment", "#a855f7", "expense"),
    ("Other", "#64748b", "expense"),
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
        if conn.execute("SELECT 1 FROM settings WHERE key = 'base_currency'").fetchone() is None:
            conn.execute("INSERT INTO settings (key, value) VALUES ('base_currency', 'EUR')")
            if conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0] == 0:
                conn.executemany(
                    "INSERT INTO categories (name, color, type) VALUES (?, ?, ?)", DEFAULT_CATEGORIES
                )
        conn.commit()
    finally:
        conn.close()


def backup_to(db_path: Path, dest: Path) -> None:
    """Consistent online copy using SQLite's backup API (safe while the app runs)."""
    src = sqlite3.connect(db_path)
    dst = sqlite3.connect(dest)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
