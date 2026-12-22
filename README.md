# Home Budget

A personal home budget app: FastAPI + SQLite backend with a single-page frontend. It has no build step and no CDN dependencies, so it works offline on a Raspberry Pi. See [SPEC.md](SPEC.md) for the v1 requirements.

## Features

- **Transactions**: quick-add form, edit, delete. Filter by account, category and period: today, this week (Mon–Sun), this month, this year, a custom range, or all time. The ‹ › arrows step by whole calendar periods. Each transaction keeps its own amount and currency plus the amount charged to the account, in the account's currency, so you can pay in USD from a EUR account. The exchange rate is implied by the two amounts. While you type, the second amount is pre-filled from the Settings rate table.
- **Transfers** between your own accounts: choose *Transfer* in quick-add. A transfer moves money from one account to another without counting as income or expense, so it never shows up in the Summary or Budget. Between accounts in different currencies you enter the amount sent and the amount received; whichever you haven't typed is pre-filled from the rate table. Transfers are listed with transactions (hidden when a category filter is set), shown as +/− when filtering by one of their accounts, and frozen while either account is archived.
- **Accounts** (first tab): foldable groups *Accounts*, *Savings* and *Archived* (folded by default). Each account has a colour, an icon and a current balance. Transactions update the balance automatically, and you can adjust it manually in the Edit window. Accounts with transactions or transfers can be archived, and empty ones can be deleted. An archived account is frozen: its transactions can't be added, edited or removed until it's restored.
- **Budget**: monthly spending limits per expense category, in the base currency. Use ‹ › to move between months. Each category has a progress bar (green on track, amber ahead of pace or nearly used, striped red over budget) with a marker for today in the current month. The overview shows the totals and what's left per day. A month without budgets offers to copy the last month that has them.
- **Summary**: switch between Month and Year, and step with ‹ ›. Shows income, expenses and net, each compared with the previous month or year, a spending donut, and a trend of the last 6 months or 5 years. Totals are converted to the base currency, with a toggle to per-currency totals. Missing exchange rates are flagged clearly, never skipped silently.
- **Settings**: categories (name, type, colour and icon), base currency, a currency pair rate table (entered manually), backup download
- Light/dark theme (follows the system, toggle in the top bar)

Amounts are stored as integers in minor units (cents, grosze). Exchange-rate conversion uses `Decimal` with half-up rounding. A rate A→B is also used in reverse (B→A = 1/rate).

## Project layout

```
app/
  main.py        API routes and app factory
  db.py          schema, connections, backup
  money.py       currencies, conversion
  config.py      config file and env vars
  static/        index.html, app.js, style.css
scripts/
  seed_demo.py   fills a DB with FAKE data for development
  backup.py      timestamped backup with rotation
deploy/          systemd units (app + daily backup timer)
tests/           pytest suite
```

## Configuration

| Setting | Env var          | Default          |
|---------|------------------|------------------|
| DB path | `BUDGET_DB_PATH` | `data/budget.db` |
| Host    | `BUDGET_HOST`    | `127.0.0.1`      |
| Port    | `BUDGET_PORT`    | `8000`           |

You can also copy `config.example.toml` to `config.toml`, or point `BUDGET_CONFIG` at another file. Environment variables override the file. Relative paths are resolved against the project folder.

## Local development (test data only)

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt

# Use a separate demo database with fake data
export BUDGET_DB_PATH=data/demo.db
.venv/bin/python -m scripts.seed_demo
.venv/bin/python -m app            # http://127.0.0.1:8000

.venv/bin/python -m pytest         # tests use throwaway temp databases
```

`seed_demo` refuses to touch a database that already has transactions unless you pass `--force`.

## Deploying to the Raspberry Pi

The code targets Python ≥ 3.11 (it uses `tomllib`). Check `python3 --version` on the Pi and use the same version locally. Every dependency is pure Python except `pydantic-core`, which ships prebuilt wheels for aarch64 and armv7.

```bash
# from the dev machine (excludes the venv and local data)
rsync -av --exclude .venv --exclude data --exclude backups --exclude __pycache__ \
  ./ pi@raspberrypi.local:/home/pi/budget/

# on the Pi
cd /home/pi/budget
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
sudo cp deploy/budget.service /etc/systemd/system/      # edit User/paths first if needed
sudo systemctl daemon-reload
sudo systemctl enable --now budget
systemctl status budget
```

The unit listens on `0.0.0.0:8000`, so you can open `http://raspberrypi.local:8000` from the home network. There are no logins (out of scope for v1), so don't expose the port to the internet.

## Backups

- **From the UI**: Settings → *Download backup* (or `GET /api/backup`).
- **From the command line**: `.venv/bin/python -m scripts.backup [DEST_DIR] [--keep N]`.
- **Daily, automatic**: install `deploy/budget-backup.service` and `deploy/budget-backup.timer`.

Each backup is a consistent snapshot made with SQLite's online backup API, so it's safe while the app runs. To restore: `sudo systemctl stop budget`, copy the backup over `data/budget.db`, then `sudo systemctl start budget`.
