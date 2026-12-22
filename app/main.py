"""FastAPI application: JSON API under /api, single-page frontend at /."""

from __future__ import annotations

import datetime as dt
import re
import sqlite3
import tempfile
from collections import defaultdict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Iterator, Literal, Optional

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.background import BackgroundTask

from . import db
from .config import Config, load_config
from .money import CURRENCIES, convert, find_rate

STATIC_DIR = Path(__file__).resolve().parent / "static"
MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
YEAR_RE = re.compile(r"^\d{4}$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

TxType = Literal["income", "expense"]


# --------------------------------------------------------------------------- models

def _check_currency(value: str) -> str:
    value = value.strip().upper()
    if value not in CURRENCIES:
        raise ValueError(f"unsupported currency '{value}'")
    return value


def _check_name(value: str) -> str:
    value = value.strip()
    if not value:
        raise ValueError("name must not be empty")
    return value


ACCOUNT_ICONS = {
    "wallet", "bank", "card", "cash", "piggy", "chart", "home", "car",
    "plane", "gift", "briefcase", "coins", "globe", "heart",
}


def _check_color(v: str) -> str:
    if not COLOR_RE.match(v):
        raise ValueError("color must look like #rrggbb")
    return v.lower()


class AccountIn(BaseModel):
    name: str = Field(max_length=100)
    currency: str
    kind: Literal["regular", "savings"] = "regular"
    color: str = "#6366f1"
    icon: str = "wallet"
    # Current balance in minor units, may be negative (e.g. a credit card).
    # On create: the opening balance (default 0). On update: omit to keep it, or give a
    # value to adjust the balance manually.
    balance: Optional[int] = None

    _name = field_validator("name")(_check_name)
    _cur = field_validator("currency")(_check_currency)
    _color = field_validator("color")(_check_color)

    @field_validator("icon")
    @classmethod
    def _icon(cls, v: str) -> str:
        if v not in ACCOUNT_ICONS:
            raise ValueError(f"unknown icon '{v}'")
        return v


CATEGORY_ICONS = {
    "tag", "cart", "utensils", "coffee", "home", "bolt", "wifi", "phone", "bus", "car",
    "fuel", "plane", "heart", "pill", "shirt", "film", "music", "book", "dumbbell", "paw",
    "gift", "shield", "receipt", "briefcase", "coins", "chart", "piggy", "cash",
}


class CategoryIn(BaseModel):
    name: str = Field(max_length=100)
    color: str
    type: TxType
    icon: str = "tag"

    _name = field_validator("name")(_check_name)
    _color = field_validator("color")(_check_color)

    @field_validator("icon")
    @classmethod
    def _icon(cls, v: str) -> str:
        if v not in CATEGORY_ICONS:
            raise ValueError(f"unknown icon '{v}'")
        return v


class TransactionIn(BaseModel):
    date: dt.date
    account_id: int
    category_id: int
    type: TxType
    amount: int = Field(gt=0, description="Transaction amount, minor units of `currency`")
    currency: Optional[str] = Field(default=None, description="Defaults to the account's currency")
    account_amount: Optional[int] = Field(
        default=None, gt=0,
        description="Amount applied to the account, in its currency. Required when `currency` "
                    "differs from the account's currency; otherwise equal to `amount`.",
    )
    note: Optional[str] = Field(default=None, max_length=500)

    @field_validator("currency")
    @classmethod
    def _currency(cls, v: Optional[str]) -> Optional[str]:
        return None if v is None else _check_currency(v)

    @field_validator("note")
    @classmethod
    def _note(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        v = v.strip()
        return v or None


class RateIn(BaseModel):
    from_currency: str
    to_currency: str
    rate: float = Field(gt=0)

    _from = field_validator("from_currency")(_check_currency)
    _to = field_validator("to_currency")(_check_currency)


class SettingsIn(BaseModel):
    base_currency: str

    _cur = field_validator("base_currency")(_check_currency)


# --------------------------------------------------------------------------- helpers

def get_conn(request: Request) -> Iterator[sqlite3.Connection]:
    conn = db.connect(request.app.state.config.db_path)
    try:
        yield conn
    finally:
        conn.close()


def check_month(month: Optional[str]) -> Optional[str]:
    if month is not None and not MONTH_RE.match(month):
        raise HTTPException(422, "month must be in YYYY-MM format")
    return month


def month_bounds(month: str) -> tuple[str, str]:
    """[first day, first day of next month) as ISO strings."""
    y, m = map(int, month.split("-"))
    start = dt.date(y, m, 1)
    end = dt.date(y + (m == 12), m % 12 + 1, 1)
    return start.isoformat(), end.isoformat()


def previous_months(month: str, count: int) -> list[str]:
    y, m = map(int, month.split("-"))
    out = []
    for _ in range(count):
        out.append(f"{y:04d}-{m:02d}")
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return list(reversed(out))


def get_or_404(conn: sqlite3.Connection, table: str, item_id: int) -> sqlite3.Row:
    row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (item_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"{table[:-1].replace('_', ' ')} {item_id} not found")
    return row


def base_currency(conn: sqlite3.Connection) -> str:
    row = conn.execute("SELECT value FROM settings WHERE key = 'base_currency'").fetchone()
    return row["value"] if row else "EUR"


def load_rates(conn: sqlite3.Connection) -> dict[tuple[str, str], float]:
    rows = conn.execute("SELECT from_currency, to_currency, rate FROM exchange_rates")
    return {(r["from_currency"], r["to_currency"]): r["rate"] for r in rows}


api = APIRouter(prefix="/api")


# --------------------------------------------------------------------------- meta

@api.get("/meta")
def meta():
    return {"currencies": CURRENCIES}


# --------------------------------------------------------------------------- accounts

# Balance = hidden opening offset + income - expenses + transfers in - transfers out.
# "transaction_count" counts transactions and transfers: both lock the currency and block deletion.
ACCOUNT_SELECT = """
SELECT a.id, a.name, a.currency, a.kind, a.archived, a.color, a.icon,
       a.starting_balance
         + COALESCE((SELECT SUM(CASE WHEN t.type = 'income' THEN t.account_amount ELSE -t.account_amount END)
                     FROM transactions t WHERE t.account_id = a.id), 0)
         + COALESCE((SELECT SUM(tr.to_amount) FROM transfers tr WHERE tr.to_account_id = a.id), 0)
         - COALESCE((SELECT SUM(tr.from_amount) FROM transfers tr WHERE tr.from_account_id = a.id), 0)
         AS balance,
       (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id)
         + (SELECT COUNT(*) FROM transfers tr WHERE a.id IN (tr.from_account_id, tr.to_account_id))
         AS transaction_count,
       (SELECT COUNT(*) FROM transactions t
         WHERE t.account_id = a.id AND substr(t.date, 1, 4) = strftime('%Y', 'now', 'localtime'))
         + (SELECT COUNT(*) FROM transfers tr
            WHERE a.id IN (tr.from_account_id, tr.to_account_id)
              AND substr(tr.date, 1, 4) = strftime('%Y', 'now', 'localtime'))
         AS transactions_this_year
FROM accounts a
"""


def fetch_account(conn: sqlite3.Connection, account_id: int) -> dict:
    row = conn.execute(ACCOUNT_SELECT + " WHERE a.id = ?", (account_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"account {account_id} not found")
    account = dict(row)
    account["archived"] = bool(account["archived"])
    return account


@api.get("/accounts")
def list_accounts(conn=Depends(get_conn)):
    rows = conn.execute(ACCOUNT_SELECT + " ORDER BY a.name COLLATE NOCASE")
    return [{**dict(r), "archived": bool(r["archived"])} for r in rows]


@api.post("/accounts", status_code=201)
def create_account(body: AccountIn, conn=Depends(get_conn)):
    try:
        cur = conn.execute(
            "INSERT INTO accounts (name, currency, kind, color, icon, starting_balance) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (body.name, body.currency, body.kind, body.color, body.icon, body.balance or 0),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"an account named '{body.name}' already exists")
    return fetch_account(conn, cur.lastrowid)


@api.put("/accounts/{account_id}")
def update_account(account_id: int, body: AccountIn, conn=Depends(get_conn)):
    existing = fetch_account(conn, account_id)
    if body.currency != existing["currency"] and existing["transaction_count"] > 0:
        raise HTTPException(
            409,
            "cannot change the currency of an account that has transactions "
            "(their amounts are in the old currency)",
        )
    # Manual balance adjustment: shift the hidden opening offset by the difference.
    offset_shift = 0 if body.balance is None else body.balance - existing["balance"]
    try:
        conn.execute(
            "UPDATE accounts SET name = ?, currency = ?, kind = ?, color = ?, icon = ?, "
            "starting_balance = starting_balance + ? WHERE id = ?",
            (body.name, body.currency, body.kind, body.color, body.icon, offset_shift, account_id),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"an account named '{body.name}' already exists")
    return fetch_account(conn, account_id)


@api.delete("/accounts/{account_id}", status_code=204)
def delete_account(account_id: int, conn=Depends(get_conn)):
    """Only accounts without any transactions can be deleted; others can be archived."""
    existing = fetch_account(conn, account_id)
    if existing["transaction_count"] > 0:
        raise HTTPException(
            409,
            f"account has {existing['transaction_count']} transaction(s) or transfer(s); archive it instead",
        )
    conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
    conn.commit()


class ArchiveIn(BaseModel):
    archived: bool


@api.put("/accounts/{account_id}/archived")
def set_archived(account_id: int, body: ArchiveIn, conn=Depends(get_conn)):
    """Archive or restore an account. Accounts are archived instead of deleted."""
    fetch_account(conn, account_id)
    conn.execute("UPDATE accounts SET archived = ? WHERE id = ?", (int(body.archived), account_id))
    conn.commit()
    return fetch_account(conn, account_id)


# --------------------------------------------------------------------------- categories

CATEGORY_SELECT = """
SELECT c.id, c.name, c.color, c.type, c.icon, COUNT(t.id) AS transaction_count
FROM categories c LEFT JOIN transactions t ON t.category_id = c.id
"""


def fetch_category(conn: sqlite3.Connection, category_id: int) -> dict:
    row = conn.execute(CATEGORY_SELECT + " WHERE c.id = ? GROUP BY c.id", (category_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"category {category_id} not found")
    return dict(row)


@api.get("/categories")
def list_categories(conn=Depends(get_conn)):
    rows = conn.execute(CATEGORY_SELECT + " GROUP BY c.id ORDER BY c.type DESC, c.name COLLATE NOCASE")
    return [dict(r) for r in rows]


@api.post("/categories", status_code=201)
def create_category(body: CategoryIn, conn=Depends(get_conn)):
    try:
        cur = conn.execute(
            "INSERT INTO categories (name, color, type, icon) VALUES (?, ?, ?, ?)",
            (body.name, body.color, body.type, body.icon),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"an {body.type} category named '{body.name}' already exists")
    return fetch_category(conn, cur.lastrowid)


@api.put("/categories/{category_id}")
def update_category(category_id: int, body: CategoryIn, conn=Depends(get_conn)):
    existing = fetch_category(conn, category_id)
    if body.type != existing["type"] and existing["transaction_count"] > 0:
        raise HTTPException(409, "cannot change the type of a category that has transactions")
    try:
        conn.execute(
            "UPDATE categories SET name = ?, color = ?, type = ?, icon = ? WHERE id = ?",
            (body.name, body.color, body.type, body.icon, category_id),
        )
        if body.type != "expense":
            conn.execute("DELETE FROM budgets WHERE category_id = ?", (category_id,))  # budgets are expense-only
        conn.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"an {body.type} category named '{body.name}' already exists")
    return fetch_category(conn, category_id)


@api.delete("/categories/{category_id}", status_code=204)
def delete_category(category_id: int, conn=Depends(get_conn)):
    existing = fetch_category(conn, category_id)
    if existing["transaction_count"] > 0:
        raise HTTPException(
            409,
            f"category is used by {existing['transaction_count']} transaction(s); "
            "recategorise or delete them first",
        )
    conn.execute("DELETE FROM categories WHERE id = ?", (category_id,))
    conn.commit()


# --------------------------------------------------------------------------- transactions

TX_SELECT = """
SELECT t.id, t.date, t.type, t.amount, t.currency, t.account_amount, t.note,
       t.account_id, a.name AS account_name, a.currency AS account_currency,
       a.archived AS account_archived, a.color AS account_color, a.icon AS account_icon,
       t.category_id, c.name AS category_name, c.color AS category_color,
       c.icon AS category_icon
FROM transactions t
JOIN accounts a ON a.id = t.account_id
JOIN categories c ON c.id = t.category_id
"""


def require_active_account(conn: sqlite3.Connection, account_id: int) -> None:
    """Archived accounts are frozen: no transactions can be added, changed or removed."""
    account = get_or_404(conn, "accounts", account_id)
    if account["archived"]:
        raise HTTPException(
            409, f"account '{account['name']}' is archived; restore it to change its transactions"
        )


def validate_transaction(conn: sqlite3.Connection, body: TransactionIn) -> tuple[str, int]:
    """Check the transaction; return its (currency, account_amount)."""
    require_active_account(conn, body.account_id)
    account = get_or_404(conn, "accounts", body.account_id)
    category = get_or_404(conn, "categories", body.category_id)
    if category["type"] != body.type:
        raise HTTPException(
            422,
            f"category '{category['name']}' is an {category['type']} category "
            f"but the transaction is an {body.type}",
        )
    currency = body.currency or account["currency"]
    if currency == account["currency"]:
        if body.account_amount is not None and body.account_amount != body.amount:
            raise HTTPException(
                422, "account_amount must equal amount when the transaction is in the account's currency"
            )
        return currency, body.amount
    if body.account_amount is None:
        raise HTTPException(
            422,
            f"the transaction is in {currency} but the account is in {account['currency']}: "
            f"give the amount applied to the account (account_amount)",
        )
    return currency, body.account_amount


def fetch_transaction(conn: sqlite3.Connection, tx_id: int) -> dict:
    row = conn.execute(TX_SELECT + " WHERE t.id = ?", (tx_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"transaction {tx_id} not found")
    return _tx_dict(row)


def _tx_dict(row: sqlite3.Row) -> dict:
    return {**dict(row), "account_archived": bool(row["account_archived"])}


@api.get("/transactions")
def list_transactions(
    account_id: Optional[int] = None,
    category_id: Optional[int] = None,
    month: Optional[str] = Query(default=None, description="YYYY-MM"),
    date_from: Optional[dt.date] = Query(default=None, description="inclusive"),
    date_to: Optional[dt.date] = Query(default=None, description="inclusive"),
    conn=Depends(get_conn),
):
    where, params = [], []
    if date_from is not None:
        where.append("t.date >= ?")
        params.append(date_from.isoformat())
    if date_to is not None:
        where.append("t.date <= ?")
        params.append(date_to.isoformat())
    if account_id is not None:
        where.append("t.account_id = ?")
        params.append(account_id)
    if category_id is not None:
        where.append("t.category_id = ?")
        params.append(category_id)
    if check_month(month):
        start, end = month_bounds(month)
        where.append("t.date >= ? AND t.date < ?")
        params += [start, end]
    sql = TX_SELECT
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY t.date DESC, t.id DESC"
    return [_tx_dict(r) for r in conn.execute(sql, params)]


@api.post("/transactions", status_code=201)
def create_transaction(body: TransactionIn, conn=Depends(get_conn)):
    currency, account_amount = validate_transaction(conn, body)
    cur = conn.execute(
        "INSERT INTO transactions "
        "(date, account_id, category_id, type, amount, currency, account_amount, note) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (body.date.isoformat(), body.account_id, body.category_id, body.type,
         body.amount, currency, account_amount, body.note),
    )
    conn.commit()
    return fetch_transaction(conn, cur.lastrowid)


@api.put("/transactions/{tx_id}")
def update_transaction(tx_id: int, body: TransactionIn, conn=Depends(get_conn)):
    old = get_or_404(conn, "transactions", tx_id)
    require_active_account(conn, old["account_id"])
    currency, account_amount = validate_transaction(conn, body)
    conn.execute(
        "UPDATE transactions SET date = ?, account_id = ?, category_id = ?, type = ?, "
        "amount = ?, currency = ?, account_amount = ?, note = ? WHERE id = ?",
        (body.date.isoformat(), body.account_id, body.category_id, body.type,
         body.amount, currency, account_amount, body.note, tx_id),
    )
    conn.commit()
    return fetch_transaction(conn, tx_id)


@api.delete("/transactions/{tx_id}", status_code=204)
def delete_transaction(tx_id: int, conn=Depends(get_conn)):
    old = get_or_404(conn, "transactions", tx_id)
    require_active_account(conn, old["account_id"])
    conn.execute("DELETE FROM transactions WHERE id = ?", (tx_id,))
    conn.commit()


# --------------------------------------------------------------------------- transfers

class TransferIn(BaseModel):
    date: dt.date
    from_account_id: int
    to_account_id: int
    from_amount: int = Field(gt=0, description="Amount leaving the source account, in its currency")
    to_amount: Optional[int] = Field(
        default=None, gt=0,
        description="Amount arriving in the destination account, in its currency. Required when the "
                    "two accounts use different currencies; otherwise equal to from_amount.",
    )
    note: Optional[str] = Field(default=None, max_length=500)

    @field_validator("note")
    @classmethod
    def _note(cls, v: Optional[str]) -> Optional[str]:
        return (v.strip() or None) if v is not None else None


TRANSFER_SELECT = """
SELECT tr.id, tr.date, tr.from_amount, tr.to_amount, tr.note,
       tr.from_account_id, fa.name AS from_account_name, fa.currency AS from_currency,
       fa.color AS from_account_color, fa.icon AS from_account_icon, fa.archived AS from_account_archived,
       tr.to_account_id, ta.name AS to_account_name, ta.currency AS to_currency,
       ta.color AS to_account_color, ta.icon AS to_account_icon, ta.archived AS to_account_archived
FROM transfers tr
JOIN accounts fa ON fa.id = tr.from_account_id
JOIN accounts ta ON ta.id = tr.to_account_id
"""


def _transfer_dict(row: sqlite3.Row) -> dict:
    d = dict(row)
    d["from_account_archived"] = bool(d["from_account_archived"])
    d["to_account_archived"] = bool(d["to_account_archived"])
    return d


def fetch_transfer(conn: sqlite3.Connection, transfer_id: int) -> dict:
    row = conn.execute(TRANSFER_SELECT + " WHERE tr.id = ?", (transfer_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"transfer {transfer_id} not found")
    return _transfer_dict(row)


def validate_transfer(conn: sqlite3.Connection, body: TransferIn) -> int:
    """Check the transfer; return the amount received by the destination account."""
    if body.from_account_id == body.to_account_id:
        raise HTTPException(422, "choose two different accounts")
    require_active_account(conn, body.from_account_id)
    require_active_account(conn, body.to_account_id)
    src = get_or_404(conn, "accounts", body.from_account_id)
    dst = get_or_404(conn, "accounts", body.to_account_id)
    if src["currency"] == dst["currency"]:
        if body.to_amount is not None and body.to_amount != body.from_amount:
            raise HTTPException(422, "both accounts use the same currency: to_amount must equal from_amount")
        return body.from_amount
    if body.to_amount is None:
        raise HTTPException(
            422,
            f"the accounts use different currencies ({src['currency']} → {dst['currency']}): "
            "give the amount received (to_amount)",
        )
    return body.to_amount


@api.get("/transfers")
def list_transfers(
    account_id: Optional[int] = Query(default=None, description="either side of the transfer"),
    date_from: Optional[dt.date] = Query(default=None, description="inclusive"),
    date_to: Optional[dt.date] = Query(default=None, description="inclusive"),
    conn=Depends(get_conn),
):
    where, params = [], []
    if account_id is not None:
        where.append("(tr.from_account_id = ? OR tr.to_account_id = ?)")
        params += [account_id, account_id]
    if date_from is not None:
        where.append("tr.date >= ?")
        params.append(date_from.isoformat())
    if date_to is not None:
        where.append("tr.date <= ?")
        params.append(date_to.isoformat())
    sql = TRANSFER_SELECT + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY tr.date DESC, tr.id DESC"
    return [_transfer_dict(r) for r in conn.execute(sql, params)]


@api.post("/transfers", status_code=201)
def create_transfer(body: TransferIn, conn=Depends(get_conn)):
    to_amount = validate_transfer(conn, body)
    cur = conn.execute(
        "INSERT INTO transfers (date, from_account_id, to_account_id, from_amount, to_amount, note) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (body.date.isoformat(), body.from_account_id, body.to_account_id, body.from_amount, to_amount, body.note),
    )
    conn.commit()
    return fetch_transfer(conn, cur.lastrowid)


@api.put("/transfers/{transfer_id}")
def update_transfer(transfer_id: int, body: TransferIn, conn=Depends(get_conn)):
    old = get_or_404(conn, "transfers", transfer_id)
    require_active_account(conn, old["from_account_id"])
    require_active_account(conn, old["to_account_id"])
    to_amount = validate_transfer(conn, body)
    conn.execute(
        "UPDATE transfers SET date = ?, from_account_id = ?, to_account_id = ?, from_amount = ?, "
        "to_amount = ?, note = ? WHERE id = ?",
        (body.date.isoformat(), body.from_account_id, body.to_account_id, body.from_amount,
         to_amount, body.note, transfer_id),
    )
    conn.commit()
    return fetch_transfer(conn, transfer_id)


@api.delete("/transfers/{transfer_id}", status_code=204)
def delete_transfer(transfer_id: int, conn=Depends(get_conn)):
    old = get_or_404(conn, "transfers", transfer_id)
    require_active_account(conn, old["from_account_id"])
    require_active_account(conn, old["to_account_id"])
    conn.execute("DELETE FROM transfers WHERE id = ?", (transfer_id,))
    conn.commit()


# --------------------------------------------------------------------------- exchange rates

@api.get("/rates")
def list_rates(conn=Depends(get_conn)):
    rows = conn.execute("SELECT * FROM exchange_rates ORDER BY from_currency, to_currency")
    return [dict(r) for r in rows]


def _save_rate(conn: sqlite3.Connection, body: RateIn, rate_id: Optional[int]) -> dict:
    if body.from_currency == body.to_currency:
        raise HTTPException(422, "from and to currency must differ")
    try:
        if rate_id is None:
            cur = conn.execute(
                "INSERT INTO exchange_rates (from_currency, to_currency, rate) VALUES (?, ?, ?)",
                (body.from_currency, body.to_currency, body.rate),
            )
            rate_id = cur.lastrowid
        else:
            conn.execute(
                "UPDATE exchange_rates SET from_currency = ?, to_currency = ?, rate = ? WHERE id = ?",
                (body.from_currency, body.to_currency, body.rate, rate_id),
            )
        conn.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(
            409, f"a rate {body.from_currency} → {body.to_currency} already exists; edit it instead"
        )
    return dict(get_or_404(conn, "exchange_rates", rate_id))


@api.post("/rates", status_code=201)
def create_rate(body: RateIn, conn=Depends(get_conn)):
    return _save_rate(conn, body, None)


@api.put("/rates/{rate_id}")
def update_rate(rate_id: int, body: RateIn, conn=Depends(get_conn)):
    get_or_404(conn, "exchange_rates", rate_id)
    return _save_rate(conn, body, rate_id)


@api.delete("/rates/{rate_id}", status_code=204)
def delete_rate(rate_id: int, conn=Depends(get_conn)):
    get_or_404(conn, "exchange_rates", rate_id)
    conn.execute("DELETE FROM exchange_rates WHERE id = ?", (rate_id,))
    conn.commit()


# --------------------------------------------------------------------------- settings

@api.get("/settings")
def get_settings(conn=Depends(get_conn)):
    return {"base_currency": base_currency(conn)}


@api.put("/settings")
def put_settings(body: SettingsIn, conn=Depends(get_conn)):
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('base_currency', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (body.base_currency,),
    )
    conn.commit()
    return {"base_currency": body.base_currency}


# --------------------------------------------------------------------------- summary

class _Converter:
    """Converts per-currency totals to the base currency and remembers what it could not."""

    def __init__(self, base: str, rates: dict[tuple[str, str], float]):
        self.base = base
        self.rates = rates
        self.missing: set[str] = set()

    def total(self, per_currency: dict[str, int]) -> int:
        """Sum of the convertible amounts; unconvertible currencies are recorded in .missing."""
        result = 0
        for cur, amount in per_currency.items():
            rate = find_rate(self.rates, cur, self.base)
            if rate is None:
                self.missing.add(cur)
            else:
                result += convert(amount, cur, self.base, rate)
        return result


@api.get("/summary")
def summary(
    month: Optional[str] = Query(default=None, description="YYYY-MM; defaults to the current month"),
    year: Optional[str] = Query(default=None, description="YYYY; summarise a whole year instead of a month"),
    months: int = Query(default=6, ge=1, le=24, description="months in the trend (monthly view)"),
    years: int = Query(default=5, ge=1, le=20, description="years in the trend (annual view)"),
    conn=Depends(get_conn),
):
    if year is not None and month is not None:
        raise HTTPException(422, "give either month or year, not both")
    if year is not None:
        if not YEAR_RE.match(year):
            raise HTTPException(422, "year must be in YYYY format")
        period, key = "year", year
        start, end = f"{year}-01-01", f"{int(year) + 1:04d}-01-01"
        trend_keys = [f"{int(year) - i:04d}" for i in reversed(range(years))]
        trend_start, bucket = f"{trend_keys[0]}-01-01", "substr(t.date, 1, 4)"
    else:
        period = "month"
        key = check_month(month) or dt.date.today().strftime("%Y-%m")
        start, end = month_bounds(key)
        trend_keys = previous_months(key, months)
        trend_start, bucket = month_bounds(trend_keys[0])[0], "substr(t.date, 1, 7)"
    base = base_currency(conn)
    rates = load_rates(conn)

    # --- totals for the selected period, per currency
    rows = conn.execute(
        """
        SELECT a.currency, t.type, t.category_id, c.name, c.color, c.icon,
               SUM(t.account_amount) AS amount, COUNT(*) AS n
        FROM transactions t
        JOIN accounts a ON a.id = t.account_id
        JOIN categories c ON c.id = t.category_id
        WHERE t.date >= ? AND t.date < ?
        GROUP BY a.currency, t.type, t.category_id
        """,
        (start, end),
    ).fetchall()

    per_cur: dict[str, dict[str, int]] = defaultdict(lambda: {"income": 0, "expense": 0, "count": 0})
    cats: dict[int, dict] = {}
    for r in rows:
        per_cur[r["currency"]][r["type"]] += r["amount"]
        per_cur[r["currency"]]["count"] += r["n"]
        cat = cats.setdefault(
            r["category_id"],
            {"category_id": r["category_id"], "name": r["name"], "color": r["color"], "icon": r["icon"],
             "type": r["type"], "per_currency": defaultdict(int)},
        )
        cat["per_currency"][r["currency"]] += r["amount"]

    period_conv = _Converter(base, rates)
    income = period_conv.total({c: v["income"] for c, v in per_cur.items()})
    expense = period_conv.total({c: v["expense"] for c, v in per_cur.items()})

    categories = []
    for cat in cats.values():
        cat_conv = _Converter(base, rates)
        cat["per_currency"] = dict(cat["per_currency"])
        cat["amount_base"] = cat_conv.total(cat["per_currency"])
        cat["missing_rates"] = sorted(cat_conv.missing)
        categories.append(cat)
    categories.sort(key=lambda c: (c["type"], -c["amount_base"]))

    unconverted = [
        {"currency": cur, "income": v["income"], "expense": v["expense"], "count": v["count"]}
        for cur, v in sorted(per_cur.items()) if cur in period_conv.missing
    ]

    # --- trend: the selected period and the ones before it
    trend_rows = conn.execute(
        f"""
        SELECT {bucket} AS bucket, a.currency, t.type, SUM(t.account_amount) AS amount
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.date >= ? AND t.date < ?
        GROUP BY bucket, a.currency, t.type
        """,
        (trend_start, end),
    ).fetchall()
    trend_data: dict[str, dict[str, dict[str, int]]] = {
        k: defaultdict(lambda: {"income": 0, "expense": 0}) for k in trend_keys
    }
    for r in trend_rows:
        trend_data[r["bucket"]][r["currency"]][r["type"]] += r["amount"]

    trend = []
    for k in trend_keys:
        data = trend_data[k]
        conv = _Converter(base, rates)
        inc = conv.total({c: v["income"] for c, v in data.items()})
        exp = conv.total({c: v["expense"] for c, v in data.items()})
        trend.append({
            "key": k,
            "income": inc,
            "expense": exp,
            "net": inc - exp,
            "missing_rates": sorted(conv.missing),
            "per_currency": [
                {"currency": c, "income": v["income"], "expense": v["expense"],
                 "net": v["income"] - v["expense"]}
                for c, v in sorted(data.items())
            ],
        })

    return {
        "period": period,          # "month" or "year"
        "key": key,                # "2026-12" or "2026"
        "base_currency": base,
        "converted": {"income": income, "expense": expense, "net": income - expense},
        "complete": not period_conv.missing,
        "missing_rates": sorted(period_conv.missing),
        "unconverted": unconverted,
        "per_currency": [
            {"currency": c, "income": v["income"], "expense": v["expense"],
             "net": v["income"] - v["expense"], "count": v["count"]}
            for c, v in sorted(per_cur.items())
        ],
        "categories": categories,
        "trend": trend,
    }


# --------------------------------------------------------------------------- budgets

class BudgetIn(BaseModel):
    amount: int = Field(gt=0, description="Monthly budget, minor units of the base currency")


def expense_category(conn: sqlite3.Connection, category_id: int) -> sqlite3.Row:
    category = get_or_404(conn, "categories", category_id)
    if category["type"] != "expense":
        raise HTTPException(422, "budgets can only be set for expense categories")
    return category


def latest_budget_month_before(conn: sqlite3.Connection, month: str) -> Optional[str]:
    return conn.execute("SELECT MAX(month) FROM budgets WHERE month < ?", (month,)).fetchone()[0]


@api.get("/budgets")
def get_budgets(
    month: Optional[str] = Query(default=None, description="YYYY-MM, defaults to current month"),
    conn=Depends(get_conn),
):
    """Every expense category with its budget (if any) and what was spent in the month,
    both in the base currency."""
    month = check_month(month) or dt.date.today().strftime("%Y-%m")
    base = base_currency(conn)
    rates = load_rates(conn)
    start, end = month_bounds(month)

    spent_by_cat: dict[int, dict[str, int]] = defaultdict(dict)
    counts: dict[int, int] = defaultdict(int)
    for r in conn.execute(
        """
        SELECT t.category_id, a.currency, SUM(t.account_amount) AS amount, COUNT(*) AS n
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.type = 'expense' AND t.date >= ? AND t.date < ?
        GROUP BY t.category_id, a.currency
        """,
        (start, end),
    ):
        spent_by_cat[r["category_id"]][r["currency"]] = r["amount"]
        counts[r["category_id"]] += r["n"]

    budgets = {
        r["category_id"]: r
        for r in conn.execute("SELECT category_id, amount, currency FROM budgets WHERE month = ?", (month,))
    }

    items, missing = [], set()
    totals = {"budget": 0, "spent": 0, "unbudgeted_spent": 0}
    categories = conn.execute(
        "SELECT id, name, color, icon FROM categories WHERE type = 'expense' ORDER BY name COLLATE NOCASE"
    )
    for c in categories:
        conv = _Converter(base, rates)
        spent = conv.total(spent_by_cat.get(c["id"], {}))
        b = budgets.get(c["id"])
        budget = None
        if b is not None:
            rate = find_rate(rates, b["currency"], base)
            if rate is None:
                conv.missing.add(b["currency"])
            else:
                budget = convert(b["amount"], b["currency"], base, rate)
        missing |= conv.missing
        if b is not None:
            totals["budget"] += budget or 0
            totals["spent"] += spent
        else:
            totals["unbudgeted_spent"] += spent
        items.append({
            "category_id": c["id"], "name": c["name"], "color": c["color"], "icon": c["icon"],
            "has_budget": b is not None,
            "budget": budget,                                   # base currency, None if unconvertible
            "budget_amount": b["amount"] if b else None,        # as stored
            "budget_currency": b["currency"] if b else None,
            "spent": spent,
            "transaction_count": counts[c["id"]],
            "missing_rates": sorted(conv.missing),
        })

    return {
        "month": month,
        "base_currency": base,
        "categories": items,
        "totals": totals,
        "complete": not missing,
        "missing_rates": sorted(missing),
        # Offer to copy budgets when this month has none yet.
        "copy_from": None if budgets else latest_budget_month_before(conn, month),
    }


@api.put("/budgets/{month}/{category_id}")
def set_budget(month: str, category_id: int, body: BudgetIn, conn=Depends(get_conn)):
    check_month(month)
    expense_category(conn, category_id)
    base = base_currency(conn)
    conn.execute(
        "INSERT INTO budgets (category_id, month, amount, currency) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(category_id, month) DO UPDATE SET amount = excluded.amount, currency = excluded.currency",
        (category_id, month, body.amount, base),
    )
    conn.commit()
    return {"category_id": category_id, "month": month, "amount": body.amount, "currency": base}


@api.delete("/budgets/{month}/{category_id}", status_code=204)
def delete_budget(month: str, category_id: int, conn=Depends(get_conn)):
    check_month(month)
    cur = conn.execute("DELETE FROM budgets WHERE month = ? AND category_id = ?", (month, category_id))
    conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(404, f"no budget for category {category_id} in {month}")


@api.post("/budgets/{month}/copy")
def copy_budgets(
    month: str,
    source: Optional[str] = Query(default=None, alias="from",
                                  description="YYYY-MM; defaults to the latest earlier month with budgets"),
    conn=Depends(get_conn),
):
    """Copy budgets from another month into `month`, for categories that have none there yet."""
    check_month(month)
    source = check_month(source) or latest_budget_month_before(conn, month)
    if source is None:
        raise HTTPException(404, "no earlier month has budgets to copy")
    cur = conn.execute(
        """
        INSERT INTO budgets (category_id, month, amount, currency)
        SELECT b.category_id, ?, b.amount, b.currency
        FROM budgets b JOIN categories c ON c.id = b.category_id
        WHERE b.month = ? AND c.type = 'expense'
        ON CONFLICT(category_id, month) DO NOTHING
        """,
        (month, source),
    )
    conn.commit()
    return {"month": month, "from": source, "copied": cur.rowcount}


# --------------------------------------------------------------------------- backup

@api.get("/backup")
def backup(request: Request):
    """Download a consistent snapshot of the SQLite database."""
    tmp = tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False)
    tmp.close()
    tmp_path = Path(tmp.name)
    db.backup_to(request.app.state.config.db_path, tmp_path)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    return FileResponse(
        tmp_path,
        media_type="application/vnd.sqlite3",
        filename=f"budget-backup-{stamp}.sqlite",
        background=BackgroundTask(tmp_path.unlink, missing_ok=True),
    )


# --------------------------------------------------------------------------- app

def create_app(config: Optional[Config] = None) -> FastAPI:
    config = config or load_config()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        db.init_db(config.db_path)
        yield

    app = FastAPI(title="Home Budget", version="1.0.0", lifespan=lifespan)
    app.state.config = config
    app.include_router(api)
    app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
    return app
