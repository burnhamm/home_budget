"use strict";

/* =====================================================================
   Home Budget: single-page frontend (no build step, no external deps)
   ===================================================================== */

const state = {
  currencies: {},          // code -> decimals
  accounts: [],
  categories: [],
  settings: { base_currency: "EUR" },
  txFilter: { account_id: "", category_id: "", month: currentMonth() },
  quickType: "expense",
  summaryMonth: currentMonth(),
  summaryMode: "converted", // or "per-currency"
  summaryCurrency: null,
};

const $view = document.getElementById("view");

/* ----------------------------------------------------------- utilities */

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function shiftMonth(month, delta) {
  let [y, m] = month.split("-").map(Number);
  m += delta;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, "0")}`;
}
function monthLabel(month, long = true) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, long ? { month: "long", year: "numeric" } : { month: "short" });
}
function fmtDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function decimals(cur) { return state.currencies[cur] ?? 2; }

/** Format integer minor units as a localized currency string. */
function fmt(minor, cur, { sign = false } = {}) {
  const dp = decimals(cur);
  const value = minor / 10 ** dp;
  const s = new Intl.NumberFormat(undefined, {
    style: "currency", currency: cur, minimumFractionDigits: dp, maximumFractionDigits: dp,
    signDisplay: sign ? "exceptZero" : "auto",
  }).format(value);
  return s;
}
function fmtCompact(minor, cur) {
  const value = minor / 10 ** decimals(cur);
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/** Minor units -> plain editable string, e.g. 123456 -> "1234.56". */
function toInput(minor, cur) {
  const dp = decimals(cur);
  const neg = minor < 0;
  const abs = String(Math.abs(minor)).padStart(dp + 1, "0");
  const s = dp ? `${abs.slice(0, -dp)}.${abs.slice(-dp)}` : abs;
  return (neg ? "-" : "") + s;
}

/** Parse a user-entered amount into integer minor units without float rounding. */
function parseAmount(text, cur, { allowNegative = false } = {}) {
  const dp = decimals(cur);
  let s = String(text).trim().replace(/[\s\u00a0']/g, "");
  if (!s) return null;
  // Accept both "1,234.56" and "1.234,56" and "12,5".
  const lastSep = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  if (lastSep !== -1 && s.length - lastSep - 1 <= dp && s.length - lastSep - 1 > 0) {
    s = s.slice(0, lastSep).replace(/[.,]/g, "") + "." + s.slice(lastSep + 1);
  } else {
    s = s.replace(/[.,]/g, "");
  }
  const re = allowNegative ? /^-?\d+(\.\d+)?$/ : /^\d+(\.\d+)?$/;
  if (!re.test(s)) return null;
  const neg = s.startsWith("-");
  if (neg) s = s.slice(1);
  const [int, frac = ""] = s.split(".");
  if (frac.length > dp) return null;
  const minor = Number(int) * 10 ** dp + Number(frac.padEnd(dp, "0") || 0);
  if (!Number.isSafeInteger(minor)) return null;
  return neg ? -minor : minor;
}

function toast(msg, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.className = "toast"), isError ? 4500 : 2200);
}

/* ----------------------------------------------------------- API */

async function api(method, path, body) {
  const res = await fetch("/api" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    if (data && typeof data.detail === "string") msg = data.detail;
    else if (data && Array.isArray(data.detail)) {
      msg = data.detail.map((d) => {
        const field = (d.loc || []).filter((x) => x !== "body").join(".");
        return (field ? field + ": " : "") + d.msg.replace(/^Value error, /, "");
      }).join("; ");
    }
    throw new Error(msg);
  }
  return data;
}

async function loadBase() {
  const [meta, accounts, categories, settings] = await Promise.all([
    api("GET", "/meta"), api("GET", "/accounts"), api("GET", "/categories"), api("GET", "/settings"),
  ]);
  state.currencies = meta.currencies;
  state.accounts = accounts;
  state.categories = categories;
  state.settings = settings;
}

/* ----------------------------------------------------------- modal */

const modal = {
  el: document.getElementById("modal"),
  form: document.getElementById("modal-form"),
  onSubmit: null,
  open({ title, body, okText = "Save", danger = false, onSubmit, onOpen }) {
    document.getElementById("modal-title").textContent = title;
    document.getElementById("modal-body").innerHTML = body;
    document.getElementById("modal-error").textContent = "";
    const ok = document.getElementById("modal-ok");
    ok.textContent = okText;
    ok.className = "btn " + (danger ? "danger" : "primary");
    this.onSubmit = onSubmit;
    this.el.showModal();
    if (onOpen) onOpen(this.form);
    const first = this.form.querySelector("#modal-body input, #modal-body select");
    if (first) first.focus();
  },
  close() { this.el.close(); },
};
modal.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await modal.onSubmit(modal.form);
    modal.close();
  } catch (err) {
    document.getElementById("modal-error").textContent = err.message;
  }
});
document.getElementById("modal-cancel").addEventListener("click", () => modal.close());

function confirmDialog(title, text, okText = "Delete") {
  return new Promise((resolve) => {
    let done = false;
    modal.open({
      title, body: `<p class="muted" style="margin:0">${esc(text)}</p>`, okText, danger: true,
      onSubmit: async () => { done = true; resolve(true); },
    });
    modal.el.addEventListener("close", () => { if (!done) resolve(false); }, { once: true });
  });
}

/* ----------------------------------------------------------- shared form bits */

function accountOptions(selected, { all = false } = {}) {
  return (all ? `<option value="">All accounts</option>` : "") + state.accounts.map((a) =>
    `<option value="${a.id}" ${String(a.id) === String(selected) ? "selected" : ""}>${esc(a.name)} (${a.currency})</option>`
  ).join("");
}
function categoryOptions(type, selected, { all = false } = {}) {
  const cats = state.categories.filter((c) => !type || c.type === type);
  const groups = type ? [[type, cats]] : [["expense", cats.filter((c) => c.type === "expense")], ["income", cats.filter((c) => c.type === "income")]];
  const opts = groups.map(([t, list]) => {
    const inner = list.map((c) =>
      `<option value="${c.id}" ${String(c.id) === String(selected) ? "selected" : ""}>${esc(c.name)}</option>`).join("");
    return type ? inner : `<optgroup label="${t === "income" ? "Income" : "Expense"}">${inner}</optgroup>`;
  }).join("");
  return (all ? `<option value="">All categories</option>` : "") + opts;
}
function currencyOptions(selected) {
  return Object.keys(state.currencies).sort().map((c) =>
    `<option ${c === selected ? "selected" : ""}>${c}</option>`).join("");
}
function typeSeg(name, value) {
  return `<div class="seg" data-seg="${name}">
    <button type="button" data-v="expense" class="${value === "expense" ? "on" : ""}">Expense</button>
    <button type="button" data-v="income" class="${value === "income" ? "on" : ""}">Income</button>
  </div>`;
}
/** Wire a segmented control; calls onChange(value). */
function bindSeg(root, name, onChange) {
  const seg = root.querySelector(`[data-seg="${name}"]`);
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    seg.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    onChange(b.dataset.v);
  });
}
function segValue(root, name) {
  return root.querySelector(`[data-seg="${name}"] button.on`).dataset.v;
}

/** Transaction form fields used by quick-add and edit modal. */
function txFields(tx) {
  const acc = state.accounts.find((a) => a.id === Number(tx.account_id)) || state.accounts[0];
  return `
    <div class="field">${typeSeg("type", tx.type)}</div>
    <div class="row">
      <div class="field"><label>Amount</label>
        <input class="amount" name="amount" inputmode="decimal" placeholder="0.00" value="${tx.amount != null ? toInput(tx.amount, acc.currency) : ""}" required autocomplete="off"></div>
      <div class="field"><label>Date</label><input type="date" name="date" value="${tx.date}" required></div>
    </div>
    <div class="field"><label>Account</label><select name="account_id">${accountOptions(acc.id)}</select></div>
    <div class="field"><label>Category</label><select name="category_id">${categoryOptions(tx.type, tx.category_id)}</select></div>
    <div class="field"><label>Note <span class="muted">(optional)</span></label><input name="note" maxlength="500" value="${esc(tx.note || "")}" autocomplete="off"></div>`;
}
function bindTxFields(root, onType) {
  bindSeg(root, "type", (v) => {
    root.querySelector("[name=category_id]").innerHTML = categoryOptions(v);
    if (onType) onType(v);
  });
}
function readTxFields(root) {
  const f = (n) => root.querySelector(`[name=${n}]`).value;
  const account = state.accounts.find((a) => a.id === Number(f("account_id")));
  if (!account) throw new Error("Choose an account");
  const amount = parseAmount(f("amount"), account.currency);
  if (amount === null) throw new Error(`Enter a valid amount (up to ${decimals(account.currency)} decimals)`);
  if (amount <= 0) throw new Error("Amount must be greater than zero");
  if (!f("category_id")) throw new Error("Choose a category");
  if (!f("date")) throw new Error("Enter a date");
  return {
    type: segValue(root, "type"), amount, date: f("date"),
    account_id: account.id, category_id: Number(f("category_id")), note: f("note") || null,
  };
}

/* ======================================================================
   Transactions
   ====================================================================== */

async function renderTransactions() {
  if (!state.accounts.length) {
    $view.innerHTML = `
      <div class="page-head"><div><h1>Transactions</h1></div></div>
      <div class="card empty"><strong>No accounts yet</strong>Create an account first, then you can record transactions.
      <div class="mt"><a class="btn primary" href="#accounts">Go to Accounts</a></div></div>`;
    return;
  }
  const f = state.txFilter;
  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Transactions</h1><p>Record and review income and expenses.</p></div>
    </div>
    <div class="grid side">
      <form class="card" id="quick-add" autocomplete="off">
        <h2>Quick add</h2>
        ${txFields({ type: state.quickType, date: today(), account_id: localStorage.getItem("lastAccount") })}
        <p class="form-error" id="qa-error"></p>
        <button class="btn primary block" type="submit">Add transaction</button>
      </form>
      <div class="card flush">
        <div class="filters">
          <div class="field"><label>Month</label><input type="month" id="f-month" value="${f.month}"></div>
          <div class="field"><label>Account</label><select id="f-account">${accountOptions(f.account_id, { all: true })}</select></div>
          <div class="field"><label>Category</label><select id="f-category">${categoryOptions(null, f.category_id, { all: true })}</select></div>
          <button class="btn ghost" id="f-clear" type="button">Clear</button>
        </div>
        <div id="tx-list"></div>
      </div>
    </div>`;

  const qa = document.getElementById("quick-add");
  bindTxFields(qa, (v) => (state.quickType = v));
  qa.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = document.getElementById("qa-error");
    err.textContent = "";
    try {
      const body = readTxFields(qa);
      await api("POST", "/transactions", body);
      localStorage.setItem("lastAccount", body.account_id);
      qa.querySelector("[name=amount]").value = "";
      qa.querySelector("[name=note]").value = "";
      qa.querySelector("[name=amount]").focus();
      toast("Transaction added");
      state.accounts = await api("GET", "/accounts");
      await refreshTxList();
    } catch (ex) { err.textContent = ex.message; }
  });

  const onFilter = () => {
    f.month = document.getElementById("f-month").value;
    f.account_id = document.getElementById("f-account").value;
    f.category_id = document.getElementById("f-category").value;
    refreshTxList();
  };
  ["f-month", "f-account", "f-category"].forEach((id) => document.getElementById(id).addEventListener("change", onFilter));
  document.getElementById("f-clear").addEventListener("click", () => {
    document.getElementById("f-month").value = "";
    document.getElementById("f-account").value = "";
    document.getElementById("f-category").value = "";
    onFilter();
  });

  await refreshTxList();
}

async function refreshTxList() {
  const f = state.txFilter;
  const qs = new URLSearchParams();
  if (f.month) qs.set("month", f.month);
  if (f.account_id) qs.set("account_id", f.account_id);
  if (f.category_id) qs.set("category_id", f.category_id);
  const txs = await api("GET", "/transactions?" + qs);
  const box = document.getElementById("tx-list");
  if (!box) return;
  if (!txs.length) {
    box.innerHTML = `<div class="empty"><strong>No transactions</strong>Nothing matches these filters${f.month ? " for " + monthLabel(f.month) : ""}.</div>`;
    return;
  }
  // Per-currency totals of the visible list.
  const totals = {};
  for (const t of txs) {
    totals[t.currency] ??= 0;
    totals[t.currency] += t.type === "income" ? t.amount : -t.amount;
  }
  box.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Category</th><th>Account</th><th class="num">Amount</th><th></th></tr></thead>
      <tbody>${txs.map((t) => `
        <tr>
          <td class="date">${fmtDate(t.date)}</td>
          <td><span class="chip"><span class="dot" style="background:${t.category_color}"></span>${esc(t.category_name)}</span>
              ${t.note ? `<div class="note">${esc(t.note)}</div>` : ""}</td>
          <td>${esc(t.account_name)}</td>
          <td class="num ${t.type === "income" ? "pos" : "neg"}">${t.type === "income" ? "+" : "−"}${fmt(t.amount, t.currency)}</td>
          <td class="actions">
            <button class="link-btn" data-edit="${t.id}">Edit</button>
            <button class="link-btn del" data-del="${t.id}">Delete</button>
          </td>
        </tr>`).join("")}
      </tbody>
      <tfoot><tr><td colspan="3" class="muted">${txs.length} transaction${txs.length === 1 ? "" : "s"} · net</td>
        <td class="num">${Object.entries(totals).map(([c, v]) => `<div class="${v >= 0 ? "pos" : "neg"}">${fmt(v, c, { sign: true })}</div>`).join("")}</td><td></td></tr></tfoot>
    </table></div>`;

  box.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => {
    editTransaction(txs.find((t) => t.id === Number(b.dataset.edit)));
  }));
  box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    const t = txs.find((x) => x.id === Number(b.dataset.del));
    if (!(await confirmDialog("Delete transaction?", `${t.category_name}: ${fmt(t.amount, t.currency)} on ${fmtDate(t.date)}. This cannot be undone.`))) return;
    try {
      await api("DELETE", `/transactions/${t.id}`);
      toast("Transaction deleted");
      state.accounts = await api("GET", "/accounts");
      refreshTxList();
    } catch (ex) { toast(ex.message, true); }
  }));
}

function editTransaction(tx) {
  modal.open({
    title: "Edit transaction",
    body: txFields(tx),
    onOpen: (form) => bindTxFields(form),
    onSubmit: async (form) => {
      await api("PUT", `/transactions/${tx.id}`, readTxFields(form));
      toast("Transaction updated");
      state.accounts = await api("GET", "/accounts");
      refreshTxList();
    },
  });
}

/* ======================================================================
   Accounts
   ====================================================================== */

function renderAccounts() {
  const totals = {};
  for (const a of state.accounts) totals[a.currency] = (totals[a.currency] || 0) + a.balance;
  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Accounts</h1><p>${state.accounts.length ? "Totals: " + Object.entries(totals).map(([c, v]) => `<strong>${fmt(v, c)}</strong>`).join(" · ") : "Where your money lives."}</p></div>
      <button class="btn primary" id="add-account">+ New account</button>
    </div>
    ${state.accounts.length ? `<div class="grid cols-3">${state.accounts.map((a) => `
      <div class="card acc-card">
        <div class="name">${esc(a.name)} <span class="badge">${a.currency}</span></div>
        <div class="balance ${a.balance < 0 ? "neg" : ""}">${fmt(a.balance, a.currency)}</div>
        <div class="meta">Starting balance ${fmt(a.starting_balance, a.currency)} · ${a.transaction_count} transaction${a.transaction_count === 1 ? "" : "s"}</div>
        <div class="acts">
          <a class="link-btn" href="#transactions" data-view="${a.id}">View transactions</a>
          <button class="link-btn" data-edit="${a.id}">Edit</button>
          <button class="link-btn del" data-del="${a.id}">Delete</button>
        </div>
      </div>`).join("")}</div>`
      : `<div class="card empty"><strong>No accounts yet</strong>Add your first account, e.g. a current account in EUR or cash in PLN.</div>`}`;

  document.getElementById("add-account").addEventListener("click", () => accountModal());
  $view.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
    state.txFilter = { account_id: b.dataset.view, category_id: "", month: "" };
  }));
  $view.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () =>
    accountModal(state.accounts.find((a) => a.id === Number(b.dataset.edit)))));
  $view.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    const a = state.accounts.find((x) => x.id === Number(b.dataset.del));
    if (a.transaction_count > 0) {
      toast(`“${a.name}” has ${a.transaction_count} transaction(s); delete them first.`, true);
      return;
    }
    if (!(await confirmDialog("Delete account?", `Delete “${a.name}”? This cannot be undone.`))) return;
    try {
      await api("DELETE", `/accounts/${a.id}`);
      state.accounts = await api("GET", "/accounts");
      toast("Account deleted");
      renderAccounts();
    } catch (ex) { toast(ex.message, true); }
  }));
}

function accountModal(acc) {
  const editing = !!acc;
  const locked = editing && acc.transaction_count > 0;
  const cur = acc ? acc.currency : state.settings.base_currency;
  modal.open({
    title: editing ? "Edit account" : "New account",
    body: `
      <div class="field"><label>Name</label><input name="name" maxlength="100" value="${esc(acc?.name || "")}" required></div>
      <div class="row">
        <div class="field"><label>Currency</label><select name="currency" ${locked ? "disabled" : ""}>${currencyOptions(cur)}</select></div>
        <div class="field"><label>Starting balance</label><input class="amount" name="start" inputmode="decimal" value="${acc ? toInput(acc.starting_balance, acc.currency) : "0"}"></div>
      </div>
      ${locked ? `<p class="muted" style="font-size:13px;margin:0">Currency can't be changed once the account has transactions.</p>` : ""}`,
    onSubmit: async (form) => {
      const currency = form.querySelector("[name=currency]").value;
      const start = parseAmount(form.querySelector("[name=start]").value || "0", currency, { allowNegative: true });
      if (start === null) throw new Error("Enter a valid starting balance");
      const body = { name: form.querySelector("[name=name]").value, currency, starting_balance: start };
      if (editing) await api("PUT", `/accounts/${acc.id}`, body);
      else await api("POST", "/accounts", body);
      state.accounts = await api("GET", "/accounts");
      toast(editing ? "Account updated" : "Account created");
      renderAccounts();
    },
  });
}

/* ======================================================================
   Summary
   ====================================================================== */

const ICONS = {
  in: `<svg viewBox="0 0 24 24"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`,
  out: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12l7 7 7-7"/></svg>`,
  net: `<svg viewBox="0 0 24 24"><path d="M4 17l6-6 4 4 6-8"/></svg>`,
  warn: `<svg viewBox="0 0 24 24"><path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5M12 18v.01"/></svg>`,
};

async function renderSummary() {
  const s = await api("GET", `/summary?month=${state.summaryMonth}&months=6`);
  const base = s.base_currency;
  const currenciesInMonth = s.per_currency.map((p) => p.currency);
  const trendCurrencies = [...new Set(s.trend.flatMap((t) => t.per_currency.map((p) => p.currency)))].sort();
  const allCurrencies = [...new Set([...currenciesInMonth, ...trendCurrencies])].sort();
  if (!allCurrencies.includes(state.summaryCurrency)) state.summaryCurrency = allCurrencies[0] || base;
  const converted = state.summaryMode === "converted";

  // Missing-rate banner (shown in converted mode, where it matters).
  const trendMissing = [...new Set(s.trend.flatMap((t) => t.missing_rates))];
  let warning = "";
  if (converted && (s.missing_rates.length || trendMissing.length)) {
    const items = s.unconverted.map((u) =>
      `<li><strong>${u.currency}</strong>: ${u.count} transaction${u.count === 1 ? "" : "s"} this month (income ${fmt(u.income, u.currency)}, expenses ${fmt(u.expense, u.currency)}) are <strong>not included</strong> in the ${base} totals.</li>`);
    const otherMonths = trendMissing.filter((c) => !s.missing_rates.includes(c));
    if (otherMonths.length) items.push(`<li>Trend months marked <strong>!</strong> exclude ${otherMonths.join(", ")} amounts.</li>`);
    warning = `<div class="warning">${ICONS.warn}<div>
      <strong>Missing exchange rate${trendMissing.length + s.missing_rates.length > 1 ? "s" : ""} to ${base}.</strong>
      The converted totals below are incomplete.
      <ul>${items.join("")}</ul>
      <div style="margin-top:6px"><a href="#settings">Add the rate in Settings</a> or switch to per-currency totals.</div>
    </div></div>`;
  }

  // Values for the stat cards, donut and trend depending on the mode.
  let stats, cats, trend, cur;
  if (converted) {
    cur = base;
    stats = s.converted;
    cats = s.categories.filter((c) => c.type === "expense").map((c) => ({ ...c, value: c.amount_base }));
    trend = s.trend.map((t) => ({ month: t.month, income: t.income, expense: t.expense, net: t.net, flagged: t.missing_rates.length > 0 }));
  } else {
    cur = state.summaryCurrency;
    const p = s.per_currency.find((x) => x.currency === cur) || { income: 0, expense: 0, net: 0 };
    stats = p;
    cats = s.categories.filter((c) => c.type === "expense" && c.per_currency[cur]).map((c) => ({ ...c, value: c.per_currency[cur], missing_rates: [] }));
    trend = s.trend.map((t) => {
      const p = t.per_currency.find((x) => x.currency === cur) || { income: 0, expense: 0, net: 0 };
      return { month: t.month, income: p.income, expense: p.expense, net: p.net, flagged: false };
    });
  }
  const incomeCats = converted
    ? s.categories.filter((c) => c.type === "income").map((c) => ({ ...c, value: c.amount_base }))
    : s.categories.filter((c) => c.type === "income" && c.per_currency[cur]).map((c) => ({ ...c, value: c.per_currency[cur], missing_rates: [] }));

  const incompleteHint = converted && !s.complete ? `<div class="hint" style="color:var(--warn-text)">excludes ${s.missing_rates.join(", ")}</div>` : `<div class="hint">${monthLabel(s.month)}</div>`;

  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Budget summary</h1><p>${converted ? `All amounts converted to <strong>${base}</strong> with your exchange rates.` : "Totals per currency, without conversion."}</p></div>
      <div class="summary-controls">
        <div class="seg" data-seg="mode">
          <button type="button" data-v="converted" class="${converted ? "on" : ""}">In ${base}</button>
          <button type="button" data-v="per-currency" class="${converted ? "" : "on"}">Per currency</button>
        </div>
        <div class="month-nav">
          <button class="icon-btn" id="m-prev" title="Previous month">‹</button>
          <input type="month" id="m-pick" value="${s.month}">
          <button class="icon-btn" id="m-next" title="Next month">›</button>
        </div>
      </div>
    </div>
    ${warning}
    ${!converted && allCurrencies.length > 1 ? `<div class="seg" data-seg="cur" style="max-width:${allCurrencies.length * 90}px;margin-bottom:18px">
      ${allCurrencies.map((c) => `<button type="button" data-v="${c}" class="${c === cur ? "on" : ""}">${c}</button>`).join("")}</div>` : ""}
    <div class="grid cols-3">
      <div class="card stat"><div class="label"><span class="ico in">${ICONS.in}</span>Income</div>
        <div class="value pos">${fmt(stats.income, cur)}</div>${incompleteHint}</div>
      <div class="card stat"><div class="label"><span class="ico out">${ICONS.out}</span>Expenses</div>
        <div class="value neg">${fmt(stats.expense, cur)}</div>${incompleteHint}</div>
      <div class="card stat"><div class="label"><span class="ico net">${ICONS.net}</span>Net result</div>
        <div class="value ${stats.net >= 0 ? "pos" : "neg"}">${fmt(stats.net, cur, { sign: true })}</div>
        <div class="hint">${stats.income ? `Saved ${Math.round((stats.net / stats.income) * 100)}% of income` : incompleteHint.replace(/<\/?div[^>]*>/g, "")}</div></div>
    </div>
    <div class="grid cols-2 mt">
      <div class="card"><h2>Spending by category<span class="sub">${monthLabel(s.month)}</span></h2>${donut(cats, cur)}</div>
      <div class="card"><h2>Trend<span class="sub">last ${trend.length} months · ${cur}</span></h2>${trendChart(trend, cur, s.month)}</div>
    </div>
    <div class="grid cols-2 mt">
      <div class="card"><h2>Income by category<span class="sub">${monthLabel(s.month)}</span></h2>${barList(incomeCats, cur)}</div>
      <div class="card flush"><h2>Per-currency totals<span class="sub">${monthLabel(s.month)}</span></h2>
        ${s.per_currency.length ? `<div class="table-wrap"><table style="margin-top:12px">
          <thead><tr><th>Currency</th><th class="num">Income</th><th class="num">Expenses</th><th class="num">Net</th></tr></thead>
          <tbody>${s.per_currency.map((p) => `<tr>
            <td><span class="badge">${p.currency}</span> ${s.missing_rates.includes(p.currency) ? `<span style="color:var(--warn-text);font-size:12px">no rate to ${base}</span>` : ""}</td>
            <td class="num pos">${fmt(p.income, p.currency)}</td><td class="num neg">${fmt(p.expense, p.currency)}</td>
            <td class="num ${p.net >= 0 ? "pos" : "neg"}">${fmt(p.net, p.currency, { sign: true })}</td></tr>`).join("")}</tbody></table></div>`
          : `<div class="empty">No transactions this month.</div>`}
      </div>
    </div>`;

  bindSeg($view, "mode", (v) => { state.summaryMode = v; renderSummary(); });
  if ($view.querySelector('[data-seg="cur"]')) bindSeg($view, "cur", (v) => { state.summaryCurrency = v; renderSummary(); });
  document.getElementById("m-prev").addEventListener("click", () => { state.summaryMonth = shiftMonth(state.summaryMonth, -1); renderSummary(); });
  document.getElementById("m-next").addEventListener("click", () => { state.summaryMonth = shiftMonth(state.summaryMonth, 1); renderSummary(); });
  document.getElementById("m-pick").addEventListener("change", (e) => { if (e.target.value) { state.summaryMonth = e.target.value; renderSummary(); } });
}

function donut(cats, cur) {
  cats = cats.filter((c) => c.value > 0).sort((a, b) => b.value - a.value);
  const total = cats.reduce((s, c) => s + c.value, 0);
  const flagged = cats.filter((c) => c.missing_rates && c.missing_rates.length);
  if (!total && !flagged.length) return `<div class="empty">No expenses this month.</div>`;
  const R = 90, r = 60, cx = 105, cy = 105;
  let angle = -Math.PI / 2;
  const paths = cats.map((c) => {
    const frac = c.value / total;
    const a0 = angle, a1 = angle + frac * Math.PI * 2 - (cats.length > 1 ? 0.012 : 0);
    angle += frac * Math.PI * 2;
    if (frac >= 0.9999) {
      return `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${c.color}" stroke-width="${R - r}"><title>${esc(c.name)}: ${fmt(c.value, cur)}</title></circle>`;
    }
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad, a) => `${(cx + rad * Math.cos(a)).toFixed(2)} ${(cy + rad * Math.sin(a)).toFixed(2)}`;
    return `<path d="M${p(R, a0)} A${R} ${R} 0 ${large} 1 ${p(R, a1)} L${p(r, a1)} A${r} ${r} 0 ${large} 0 ${p(r, a0)}Z" fill="${c.color}"><title>${esc(c.name)}: ${fmt(c.value, cur)} (${(frac * 100).toFixed(1)}%)</title></path>`;
  }).join("");
  return `<div class="donut-wrap">
    <svg class="donut" viewBox="0 0 210 210">${paths}
      <text x="${cx}" y="${cy - 6}" text-anchor="middle" class="center-label">Total</text>
      <text x="${cx}" y="${cy + 16}" text-anchor="middle" class="center-value">${fmt(total, cur)}</text>
    </svg>
    <div class="legend">${cats.map((c) => `
      <div class="item"><span class="chip"><span class="dot" style="background:${c.color}"></span>${esc(c.name)}
        ${c.missing_rates && c.missing_rates.length ? `<span class="warn" title="Excludes amounts in ${c.missing_rates.join(", ")}">⚠ partial</span>` : ""}</span>
        <span class="amt">${fmt(c.value, cur)}</span><span class="pct">${((c.value / total) * 100).toFixed(0)}%</span></div>`).join("")}
      ${flagged.filter((c) => c.value === 0).map((c) => `<div class="item"><span class="chip"><span class="dot" style="background:${c.color}"></span>${esc(c.name)} <span class="warn">⚠ only ${c.missing_rates.join(", ")}</span></span><span class="amt">–</span><span class="pct"></span></div>`).join("")}
    </div></div>`;
}

function barList(cats, cur) {
  cats = cats.filter((c) => c.value > 0 || (c.missing_rates && c.missing_rates.length)).sort((a, b) => b.value - a.value);
  if (!cats.length) return `<div class="empty">No income this month.</div>`;
  const max = Math.max(...cats.map((c) => c.value), 1);
  return `<div class="legend">${cats.map((c) => `
    <div>
      <div class="item" style="margin-bottom:4px"><span class="chip"><span class="dot" style="background:${c.color}"></span>${esc(c.name)}
        ${c.missing_rates && c.missing_rates.length ? `<span class="warn">⚠ excludes ${c.missing_rates.join(", ")}</span>` : ""}</span>
        <span class="amt">${fmt(c.value, cur)}</span><span></span></div>
      <div style="height:8px;border-radius:4px;background:var(--surface-2)"><div style="height:100%;width:${(c.value / max) * 100}%;border-radius:4px;background:${c.color}"></div></div>
    </div>`).join("")}</div>`;
}

function trendChart(trend, cur, selected) {
  const W = 560, H = 250, padL = 48, padR = 10, padT = 14, padB = 30;
  const vals = trend.flatMap((t) => [t.income, t.expense, t.net]);
  let max = Math.max(0, ...vals), min = Math.min(0, ...vals);
  if (max === min) max = min + 100;
  // Nice ticks
  const span = max - min, step0 = span / 4, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0);
  max = Math.ceil(max / step) * step; min = Math.floor(min / step) * step;
  const y = (v) => padT + (H - padT - padB) * (1 - (v - min) / (max - min));
  const slot = (W - padL - padR) / trend.length, bw = Math.min(18, slot / 3.2);
  let grid = "";
  for (let v = min; v <= max + step / 2; v += step) {
    grid += `<line class="gridline" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>
             <text class="axis" x="${padL - 8}" y="${y(v) + 4}" text-anchor="end">${fmtCompact(v, cur)}</text>`;
  }
  const bars = trend.map((t, i) => {
    const cx = padL + slot * i + slot / 2;
    const hi = (v) => Math.abs(y(v) - y(0));
    return `${t.month === selected ? `<rect class="cur-month" x="${cx - slot / 2 + 3}" y="${padT}" width="${slot - 6}" height="${H - padT - padB}" rx="8"/>` : ""}
      <rect class="bar-in" x="${cx - bw - 1}" y="${y(Math.max(0, t.income))}" width="${bw}" height="${hi(t.income)}" rx="3"><title>${monthLabel(t.month)} income: ${fmt(t.income, cur)}</title></rect>
      <rect class="bar-out" x="${cx + 1}" y="${y(Math.max(0, t.expense))}" width="${bw}" height="${hi(t.expense)}" rx="3"><title>${monthLabel(t.month)} expenses: ${fmt(t.expense, cur)}</title></rect>
      <text class="axis" x="${cx}" y="${H - 10}" text-anchor="middle">${monthLabel(t.month, false)}</text>
      ${t.flagged ? `<text class="flag" x="${cx + bw + 6}" y="${H - 10}"><title>Incomplete: missing exchange rate</title>!</text>` : ""}`;
  }).join("");
  const pts = trend.map((t, i) => [padL + slot * i + slot / 2, y(t.net), t]);
  const line = `<polyline class="net-line" points="${pts.map(([x, yy]) => `${x},${yy}`).join(" ")}"/>` +
    pts.map(([x, yy, t]) => `<circle class="net-dot" cx="${x}" cy="${yy}" r="4"><title>${monthLabel(t.month)} net: ${fmt(t.net, cur, { sign: true })}</title></circle>`).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">${grid}
      <line class="gridline" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}" style="stroke:var(--muted);opacity:.4"/>
      ${bars}${line}</svg>
    <div class="chart-legend"><span><i style="background:var(--income)"></i>Income</span><span><i style="background:var(--expense)"></i>Expenses</span><span><i style="background:var(--accent);height:3px"></i>Net</span></div>`;
}

/* ======================================================================
   Settings
   ====================================================================== */

async function renderSettings() {
  const rates = await api("GET", "/rates");
  const base = state.settings.base_currency;
  const used = [...new Set(state.accounts.map((a) => a.currency))].sort();
  const hasRate = (c) => c === base || rates.some((r) => (r.from_currency === c && r.to_currency === base) || (r.from_currency === base && r.to_currency === c));
  const missing = used.filter((c) => !hasRate(c));

  const catList = (type) => {
    const list = state.categories.filter((c) => c.type === type);
    return list.length ? list.map((c) => `
      <div class="li"><span class="dot" style="background:${c.color}"></span>
        <span class="grow">${esc(c.name)}</span><span class="count">${c.transaction_count} tx</span>
        <button class="link-btn" data-cedit="${c.id}">Edit</button><button class="link-btn del" data-cdel="${c.id}">Delete</button></div>`).join("")
      : `<div class="muted" style="padding:8px 0">None yet.</div>`;
  };

  $view.innerHTML = `
    <div class="page-head"><div><h1>Settings</h1><p>Categories, currencies and backups.</p></div></div>
    <div class="grid cols-2">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0">Categories</h2>
          <button class="btn ghost sm" id="add-cat">+ Add category</button></div>
        <div class="section-label">Expense</div><div class="list">${catList("expense")}</div>
        <div class="section-label">Income</div><div class="list">${catList("income")}</div>
      </div>
      <div class="grid" style="align-content:start">
        <div class="card">
          <h2>Base currency</h2>
          <p class="muted" style="margin:-6px 0 12px;font-size:13.5px">The budget summary converts all amounts to this currency.</p>
          <div class="row"><select id="base-cur">${currencyOptions(base)}</select>
            <button class="btn primary" id="save-base" style="flex:0 0 auto">Save</button></div>
        </div>
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0">Exchange rates</h2>
            <button class="btn ghost sm" id="add-rate">+ Add rate</button></div>
          <p class="muted" style="margin:6px 0 10px;font-size:13.5px">Entered manually. A rate A → B is also used in reverse (B → A) when needed.</p>
          ${missing.length ? `<div class="warning" style="margin:0 0 10px;padding:10px 14px">${ICONS.warn}<div>No rate to ${base} for: <strong>${missing.join(", ")}</strong>.</div></div>` : ""}
          <div class="list">${rates.length ? rates.map((r) => `
            <div class="li"><span class="grow" style="font-family:var(--mono)">1 ${r.from_currency} = ${r.rate} ${r.to_currency}</span>
              <button class="link-btn" data-redit="${r.id}">Edit</button><button class="link-btn del" data-rdel="${r.id}">Delete</button></div>`).join("")
            : `<div class="muted" style="padding:8px 0">No exchange rates yet.</div>`}</div>
        </div>
        <div class="card">
          <h2>Backup</h2>
          <p class="muted" style="margin:-6px 0 12px;font-size:13.5px">Download a consistent copy of the SQLite database file. Keep it somewhere safe.</p>
          <a class="btn ghost" href="/api/backup" download>⬇ Download backup</a>
        </div>
      </div>
    </div>`;

  document.getElementById("add-cat").addEventListener("click", () => categoryModal());
  $view.querySelectorAll("[data-cedit]").forEach((b) => b.addEventListener("click", () =>
    categoryModal(state.categories.find((c) => c.id === Number(b.dataset.cedit)))));
  $view.querySelectorAll("[data-cdel]").forEach((b) => b.addEventListener("click", async () => {
    const c = state.categories.find((x) => x.id === Number(b.dataset.cdel));
    if (c.transaction_count > 0) { toast(`“${c.name}” is used by ${c.transaction_count} transaction(s).`, true); return; }
    if (!(await confirmDialog("Delete category?", `Delete “${c.name}”?`))) return;
    try {
      await api("DELETE", `/categories/${c.id}`);
      state.categories = await api("GET", "/categories");
      toast("Category deleted"); renderSettings();
    } catch (ex) { toast(ex.message, true); }
  }));

  document.getElementById("save-base").addEventListener("click", async () => {
    try {
      state.settings = await api("PUT", "/settings", { base_currency: document.getElementById("base-cur").value });
      toast(`Base currency set to ${state.settings.base_currency}`); renderSettings();
    } catch (ex) { toast(ex.message, true); }
  });

  document.getElementById("add-rate").addEventListener("click", () => rateModal(null, missing[0]));
  $view.querySelectorAll("[data-redit]").forEach((b) => b.addEventListener("click", () =>
    rateModal(rates.find((r) => r.id === Number(b.dataset.redit)))));
  $view.querySelectorAll("[data-rdel]").forEach((b) => b.addEventListener("click", async () => {
    const r = rates.find((x) => x.id === Number(b.dataset.rdel));
    if (!(await confirmDialog("Delete rate?", `Delete ${r.from_currency} → ${r.to_currency}?`))) return;
    try { await api("DELETE", `/rates/${r.id}`); toast("Rate deleted"); renderSettings(); }
    catch (ex) { toast(ex.message, true); }
  }));
}

const PALETTE = ["#6366f1", "#ec4899", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#0ea5e9", "#a855f7", "#ef4444", "#64748b"];

function categoryModal(cat) {
  const editing = !!cat;
  const locked = editing && cat.transaction_count > 0;
  const color = cat?.color || PALETTE[state.categories.length % PALETTE.length];
  modal.open({
    title: editing ? "Edit category" : "New category",
    body: `
      <div class="field"><label>Type</label>${typeSeg("ctype", cat?.type || "expense")}
        ${locked ? `<p class="muted" style="font-size:13px;margin:6px 0 0">Type can't be changed while transactions use this category.</p>` : ""}</div>
      <div class="row">
        <div class="field" style="flex:3"><label>Name</label><input name="name" maxlength="100" value="${esc(cat?.name || "")}" required></div>
        <div class="field" style="flex:1"><label>Color</label><input type="color" name="color" value="${color}"></div>
      </div>`,
    onOpen: (form) => {
      if (locked) form.querySelectorAll('[data-seg="ctype"] button').forEach((b) => (b.disabled = true));
      else bindSeg(form, "ctype", () => {});
    },
    onSubmit: async (form) => {
      const body = { name: form.querySelector("[name=name]").value, color: form.querySelector("[name=color]").value, type: segValue(form, "ctype") };
      if (editing) await api("PUT", `/categories/${cat.id}`, body);
      else await api("POST", "/categories", body);
      state.categories = await api("GET", "/categories");
      toast(editing ? "Category updated" : "Category added");
      renderSettings();
    },
  });
}

function rateModal(rate, suggestedFrom) {
  const editing = !!rate;
  const base = state.settings.base_currency;
  modal.open({
    title: editing ? "Edit exchange rate" : "New exchange rate",
    body: `
      <div class="row">
        <div class="field"><label>From</label><select name="from">${currencyOptions(rate?.from_currency || suggestedFrom || (base === "PLN" ? "EUR" : "PLN"))}</select></div>
        <div class="field"><label>To</label><select name="to">${currencyOptions(rate?.to_currency || base)}</select></div>
      </div>
      <div class="field"><label>Rate <span class="muted">(1 From = ? To)</span></label>
        <input class="amount" name="rate" inputmode="decimal" value="${rate?.rate ?? ""}" placeholder="e.g. 0.2345" required></div>`,
    onSubmit: async (form) => {
      const value = Number(form.querySelector("[name=rate]").value.trim().replace(",", "."));
      if (!(value > 0) || !Number.isFinite(value)) throw new Error("Rate must be a positive number");
      const body = { from_currency: form.querySelector("[name=from]").value, to_currency: form.querySelector("[name=to]").value, rate: value };
      if (editing) await api("PUT", `/rates/${rate.id}`, body);
      else await api("POST", "/rates", body);
      toast(editing ? "Rate updated" : "Rate added");
      renderSettings();
    },
  });
}

/* ======================================================================
   Router & boot
   ====================================================================== */

const ROUTES = { transactions: renderTransactions, accounts: renderAccounts, summary: renderSummary, settings: renderSettings };

async function route() {
  const tab = location.hash.slice(1) in ROUTES ? location.hash.slice(1) : "transactions";
  document.querySelectorAll(".tabs a").forEach((a) => a.classList.toggle("active", a.dataset.tab === tab));
  try {
    await ROUTES[tab]();
  } catch (ex) {
    $view.innerHTML = `<div class="card empty"><strong>Something went wrong</strong>${esc(ex.message)}</div>`;
  }
}

document.getElementById("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("theme", next);
});

window.addEventListener("hashchange", route);

(async function boot() {
  try {
    await loadBase();
  } catch (ex) {
    $view.innerHTML = `<div class="card empty"><strong>Cannot reach the server</strong>${esc(ex.message)}</div>`;
    return;
  }
  route();
})();
