# Home Budget App: Spec v1

A personal home budget app with a polished web interface. It is developed on a desktop computer and deployed as a finished version to a Raspberry Pi, where it runs as a single local service.

## Stack

- Backend: Python with FastAPI
- Database: SQLite (single file)
- Frontend: single-page web app, modern and visually polished, with charts and a light/dark theme
- Served by one process on the Raspberry Pi (ARM), so avoid dependencies that need x86-only builds
- Pinned dependencies in `requirements.txt`; settings (database path, port) via config file or environment variables

## Data model

- **Account**: name, currency (e.g. EUR, PLN, USD), starting balance
- **Category**: name, color, type (income or expense)
- **Transaction**: date, account, category, type (income or expense), amount, optional note. Its currency is its account's currency; an account never mixes currencies.
- **Exchange rate**: from-currency, to-currency, rate. Entered and edited manually.
- **Settings**: base currency used in the budget summary

Amounts are stored as integers in minor units (e.g. cents, grosze) to avoid rounding errors.

## Screens

1. **Transactions**
   - List with filters: account, category, month
   - Quick-add form
   - Edit and delete
2. **Accounts**
   - Each account with its currency and current balance (starting balance + income - expenses)
   - Add, edit, delete accounts
3. **Budget summary** (separate tab)
   - Month selector
   - Income vs. expenses and net result
   - Spending per category (donut or bar chart)
   - Trend over recent months
   - Amounts converted to the base currency using the manual exchange rates, with a toggle to show per-currency totals instead
4. **Settings**
   - Manage categories
   - Set the base currency
   - Edit exchange rates manually

## Behavior details

- If an exchange rate is missing for a currency, the summary must clearly flag it instead of silently skipping those transactions.
- Validate input: positive amounts, valid dates, category type matching the transaction type.
- Provide a simple way to back up the SQLite file.

## Out of scope for v1

- User logins
- Bank or CSV import
- Automatic exchange rates
- Budgets or limits per category

## Development and deployment notes

- Develop and test locally (`localhost`) with test data only, not real budget data.
- Use the same major Python version as the Raspberry Pi.
- Deploy by copying the project folder to the Pi, creating a virtual environment, running `pip install -r requirements.txt`, and running the app as a systemd service so it starts on boot.
