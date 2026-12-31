"use strict";

const REPO = "patelmilan03/bookswagon-automation";
const BRANCH = "master";
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const TOKEN_KEY = "bookswagon-token";

const MOVES = {
  tracking: [["bought", "Mark as bought"], ["paused", "Pause"]],
  paused: [["tracking", "Resume tracking"], ["bought", "Mark as bought"]],
  bought: [["tracking", "Track again"]],
};
const DONE = { tracking: "Now tracking", paused: "Paused", bought: "Marked as bought:" };

const $ = (id) => document.getElementById(id);
const state = { books: [], history: {}, token: readToken(), renaming: null, gauge: null, run: null, busy: false };

/* ---------- Helpers ---------- */

function readToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}

// Builds elements with textContent only, so book names can never inject markup.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

function svg(tag, attrs = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

const rupees = (n) => "₹" + n.toLocaleString("en-IN");
const day = (iso, year = true) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-IN", {
  day: "numeric", month: "short", year: year ? "numeric" : undefined, timeZone: "UTC",
});
const isbnOf = (url) => url.split("/").pop();
const statusOf = (book) => book.status || "tracking";

function say(text) {
  $("message").textContent = text;
  $("message").hidden = !text;
}

// Accepts any Bookswagon product link and returns the form the tracker uses.
function cleanUrl(input) {
  let url;
  try { url = new URL(input.trim()); } catch { return null; }
  if (!/^(www\.)?bookswagon\.com$/.test(url.hostname)) return null;
  const match = url.pathname.match(/^(?:\/in)?\/book\/([a-z0-9-]+)\/(\d{13})\/?$/i);
  return match ? `https://www.bookswagon.com/book/${match[1]}/${match[2]}` : null;
}

/* ---------- GitHub ---------- */

async function github(path, options = {}, token = state.token) {
  const headers = { Accept: "application/vnd.github+json", ...options.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}/repos/${REPO}${path}`, { cache: "no-store", ...options, headers });
  if (!res.ok) throw Object.assign(new Error(`GitHub returned ${res.status}`), { status: res.status });
  return res;
}

async function loadFile(name) {
  const headers = { Accept: "application/vnd.github.raw+json" };
  const path = `/contents/${name}?ref=${BRANCH}`;
  try {
    return await (await github(path, { headers })).json();
  } catch {
    // Bad token or API rate limit: the public copy can lag by a few minutes.
    const res = await fetch(`${RAW}/${REPO}/${BRANCH}/${name}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`Could not load ${name}`);
    return res.json();
  }
}

function explain(error) {
  if (error.status === 401) return "GitHub rejected the token. It may have expired. Disconnect, then connect a new one.";
  if (error.status === 403 || error.status === 404) {
    return `The token can't write to ${REPO}. Give it “Contents: Read and write” for that repository.`;
  }
  if (error.status === 409) return "The book list changed while saving. Try again.";
  if (error.status) return `Not saved. ${error.message}.`;
  return error instanceof TypeError ? "Not saved. Check your internet connection and try again." : error.message;
}

// Applies `change` to the newest copy of books.json, so edits made on another
// device or in the repo are kept.
async function save(change, commitMessage, doneMessage) {
  if (state.busy) return false;
  state.busy = true;
  render();
  say("Saving…");
  try {
    for (let attempt = 0; ; attempt++) {
      const file = await (await github(`/contents/books.json?ref=${BRANCH}`)).json();
      const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
      const books = change(JSON.parse(new TextDecoder().decode(bytes)));
      const out = new TextEncoder().encode(JSON.stringify(books, null, 2) + "\n");
      const content = btoa(Array.from(out, (b) => String.fromCharCode(b)).join(""));
      try {
        await github("/contents/books.json", {
          method: "PUT",
          body: JSON.stringify({ message: commitMessage, content, sha: file.sha, branch: BRANCH }),
        });
      } catch (error) {
        if (error.status === 409 && attempt === 0) continue;
        throw error;
      }
      state.books = books;
      say(doneMessage);
      return true;
    }
  } catch (error) {
    say(explain(error));
    return false;
  } finally {
    state.busy = false;
    render();
  }
}

function updateBook(url, changes) {
  return (books) => {
    const book = books.find((b) => b.url === url);
    if (!book) throw new Error("That book is no longer in the list. Reload the page.");
    Object.assign(book, changes);
    return books;
  };
}

/* ---------- Price chart ---------- */

function niceTicks(min, max) {
  const span = max - min || max * 0.2 || 1;
  const raw = span / 2;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let t = Math.floor(min / step) * step; ; t += step) {
    ticks.push(t);
    if (t >= max) return ticks;
  }
}

// A step line: a price holds until the next recorded change. Drawn at the
// tile's real pixel size, and again whenever that size changes.
function chart(points, name, mini = false) {
  const times = points.map((p) => Date.parse(p.date));
  const prices = points.map((p) => p.price);
  const [t0, t1] = [times[0], times.at(-1)];
  const ticks = mini ? [Math.min(...prices), Math.max(...prices)] : niceTicks(Math.min(...prices), Math.max(...prices));
  const [y0, y1] = [ticks[0], ticks.at(-1)];
  const summary = `Price history for ${name}: ${rupees(prices[0])} on ${day(points[0].date)} to ${rupees(prices.at(-1))} on ${day(points.at(-1).date)}.`;
  const root = svg("svg", { role: "img", "aria-label": mini ? summary : `${summary} Use the arrow keys to read each change.` });
  const plot = el("div", { className: "plot" }, root);
  let redraw = () => {};

  const draw = (W, H) => {
    if (!W || !H) return;
    const L = mini ? 3 : 46, R = mini ? 6 : 12, T = mini ? 5 : 14, B = mini ? 5 : 24;
    const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R);
    const y = (v) => H - B - ((v - y0) / (y1 - y0 || 1)) * (H - T - B);
    root.setAttribute("viewBox", `0 0 ${W} ${H}`);
    root.replaceChildren();
    if (!mini) {
      for (const t of ticks) {
        root.append(svg("line", { class: "rule", x1: L, x2: W - R, y1: y(t), y2: y(t) }));
        root.append(svg("text", { x: 0, y: y(t) + 4 }, t.toLocaleString("en-IN")));
      }
      root.append(svg("text", { x: L, y: H - 4 }, day(points[0].date, false)));
      root.append(svg("text", { x: W - R, y: H - 4, "text-anchor": "end" }, day(points.at(-1).date, false)));
    }
    let path = `M${x(times[0])} ${y(prices[0])}`;
    for (let i = 1; i < points.length; i++) path += `H${x(times[i])}V${y(prices[i])}`;
    root.append(svg("path", { class: "series", d: path }));
    if (mini) {
      root.append(svg("circle", { class: "dot", r: 4, cx: x(t1), cy: y(prices.at(-1)) }));
      return;
    }
    const cross = svg("line", { class: "cross", y1: T, y2: H - B });
    const halo = svg("circle", { class: "halo", r: 11 }), dot = svg("circle", { class: "dot", r: 5.5 });
    root.append(cross, halo, dot);
    redraw = (i, active) => {
      const cx = x(times[i]), cy = y(prices[i]);
      for (const c of [halo, dot]) { c.setAttribute("cx", cx); c.setAttribute("cy", cy); }
      cross.setAttribute("x1", cx);
      cross.setAttribute("x2", cx);
      cross.setAttribute("visibility", active ? "visible" : "hidden");
      tip.hidden = !active;
      tip.replaceChildren(el("strong", { textContent: rupees(prices[i]) }), ` from ${day(points[i].date)}`);
      tip.style.left = `${Math.min(W - 90, Math.max(90, cx))}px`;
    };
    nearest = (px) => times.reduce((best, t, i) => (Math.abs(x(t) - px) < Math.abs(x(times[best]) - px) ? i : best), 0);
    show(current, !tip.hidden);
  };

  let current = points.length - 1, nearest = () => current;
  const tip = el("div", { className: "tip", hidden: true });
  const show = (i, active) => { current = i; redraw(i, active); };
  if (!mini) {
    plot.append(tip);
    root.setAttribute("tabindex", "0");
    const rest = () => show(points.length - 1, false);
    root.addEventListener("pointermove", (e) => show(nearest(e.clientX - plot.getBoundingClientRect().left), true));
    root.addEventListener("pointerleave", rest);
    root.addEventListener("focus", () => { if (root.matches(":focus-visible")) show(current, true); });
    root.addEventListener("blur", rest);
    root.addEventListener("keydown", (e) => {
      const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!move) return;
      e.preventDefault();
      show(Math.min(points.length - 1, Math.max(0, current + move)), true);
    });
  }
  plot.draw = () => draw(plot.clientWidth, plot.clientHeight);
  resizes.observe(plot);
  return plot;
}
const resizes = new ResizeObserver((entries) => entries.forEach((e) => e.target.draw()));

/* ---------- Menus and dialogs ---------- */

function openMenu(anchor, items) {
  const menu = $("menu");
  menu.replaceChildren(...items.map(({ label, href, action, pressed, edits }) => {
    if (href) return el("a", { href, target: "_blank", rel: "noopener noreferrer", textContent: label });
    const item = el("button", { type: "button", textContent: label, disabled: Boolean(edits && state.busy) });
    if (pressed != null) item.setAttribute("aria-pressed", pressed);
    item.addEventListener("click", () => { menu.hidePopover(); action(); });
    return item;
  }));
  menu.showPopover();
  const a = anchor.getBoundingClientRect(), m = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(12, a.right - m.width)}px`;
  menu.style.top = `${a.bottom + 6 + m.height > innerHeight ? Math.max(12, a.top - 6 - m.height) : a.bottom + 6}px`;
  Motion.pop(menu);
  menu.firstElementChild.focus({ preventScroll: true });
}

function menuButton(className, label, items, ...children) {
  const node = el("button", { type: "button", className }, ...children);
  node.setAttribute("aria-label", label);
  node.setAttribute("aria-haspopup", "true");
  node.addEventListener("click", () => openMenu(node, items()));
  return node;
}

function dialogError(id, text = "") {
  const node = $(id).querySelector(".error");
  node.textContent = text;
  node.hidden = !text;
}

function openDialog(id) {
  if ($(id).querySelector(".error")) dialogError(id);
  $(id).showModal();
}

// Saves from inside a dialog: closes it on success, shows the reason if not.
async function saveFrom(id, ...args) {
  const submit = $(id).querySelector(".primary");
  submit.disabled = true;
  const saved = await save(...args);
  submit.disabled = false;
  if (saved) $(id).close();
  else dialogError(id, $("message").textContent);
  return saved;
}

function showPrices(book, points) {
  $("prices-title").textContent = book.name;
  $("prices-table").replaceChildren(el("table", {},
    el("thead", {}, el("tr", {}, el("th", { scope: "col", textContent: "From" }), el("th", { scope: "col", textContent: "Price" }))),
    el("tbody", {}, ...[...points].reverse().map((p) => el("tr", {},
      el("td", { textContent: day(p.date) }), el("td", { textContent: rupees(p.price) }))))));
  openDialog("prices");
}

function bookMenu(book, points) {
  const items = [], link = cleanUrl(book.url);
  if (link) items.push({ label: "Open on Bookswagon", href: link });
  if (points.length) items.push({ label: "All recorded prices", action: () => showPrices(book, points) });
  if (!state.token) return [...items, { label: "Connect to edit", action: () => openDialog("connect") }];
  for (const [next, label] of MOVES[statusOf(book)] || []) {
    items.push({ label, edits: true, action: () => save(
      updateBook(book.url, { status: next }), `books: ${book.name} is now ${next}`, `${DONE[next]} ${book.name}.`) });
  }
  items.push({ label: "Rename", edits: true, action: () => {
    state.renaming = book.url;
    openDialog("rename");
    $("rename-form").elements.name.value = book.name;
    $("rename-form").elements.name.select();
  } }, { label: "Remove", edits: true, action: () => {
    if (!confirm(`Remove “${book.name}” from this page? To keep its price history visible, mark it as bought instead.`)) return;
    save((books) => books.filter((b) => b.url !== book.url), `books: remove ${book.name}`, `Removed ${book.name}.`);
  } });
  return items;
}

/* ---------- Tiles ---------- */

const historyOf = (book) => state.history[book.url]?.history || [];
const lowest = (points) => points.reduce((a, b) => (b.price < a.price ? b : a));
const highest = (points) => points.reduce((a, b) => (b.price > a.price ? b : a));
const text = (tag, className, textContent) => el(tag, { className, textContent });

// A big number whose digits motion.js can count up. The unit stays outside.
function big(value, { before = "", after = "", digits = 0 } = {}) {
  const num = el("span", { textContent: value.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 2) }) });
  num.dataset.count = value;
  num.dataset.digits = digits;
  return el("div", { className: "big" }, before, num, after);
}

function tile(className, ...children) {
  return el("article", { className: `tile ${className}` }, ...children);
}

function bookTile(book, size) {
  const status = statusOf(book), points = historyOf(book), price = state.history[book.url]?.price;
  const link = cleanUrl(book.url); // keeps a hand-edited books.json from producing an unsafe link
  const small = size === "small";
  const name = el("h2", { className: "title" }, link
    ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer", textContent: book.name }) : book.name);
  const label = { tracking: "Tracking", paused: "Paused", bought: "Bought" }[status];
  const facts = [];
  if (price == null) facts.push(status === "tracking" ? "No price yet. It will appear after the next check." : "No price was recorded.");
  else if (points.length > 1) {
    const low = lowest(points);
    facts.push(small ? `Lowest ${rupees(low.price)}. Last change ${day(points.at(-1).date, false)}.` : `Lowest ${rupees(low.price)} on ${day(low.date)}. Last change ${day(points.at(-1).date)}.`);
  } else if (points.length) facts.push(`First recorded ${day(points[0].date)}. No changes yet.`);

  const info = el("div", {}, name, text("p", "sub", label),
    price == null ? null : big(price, { before: "₹" }), ...facts.map((f) => text("p", "sub", f)));
  const lead = el("div", { className: "lead" });
  if (!small) {
    const isbn = isbnOf(book.url);
    const cover = el("img", { className: "cover", alt: "", src: `https://www.bookswagon.com/api/cover/${isbn.slice(-3)}/${isbn}.jpg` });
    cover.addEventListener("error", () => cover.remove(), { once: true });
    lead.append(cover);
  }
  lead.append(info);
  const node = tile(`book ${size}`, el("div", { className: "head" }, lead,
    menuButton("more", `Options for ${book.name}`, () => bookMenu(book, points), "•••")));
  if (points.length > 1 && size !== "w2") node.append(chart(points, book.name, small));
  return node;
}

// Where today's price sits between the lowest and highest recorded price.
function gaugeTile(books) {
  const book = books.find((b) => b.url === state.gauge) || books[0];
  const points = historyOf(book), low = lowest(points), high = highest(points);
  const price = points.at(-1).price;
  const share = Math.round(((price - low.price) / (high.price - low.price)) * 100);
  const dial = svg("svg", { viewBox: "0 0 320 168", "aria-hidden": "true" });
  for (let i = 0; i < 44; i++) {
    const a = Math.PI * (1 - i / 43), at = (r) => [160 + r * Math.cos(a), 162 - r * Math.sin(a)];
    const [x1, y1] = at(98), [x2, y2] = at(150);
    dial.append(svg("line", { x1, y1, x2, y2, class: share && i / 43 <= share / 100 ? "on" : "" }));
  }
  const choose = books.length > 1 ? menuButton("chip", `Price position for ${book.name}. Choose another book`,
    () => books.map((b) => ({ label: b.name, pressed: b === book, action: () => {
      state.gauge = b.url;
      const next = gaugeTile(books);
      const old = document.querySelector(".gauge-tile");
      next.dataset.slot = old.dataset.slot;
      old.replaceWith(next);
      Motion.hover(next);
      Motion.charts(next);
      next.querySelector(".chip").focus({ preventScroll: true });
    } })), el("span", { textContent: book.name }), "⌄") : null;
  const verdict = share === 0 ? "at its lowest" : share === 100 ? "at its highest" : "from lowest to highest";
  return tile("w2 gauge-tile", el("div", { className: "head" },
    el("div", {}, text("h2", "title", "Price position"), choose ? null : text("p", "sub", book.name)), choose),
  el("div", { className: "gauge" }, dial, el("div", {}, big(share, { after: "%" }), text("p", "sub", verdict))),
  el("div", { className: "ends" },
    el("span", {}, el("b", { textContent: rupees(low.price) }), day(low.date)),
    el("span", {}, el("b", { textContent: rupees(high.price) }), day(high.date))));
}

// (current - lowest) / lowest, for every book whose price has moved.
function listTile(books) {
  const rows = books.map((b) => {
    const points = historyOf(b), low = lowest(points).price;
    return { name: b.name, up: Math.round(((points.at(-1).price - low) / low) * 100) };
  }).sort((a, b) => a.up - b.up);
  return tile("w2", text("h2", "title", "Above lowest price"), text("p", "sub", "Last recorded price compared with the lowest"),
    el("ul", { className: "rows" }, ...rows.map((r) => el("li", {},
      el("span", { textContent: r.name, title: r.name }), el("b", { textContent: r.up ? `+${r.up.toLocaleString("en-IN")}%` : "At lowest" })))));
}

// Most recent change among tracked books: (new - old) / old.
function latestTile(books) {
  const changes = books.map((book) => ({ book, points: historyOf(book) })).filter((c) => c.points.length > 1)
    .sort((a, b) => b.points.at(-1).date.localeCompare(a.points.at(-1).date));
  if (!changes.length) return null;
  const { book, points } = changes[0], [from, to] = points.slice(-2);
  const change = ((to.price - from.price) / from.price) * 100;
  const arrow = svg("svg", { class: "arrow", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  arrow.append(svg("path", { d: change < 0 ? "M12 4v16M5 13l7 7 7-7" : "M12 20V4M5 11l7-7 7 7" }));
  return tile("", text("h2", "title", "Latest change"), text("p", "sub", `${book.name}, ${day(to.date)}`),
    el("div", { className: "end" }, arrow, big(Math.abs(Math.round(change * 10) / 10), { before: change < 0 ? "−" : "+", after: "%", digits: 1 }),
      text("p", "sub", `${rupees(from.price)} to ${rupees(to.price)}`)));
}

function checkTile(run) {
  const when = new Date(run.run_started_at), ok = run.conclusion === "success";
  const [time, half] = when.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true }).split(/\s/);
  return tile("", text("h2", "title", ok ? "Last check" : "Last check failed"),
    text("p", "sub", when.toLocaleDateString("en-IN", { dateStyle: "medium" })),
    el("div", { className: "end" }, el("div", { className: "big" }, time), text("p", "sub", half || ""),
      el("p", { className: "sub" }, el("a", { href: `https://github.com/${REPO}/actions/runs/${Number(run.id)}`, target: "_blank", rel: "noopener noreferrer", textContent: "View run" }))));
}

// Counts recorded changes per month. The first price of a book is not a change.
function monthTile(books) {
  const dates = books.flatMap((b) => historyOf(b).slice(1).map((p) => p.date.slice(0, 7))).sort();
  if (!dates.length) return null;
  const months = [];
  for (let [y, m] = dates[0].split("-").map(Number); ;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    months.push({ key, count: dates.filter((d) => d === key).length });
    if (key === dates.at(-1)) break;
    if (++m > 12) { m = 1; y++; }
  }
  const shown = months.slice(-6), max = Math.max(...shown.map((m) => m.count));
  const bars = el("ul", { className: "bars" }, ...shown.map((m) => {
    const fill = el("i");
    fill.style.height = `${(m.count / max) * 100}%`;
    return el("li", {}, el("b", { textContent: m.count }), el("div", { className: "bar" }, fill),
      new Date(`${m.key}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" }));
  }));
  const total = shown.reduce((sum, m) => sum + m.count, 0);
  return tile("w2", el("div", { className: "month" },
    el("div", {}, text("h2", "title", "Price changes"), text("p", "sub", "Recorded across all books"), big(total)), bars));
}

function addTile(span) {
  const node = el("button", { type: "button", className: `tile cta w${span}`, disabled: state.busy },
    text("span", "title", "Track another"), text("span", "huge", "+ Add book"));
  node.addEventListener("click", () => openDialog(state.token ? "add" : "connect"));
  return node;
}

/* ---------- Page ---------- */

const SLOTS = ["a", "c", "b", "n", "d", "k", "e", "f"];

function render() {
  $("access").textContent = state.token ? "Disconnect" : "Connect to edit";
  const by = (status) => state.books.filter((b) => statusOf(b) === status);
  const tracked = by("tracking"), settled = [...by("paused"), ...by("bought")];
  const changed = [...tracked, ...settled].filter((b) => new Set(historyOf(b).map((p) => p.price)).size > 1);

  // Up to two tracked books with a history get a large tile with a chart.
  const large = tracked.filter((b) => historyOf(b).length > 1).slice(0, 2);
  const tiles = [
    ...large.map((b) => bookTile(b, "w2 h2")),
    changed.length ? gaugeTile(changed) : null,
    ...tracked.filter((b) => !large.includes(b)).map((b) => bookTile(b, "w2")),
    changed.length ? listTile(changed) : null,
    state.run ? checkTile(state.run) : null,
    latestTile(tracked),
    monthTile(state.books),
    ...settled.map((b) => bookTile(b, "small")),
  ].filter(Boolean);

  // Eight colours in a fixed order keep neighbouring tiles different.
  tiles.forEach((t, i) => { t.dataset.slot = SLOTS[i % SLOTS.length]; });
  const cells = tiles.reduce((sum, t) => sum + (t.matches(".h2") ? 4 : t.matches(".w2") ? 2 : 1), 0);
  const add = addTile(4 - (cells % 4));
  const near = tiles.slice(-5).map((t) => t.dataset.slot);
  add.dataset.slot = ["k", "f", "n"].find((s) => !near.includes(s)) || "k";
  tiles.push(add);

  resizes.disconnect();
  document.querySelectorAll(".plot").forEach((p) => p.remove());
  $("grid").replaceChildren(...tiles);
  document.querySelectorAll(".plot").forEach((p) => { p.draw(); resizes.observe(p); });
  tiles.forEach(Motion.hover);
}

async function loadRun() {
  try {
    const res = await github("/actions/workflows/price-tracker.yml/runs?per_page=1&status=completed", {}, "");
    return (await res.json()).workflow_runs[0] || null;
  } catch { return null; /* Optional: prices still load without it. */ }
}

/* ---------- Colours ---------- */

function showColours() {
  const { id, mode } = Palette.state;
  document.querySelectorAll(".swatch").forEach((s) => s.setAttribute("aria-pressed", s.dataset.id === id));
  const icon = svg("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "aria-hidden": "true" });
  icon.append(...(mode === "dark"
    ? [svg("circle", { cx: 12, cy: 12, r: 4.5 }), svg("path", { d: "M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5" })]
    : [svg("path", { d: "M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z", "stroke-linejoin": "round" })]));
  $("mode").replaceChildren(icon);
  $("mode").setAttribute("aria-label", mode === "dark" ? "Switch to light mode" : "Switch to dark mode");
}

$("swatches").append(...Palette.LIST.map((p) => {
  const swatch = el("button", { type: "button", className: "swatch", title: p.name });
  swatch.dataset.id = p.id;
  swatch.setAttribute("aria-label", p.name);
  swatch.style.background = `conic-gradient(from 210deg, ${p.a} 0 33.3%, ${p.b} 0 66.6%, ${p.d} 0)`;
  swatch.addEventListener("click", () => {
    Motion.recolour(p.id, Palette.state.mode, swatch);
    Palette.write("bookswagon-palette", p.id);
    showColours();
  });
  return swatch;
}));
$("mode").addEventListener("click", () => {
  const mode = Palette.state.mode === "dark" ? "light" : "dark";
  Palette.state.followsDevice = false;
  Palette.write("bookswagon-mode", mode);
  Motion.recolour(Palette.state.id, mode, $("mode"));
  showColours();
});
Palette.device.addEventListener("change", (e) => {
  if (!Palette.state.followsDevice) return;
  Motion.recolour(Palette.state.id, e.matches ? "dark" : "light", $("mode"));
  showColours();
});
showColours();

/* ---------- Events ---------- */

document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => b.closest("dialog").close()));

$("add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const url = cleanUrl(form.elements.url.value);
  if (!url) return dialogError("add", "Use a Bookswagon product link that ends in a 13-digit ISBN.");
  const slug = url.split("/").at(-2).replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
  const name = form.elements.name.value.trim() || slug;
  const saved = await saveFrom("add", (books) => {
    const same = books.find((b) => isbnOf(b.url) === isbnOf(url));
    if (same) throw new Error(`Already in your list under ${statusOf(same)}: ${same.name}`);
    return [...books, { name, url, status: "tracking" }];
  }, `books: add ${name}`, `Added ${name}.`);
  if (saved) form.reset();
});

$("rename-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = e.target.elements.name.value.trim();
  if (name) saveFrom("rename", updateBook(state.renaming, { name }), `books: rename to ${name}`, `Renamed to ${name}.`);
});

$("access").addEventListener("click", () => {
  if (!state.token) return openDialog("connect");
  state.token = "";
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* nothing stored */ }
  say("Disconnected. The token was removed from this browser.");
  render();
});
$("connect-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const field = e.target.elements.token;
  const token = field.value.trim();
  try {
    await github("", {}, token);
  } catch (error) {
    return dialogError("connect", error.status
      ? "GitHub did not accept this token. Check that you copied all of it."
      : "Could not reach GitHub. Check your internet connection.");
  }
  state.token = token;
  field.value = "";
  let stored = true;
  try { localStorage.setItem(TOKEN_KEY, token); } catch { stored = false; }
  $("connect").close();
  say(stored ? "Connected. You can now edit your books." : "Connected until you close this page. This browser blocks storage.");
  render();
});

$("repo-name").textContent = REPO;
$("token-link").href = `https://github.com/settings/personal-access-tokens/new?name=Book+prices+dashboard&target_name=${REPO.split("/")[0]}&contents=write`;

(async () => {
  try {
    [state.books, state.history, state.run] = await Promise.all([loadFile("books.json"), loadFile("price_history.json"), loadRun()]);
    render();
    Motion.intro();
  } catch {
    $("grid").replaceChildren();
    say("Could not load your books from GitHub. Check your connection and reload.");
  }
})();
