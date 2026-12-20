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


def make_account(client, name="Main", currency="EUR", start=0):
    r = client.post("/api/accounts", json={"name": name, "currency": currency, "starting_balance": start})
    assert r.status_code == 201, r.text
    return r.json()


def add_tx(client, account, category, type_, amount, date="2026-11-15", note=None):
    return client.post("/api/transactions", json={
        "date": date, "account_id": account, "category_id": category,
        "type": type_, "amount": amount, "note": note,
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


def test_account_balance(client):
    acc = make_account(client, start=10000)
    assert add_tx(client, acc["id"], cat_id(client, "Salary"), "income", 5000).status_code == 201
    assert add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 1234).status_code == 201
    accounts = client.get("/api/accounts").json()
    assert accounts[0]["balance"] == 10000 + 5000 - 1234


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


def test_cannot_delete_account_with_transactions(client):
    acc = make_account(client)
    add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 100)
    assert client.delete(f"/api/accounts/{acc['id']}").status_code == 409


def test_cannot_change_currency_with_transactions(client):
    acc = make_account(client)
    add_tx(client, acc["id"], cat_id(client, "Groceries"), "expense", 100)
    r = client.put(f"/api/accounts/{acc['id']}", json={"name": "Main", "currency": "PLN", "starting_balance": 0})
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
    nov = next(t for t in s["trend"] if t["month"] == "2026-11")
    assert nov["missing_rates"] == ["USD"]

    client.post("/api/rates", json={"from_currency": "USD", "to_currency": "EUR", "rate": 0.9})
    s = client.get("/api/summary?month=2026-11").json()
    assert s["complete"] is True and s["converted"]["expense"] == 20000 + 4500


def test_summary_trend_months(client):
    s = client.get("/api/summary?month=2026-02&months=4").json()
    assert [t["month"] for t in s["trend"]] == ["2025-11", "2025-12", "2026-01", "2026-02"]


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
