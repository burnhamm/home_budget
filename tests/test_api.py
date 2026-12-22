import sqlite3

import pytest
from fastapi.testclient import TestClient

from app.config import Config
from app.main import create_app
from app.money import convert, find_rate


@pytest.fixture
def client(tmp_path):
    app = create_app(Config(db_path=tmp_path / "test.db", host="127.0.0.1", port=0))
    with TestClient(app) as c:
        yield c


def cat_id(client, name):
    return next(c["id"] for c in client.get("/api/categories").json() if c["name"] == name)


def make_account(client, name="Main", currency="EUR", balance=0, **extra):
    r = client.post("/api/accounts", json={"name": name, "currency": currency, "balance": balance, **extra})
    assert r.status_code == 201, r.text
    return r.json()


def add_tx(client, account, category, type_, amount, date="2026-11-15", note=None, **extra):
    return client.post("/api/transactions", json={
        "date": date, "account_id": account, "category_id": category,
        "type": type_, "amount": amount, "note": note, **extra,
    })


# --------------------------------------------------------------- money helpers

def test_convert_rounds_and_handles_exponents():
    assert convert(10000, "PLN", "EUR", 0.234) == 2340
    assert convert(1, "EUR", "PLN", 4.275) == 4          # 0.0427… rounds half-up
    assert convert(1000, "JPY", "EUR", 0.0061) == 610    # JPY has no minor unit
    assert convert(100, "EUR", "JPY", 163.5) == 164


def test_find_rate_direct_inverse_missing():
    rates = {("PLN", "EUR"): 0.25}
    assert find_rate(rates, "PLN", "EUR") == 0.25
    assert find_rate(rates, "EUR", "PLN") == 4.0
    assert find_rate(rates, "USD", "EUR") is None
    assert find_rate(rates, "EUR", "EUR") == 1.0


# --------------------------------------------------------------- basics

def test_fresh_db_has_defaults(client):
    assert client.get("/api/settings").json() == {"base_currency": "EUR"}
    assert len(client.get("/api/categories").json()) > 0
    assert client.get("/").status_code == 200


def account(client, account_id):
    return next(a for a in client.get("/api/accounts").json() if a["id"] == account_id)


def test_balance_follows_transactions(client):
    acc = make_account(client, balance=10000)
    assert acc["balance"] == 10000
    assert add_tx(client, acc["id"], cat_id(client, "Salary"), "income", 5000).status_code == 201
    tx = add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 1234).json()
    assert account(client, acc["id"])["balance"] == 10000 + 5000 - 1234
    client.delete(f"/api/transactions/{tx['id']}")
    assert account(client, acc["id"])["balance"] == 15000


def test_manual_balance_adjustment(client):
    acc = make_account(client, balance=10000)
    add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 2000)
    base = {"name": "Main", "currency": "EUR"}
    # omitting balance keeps it
    r = client.put(f"/api/accounts/{acc['id']}", json={**base, "color": "#ff0000"})
    assert r.json()["balance"] == 8000 and r.json()["color"] == "#ff0000"
    # setting it adjusts it; later transactions still apply on top
    assert client.put(f"/api/accounts/{acc['id']}", json={**base, "balance": 50000}).json()["balance"] == 50000
    add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 1000)
    assert account(client, acc["id"])["balance"] == 49000


def test_account_kind_color_icon(client):
    acc = make_account(client, "Rainy day", kind="savings", color="#22C55E", icon="piggy")
    assert (acc["kind"], acc["color"], acc["icon"], acc["archived"]) == ("savings", "#22c55e", "piggy", False)
    assert client.post("/api/accounts", json={"name": "X", "currency": "EUR", "icon": "nope"}).status_code == 422
    assert client.post("/api/accounts", json={"name": "X", "currency": "EUR", "kind": "other"}).status_code == 422
    assert client.post("/api/accounts", json={"name": "X", "currency": "EUR", "color": "red"}).status_code == 422


def test_transactions_this_year(client):
    import datetime as dt
    acc = make_account(client)
    g = cat_id(client, "Groceries")
    year = dt.date.today().year
    add_tx(client, acc["id"], g, "expense", 100, date=f"{year}-01-01")
    add_tx(client, acc["id"], g, "expense", 100, date=f"{year - 1}-12-31")
    a = account(client, acc["id"])
    assert (a["transaction_count"], a["transactions_this_year"]) == (2, 1)


# --------------------------------------------------------------- validation

def test_rejects_non_positive_amount(client):
    acc = make_account(client)
    g = cat_id(client, "Groceries")
    assert add_tx(client, acc["id"], g, "expense", 0).status_code == 422
    assert add_tx(client, acc["id"], g, "expense", -5).status_code == 422


def test_rejects_invalid_date(client):
    acc = make_account(client)
    r = add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 100, date="2026-02-30")
    assert r.status_code == 422


def test_rejects_category_type_mismatch(client):
    acc = make_account(client)
    r = add_tx(client, acc["id"], cat_id(client, "Salary"), "expense", 100)
    assert r.status_code == 422
    assert "income category" in r.json()["detail"]


def test_rejects_unknown_account_and_currency(client):
    assert add_tx(client, 999, cat_id(client, "Groceries"), "expense", 100).status_code == 404
    r = client.post("/api/accounts", json={"name": "X", "currency": "XXX", "starting_balance": 0})
    assert r.status_code == 422


def test_archived_account_is_frozen(client):
    acc = make_account(client)
    other = make_account(client, "Other")
    g = cat_id(client, "Groceries")
    tx = add_tx(client, acc["id"], g, "expense", 100).json()
    other_tx = add_tx(client, other["id"], g, "expense", 100).json()

    r = client.put(f"/api/accounts/{acc['id']}/archived", json={"archived": True})
    assert r.status_code == 200 and r.json()["archived"] is True
    flags = {t["id"]: t["account_archived"] for t in client.get("/api/transactions").json()}
    assert flags == {tx["id"]: True, other_tx["id"]: False}

    assert add_tx(client, acc["id"], g, "expense", 100).status_code == 409
    body = {"date": "2026-11-02", "account_id": acc["id"], "category_id": g, "type": "expense", "amount": 5}
    assert client.put(f"/api/transactions/{tx['id']}", json=body).status_code == 409
    assert client.put(f"/api/transactions/{other_tx['id']}", json=body).status_code == 409  # move into it
    assert client.delete(f"/api/transactions/{tx['id']}").status_code == 409
    assert client.delete(f"/api/accounts/{acc['id']}").status_code == 409  # has transactions

    client.put(f"/api/accounts/{acc['id']}/archived", json={"archived": False})
    assert add_tx(client, acc["id"], g, "expense", 100).status_code == 201


def test_migrates_old_database(tmp_path):
    from app import db
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                               currency TEXT NOT NULL, starting_balance INTEGER NOT NULL DEFAULT 0);
        INSERT INTO accounts (name, currency, starting_balance) VALUES ('Old', 'EUR', 1234);
    """)
    conn.close()
    db.init_db(path)
    db.init_db(path)  # idempotent
    row = db.connect(path).execute("SELECT * FROM accounts").fetchone()
    assert (row["name"], row["starting_balance"], row["kind"], row["archived"], row["icon"]) == \
        ("Old", 1234, "regular", 0, "wallet")


def test_cannot_change_currency_with_transactions(client):
    acc = make_account(client)
    add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 100)
    r = client.put(f"/api/accounts/{acc['id']}", json={"name": "Main", "currency": "PLN"})
    assert r.status_code == 409


# --------------------------------------------------------------- transactions CRUD + filters

def test_transaction_crud_and_filters(client):
    a1 = make_account(client, "A")
    a2 = make_account(client, "B", "PLN")
    g = cat_id(client, "Groceries")
    t1 = add_tx(client, a1["id"], g, "expense", 100, date="2026-11-01").json()
    add_tx(client, a2["id"], g, "expense", 200, date="2026-11-30")
    add_tx(client, a1["id"], g, "expense", 300, date="2026-12-01")

    assert len(client.get("/api/transactions?month=2026-11").json()) == 2
    assert len(client.get(f"/api/transactions?account_id={a1['id']}").json()) == 2
    assert len(client.get(f"/api/transactions?category_id={g}&month=2026-12").json()) == 1
    assert client.get("/api/transactions?month=2026-13").status_code == 422

    body = {"date": "2026-11-02", "account_id": a1["id"], "category_id": g,
            "type": "expense", "amount": 150, "note": "  edited  "}
    r = client.put(f"/api/transactions/{t1['id']}", json=body)
    assert r.status_code == 200 and r.json()["amount"] == 150 and r.json()["note"] == "edited"
    assert client.delete(f"/api/transactions/{t1['id']}").status_code == 204
    assert client.delete(f"/api/transactions/{t1['id']}").status_code == 404


# --------------------------------------------------------------- summary & missing rates

def test_summary_converts_and_flags_missing_rates(client):
    eur = make_account(client, "EUR acc", "EUR")
    pln = make_account(client, "PLN acc", "PLN")
    usd = make_account(client, "USD acc", "USD")
    salary, groc = cat_id(client, "Salary"), cat_id(client, "Groceries")
    add_tx(client, eur["id"], salary, "income", 300000)
    add_tx(client, eur["id"], groc, "expense", 10000)
    add_tx(client, pln["id"], groc, "expense", 40000)   # 400 PLN
    add_tx(client, usd["id"], groc, "expense", 5000)    # 50 USD, no rate
    assert client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 4.0}).status_code == 201

    s = client.get("/api/summary?month=2026-11").json()
    assert s["base_currency"] == "EUR"
    assert s["complete"] is False
    assert s["missing_rates"] == ["USD"]
    assert s["unconverted"] == [{"currency": "USD", "income": 0, "expense": 5000, "count": 1}]
    # 100 EUR + 400 PLN / 4 = 200 EUR (USD flagged, not silently counted)
    assert s["converted"] == {"income": 300000, "expense": 20000, "net": 280000}
    groceries = next(c for c in s["categories"] if c["name"] == "Groceries")
    assert groceries["amount_base"] == 20000 and groceries["missing_rates"] == ["USD"]
    assert {p["currency"] for p in s["per_currency"]} == {"EUR", "PLN", "USD"}
    nov = next(t for t in s["trend"] if t["key"] == "2026-11")
    assert nov["missing_rates"] == ["USD"]

    client.post("/api/rates", json={"from_currency": "USD", "to_currency": "EUR", "rate": 0.9})
    s = client.get("/api/summary?month=2026-11").json()
    assert s["complete"] is True and s["converted"]["expense"] == 20000 + 4500


def test_summary_trend_months(client):
    s = client.get("/api/summary?month=2026-02&months=4").json()
    assert (s["period"], s["key"]) == ("month", "2026-02")
    assert [t["key"] for t in s["trend"]] == ["2025-11", "2025-12", "2026-01", "2026-02"]


def test_summary_year(client):
    acc = make_account(client)
    salary, groc = cat_id(client, "Salary"), cat_id(client, "Groceries")
    add_tx(client, acc["id"], salary, "income", 100000, date="2026-01-01")
    add_tx(client, acc["id"], groc, "expense", 3000, date="2026-12-31")
    add_tx(client, acc["id"], groc, "expense", 2000, date="2025-06-15")
    add_tx(client, acc["id"], groc, "expense", 999, date="2027-01-01")             # next year: excluded

    s = client.get("/api/summary?year=2026&years=3").json()
    assert (s["period"], s["key"]) == ("year", "2026")
    assert s["converted"] == {"income": 100000, "expense": 3000, "net": 97000}
    assert {c["name"]: c["amount_base"] for c in s["categories"]} == {"Salary": 100000, "Groceries": 3000}
    assert s["categories"][0]["icon"]
    assert [(t["key"], t["income"], t["expense"]) for t in s["trend"]] == \
        [("2024", 0, 0), ("2025", 0, 2000), ("2026", 100000, 3000)]
    assert len(client.get("/api/summary?year=2026").json()["trend"]) == 5               # default 5 years


def test_summary_period_validation(client):
    assert client.get("/api/summary?year=26").status_code == 422
    assert client.get("/api/summary?year=2026&month=2026-01").status_code == 422
    assert client.get("/api/summary?year=2026&years=0").status_code == 422


def test_rate_validation(client):
    assert client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "EUR", "rate": 1}).status_code == 422
    assert client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 0}).status_code == 422
    client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 4.3})
    assert client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 4.4}).status_code == 409


# --------------------------------------------------------------- backup

def test_backup_download(client, tmp_path):
    make_account(client, "Backed up")
    r = client.get("/api/backup")
    assert r.status_code == 200
    assert "budget-backup-" in r.headers["content-disposition"]
    out = tmp_path / "dl.sqlite"
    out.write_bytes(r.content)
    names = [row[0] for row in sqlite3.connect(out).execute("SELECT name FROM accounts")]
    assert names == ["Backed up"]


# --------------------------------------------------------------- account deletion

def test_delete_account_only_without_transactions(client):
    empty = make_account(client, "Empty")
    used = make_account(client, "Used")
    add_tx(client, used["id"], cat_id(client, "Groceries"), "expense", 100)
    r = client.delete(f"/api/accounts/{used['id']}")
    assert r.status_code == 409 and "archive" in r.json()["detail"]
    assert client.delete(f"/api/accounts/{empty['id']}").status_code == 204
    assert [a["name"] for a in client.get("/api/accounts").json()] == ["Used"]


# --------------------------------------------------------------- foreign-currency transactions

def test_same_currency_transaction_mirrors_amount(client):
    acc = make_account(client, balance=10000)
    tx = add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 2500).json()
    assert (tx["amount"], tx["currency"], tx["account_amount"], tx["account_currency"]) == (2500, "EUR", 2500, "EUR")
    r = add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 2500, currency="EUR", account_amount=2400)
    assert r.status_code == 422


def test_foreign_currency_transaction_charges_account_amount(client):
    acc = make_account(client, balance=100000)  # EUR
    g = cat_id(client, "Groceries")
    # 50.00 USD paid with the EUR account, which was charged 46.30 EUR
    tx = add_tx(client, acc["id"], g, "expense", 5000, currency="usd", account_amount=4630).json()
    assert (tx["amount"], tx["currency"], tx["account_amount"], tx["account_currency"]) == (5000, "USD", 4630, "EUR")
    assert account(client, acc["id"])["balance"] == 100000 - 4630
    # the summary counts what hit the account, in the account's currency
    s = client.get("/api/summary?month=2026-11").json()
    assert s["per_currency"] == [{"currency": "EUR", "income": 0, "expense": 4630, "net": -4630, "count": 1}]


def test_foreign_currency_requires_account_amount(client):
    acc = make_account(client)
    r = add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 5000, currency="USD")
    assert r.status_code == 422 and "account_amount" in r.json()["detail"]
    assert add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 5000,
                  currency="XYZ", account_amount=1).status_code == 422


def test_update_switches_between_currencies(client):
    acc = make_account(client)
    g = cat_id(client, "Groceries")
    tx = add_tx(client, acc["id"], g, "expense", 1000).json()
    body = {"date": "2026-11-15", "account_id": acc["id"], "category_id": g, "type": "expense",
            "amount": 4300, "currency": "PLN", "account_amount": 1000}
    r = client.put(f"/api/transactions/{tx['id']}", json=body).json()
    assert (r["amount"], r["currency"], r["account_amount"]) == (4300, "PLN", 1000)
    del body["currency"], body["account_amount"]
    r = client.put(f"/api/transactions/{tx['id']}", json=body).json()
    assert (r["amount"], r["currency"], r["account_amount"]) == (4300, "EUR", 4300)


# --------------------------------------------------------------- date range filter

def test_transactions_date_range(client):
    acc = make_account(client)
    g = cat_id(client, "Groceries")
    for d in ["2026-11-30", "2026-12-01", "2026-12-07", "2026-12-08"]:
        add_tx(client, acc["id"], g, "expense", 100, date=d)
    dates = lambda q: sorted(t["date"] for t in client.get("/api/transactions?" + q).json())
    assert dates("date_from=2026-12-01&date_to=2026-12-07") == ["2026-12-01", "2026-12-07"]  # inclusive
    assert dates("date_from=2026-12-08") == ["2026-12-08"]
    assert dates("date_to=2026-11-30") == ["2026-11-30"]
    assert client.get("/api/transactions?date_from=2026-02-30").status_code == 422


def test_migrates_old_transactions_table(tmp_path):
    from app import db
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
                               currency TEXT NOT NULL, starting_balance INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL,
                                 type TEXT NOT NULL, UNIQUE (name, type));
        CREATE TABLE transactions (id INTEGER PRIMARY KEY, date TEXT NOT NULL, account_id INTEGER NOT NULL,
                                   category_id INTEGER NOT NULL, type TEXT NOT NULL,
                                   amount INTEGER NOT NULL CHECK (amount > 0), note TEXT);
        INSERT INTO accounts (name, currency) VALUES ('Wallet', 'PLN');
        INSERT INTO categories (name, color, type) VALUES ('Food', '#ff0000', 'expense');
        INSERT INTO transactions (date, account_id, category_id, type, amount, note)
            VALUES ('2026-01-05', 1, 1, 'expense', 1999, 'lunch');
    """)
    conn.close()
    db.init_db(path)
    db.init_db(path)  # idempotent
    rows = [dict(r) for r in db.connect(path).execute("SELECT * FROM transactions")]
    assert rows == [{"id": 1, "date": "2026-01-05", "account_id": 1, "category_id": 1, "type": "expense",
                     "amount": 1999, "currency": "PLN", "account_amount": 1999, "note": "lunch"}]


# --------------------------------------------------------------- category icons

def test_category_icon(client):
    defaults = {c["name"]: c["icon"] for c in client.get("/api/categories").json()}
    assert defaults["Groceries"] == "cart" and defaults["Salary"] == "briefcase"
    r = client.post("/api/categories", json={"name": "Pets", "color": "#a855f7", "type": "expense", "icon": "paw"})
    assert r.status_code == 201 and r.json()["icon"] == "paw"
    cid = r.json()["id"]
    r = client.put(f"/api/categories/{cid}", json={"name": "Pets", "color": "#a855f7", "type": "expense", "icon": "heart"})
    assert r.json()["icon"] == "heart"
    assert client.post("/api/categories", json={"name": "X", "color": "#000000", "type": "expense",
                                                "icon": "wallet"}).status_code == 422  # account-only icon
    acc = make_account(client)
    tx = add_tx(client, acc["id"], cid, "expense", 100).json()
    assert tx["category_icon"] == "heart"


def test_category_icon_migration(tmp_path):
    from app import db
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL,
                                 type TEXT NOT NULL, UNIQUE (name, type));
        INSERT INTO categories (name, color, type) VALUES ('Groceries', '#f97316', 'expense'),
                                                          ('Hobby', '#000000', 'expense');
    """)
    conn.close()
    db.init_db(path)
    icons = dict(db.connect(path).execute("SELECT name, icon FROM categories").fetchall())
    assert icons == {"Groceries": "cart", "Hobby": "tag"}


# --------------------------------------------------------------- budgets

def budget_item(client, month, name):
    data = client.get(f"/api/budgets?month={month}").json()
    return data, next(c for c in data["categories"] if c["name"] == name)


def test_budget_set_spent_and_totals(client):
    acc = make_account(client)
    g, h = cat_id(client, "Groceries"), cat_id(client, "Housing")
    assert client.put(f"/api/budgets/2026-11/{g}", json={"amount": 40000}).status_code == 200
    add_tx(client, acc["id"], g, "expense", 12345, date="2026-11-03")
    add_tx(client, acc["id"], g, "expense", 1000, date="2026-12-01")              # other month
    add_tx(client, acc["id"], h, "expense", 90000, date="2026-11-01")             # no budget
    add_tx(client, acc["id"], cat_id(client, "Salary"), "income", 500000, date="2026-11-01")

    data, groc = budget_item(client, "2026-11", "Groceries")
    assert (groc["has_budget"], groc["budget"], groc["spent"], groc["transaction_count"]) == (True, 40000, 12345, 1)
    assert data["totals"] == {"budget": 40000, "spent": 12345, "unbudgeted_spent": 90000}
    assert all(c["name"] != "Salary" for c in data["categories"])                 # expense categories only
    # updating overwrites; deleting removes
    client.put(f"/api/budgets/2026-11/{g}", json={"amount": 50000})
    assert budget_item(client, "2026-11", "Groceries")[1]["budget"] == 50000
    assert client.delete(f"/api/budgets/2026-11/{g}").status_code == 204
    assert budget_item(client, "2026-11", "Groceries")[1]["has_budget"] is False
    assert client.delete(f"/api/budgets/2026-11/{g}").status_code == 404


def test_budget_validation(client):
    g = cat_id(client, "Groceries")
    assert client.put(f"/api/budgets/2026-11/{cat_id(client, 'Salary')}", json={"amount": 100}).status_code == 422
    assert client.put(f"/api/budgets/2026-11/{g}", json={"amount": 0}).status_code == 422
    assert client.put(f"/api/budgets/2026-13/{g}", json={"amount": 100}).status_code == 422
    assert client.put(f"/api/budgets/2026-11/999", json={"amount": 100}).status_code == 404


def test_budget_converts_spending_and_flags_missing_rate(client):
    pln = make_account(client, "Wallet", "PLN")
    usd = make_account(client, "US", "USD")
    g = cat_id(client, "Groceries")
    client.put(f"/api/budgets/2026-11/{g}", json={"amount": 50000})               # 500 EUR
    client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 4.0})
    add_tx(client, pln["id"], g, "expense", 40000, date="2026-11-02")             # 400 PLN = 100 EUR
    add_tx(client, usd["id"], g, "expense", 1000, date="2026-11-02")              # no USD rate
    data, groc = budget_item(client, "2026-11", "Groceries")
    assert groc["spent"] == 10000 and groc["missing_rates"] == ["USD"]
    assert data["complete"] is False and data["missing_rates"] == ["USD"]


def test_budget_follows_base_currency_change(client):
    g = cat_id(client, "Groceries")
    client.put(f"/api/budgets/2026-11/{g}", json={"amount": 10000})               # 100 EUR
    client.put("/api/settings", json={"base_currency": "PLN"})
    _, groc = budget_item(client, "2026-11", "Groceries")
    assert groc["budget"] is None and groc["budget_currency"] == "EUR" and groc["missing_rates"] == ["EUR"]
    client.post("/api/rates", json={"from_currency": "EUR", "to_currency": "PLN", "rate": 4.25})
    assert budget_item(client, "2026-11", "Groceries")[1]["budget"] == 42500


def test_copy_budgets(client):
    g, h = cat_id(client, "Groceries"), cat_id(client, "Housing")
    assert client.get("/api/budgets?month=2026-12").json()["copy_from"] is None
    assert client.post("/api/budgets/2026-12/copy").status_code == 404
    client.put(f"/api/budgets/2026-10/{g}", json={"amount": 100})
    client.put(f"/api/budgets/2026-11/{g}", json={"amount": 40000})
    client.put(f"/api/budgets/2026-11/{h}", json={"amount": 120000})
    assert client.get("/api/budgets?month=2026-12").json()["copy_from"] == "2026-11"
    client.put(f"/api/budgets/2026-12/{g}", json={"amount": 45000})               # already set: kept
    assert client.get("/api/budgets?month=2026-12").json()["copy_from"] is None    # month has budgets
    r = client.post("/api/budgets/2026-12/copy").json()
    assert r == {"month": "2026-12", "from": "2026-11", "copied": 1}
    data = client.get("/api/budgets?month=2026-12").json()
    assert {c["name"]: c["budget"] for c in data["categories"] if c["has_budget"]} == {"Groceries": 45000, "Housing": 120000}
    assert client.post("/api/budgets/2026-12/copy?from=2026-10").json()["copied"] == 0


def test_budgets_removed_with_category_or_type_change(client):
    r = client.post("/api/categories", json={"name": "Hobby", "color": "#000000", "type": "expense"})
    cid = r.json()["id"]
    client.put(f"/api/budgets/2026-11/{cid}", json={"amount": 100})
    client.put(f"/api/categories/{cid}", json={"name": "Hobby", "color": "#000000", "type": "income"})
    client.put(f"/api/categories/{cid}", json={"name": "Hobby", "color": "#000000", "type": "expense"})
    assert budget_item(client, "2026-11", "Hobby")[1]["has_budget"] is False
    client.put(f"/api/budgets/2026-11/{cid}", json={"amount": 100})
    assert client.delete(f"/api/categories/{cid}").status_code == 204
    assert all(c["name"] != "Hobby" for c in client.get("/api/budgets?month=2026-11").json()["categories"])


# --------------------------------------------------------------- transfers

def transfer(client, src, dst, amount, to_amount=None, date="2026-11-10", note=None):
    body = {"date": date, "from_account_id": src, "to_account_id": dst, "from_amount": amount, "note": note}
    if to_amount is not None:
        body["to_amount"] = to_amount
    return client.post("/api/transfers", json=body)


def test_transfer_moves_money_between_accounts(client):
    a = make_account(client, "Main", balance=100000)
    b = make_account(client, "Savings", balance=0)
    r = transfer(client, a["id"], b["id"], 25000, note="  monthly saving ")
    assert r.status_code == 201
    t = r.json()
    assert (t["from_amount"], t["to_amount"], t["from_currency"], t["to_currency"], t["note"]) == \
        (25000, 25000, "EUR", "EUR", "monthly saving")
    assert account(client, a["id"])["balance"] == 75000
    assert account(client, b["id"])["balance"] == 25000
    # counts as account activity: locks currency and prevents deletion
    assert account(client, b["id"])["transaction_count"] == 1
    assert client.delete(f"/api/accounts/{b['id']}").status_code == 409
    # not income or expense
    s = client.get("/api/summary?month=2026-11").json()
    assert s["converted"] == {"income": 0, "expense": 0, "net": 0}


def test_transfer_between_currencies(client):
    eur = make_account(client, "EUR acc", balance=100000)
    pln = make_account(client, "PLN acc", "PLN", balance=0)
    assert transfer(client, eur["id"], pln["id"], 10000).status_code == 422             # to_amount required
    t = transfer(client, eur["id"], pln["id"], 10000, to_amount=42700).json()
    assert (t["from_currency"], t["to_currency"], t["to_amount"]) == ("EUR", "PLN", 42700)
    assert account(client, eur["id"])["balance"] == 90000
    assert account(client, pln["id"])["balance"] == 42700


def test_transfer_validation(client):
    a = make_account(client, "A")
    b = make_account(client, "B")
    assert transfer(client, a["id"], a["id"], 100).status_code == 422                  # same account
    assert transfer(client, a["id"], b["id"], 0).status_code == 422
    assert transfer(client, a["id"], b["id"], 100, to_amount=90).status_code == 422     # same currency mismatch
    assert transfer(client, a["id"], 999, 100).status_code == 404


def test_transfer_update_delete_and_filters(client):
    a = make_account(client, "A", balance=1000)
    b = make_account(client, "B")
    c = make_account(client, "C")
    t = transfer(client, a["id"], b["id"], 300, date="2026-11-05").json()
    transfer(client, b["id"], c["id"], 100, date="2026-12-01")
    body = {"date": "2026-11-06", "from_account_id": a["id"], "to_account_id": c["id"], "from_amount": 400}
    r = client.put(f"/api/transfers/{t['id']}", json=body).json()
    assert (r["to_account_id"], r["to_amount"], r["date"]) == (c["id"], 400, "2026-11-06")
    assert [account(client, x["id"])["balance"] for x in (a, b, c)] == [600, -100, 500]

    ids = lambda q: [x["id"] for x in client.get("/api/transfers?" + q).json()]
    assert len(ids(f"account_id={b['id']}")) == 1                                       # either side
    assert len(ids("date_from=2026-12-01")) == 1
    assert len(ids("")) == 2

    assert client.delete(f"/api/transfers/{t['id']}").status_code == 204
    assert account(client, a["id"])["balance"] == 1000
    assert client.delete(f"/api/transfers/{t['id']}").status_code == 404


def test_transfer_with_archived_account_is_blocked(client):
    a = make_account(client, "A")
    b = make_account(client, "B")
    t = transfer(client, a["id"], b["id"], 100).json()
    client.put(f"/api/accounts/{b['id']}/archived", json={"archived": True})
    assert transfer(client, a["id"], b["id"], 100).status_code == 409
    body = {"date": "2026-11-06", "from_account_id": a["id"], "to_account_id": b["id"], "from_amount": 5}
    assert client.put(f"/api/transfers/{t['id']}", json=body).status_code == 409
    assert client.delete(f"/api/transfers/{t['id']}").status_code == 409
    assert client.get("/api/transfers").json()[0]["to_account_archived"] is True
