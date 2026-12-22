"use strict";

/* =====================================================================
   Home Budget: single-page frontend (no build step, no external deps)
   ===================================================================== */

const state = {
  currencies: {},          // code -> decimals
  accounts: [],
  categories: [],
  settings: { base_currency: "EUR" },
  rates: [],
  txFilter: { account_id: "", category_id: "", period: makePeriod("month") },
  quickType: "expense",
  budgetMonth: currentMonth(),
  summaryPeriod: "month",   // or "year"
  summaryMonth: currentMonth(),
  summaryYear: String(new Date().getFullYear()),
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
  const [meta, accounts, categories, settings, rates] = await Promise.all([
    api("GET", "/meta"), api("GET", "/accounts"), api("GET", "/categories"), api("GET", "/settings"), api("GET", "/rates"),
  ]);
  state.rates = rates;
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

/** With `all`, lists every account (archived ones marked) for filtering; otherwise only
 *  active accounts, since archived ones cannot take transactions. */
function accountOptions(selected, { all = false } = {}) {
  const list = all ? state.accounts : activeAccounts();
  return (all ? `<option value="">All accounts</option>` : "") + list.map((a) =>
    `<option value="${a.id}" ${String(a.id) === String(selected) ? "selected" : ""}>${esc(a.name)} (${a.currency})${a.archived ? " · archived" : ""}</option>`
  ).join("");
}
function activeAccounts() { return state.accounts.filter((a) => !a.archived); }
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
function typeSeg(name, value, { transfer = false } = {}) {
  return `<div class="seg" data-seg="${name}">
    <button type="button" data-v="expense" class="${value === "expense" ? "on" : ""}">Expense</button>
    <button type="button" data-v="income" class="${value === "income" ? "on" : ""}">Income</button>
    ${transfer ? `<button type="button" data-v="transfer" class="${value === "transfer" ? "on" : ""}">Transfer</button>` : ""}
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

/* ----------------------------------------------------------- periods (date filter) */

function pad2(n) { return String(n).padStart(2, "0"); }
function isoDate(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function parseIso(s) { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); }
function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
function daysBetween(a, b) { return Math.round((b - a) / 86400000); }

/** A filter period {kind, from, to} with inclusive ISO dates. kind: day|week|month|year|range|all.
 *  Calendar periods always cover whole calendar units (weeks run Monday–Sunday). */
function makePeriod(kind, anchor = new Date()) {
  const y = anchor.getFullYear(), m = anchor.getMonth();
  let from, to;
  switch (kind) {
    case "day": from = to = anchor; break;
    case "week": from = addDays(anchor, -((anchor.getDay() + 6) % 7)); to = addDays(from, 6); break;
    case "month": from = new Date(y, m, 1); to = new Date(y, m + 1, 0); break;
    case "year": from = new Date(y, 0, 1); to = new Date(y, 11, 31); break;
    default: return { kind: "all", from: null, to: null };
  }
  return { kind, from: isoDate(from), to: isoDate(to) };
}

/** Previous (dir = -1) or next (dir = 1) period of the same kind: whole months and years,
 *  never a fixed number of days. A custom range moves by its own length. */
function shiftPeriod(p, dir) {
  if (p.kind === "all") return p;
  const from = parseIso(p.from), to = parseIso(p.to);
  switch (p.kind) {
    case "day": return makePeriod("day", addDays(from, dir));
    case "week": return makePeriod("week", addDays(from, 7 * dir));
    case "month": return makePeriod("month", new Date(from.getFullYear(), from.getMonth() + dir, 1));
    case "year": return makePeriod("year", new Date(from.getFullYear() + dir, 0, 1));
    default: {
      const len = daysBetween(from, to) + 1;
      return { kind: "range", from: isoDate(addDays(from, dir * len)), to: isoDate(addDays(to, dir * len)) };
    }
  }
}

function dateSpan(a, b) {
  const da = parseIso(a), db = parseIso(b);
  const right = db.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  if (a === b) return right;
  const left = da.toLocaleDateString(undefined, da.getFullYear() === db.getFullYear()
    ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  return `${left} – ${right}`;
}

function periodLabel(p) {
  switch (p.kind) {
    case "all": return "All time";
    case "day": return parseIso(p.from).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    case "month": return parseIso(p.from).toLocaleDateString(undefined, { month: "long", year: "numeric" });
    case "year": return p.from.slice(0, 4);
    default: return dateSpan(p.from, p.to);
  }
}

const PERIOD_PRESETS = [["day", "Today"], ["week", "This week"], ["month", "This month"], ["year", "This year"]];

function periodPickerHtml(p) {
  const off = p.kind === "all" ? "disabled" : "";
  return `
    <div class="period pop-wrap">
      <button type="button" class="icon-btn" id="p-prev" title="Previous period" aria-label="Previous period" ${off}>‹</button>
      <button type="button" class="period-btn" id="p-open" aria-haspopup="true" aria-expanded="false">
        <svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>
        <span>${esc(periodLabel(p))}</span></button>
      <button type="button" class="icon-btn" id="p-next" title="Next period" aria-label="Next period" ${off}>›</button>
      <div class="popover period-pop" id="p-pop" hidden>
        ${PERIOD_PRESETS.map(([k, label]) => `
          <button type="button" class="pop-item ${p.kind === k ? "on" : ""}" data-kind="${k}">
            <span>${label}</span><span class="hint">${esc(periodLabel(makePeriod(k)))}</span></button>`).join("")}
        <button type="button" class="pop-item ${p.kind === "range" ? "on" : ""}" data-kind="range"><span>Select range…</span></button>
        <div class="pop-range" ${p.kind === "range" ? "" : "hidden"}>
          <div class="row">
            <div class="field"><label>From</label><input type="date" id="r-from" value="${p.from || isoDate(new Date())}"></div>
            <div class="field"><label>To</label><input type="date" id="r-to" value="${p.to || isoDate(new Date())}"></div>
          </div>
          <button type="button" class="btn primary sm block" id="r-apply">Apply</button>
        </div>
        <div class="pop-sep"></div>
        <button type="button" class="pop-item ${p.kind === "all" ? "on" : ""}" data-kind="all"><span>All time</span></button>
      </div>
    </div>`;
}

/** Render the period control into `slot`; `onChange(period)` fires on every change. */
function mountPeriodPicker(slot, period, onChange) {
  slot.innerHTML = periodPickerHtml(period);
  const set = (p) => { mountPeriodPicker(slot, p, onChange); onChange(p); };
  const pop = slot.querySelector("#p-pop"), open = slot.querySelector("#p-open");
  open.addEventListener("click", () => { pop.hidden = !pop.hidden; open.setAttribute("aria-expanded", String(!pop.hidden)); });
  slot.querySelector("#p-prev").addEventListener("click", () => set(shiftPeriod(period, -1)));
  slot.querySelector("#p-next").addEventListener("click", () => set(shiftPeriod(period, 1)));
  pop.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.kind === "range") {
      pop.querySelector(".pop-range").hidden = false;
      pop.querySelector("#r-from").focus();
    } else set(makePeriod(b.dataset.kind));
  }));
  pop.querySelector("#r-apply").addEventListener("click", () => {
    let from = pop.querySelector("#r-from").value, to = pop.querySelector("#r-to").value;
    if (!from || !to) { toast("Choose both dates", true); return; }
    if (from > to) [from, to] = [to, from];
    set({ kind: "range", from, to });
  });
}

// Close any open popover (period menu, account picker) on an outside click or Escape.
document.addEventListener("click", (e) => {
  document.querySelectorAll(".pop-wrap").forEach((w) => {
    if (w.contains(e.target)) return;
    w.querySelectorAll(".popover:not([hidden])").forEach((p) => { p.hidden = true; });
    w.querySelectorAll("[aria-expanded=true]").forEach((b) => b.setAttribute("aria-expanded", "false"));
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const open = document.querySelector(".pop-wrap .popover:not([hidden])");
  if (!open) return;
  e.preventDefault(); // keep an enclosing dialog open
  open.hidden = true;
  const trigger = open.closest(".pop-wrap").querySelector("[aria-expanded]");
  if (trigger) { trigger.setAttribute("aria-expanded", "false"); trigger.focus(); }
}, true);

/* ----------------------------------------------------------- exchange rates (client side) */

/** Rate from the Settings table (direct, or inverse of the opposite pair); null if none. */
function findRate(from, to) {
  if (from === to) return 1;
  const direct = state.rates.find((r) => r.from_currency === from && r.to_currency === to);
  if (direct) return direct.rate;
  const inverse = state.rates.find((r) => r.from_currency === to && r.to_currency === from);
  return inverse ? 1 / inverse.rate : null;
}
function convertMinor(minor, from, to, rate) {
  return Math.round((minor / 10 ** decimals(from)) * rate * 10 ** decimals(to));
}
function fmtRate(r) { return String(Number(r.toPrecision(6))); }

/* ----------------------------------------------------------- account picker */

/** Readable text colour (dark or white) on a solid background colour. */
function textOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  const yiq = ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000;
  return yiq >= 165 ? "#111827" : "#ffffff";
}

function accountPickerHtml(selected, { name = "account_id" } = {}) {
  return `
    <div class="acc-picker pop-wrap" data-name="${name}">
      <input type="hidden" name="${name}" value="${selected.id}">
      <button type="button" class="acc-picker-btn" aria-haspopup="listbox" aria-expanded="false"></button>
      <div class="popover acc-menu" role="listbox" hidden>
        ${activeAccounts().map((a) => `
          <button type="button" role="option" class="acc-opt ${a.id === selected.id ? "on" : ""}" data-id="${a.id}">
            ${accIcon(a, "sm")}<span class="grow">${esc(a.name)}</span><span class="bal">${fmt(a.balance, a.currency)}</span></button>`).join("")}
      </div>
    </div>`;
}

/** Colour-coded account dropdown: the field takes the account's colour, with its icon. */
function bindAccountPicker(root, onChange, name = "account_id") {
  const wrap = root.querySelector(`.acc-picker[data-name="${name}"]`);
  const btn = wrap.querySelector(".acc-picker-btn"), menu = wrap.querySelector(".acc-menu");
  const input = wrap.querySelector("input");
  const paint = (a) => {
    btn.style.setProperty("--acc", a.color);
    btn.style.setProperty("--acc-fg", textOn(a.color));
    btn.innerHTML = `${accIcon(a, "sm")}<span class="grow">${esc(a.name)}</span><span class="cur">${a.currency}</span>
      <svg class="chev" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>`;
  };
  const toggle = (open) => {
    menu.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    if (open) (menu.querySelector(".on") || menu.querySelector(".acc-opt")).focus();
  };
  btn.addEventListener("click", () => toggle(menu.hidden));
  btn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); toggle(true); } });
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.querySelectorAll(".acc-opt")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[Math.min(i + 1, items.length - 1)].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); items[Math.max(i - 1, 0)].focus(); }
  });
  const select = (id) => {
    const a = state.accounts.find((x) => x.id === Number(id));
    input.value = a.id;
    menu.querySelectorAll(".acc-opt").forEach((x) => x.classList.toggle("on", Number(x.dataset.id) === a.id));
    paint(a);
    return a;
  };
  menu.querySelectorAll(".acc-opt").forEach((o) => o.addEventListener("click", () => {
    const a = select(o.dataset.id);
    toggle(false);
    btn.focus();
    if (onChange) onChange(a);
  }));
  select(input.value);
  return { set: select }; // change the selection without firing onChange
}

/* ----------------------------------------------------------- transaction form */

/** Exchange-rate label under a pair of amounts: the implied rate once both are filled in,
 *  otherwise the Settings rate, or a hint when there is none. */
function renderRate(box, aText, curA, bText, curB) {
  const a = parseAmount(aText, curA), b = parseAmount(bText, curB);
  const table = findRate(curA, curB);
  if (a > 0 && b > 0) {
    const implied = (b / 10 ** decimals(curB)) / (a / 10 ** decimals(curA));
    const differs = table != null && Math.abs(implied / table - 1) > 0.0005;
    box.innerHTML = `Exchange rate <strong>1 ${curA} = ${fmtRate(implied)} ${curB}</strong>` +
      (differs ? ` <span class="muted">· Settings rate ${fmtRate(table)}</span>` : "");
    box.className = "fx-rate";
  } else if (table == null) {
    box.textContent = `No ${curA}/${curB} rate in Settings: enter both amounts.`;
    box.className = "fx-rate warn";
  } else {
    box.innerHTML = `Settings rate <strong>1 ${curA} = ${fmtRate(table)} ${curB}</strong>`;
    box.className = "fx-rate";
  }
}

/** Transaction form fields used by quick-add and the edit modal. */
function txFields(tx, { withTransfer = false } = {}) {
  const active = activeAccounts();
  const acc = active.find((a) => a.id === Number(tx.account_id)) || active[0];
  const cur = tx.currency || acc.currency;
  const foreign = tx.currency && tx.currency !== tx.account_currency;
  return `
    <div class="field">${typeSeg("type", tx.type, { transfer: withTransfer })}</div>
    <div class="row">
      <div class="field" style="flex:1.35"><label>Amount</label>
        <div class="input-group">
          <input class="amount" name="amount" inputmode="decimal" placeholder="0.00" autocomplete="off"
                 value="${tx.amount != null ? toInput(tx.amount, cur) : ""}">
          <select name="currency" title="Currency of the transaction" aria-label="Transaction currency">${currencyOptions(cur)}</select>
        </div></div>
      <div class="field"><label>Date</label><input type="date" name="date" value="${tx.date}" required></div>
    </div>
    <div class="field"><label>Account</label>${accountPickerHtml(acc)}</div>
    <div class="fx" hidden>
      <div class="field"><label>Charged to account</label>
        <div class="input-group">
          <input class="amount" name="account_amount" inputmode="decimal" placeholder="0.00" autocomplete="off"
                 value="${foreign ? toInput(tx.account_amount, tx.account_currency) : ""}">
          <span class="suffix" data-acc-cur>${acc.currency}</span>
        </div></div>
      <div class="fx-rate"></div>
    </div>
    <div class="field"><label>Category</label><select name="category_id">${categoryOptions(tx.type, tx.category_id)}</select></div>
    <div class="field"><label>Note <span class="muted">(optional)</span></label><input name="note" maxlength="500" value="${esc(tx.note || "")}" autocomplete="off"></div>`;
}

/**
 * Wire a transaction form. When the transaction currency differs from the account's, a
 * second amount (charged to the account) appears. Whichever of the two amounts the user
 * has not typed yet is recalculated from the other using the Settings rate table.
 * Returns { reset } for the quick-add form.
 */
function bindTxForm(root, tx, { onType } = {}) {
  const field = (n) => root.querySelector(`[name=${n}]`);
  const startsForeign = !!tx.currency && tx.currency !== tx.account_currency;
  const st = {
    amountEdited: tx.amount != null,   // an existing transaction's values count as typed
    accountEdited: startsForeign,
    followAccount: !startsForeign,     // keep the currency equal to the account's until changed
  };
  const account = () => state.accounts.find((a) => a.id === Number(field("account_id").value));
  const currency = () => field("currency").value;
  const isForeign = () => currency() !== account().currency;
  const rateBox = root.querySelector(".fx-rate");

  function recalc() {
    if (!isForeign()) return;
    const acc = account().currency, cur = currency();
    if (!st.amountEdited && !st.accountEdited) {
      field("amount").value = "";
      field("account_amount").value = "";
    }
    const rate = findRate(cur, acc);
    if (rate != null && st.amountEdited && !st.accountEdited) {
      const v = parseAmount(field("amount").value, cur);
      field("account_amount").value = v ? toInput(convertMinor(v, cur, acc, rate), acc) : "";
    } else if (rate != null && st.accountEdited && !st.amountEdited) {
      const v = parseAmount(field("account_amount").value, acc);
      field("amount").value = v ? toInput(convertMinor(v, acc, cur, 1 / rate), cur) : "";
    }
    renderRate(rateBox, field("amount").value, cur, field("account_amount").value, acc);
  }

  function layout() {
    root.querySelector("[data-acc-cur]").textContent = account().currency;
    const foreign = isForeign();
    root.querySelector(".fx").hidden = !foreign;
    if (!foreign) { field("account_amount").value = ""; st.accountEdited = false; }
    recalc();
  }

  bindSeg(root, "type", (v) => {
    if (v !== "transfer") field("category_id").innerHTML = categoryOptions(v);
    if (onType) onType(v);
  });
  bindAccountPicker(root, (a) => {
    if (st.followAccount) field("currency").value = a.currency;
    layout();
  });
  field("currency").addEventListener("change", () => {
    st.followAccount = currency() === account().currency;
    layout();
  });
  field("amount").addEventListener("input", () => { st.amountEdited = field("amount").value.trim() !== ""; recalc(); });
  field("account_amount").addEventListener("input", () => { st.accountEdited = field("account_amount").value.trim() !== ""; recalc(); });
  layout();

  return {
    reset() {
      field("amount").value = "";
      field("account_amount").value = "";
      field("note").value = "";
      st.amountEdited = st.accountEdited = false;
      layout();
    },
  };
}

function readTxFields(root) {
  const f = (n) => root.querySelector(`[name=${n}]`).value;
  const account = activeAccounts().find((a) => a.id === Number(f("account_id")));
  if (!account) throw new Error("Choose an account");
  const currency = f("currency");
  const amount = parseAmount(f("amount"), currency);
  if (amount === null) throw new Error(`Enter a valid amount (up to ${decimals(currency)} decimals)`);
  if (amount <= 0) throw new Error("Amount must be greater than zero");
  const body = { amount, currency };
  if (currency !== account.currency) {
    const accountAmount = parseAmount(f("account_amount"), account.currency);
    if (!(accountAmount > 0)) throw new Error(`Enter the amount charged to the account in ${account.currency}`);
    body.account_amount = accountAmount;
  }
  if (!f("category_id")) throw new Error("Choose a category");
  if (!f("date")) throw new Error("Enter a date");
  return {
    ...body, type: segValue(root, "type"), date: f("date"),
    account_id: account.id, category_id: Number(f("category_id")), note: f("note") || null,
  };
}

/* ----------------------------------------------------------- transfer form */

/** Fields for a transfer between two accounts (quick-add and edit modal). */
function transferFields(tr, { withSeg = false } = {}) {
  const active = activeAccounts();
  const src = active.find((a) => a.id === Number(tr.from_account_id)) || active[0];
  const dst = active.find((a) => a.id === Number(tr.to_account_id) && a.id !== src.id) || active.find((a) => a.id !== src.id);
  const cross = tr.from_currency && tr.from_currency !== tr.to_currency;
  return `
    ${withSeg ? `<div class="field">${typeSeg("type", "transfer", { transfer: true })}</div>` : ""}
    <div class="row">
      <div class="field" style="flex:1.35"><label>Amount sent</label>
        <div class="input-group">
          <input class="amount" name="from_amount" inputmode="decimal" placeholder="0.00" autocomplete="off"
                 value="${tr.from_amount != null ? toInput(tr.from_amount, src.currency) : ""}">
          <span class="suffix" data-from-cur>${src.currency}</span>
        </div></div>
      <div class="field"><label>Date</label><input type="date" name="date" value="${tr.date}" required></div>
    </div>
    <div class="field"><label>From</label>${accountPickerHtml(src, { name: "from_account_id" })}</div>
    <div class="transfer-swap"><button type="button" class="link-btn" id="tr-swap" title="Swap the two accounts">⇅ Swap</button></div>
    <div class="field"><label>To</label>${accountPickerHtml(dst, { name: "to_account_id" })}</div>
    <div class="fx" hidden>
      <div class="field"><label>Amount received</label>
        <div class="input-group">
          <input class="amount" name="to_amount" inputmode="decimal" placeholder="0.00" autocomplete="off"
                 value="${cross ? toInput(tr.to_amount, tr.to_currency) : ""}">
          <span class="suffix" data-to-cur>${dst.currency}</span>
        </div></div>
      <div class="fx-rate"></div>
    </div>
    <div class="field"><label>Note <span class="muted">(optional)</span></label><input name="note" maxlength="500" value="${esc(tr.note || "")}" autocomplete="off"></div>`;
}

/**
 * Wire a transfer form. Between accounts in different currencies an "amount received" field
 * appears; whichever amount has not been typed yet is filled from the Settings rate table.
 * Picking the same account on both sides swaps them. Returns { reset }.
 */
function bindTransferForm(root, tr, { onType } = {}) {
  const field = (n) => root.querySelector(`[name=${n}]`);
  const account = (n) => state.accounts.find((a) => a.id === Number(field(n).value));
  const st = {
    fromEdited: tr.from_amount != null,
    toEdited: !!tr.from_currency && tr.from_currency !== tr.to_currency,
    from: Number(field("from_account_id").value),
    to: Number(field("to_account_id").value),
  };
  const rateBox = root.querySelector(".fx-rate");
  const currencies = () => [account("from_account_id").currency, account("to_account_id").currency];

  function recalc() {
    const [cf, ct] = currencies();
    if (cf === ct) return;
    if (!st.fromEdited && !st.toEdited) { field("from_amount").value = ""; field("to_amount").value = ""; }
    const rate = findRate(cf, ct);
    if (rate != null && st.fromEdited && !st.toEdited) {
      const v = parseAmount(field("from_amount").value, cf);
      field("to_amount").value = v ? toInput(convertMinor(v, cf, ct, rate), ct) : "";
    } else if (rate != null && st.toEdited && !st.fromEdited) {
      const v = parseAmount(field("to_amount").value, ct);
      field("from_amount").value = v ? toInput(convertMinor(v, ct, cf, 1 / rate), cf) : "";
    }
    renderRate(rateBox, field("from_amount").value, cf, field("to_amount").value, ct);
  }

  function layout() {
    const [cf, ct] = currencies();
    root.querySelector("[data-from-cur]").textContent = cf;
    root.querySelector("[data-to-cur]").textContent = ct;
    root.querySelector(".fx").hidden = cf === ct;
    if (cf === ct) { field("to_amount").value = ""; st.toEdited = false; }
    recalc();
  }

  function swap() {
    [st.from, st.to] = [st.to, st.from];
    fromPicker.set(st.from);
    toPicker.set(st.to);
    // Amounts belong to their currencies, so they swap sides too.
    const a = field("from_amount").value, b = field("to_amount").value;
    field("from_amount").value = b || a;
    field("to_amount").value = b ? a : "";
    [st.fromEdited, st.toEdited] = b ? [st.toEdited, st.fromEdited] : [st.fromEdited, false];
    layout();
  }

  if (root.querySelector('[data-seg="type"]')) bindSeg(root, "type", (v) => { if (onType) onType(v); });
  const fromPicker = bindAccountPicker(root, (a) => {
    if (a.id === st.to) { swap(); return; }
    st.from = a.id;
    layout();
  }, "from_account_id");
  const toPicker = bindAccountPicker(root, (a) => {
    if (a.id === st.from) { swap(); return; }
    st.to = a.id;
    layout();
  }, "to_account_id");
  root.querySelector("#tr-swap").addEventListener("click", swap);
  field("from_amount").addEventListener("input", () => { st.fromEdited = field("from_amount").value.trim() !== ""; recalc(); });
  field("to_amount").addEventListener("input", () => { st.toEdited = field("to_amount").value.trim() !== ""; recalc(); });
  layout();

  return {
    reset() {
      field("from_amount").value = "";
      field("to_amount").value = "";
      field("note").value = "";
      st.fromEdited = st.toEdited = false;
      layout();
    },
  };
}

function readTransferFields(root) {
  const f = (n) => root.querySelector(`[name=${n}]`).value;
  const src = activeAccounts().find((a) => a.id === Number(f("from_account_id")));
  const dst = activeAccounts().find((a) => a.id === Number(f("to_account_id")));
  if (!src || !dst) throw new Error("Choose both accounts");
  if (src.id === dst.id) throw new Error("Choose two different accounts");
  const fromAmount = parseAmount(f("from_amount"), src.currency);
  if (!(fromAmount > 0)) throw new Error(`Enter the amount sent in ${src.currency}`);
  const body = { from_account_id: src.id, to_account_id: dst.id, from_amount: fromAmount };
  if (src.currency !== dst.currency) {
    const toAmount = parseAmount(f("to_amount"), dst.currency);
    if (!(toAmount > 0)) throw new Error(`Enter the amount received in ${dst.currency}`);
    body.to_amount = toAmount;
  }
  if (!f("date")) throw new Error("Enter a date");
  return { ...body, date: f("date"), note: f("note") || null };
}

/* ======================================================================
   Transactions
   ====================================================================== */

async function renderTransactions() {
  if (!activeAccounts().length) {
    $view.innerHTML = `
      <div class="page-head"><div><h1>Transactions</h1></div></div>
      <div class="card empty"><strong>No active accounts</strong>Create an account (or restore an archived one) first, then you can record transactions.
      <div class="mt"><a class="btn primary" href="#accounts">Go to Accounts</a></div></div>`;
    return;
  }
  const f = state.txFilter;
  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Transactions</h1><p>Record and review income, expenses and transfers between your accounts.</p></div>
    </div>
    <div class="grid side">
      <form class="card" id="quick-add" autocomplete="off">
        <h2>Quick add</h2>
        <div id="qa-body"></div>
        <p class="form-error" id="qa-error"></p>
        <button class="btn primary block" type="submit">Add transaction</button>
      </form>
      <div class="card flush tx-card">
        <div class="filters">
          <div class="field period-field"><label>Period</label><div id="period-slot"></div></div>
          <div class="field"><label>Account</label><select id="f-account">${accountOptions(f.account_id, { all: true })}</select></div>
          <div class="field"><label>Category</label><select id="f-category">${categoryOptions(null, f.category_id, { all: true })}</select></div>
          <button class="btn ghost" id="f-clear" type="button" title="Clear account and category filters">Clear</button>
        </div>
        <div id="tx-list"></div>
      </div>
    </div>`;

  const qa = document.getElementById("quick-add");
  mountQuickAdd(qa);
  qa.addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = document.getElementById("qa-error");
    const body = qa.querySelector("#qa-body");
    err.textContent = "";
    try {
      if (state.quickType === "transfer") {
        const data = readTransferFields(body);
        await api("POST", "/transfers", data);
        localStorage.setItem("lastTransfer", JSON.stringify({ from: data.from_account_id, to: data.to_account_id }));
        toast("Transfer added");
      } else {
        const data = readTxFields(body);
        await api("POST", "/transactions", data);
        localStorage.setItem("lastAccount", data.account_id);
        toast("Transaction added");
      }
      qa._form.reset();
      body.querySelector("input.amount").focus();
      state.accounts = await api("GET", "/accounts");
      await refreshTxList();
    } catch (ex) { err.textContent = ex.message; }
  });

  mountPeriodPicker(document.getElementById("period-slot"), f.period, (p) => { f.period = p; refreshTxList(); });
  const onFilter = () => {
    f.account_id = document.getElementById("f-account").value;
    f.category_id = document.getElementById("f-category").value;
    refreshTxList();
  };
  ["f-account", "f-category"].forEach((id) => document.getElementById(id).addEventListener("change", onFilter));
  document.getElementById("f-clear").addEventListener("click", () => {
    document.getElementById("f-account").value = "";
    document.getElementById("f-category").value = "";
    onFilter();
  });

  await refreshTxList();
}

/** Render the quick-add form for the current kind: a transaction or a transfer. */
function mountQuickAdd(qa) {
  const body = qa.querySelector("#qa-body");
  const submit = qa.querySelector("button[type=submit]");
  const onType = (v) => {
    const switching = (v === "transfer") !== (state.quickType === "transfer");
    state.quickType = v;
    if (switching) mountQuickAdd(qa);
  };
  qa.querySelector("#qa-error").textContent = "";
  submit.hidden = false;
  if (state.quickType !== "transfer") {
    body.innerHTML = txFields({ type: state.quickType, date: today(), account_id: localStorage.getItem("lastAccount") }, { withTransfer: true });
    qa._form = bindTxForm(body, {}, { onType });
    submit.textContent = "Add transaction";
  } else if (activeAccounts().length < 2) {
    body.innerHTML = `<div class="field">${typeSeg("type", "transfer", { transfer: true })}</div>
      <p class="muted">Transfers need at least two active accounts.</p>`;
    bindSeg(body, "type", onType);
    submit.hidden = true;
  } else {
    let last = {};
    try { last = JSON.parse(localStorage.getItem("lastTransfer") || "{}"); } catch { /* ignore */ }
    body.innerHTML = transferFields({ date: today(), from_account_id: last.from, to_account_id: last.to }, { withSeg: true });
    qa._form = bindTransferForm(body, {}, { onType });
    submit.textContent = "Add transfer";
  }
}

const TRANSFER_BADGE = { color: "#64748b", icon: "transfer" };

let txRequest = 0;
async function refreshTxList() {
  const f = state.txFilter;
  const qs = new URLSearchParams();
  if (f.period.from) qs.set("date_from", f.period.from);
  if (f.period.to) qs.set("date_to", f.period.to);
  if (f.account_id) qs.set("account_id", f.account_id);
  const txQs = new URLSearchParams(qs);
  if (f.category_id) txQs.set("category_id", f.category_id);
  const req = ++txRequest; // ignore responses that arrive after a newer request (fast arrow clicks)
  const [txs, trs] = await Promise.all([
    api("GET", "/transactions?" + txQs),
    f.category_id ? [] : api("GET", "/transfers?" + qs), // transfers have no category
  ]);
  const box = document.getElementById("tx-list");
  if (!box || req !== txRequest) return;
  const rows = [...txs.map((t) => ({ kind: "tx", ...t })), ...trs.map((t) => ({ kind: "tr", ...t }))]
    .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  if (!rows.length) {
    box.innerHTML = `<div class="empty"><strong>No transactions</strong>Nothing matches these filters${f.period.kind === "all" ? "" : " for " + esc(periodLabel(f.period))}.</div>`;
    return;
  }

  // Net of the visible list, per account currency (what actually moved on the accounts).
  // With an account filter only that account's side of a transfer counts; without one,
  // both sides count, so same-currency transfers cancel out.
  const only = f.account_id ? Number(f.account_id) : null;
  const totals = {};
  const add = (cur, v) => { totals[cur] = (totals[cur] || 0) + v; };
  for (const r of rows) {
    if (r.kind === "tx") add(r.account_currency, r.type === "income" ? r.account_amount : -r.account_amount);
    else {
      if (!only || only === r.from_account_id) add(r.from_currency, -r.from_amount);
      if (!only || only === r.to_account_id) add(r.to_currency, r.to_amount);
    }
  }
  const nTx = txs.length, nTr = trs.length;
  const countText = [nTx ? `${nTx} transaction${nTx === 1 ? "" : "s"}` : "", nTr ? `${nTr} transfer${nTr === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");

  const txRow = (t) => {
    const sign = t.type === "income" ? "+" : "−";
    const foreign = t.currency !== t.account_currency;
    return `
      <tr>
        <td class="date">${fmtDate(t.date)}</td>
        <td><div class="cat-cell">${catIcon({ color: t.category_color, icon: t.category_icon })}
            <div><div class="cat-name">${esc(t.category_name)}</div>${t.note ? `<div class="note">${esc(t.note)}</div>` : ""}</div></div></td>
        <td><span class="acc-cell">${accIcon({ color: t.account_color, icon: t.account_icon }, "sm")}${esc(t.account_name)}</span></td>
        <td class="num ${t.type === "income" ? "pos" : "neg"}">${sign}${fmt(t.amount, t.currency)}
          ${foreign ? `<div class="fx-sub" title="Charged to the account">${sign}${fmt(t.account_amount, t.account_currency)}</div>` : ""}</td>
        <td class="actions">${t.account_archived
          ? `<span class="badge" title="Restore the account to change its transactions">archived</span>`
          : `<button class="link-btn" data-edit="${t.id}">Edit</button>
          <button class="link-btn del" data-del="${t.id}">Delete</button>`}
        </td>
      </tr>`;
  };
  const trRow = (t) => {
    const cross = t.from_currency !== t.to_currency;
    // Seen from a filtered account, a transfer is money in (+) or out (−); otherwise neutral.
    let cls = "transfer-amt", sign = "", main = fmt(t.from_amount, t.from_currency), sub = cross ? fmt(t.to_amount, t.to_currency) : "", subTitle = "Received";
    if (only === t.to_account_id) { cls = "pos"; sign = "+"; [main, sub, subTitle] = [fmt(t.to_amount, t.to_currency), cross ? fmt(t.from_amount, t.from_currency) : "", "Sent"]; }
    else if (only === t.from_account_id) { cls = "neg"; sign = "−"; }
    const frozen = t.from_account_archived || t.to_account_archived;
    return `
      <tr class="transfer-row">
        <td class="date">${fmtDate(t.date)}</td>
        <td><div class="cat-cell">${catIcon(TRANSFER_BADGE)}
            <div><div class="cat-name">Transfer</div>${t.note ? `<div class="note">${esc(t.note)}</div>` : ""}</div></div></td>
        <td><div class="acc-cell">${accIcon({ color: t.from_account_color, icon: t.from_account_icon }, "sm")}${esc(t.from_account_name)}</div>
            <div class="acc-cell tr-to"><span class="tr-arrow" aria-label="to">→</span>${accIcon({ color: t.to_account_color, icon: t.to_account_icon }, "sm")}${esc(t.to_account_name)}</div></td>
        <td class="num ${cls}">${sign}${main}${sub ? `<div class="fx-sub" title="${subTitle}">${subTitle.toLowerCase()} ${sub}</div>` : ""}</td>
        <td class="actions">${frozen
          ? `<span class="badge" title="Restore the archived account to change this transfer">archived</span>`
          : `<button class="link-btn" data-tedit="${t.id}">Edit</button>
          <button class="link-btn del" data-tdel="${t.id}">Delete</button>`}
        </td>
      </tr>`;
  };

  box.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Category</th><th>Account</th><th class="num">Amount</th><th></th></tr></thead>
      <tbody>${rows.map((r) => (r.kind === "tx" ? txRow(r) : trRow(r))).join("")}</tbody>
      <tfoot><tr><td colspan="3" class="muted">${countText} · net</td>
        <td class="num">${Object.entries(totals).map(([c, v]) => `<div class="${v > 0 ? "pos" : v < 0 ? "neg" : "muted"}">${fmt(v, c, { sign: true })}</div>`).join("")}</td><td></td></tr></tfoot>
    </table></div>`;

  const afterChange = async (message) => {
    toast(message);
    state.accounts = await api("GET", "/accounts");
    refreshTxList();
  };
  box.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => {
    editTransaction(txs.find((t) => t.id === Number(b.dataset.edit)));
  }));
  box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    const t = txs.find((x) => x.id === Number(b.dataset.del));
    if (!(await confirmDialog("Delete transaction?", `${t.category_name}: ${fmt(t.amount, t.currency)} on ${fmtDate(t.date)}. This cannot be undone.`))) return;
    try { await api("DELETE", `/transactions/${t.id}`); afterChange("Transaction deleted"); }
    catch (ex) { toast(ex.message, true); }
  }));
  box.querySelectorAll("[data-tedit]").forEach((b) => b.addEventListener("click", () => {
    editTransfer(trs.find((t) => t.id === Number(b.dataset.tedit)));
  }));
  box.querySelectorAll("[data-tdel]").forEach((b) => b.addEventListener("click", async () => {
    const t = trs.find((x) => x.id === Number(b.dataset.tdel));
    if (!(await confirmDialog("Delete transfer?", `${fmt(t.from_amount, t.from_currency)} from ${t.from_account_name} to ${t.to_account_name} on ${fmtDate(t.date)}. This cannot be undone.`))) return;
    try { await api("DELETE", `/transfers/${t.id}`); afterChange("Transfer deleted"); }
    catch (ex) { toast(ex.message, true); }
  }));
}

function editTransaction(tx) {
  modal.open({
    title: "Edit transaction",
    body: txFields(tx),
    onOpen: (form) => bindTxForm(form, tx),
    onSubmit: async (form) => {
      await api("PUT", `/transactions/${tx.id}`, readTxFields(form));
      toast("Transaction updated");
      state.accounts = await api("GET", "/accounts");
      refreshTxList();
    },
  });
}

function editTransfer(tr) {
  modal.open({
    title: "Edit transfer",
    body: transferFields(tr),
    onOpen: (form) => bindTransferForm(form, tr),
    onSubmit: async (form) => {
      await api("PUT", `/transfers/${tr.id}`, readTransferFields(form));
      toast("Transfer updated");
      state.accounts = await api("GET", "/accounts");
      refreshTxList();
    },
  });
}

/* ======================================================================
   Accounts
   ====================================================================== */

/** Icon library (24×24 stroke paths) shared by accounts and categories. */
const ICON_PATHS = {
  transfer: `<path d="M4 8h15l-4-4M20 16H5l4 4"/>`,
  wallet: `<path d="M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7z"/><path d="M3 7l12-4v4"/><circle cx="16.5" cy="13.5" r="1.2"/>`,
  bank: `<path d="M3 10l9-6 9 6"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8"/><path d="M3 21h18"/>`,
  card: `<rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M2.5 10h19M6.5 15h4"/>`,
  cash: `<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.8"/><path d="M6 9.5v.01M18 14.5v.01"/>`,
  piggy: `<path d="M5 11a7 6 0 0 1 12-3l3-1v4l-1 1a7 6 0 0 1-3 5v3h-3v-2h-4v2H6v-3.5A6 6 0 0 1 5 11z"/><path d="M15 10.5v.01"/>`,
  chart: `<path d="M4 19V5M4 19h16"/><path d="M7 15l4-4 3 3 5-6"/>`,
  home: `<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>`,
  car: `<path d="M4 16v-4l2.5-5h11l2.5 5v4z"/><path d="M4 12h16"/><circle cx="8" cy="17" r="2"/><circle cx="16" cy="17" r="2"/>`,
  plane: `<path d="M2 13l20-8-6 15-3-6-11-1z"/><path d="M13 14l9-9"/>`,
  gift: `<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v8h14v-8M12 8v12"/><path d="M12 8c-2-4-6-4-6-1.5S9 8 12 8c3 0 6 0 6-1.5S14 4 12 8z"/>`,
  briefcase: `<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/>`,
  coins: `<ellipse cx="9" cy="7" rx="6" ry="3"/><path d="M3 7v5c0 1.7 2.7 3 6 3s6-1.3 6-3V7"/><path d="M9 15v2c0 1.7 2.7 3 6 3s6-1.3 6-3v-5c0-1.6-2.4-2.9-5.5-3"/>`,
  globe: `<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>`,
  heart: `<path d="M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6-8 11-8 11z"/>`,
  tag: `<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9-9-9z"/><circle cx="7.5" cy="7.5" r="1.3"/>`,
  cart: `<circle cx="9" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/><path d="M2.5 3.5h3l2.6 12h11l2-8.5H6.4"/>`,
  utensils: `<path d="M6 3v7a3 3 0 0 0 6 0V3M9 3v18"/><path d="M18 21V3c-2 0-3 3-3 6v5h3"/>`,
  coffee: `<path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9z"/><path d="M17 11h1.5a2.5 2.5 0 0 1 0 5H17M8 3v3M12 3v3"/>`,
  bolt: `<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/>`,
  wifi: `<path d="M2 9a15 15 0 0 1 20 0M5.5 12.5a10 10 0 0 1 13 0M9 16a5 5 0 0 1 6 0"/><path d="M12 19.5v.01"/>`,
  phone: `<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M11 18h2"/>`,
  bus: `<rect x="4" y="3" width="16" height="15" rx="3"/><path d="M4 11h16M8 18v3M16 18v3"/><path d="M8 14.5v.01M16 14.5v.01"/>`,
  fuel: `<path d="M4 21V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v16M3 21h13M4 10h11"/><path d="M15 8l3 3v6a1.5 1.5 0 0 0 3 0V9l-3-3"/>`,
  pill: `<rect x="2.5" y="8.5" width="19" height="7" rx="3.5" transform="rotate(-45 12 12)"/><path d="M9.5 9.5l5 5"/>`,
  shirt: `<path d="M8 3l-5 3 2 4 2-1v12h10V9l2 1 2-4-5-3a4 4 0 0 1-8 0z"/>`,
  film: `<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>`,
  music: `<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>`,
  book: `<path d="M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4z"/><path d="M20 4h-6a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h7z"/>`,
  dumbbell: `<path d="M6 7v10M18 7v10M3 9.5v5M21 9.5v5M6 12h12"/>`,
  paw: `<circle cx="7" cy="9" r="1.8"/><circle cx="12" cy="6.5" r="1.8"/><circle cx="17" cy="9" r="1.8"/><path d="M8 16c0-2.5 2-4.5 4-4.5s4 2 4 4.5c0 1.7-1.3 2.5-2.5 2.5h-3C9.3 18.5 8 17.7 8 16z"/>`,
  shield: `<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>`,
  receipt: `<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2z"/><path d="M9 8h6M9 12h6"/>`,
};
const ACCOUNT_ICONS = ["wallet", "bank", "card", "cash", "piggy", "chart", "home", "car", "plane", "gift", "briefcase", "coins", "globe", "heart"];
const CATEGORY_ICONS = ["tag", "cart", "utensils", "coffee", "home", "bolt", "wifi", "phone", "bus", "car", "fuel", "plane",
  "heart", "pill", "shirt", "film", "music", "book", "dumbbell", "paw", "gift", "shield", "receipt", "briefcase", "coins", "chart", "piggy", "cash"];
const PALETTE_COLORS = ["#6366f1", "#0ea5e9", "#14b8a6", "#22c55e", "#eab308", "#f97316", "#ef4444", "#ec4899", "#a855f7", "#64748b"];

function accIcon(a, size = "") {
  return `<span class="acc-icon ${size}" style="--acc:${a.color}"><svg viewBox="0 0 24 24">${ICON_PATHS[a.icon] || ICON_PATHS.wallet}</svg></span>`;
}

/** Category badge: a circle filled with the category colour, its icon on top. */
function catIcon(c, size = "") {
  return `<span class="cat-icon ${size}" style="--cat:${c.color};--cat-fg:${textOn(c.color)}"><svg viewBox="0 0 24 24">${ICON_PATHS[c.icon] || ICON_PATHS.tag}</svg></span>`;
}

/** Colour swatches (+ custom colour) and an icon grid; shared by the account and category windows. */
function appearanceFields({ color, icon, icons }) {
  return `
    <div class="field"><label>Colour</label>
      <div class="swatches">${PALETTE_COLORS.map((c) => `<button type="button" class="swatch ${c === color ? "on" : ""}" data-color="${c}" style="--sw:${c}" aria-label="${c}"></button>`).join("")}
        <label class="swatch custom" title="Custom colour"><input type="color" name="color" value="${color}"></label></div></div>
    <div class="field"><label>Icon</label>
      <div class="icon-grid">${icons.map((k) =>
        `<button type="button" class="icon-opt ${k === icon ? "on" : ""}" data-icon="${k}" title="${k}"><svg viewBox="0 0 24 24">${ICON_PATHS[k]}</svg></button>`).join("")}</div></div>`;
}

/** Wire appearanceFields: keeps st.color / st.icon current and calls onChange after each pick. */
function bindAppearance(form, st, onChange) {
  const sync = () => {
    form.querySelectorAll(".swatch[data-color]").forEach((s) => s.classList.toggle("on", s.dataset.color === st.color));
    form.querySelectorAll(".icon-opt").forEach((b) => b.classList.toggle("on", b.dataset.icon === st.icon));
    form.querySelector(".icon-grid").style.setProperty("--acc", st.color);
    onChange();
  };
  form.querySelectorAll(".swatch[data-color]").forEach((s) => s.addEventListener("click", () => {
    st.color = s.dataset.color; form.querySelector("[name=color]").value = st.color; sync();
  }));
  form.querySelector("[name=color]").addEventListener("input", (e) => { st.color = e.target.value; sync(); });
  form.querySelectorAll(".icon-opt").forEach((b) => b.addEventListener("click", () => { st.icon = b.dataset.icon; sync(); }));
  sync();
}

const ACCOUNT_GROUPS = [
  { key: "regular", title: "Accounts", match: (a) => !a.archived && a.kind === "regular", empty: "No everyday accounts yet." },
  { key: "savings", title: "Savings", match: (a) => !a.archived && a.kind === "savings", empty: "No savings accounts yet." },
  { key: "archived", title: "Archived", match: (a) => a.archived, empty: "Nothing archived." },
];

function foldState() {
  try { return { archived: true, ...JSON.parse(localStorage.getItem("accountFolds") || "{}") }; }
  catch { return { archived: true }; }
}

function currencyTotals(accounts) {
  const totals = {};
  for (const a of accounts) totals[a.currency] = (totals[a.currency] || 0) + a.balance;
  return Object.entries(totals).map(([c, v]) => `<span class="${v < 0 ? "neg" : ""}">${fmt(v, c)}</span>`).join(" · ");
}

function accountCard(a) {
  const year = new Date().getFullYear();
  const n = a.transactions_this_year;
  return `
    <div class="card acc-card ${a.archived ? "archived" : ""}" style="--acc:${a.color}">
      <div class="name">${accIcon(a)}<span class="grow">${esc(a.name)}</span><span class="badge">${a.currency}</span></div>
      <div class="balance ${a.balance < 0 ? "neg" : ""}">${fmt(a.balance, a.currency)}</div>
      <div class="meta">${n} transaction${n === 1 ? "" : "s"} in ${year}</div>
      <div class="acts">
        <a class="link-btn" href="#transactions" data-view="${a.id}">Transactions</a>
        <button class="link-btn" data-edit="${a.id}">Edit</button>
        ${a.archived
          ? `<button class="link-btn" data-unarchive="${a.id}">Restore</button>`
          : `<button class="link-btn" data-archive="${a.id}">Archive</button>`}
        ${a.transaction_count === 0 ? `<button class="link-btn del" data-delete="${a.id}">Delete</button>` : ""}
      </div>
    </div>`;
}

function renderAccounts() {
  const folds = foldState();
  const active = state.accounts.filter((a) => !a.archived);
  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Accounts</h1><p>${active.length ? "Total: " + currencyTotals(active) : "Where your money lives."}</p></div>
      <button class="btn primary" id="add-account">+ New account</button>
    </div>
    ${ACCOUNT_GROUPS.map((g) => {
      const list = state.accounts.filter(g.match);
      const folded = !!folds[g.key];
      return `
      <section class="acc-group ${folded ? "folded" : ""}" data-group="${g.key}">
        <button class="group-head" type="button" aria-expanded="${!folded}">
          <svg class="chev" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>
          <span class="title">${g.title}</span><span class="count">${list.length}</span>
          <span class="totals">${list.length && g.key !== "archived" ? currencyTotals(list) : ""}</span>
        </button>
        <div class="group-body">
          ${list.length ? `<div class="grid cols-3">${list.map(accountCard).join("")}</div>` : `<div class="muted group-empty">${g.empty}</div>`}
        </div>
      </section>`;
    }).join("")}`;

  document.getElementById("add-account").addEventListener("click", () => accountModal());
  $view.querySelectorAll(".group-head").forEach((h) => h.addEventListener("click", () => {
    const sec = h.closest(".acc-group");
    const folded = sec.classList.toggle("folded");
    h.setAttribute("aria-expanded", String(!folded));
    localStorage.setItem("accountFolds", JSON.stringify({ ...foldState(), [sec.dataset.group]: folded }));
  }));
  const byId = (id) => state.accounts.find((a) => a.id === Number(id));
  $view.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
    state.txFilter = { account_id: b.dataset.view, category_id: "", period: makePeriod("all") };
  }));
  $view.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => accountModal(byId(b.dataset.edit))));
  $view.querySelectorAll("[data-archive]").forEach((b) => b.addEventListener("click", async () => {
    const a = byId(b.dataset.archive);
    if (!(await confirmDialog("Archive account?",
      `“${a.name}” moves to Archived. Its history stays in reports, but no transactions can be added, edited or removed until you restore it.`,
      "Archive"))) return;
    setArchived(a, true);
  }));
  $view.querySelectorAll("[data-delete]").forEach((b) => b.addEventListener("click", async () => {
    const a = byId(b.dataset.delete);
    if (!(await confirmDialog("Delete account?", `Delete “${a.name}”? It has no transactions. This cannot be undone.`))) return;
    try {
      await api("DELETE", `/accounts/${a.id}`);
      state.accounts = await api("GET", "/accounts");
      toast("Account deleted");
      renderAccounts();
    } catch (ex) { toast(ex.message, true); }
  }));
  $view.querySelectorAll("[data-unarchive]").forEach((b) => b.addEventListener("click", () => setArchived(byId(b.dataset.unarchive), false)));
}

async function setArchived(a, archived) {
  try {
    await api("PUT", `/accounts/${a.id}/archived`, { archived });
    state.accounts = await api("GET", "/accounts");
    toast(archived ? `“${a.name}” archived` : `“${a.name}” restored`);
    renderAccounts();
  } catch (ex) { toast(ex.message, true); }
}

function accountModal(acc) {
  const editing = !!acc;
  const locked = editing && acc.transaction_count > 0;
  const cur = acc ? acc.currency : state.settings.base_currency;
  const color = acc?.color || PALETTE_COLORS[state.accounts.length % PALETTE_COLORS.length];
  const icon = acc?.icon || "wallet";
  const kind = acc?.kind || "regular";
  const balanceText = acc ? toInput(acc.balance, acc.currency) : "0";
  modal.open({
    title: editing ? "Edit account" : "New account",
    body: `
      <div class="acc-preview">${accIcon({ color, icon }, "lg")}<div><strong id="pv-name">${esc(acc?.name || "New account")}</strong>
        <div class="muted" style="font-size:13px">${kind === "savings" ? "Savings" : "Account"}</div></div></div>
      <div class="field"><label>Name</label><input name="name" maxlength="100" value="${esc(acc?.name || "")}" required></div>
      <div class="field"><label>Group</label>
        <div class="seg" data-seg="kind">
          <button type="button" data-v="regular" class="${kind === "regular" ? "on" : ""}">Accounts</button>
          <button type="button" data-v="savings" class="${kind === "savings" ? "on" : ""}">Savings</button>
        </div></div>
      <div class="row">
        <div class="field"><label>Currency</label><select name="currency" ${locked ? "disabled" : ""}>${currencyOptions(cur)}</select></div>
        <div class="field"><label>${editing ? "Current balance" : "Opening balance"}</label>
          <input class="amount" name="balance" inputmode="decimal" value="${balanceText}"></div>
      </div>
      ${editing ? `<p class="muted hint-line">Change the balance to adjust it manually. Transactions keep updating it afterwards.${locked ? " Currency can't change once the account has transactions." : ""}</p>` : ""}
      ${appearanceFields({ color, icon, icons: ACCOUNT_ICONS })}`,
    onOpen: (form) => {
      const st = { color, icon, kind };
      const preview = () => {
        form.querySelector(".acc-preview .acc-icon").outerHTML = accIcon(st, "lg");
        form.querySelector(".acc-preview .muted").textContent = st.kind === "savings" ? "Savings" : "Account";
      };
      form._acc = st;
      bindSeg(form, "kind", (v) => { st.kind = v; preview(); });
      form.querySelector("[name=name]").addEventListener("input", (e) => {
        form.querySelector("#pv-name").textContent = e.target.value || "New account";
      });
      bindAppearance(form, st, preview);
    },
    onSubmit: async (form) => {
      const st = form._acc;
      const currency = form.querySelector("[name=currency]").value;
      const balText = form.querySelector("[name=balance]").value || "0";
      const body = { name: form.querySelector("[name=name]").value, currency, kind: st.kind, color: st.color, icon: st.icon };
      // Only send the balance when it was actually changed, so editing name/colour
      // never overwrites transactions recorded in the meantime.
      if (!editing || balText.trim() !== balanceText) {
        const balance = parseAmount(balText, currency, { allowNegative: true });
        if (balance === null) throw new Error("Enter a valid balance");
        body.balance = balance;
      }
      if (editing) await api("PUT", `/accounts/${acc.id}`, body);
      else await api("POST", "/accounts", body);
      state.accounts = await api("GET", "/accounts");
      toast(editing ? "Account updated" : "Account created");
      renderAccounts();
    },
  });
}

/* ======================================================================
   Budget
   ====================================================================== */

function daysInMonth(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m, 0).getDate();
}

/** Share of the month that has passed: 0 for future months, 1 for past ones. */
function monthProgress(month) {
  const now = currentMonth();
  if (month < now) return 1;
  if (month > now) return 0;
  return new Date().getDate() / daysInMonth(month);
}

/** ok | warn | over | none, plus a short explanation for the row. */
function budgetStatus(spent, budget, pace, isCurrent) {
  if (budget == null) return { status: "none" };
  if (spent > budget) return { status: "over", note: "Over budget" };
  const ratio = budget ? spent / budget : 0;
  if (ratio >= 1) return { status: isCurrent ? "warn" : "ok", note: "Fully used" };
  if (isCurrent && ratio > pace + 0.05) {
    return { status: "warn", note: `Ahead of pace: ${Math.round(ratio * 100)}% used, ${Math.round(pace * 100)}% of the month gone` };
  }
  if (isCurrent && ratio >= 0.9) return { status: "warn", note: "Almost used up" };
  return { status: "ok", note: isCurrent ? "On track" : (pace === 1 ? "Within budget" : "") };
}

function budgetBar(spent, budget, status, pace, showPace) {
  const ratio = budget ? spent / budget : 0;
  const fill = Math.min(ratio, 1) * 100;
  return `<div class="bbar ${status}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(ratio * 100)}">
      <div class="bbar-fill" style="width:${fill}%"></div>
      ${showPace ? `<div class="bbar-pace" style="left:${pace * 100}%" title="Today: ${Math.round(pace * 100)}% of the month has passed"></div>` : ""}
    </div>`;
}

async function renderBudget() {
  const month = state.budgetMonth;
  const data = await api("GET", `/budgets?month=${month}`);
  if (month !== state.budgetMonth || location.hash.slice(1) !== "budget") return; // user moved on
  const cur = data.base_currency;
  const isCurrent = month === currentMonth();
  const pace = monthProgress(month);
  const budgeted = data.categories.filter((c) => c.has_budget);
  const others = data.categories.filter((c) => !c.has_budget)
    .sort((a, b) => b.spent - a.spent || a.name.localeCompare(b.name));
  const t = data.totals;
  const left = t.budget - t.spent;
  const overall = budgetStatus(t.spent, budgeted.length ? t.budget : null, pace, isCurrent);
  const daysLeft = isCurrent ? daysInMonth(month) - new Date().getDate() + 1 : 0;

  let hint = "";
  if (budgeted.length) {
    if (left < 0) hint = `${fmt(-left, cur)} over the total budget`;
    else if (isCurrent) hint = `${daysLeft} day${daysLeft === 1 ? "" : "s"} left · about <strong>${fmt(Math.floor(left / daysLeft), cur)}</strong> a day`;
    else if (pace === 1) hint = `Finished ${fmt(left, cur)} under budget`;
    else hint = "Month hasn't started yet";
  }

  const warning = data.missing_rates.length ? `<div class="warning">${ICONS.warn}<div>
      <strong>Missing exchange rate${data.missing_rates.length > 1 ? "s" : ""} to ${cur}:</strong> ${data.missing_rates.join(", ")}.
      Amounts in ${data.missing_rates.length > 1 ? "these currencies" : "this currency"} are <strong>not included</strong> below.
      <a href="#settings">Add the rate in Settings</a>.</div></div>` : "";

  const copyBanner = data.copy_from ? `<div class="card copy-banner">
      <div><strong>No budgets for ${monthLabel(month)} yet.</strong>
        <span class="muted">Start from ${monthLabel(data.copy_from)}'s budgets, then adjust.</span></div>
      <button class="btn primary" id="copy-budgets">Copy from ${monthLabel(data.copy_from)}</button></div>` : "";

  const row = (c) => {
    const st = budgetStatus(c.spent, c.budget, pace, isCurrent);
    const partial = c.missing_rates.length ? `<span class="warn-text" title="Excludes amounts in ${c.missing_rates.join(", ")}">⚠ partial</span>` : "";
    if (!c.has_budget) {
      return `<div class="brow none">
        ${catIcon(c)}
        <div class="bmain"><div class="bname">${esc(c.name)} ${partial}</div>
          <div class="bsub">${c.spent ? `${fmt(c.spent, cur)} spent · no budget` : "No budget"}</div></div>
        <div class="bside"><button class="btn ghost sm" data-set="${c.category_id}">Set budget</button></div>
      </div>`;
    }
    if (c.budget == null) {
      return `<div class="brow">
        ${catIcon(c)}
        <div class="bmain"><div class="bname">${esc(c.name)}</div>
          <div class="bsub warn-text">Budget is ${fmt(c.budget_amount, c.budget_currency)}: no ${c.budget_currency} → ${cur} rate to compare it</div></div>
        <div class="bside"><button class="link-btn" data-set="${c.category_id}">Edit</button></div>
      </div>`;
    }
    const rest = c.budget - c.spent;
    const pct = c.budget ? Math.round((c.spent / c.budget) * 100) : 0;
    return `<div class="brow ${st.status}">
      ${catIcon(c)}
      <div class="bmain">
        <div class="bhead"><span class="bname">${esc(c.name)} ${partial}</span>
          <span class="bfig"><strong>${fmt(c.spent, cur)}</strong> of ${fmt(c.budget, cur)} <span class="muted">· ${pct}%</span></span></div>
        ${budgetBar(c.spent, c.budget, st.status, pace, isCurrent)}
        <div class="bsub">${st.note || ""}</div>
      </div>
      <div class="bside">
        <div class="bleft ${st.status}">${rest >= 0 ? `${fmt(rest, cur)}<span>left</span>` : `${fmt(-rest, cur)}<span>over</span>`}</div>
        <button class="link-btn" data-set="${c.category_id}">Edit</button>
      </div>
    </div>`;
  };

  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Budget</h1><p>Monthly spending limits per expense category, in <strong>${cur}</strong>.</p></div>
      <div class="period">
        <button type="button" class="icon-btn" id="b-prev" title="Previous month" aria-label="Previous month">‹</button>
        <button type="button" class="period-btn" id="b-now" title="${isCurrent ? "Current month" : "Back to the current month"}" ${isCurrent ? "disabled" : ""}>
          <svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>
          <span>${monthLabel(month)}</span></button>
        <button type="button" class="icon-btn" id="b-next" title="Next month" aria-label="Next month">›</button>
      </div>
    </div>
    ${warning}
    ${copyBanner}
    ${budgeted.length ? `
    <div class="card budget-overview ${overall.status}">
      <div class="bo-figs">
        <div><div class="label">Budgeted</div><div class="value">${fmt(t.budget, cur)}</div></div>
        <div><div class="label">Spent</div><div class="value">${fmt(t.spent, cur)}</div></div>
        <div><div class="label">${left >= 0 ? "Left" : "Over"}</div><div class="value bleft ${overall.status}">${fmt(Math.abs(left), cur)}</div></div>
      </div>
      ${budgetBar(t.spent, t.budget, overall.status, pace, isCurrent)}
      <div class="bo-foot"><span>${hint}</span>
        ${isCurrent ? `<span class="pace-key"><i></i>today, ${Math.round(pace * 100)}% through the month</span>` : ""}</div>
      ${t.unbudgeted_spent ? `<div class="bo-extra muted">Plus ${fmt(t.unbudgeted_spent, cur)} spent in categories without a budget.</div>` : ""}
    </div>` : ""}
    <div class="card flush mt">
      <h2>Categories<span class="sub">${budgeted.length} of ${data.categories.length} budgeted</span></h2>
      <div class="blist">
        ${data.categories.length ? [...budgeted.map(row), ...others.map(row)].join("")
          : `<div class="empty">No expense categories yet. Add some in <a href="#settings">Settings</a>.</div>`}
      </div>
    </div>`;

  const go = (m) => { state.budgetMonth = m; renderBudget(); };
  document.getElementById("b-prev").addEventListener("click", () => go(shiftMonth(month, -1)));
  document.getElementById("b-next").addEventListener("click", () => go(shiftMonth(month, 1)));
  document.getElementById("b-now").addEventListener("click", () => go(currentMonth()));
  const copy = document.getElementById("copy-budgets");
  if (copy) copy.addEventListener("click", async () => {
    try {
      const r = await api("POST", `/budgets/${month}/copy?from=${data.copy_from}`);
      toast(`Copied ${r.copied} budget${r.copied === 1 ? "" : "s"} from ${monthLabel(r.from)}`);
      renderBudget();
    } catch (ex) { toast(ex.message, true); }
  });
  $view.querySelectorAll("[data-set]").forEach((b) => b.addEventListener("click", () =>
    budgetModal(data, data.categories.find((c) => c.category_id === Number(b.dataset.set)))));
}

function budgetModal(data, c) {
  const cur = data.base_currency;
  const month = data.month;
  const current = c.has_budget ? (c.budget ?? null) : null;
  modal.open({
    title: c.has_budget ? "Edit budget" : "Set budget",
    body: `
      <div class="acc-preview">${catIcon(c, "lg")}<div><strong>${esc(c.name)}</strong>
        <div class="muted" style="font-size:13px">${monthLabel(month)}</div></div></div>
      <div class="field"><label>Monthly budget</label>
        <div class="input-group">
          <input class="amount" name="budget" inputmode="decimal" placeholder="0.00" autocomplete="off"
                 value="${current != null ? toInput(current, cur) : ""}">
          <span class="suffix">${cur}</span>
        </div></div>
      <p class="muted hint-line" style="margin-top:0">Spent so far in ${monthLabel(month)}: <strong>${fmt(c.spent, cur)}</strong>.
        Applies to ${monthLabel(month)} only; use “Copy from…” to carry budgets into a new month.</p>
      ${c.has_budget ? `<button type="button" class="link-btn del" id="remove-budget">Remove budget for ${monthLabel(month)}</button>` : ""}`,
    onOpen: (form) => {
      const rm = form.querySelector("#remove-budget");
      if (rm) rm.addEventListener("click", async () => {
        try {
          await api("DELETE", `/budgets/${month}/${c.category_id}`);
          modal.close();
          toast("Budget removed");
          renderBudget();
        } catch (ex) { document.getElementById("modal-error").textContent = ex.message; }
      });
    },
    onSubmit: async (form) => {
      const amount = parseAmount(form.querySelector("[name=budget]").value, cur);
      if (!(amount > 0)) throw new Error("Enter a budget greater than zero");
      await api("PUT", `/budgets/${month}/${c.category_id}`, { amount });
      toast(`Budget for ${c.name} saved`);
      renderBudget();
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

/** Label for a summary period key: "October 2026" for a month, "2026" for a year. */
function summaryLabel(key, short = false) {
  return key.length === 4 ? key : monthLabel(key, !short);
}

async function renderSummary() {
  const yearly = state.summaryPeriod === "year";
  const s = await api("GET", yearly ? `/summary?year=${state.summaryYear}&years=5` : `/summary?month=${state.summaryMonth}&months=6`);
  if (location.hash.slice(1) !== "summary") return; // user moved on while loading
  const base = s.base_currency;
  const label = summaryLabel(s.key);
  const thisPeriod = yearly ? "this year" : "this month";
  const nowKey = yearly ? String(new Date().getFullYear()) : currentMonth();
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
      `<li><strong>${u.currency}</strong>: ${u.count} transaction${u.count === 1 ? "" : "s"} ${thisPeriod} (income ${fmt(u.income, u.currency)}, expenses ${fmt(u.expense, u.currency)}) are <strong>not included</strong> in the ${base} totals.</li>`);
    const otherMonths = trendMissing.filter((c) => !s.missing_rates.includes(c));
    if (otherMonths.length) items.push(`<li>Trend ${yearly ? "years" : "months"} marked <strong>!</strong> exclude ${otherMonths.join(", ")} amounts.</li>`);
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
    trend = s.trend.map((t) => ({ key: t.key, income: t.income, expense: t.expense, net: t.net, flagged: t.missing_rates.length > 0 }));
  } else {
    cur = state.summaryCurrency;
    const p = s.per_currency.find((x) => x.currency === cur) || { income: 0, expense: 0, net: 0 };
    stats = p;
    cats = s.categories.filter((c) => c.type === "expense" && c.per_currency[cur]).map((c) => ({ ...c, value: c.per_currency[cur], missing_rates: [] }));
    trend = s.trend.map((t) => {
      const p = t.per_currency.find((x) => x.currency === cur) || { income: 0, expense: 0, net: 0 };
      return { key: t.key, income: p.income, expense: p.expense, net: p.net, flagged: false };
    });
  }
  const incomeCats = converted
    ? s.categories.filter((c) => c.type === "income").map((c) => ({ ...c, value: c.amount_base }))
    : s.categories.filter((c) => c.type === "income" && c.per_currency[cur]).map((c) => ({ ...c, value: c.per_currency[cur], missing_rates: [] }));

  const incompleteHint = converted && !s.complete ? `<div class="hint" style="color:var(--warn-text)">excludes ${s.missing_rates.join(", ")}</div>` : `<div class="hint">${label}</div>`;
  // Change against the previous period (the trend's second-to-last entry).
  const prev = trend.length > 1 ? trend[trend.length - 2] : null;
  const vsPrev = (field, goodWhenUp) => {
    if (!prev || !prev[field]) return "";
    const change = (stats[field] - prev[field]) / prev[field];
    const rounded = Math.round(change * 100);
    const tone = rounded === 0 ? "" : (goodWhenUp ? change > 0 : change < 0) ? "good" : "bad";
    const pct = Math.abs(change) >= 10 ? "×" + (stats[field] / prev[field]).toFixed(1)
      : rounded === 0 ? "±0%" : `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}%`;
    const notes = [s.key === nowKey ? "so far" : "", prev.flagged ? "incomplete" : ""].filter(Boolean).join(", ");
    return `<div class="hint vs ${tone}">${pct} vs ${summaryLabel(prev.key)}${notes ? ` (${notes})` : ""}</div>`;
  };

  $view.innerHTML = `
    <div class="page-head">
      <div><h1>Summary</h1><p>${converted ? `All amounts converted to <strong>${base}</strong> with your exchange rates.` : "Totals per currency, without conversion."}</p></div>
      <div class="summary-controls">
        <div class="seg" data-seg="mode">
          <button type="button" data-v="converted" class="${converted ? "on" : ""}">In ${base}</button>
          <button type="button" data-v="per-currency" class="${converted ? "" : "on"}">Per currency</button>
        </div>
        <div class="seg" data-seg="speriod">
          <button type="button" data-v="month" class="${yearly ? "" : "on"}">Month</button>
          <button type="button" data-v="year" class="${yearly ? "on" : ""}">Year</button>
        </div>
        <div class="period">
          <button type="button" class="icon-btn" id="m-prev" title="Previous ${yearly ? "year" : "month"}" aria-label="Previous ${yearly ? "year" : "month"}">‹</button>
          <button type="button" class="period-btn" id="m-now" title="${s.key === nowKey ? `Current ${yearly ? "year" : "month"}` : `Back to the current ${yearly ? "year" : "month"}`}" ${s.key === nowKey ? "disabled" : ""}>
            <svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>
            <span>${label}</span></button>
          <button type="button" class="icon-btn" id="m-next" title="Next ${yearly ? "year" : "month"}" aria-label="Next ${yearly ? "year" : "month"}">›</button>
        </div>
      </div>
    </div>
    ${warning}
    ${!converted && allCurrencies.length > 1 ? `<div class="seg" data-seg="cur" style="max-width:${allCurrencies.length * 90}px;margin-bottom:18px">
      ${allCurrencies.map((c) => `<button type="button" data-v="${c}" class="${c === cur ? "on" : ""}">${c}</button>`).join("")}</div>` : ""}
    <div class="grid cols-3">
      <div class="card stat"><div class="label"><span class="ico in">${ICONS.in}</span>Income</div>
        <div class="value pos">${fmt(stats.income, cur)}</div>${incompleteHint}${vsPrev("income", true)}</div>
      <div class="card stat"><div class="label"><span class="ico out">${ICONS.out}</span>Expenses</div>
        <div class="value neg">${fmt(stats.expense, cur)}</div>${incompleteHint}${vsPrev("expense", false)}</div>
      <div class="card stat"><div class="label"><span class="ico net">${ICONS.net}</span>Net result</div>
        <div class="value ${stats.net >= 0 ? "pos" : "neg"}">${fmt(stats.net, cur, { sign: true })}</div>
        <div class="hint">${stats.income ? `Saved ${Math.round((stats.net / stats.income) * 100)}% of income` : incompleteHint.replace(/<\/?div[^>]*>/g, "")}</div></div>
    </div>
    <div class="grid cols-2 mt">
      <div class="card"><h2>Spending by category<span class="sub">${label}</span></h2>${donut(cats, cur)}</div>
      <div class="card"><h2>Trend<span class="sub">last ${trend.length} ${yearly ? "years" : "months"} · ${cur}</span></h2>${trendChart(trend, cur, s.key)}</div>
    </div>
    <div class="grid cols-2 mt">
      <div class="card"><h2>Income by category<span class="sub">${label}</span></h2>${barList(incomeCats, cur)}</div>
      <div class="card flush"><h2>Per-currency totals<span class="sub">${label}</span></h2>
        ${s.per_currency.length ? `<div class="table-wrap"><table style="margin-top:12px">
          <thead><tr><th>Currency</th><th class="num">Income</th><th class="num">Expenses</th><th class="num">Net</th></tr></thead>
          <tbody>${s.per_currency.map((p) => `<tr>
            <td><span class="badge">${p.currency}</span> ${s.missing_rates.includes(p.currency) ? `<span style="color:var(--warn-text);font-size:12px">no rate to ${base}</span>` : ""}</td>
            <td class="num pos">${fmt(p.income, p.currency)}</td><td class="num neg">${fmt(p.expense, p.currency)}</td>
            <td class="num ${p.net >= 0 ? "pos" : "neg"}">${fmt(p.net, p.currency, { sign: true })}</td></tr>`).join("")}</tbody></table></div>`
          : `<div class="empty">No transactions ${thisPeriod}.</div>`}
      </div>
    </div>`;

  bindSeg($view, "mode", (v) => { state.summaryMode = v; renderSummary(); });
  if ($view.querySelector('[data-seg="cur"]')) bindSeg($view, "cur", (v) => { state.summaryCurrency = v; renderSummary(); });
  bindSeg($view, "speriod", (v) => {
    if (v === "year") {
      state.summaryYear = state.summaryMonth.slice(0, 4);           // keep the year you were looking at
    } else if (state.summaryMonth.slice(0, 4) !== state.summaryYear) {
      // Coming back from another year: its current month, or December of a past/future year.
      state.summaryMonth = state.summaryYear === currentMonth().slice(0, 4) ? currentMonth() : `${state.summaryYear}-12`;
    }
    state.summaryPeriod = v;
    renderSummary();
  });
  const step = (dir) => {
    if (yearly) state.summaryYear = String(Number(state.summaryYear) + dir);
    else state.summaryMonth = shiftMonth(state.summaryMonth, dir);
    renderSummary();
  };
  document.getElementById("m-prev").addEventListener("click", () => step(-1));
  document.getElementById("m-next").addEventListener("click", () => step(1));
  document.getElementById("m-now").addEventListener("click", () => {
    if (yearly) state.summaryYear = nowKey; else state.summaryMonth = nowKey;
    renderSummary();
  });
}

/** Shrink the donut's centre label so long totals stay inside the ring. */
function donutFont(text) { return text.length <= 11 ? 17 : text.length <= 14 ? 14 : 12; }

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
      <text x="${cx}" y="${cy + 16}" text-anchor="middle" class="center-value" style="font-size:${donutFont(fmt(total, cur))}px">${fmt(total, cur)}</text>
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
    return `${t.key === selected ? `<rect class="cur-month" x="${cx - slot / 2 + 3}" y="${padT}" width="${slot - 6}" height="${H - padT - padB}" rx="8"/>` : ""}
      <rect class="bar-in" x="${cx - bw - 1}" y="${y(Math.max(0, t.income))}" width="${bw}" height="${hi(t.income)}" rx="3"><title>${summaryLabel(t.key)} income: ${fmt(t.income, cur)}</title></rect>
      <rect class="bar-out" x="${cx + 1}" y="${y(Math.max(0, t.expense))}" width="${bw}" height="${hi(t.expense)}" rx="3"><title>${summaryLabel(t.key)} expenses: ${fmt(t.expense, cur)}</title></rect>
      <text class="axis" x="${cx}" y="${H - 10}" text-anchor="middle">${summaryLabel(t.key, true)}</text>
      ${t.flagged ? `<text class="flag" x="${cx + bw + 6}" y="${H - 10}"><title>Incomplete: missing exchange rate</title>!</text>` : ""}`;
  }).join("");
  const pts = trend.map((t, i) => [padL + slot * i + slot / 2, y(t.net), t]);
  const line = `<polyline class="net-line" points="${pts.map(([x, yy]) => `${x},${yy}`).join(" ")}"/>` +
    pts.map(([x, yy, t]) => `<circle class="net-dot" cx="${x}" cy="${yy}" r="4"><title>${summaryLabel(t.key)} net: ${fmt(t.net, cur, { sign: true })}</title></circle>`).join("");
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
  state.rates = rates; // also used to pre-fill foreign-currency transactions
  const base = state.settings.base_currency;
  const used = [...new Set(state.accounts.map((a) => a.currency))].sort();
  const hasRate = (c) => c === base || rates.some((r) => (r.from_currency === c && r.to_currency === base) || (r.from_currency === base && r.to_currency === c));
  const missing = used.filter((c) => !hasRate(c));

  const catList = (type) => {
    const list = state.categories.filter((c) => c.type === type);
    return list.length ? list.map((c) => `
      <div class="li">${catIcon(c, "sm")}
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
          <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0">Currency pair rates</h2>
            <button class="btn ghost sm" id="add-rate">+ Add rate</button></div>
          <p class="muted" style="margin:6px 0 10px;font-size:13.5px">Entered manually. Used to convert the summary to ${base} and to pre-fill the
            second amount of foreign-currency transactions. Each pair also works in reverse.</p>
          ${missing.length ? `<div class="warning" style="margin:0 0 10px;padding:10px 14px">${ICONS.warn}<div>No rate to ${base} for: <strong>${missing.join(", ")}</strong>.</div></div>` : ""}
          ${rates.length ? `<div class="table-wrap rates-table"><table>
            <thead><tr><th>Pair</th><th class="num">Rate</th><th class="num">Inverse</th><th></th></tr></thead>
            <tbody>${rates.map((r) => `<tr>
              <td><span class="badge">${r.from_currency}</span> → <span class="badge">${r.to_currency}</span></td>
              <td class="num">${fmtRate(r.rate)}</td>
              <td class="num muted">${fmtRate(1 / r.rate)}</td>
              <td class="actions"><button class="link-btn" data-redit="${r.id}">Edit</button><button class="link-btn del" data-rdel="${r.id}">Delete</button></td>
            </tr>`).join("")}</tbody></table></div>`
            : `<div class="muted" style="padding:8px 0">No exchange rates yet.</div>`}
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

function categoryModal(cat) {
  const editing = !!cat;
  const locked = editing && cat.transaction_count > 0;
  const color = cat?.color || PALETTE_COLORS[state.categories.length % PALETTE_COLORS.length];
  const icon = cat?.icon || "tag";
  const type = cat?.type || "expense";
  const typeName = (t) => (t === "income" ? "Income category" : "Expense category");
  modal.open({
    title: editing ? "Edit category" : "New category",
    body: `
      <div class="acc-preview">${catIcon({ color, icon }, "lg")}<div><strong id="pv-name">${esc(cat?.name || "New category")}</strong>
        <div class="muted" style="font-size:13px">${typeName(type)}</div></div></div>
      <div class="field"><label>Name</label><input name="name" maxlength="100" value="${esc(cat?.name || "")}" required></div>
      <div class="field"><label>Type</label>${typeSeg("ctype", type)}
        ${locked ? `<p class="muted" style="font-size:13px;margin:6px 0 0">Type can't be changed while transactions use this category.</p>` : ""}</div>
      ${appearanceFields({ color, icon, icons: CATEGORY_ICONS })}`,
    onOpen: (form) => {
      const st = { color, icon, type };
      const preview = () => {
        form.querySelector(".acc-preview .cat-icon").outerHTML = catIcon(st, "lg");
        form.querySelector(".acc-preview .muted").textContent = typeName(st.type);
      };
      form._cat = st;
      if (locked) form.querySelectorAll('[data-seg="ctype"] button').forEach((b) => (b.disabled = true));
      else bindSeg(form, "ctype", (v) => { st.type = v; preview(); });
      form.querySelector("[name=name]").addEventListener("input", (e) => {
        form.querySelector("#pv-name").textContent = e.target.value || "New category";
      });
      bindAppearance(form, st, preview);
    },
    onSubmit: async (form) => {
      const st = form._cat;
      const body = { name: form.querySelector("[name=name]").value, color: st.color, icon: st.icon, type: segValue(form, "ctype") };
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

const ROUTES = { accounts: renderAccounts, transactions: renderTransactions, budget: renderBudget, summary: renderSummary, settings: renderSettings };

async function route() {
  const tab = location.hash.slice(1) in ROUTES ? location.hash.slice(1) : "accounts";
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
