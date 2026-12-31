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
const LABELS = { tracking: "Tracking", paused: "Paused", bought: "Bought" };
const DONE = { tracking: "Now tracking", paused: "Paused", bought: "Marked as bought:" };

const $ = (id) => document.getElementById(id);
const state = { books: [], history: {}, token: readToken(), renaming: null, gauge: null, focus: null, run: null, running: false, busy: false };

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

// Charts are drawn at their real pixel size, and again whenever it changes.
function plotBox(label, draw) {
  const root = svg("svg", { role: "img", "aria-label": label });
  const plot = el("div", { className: "plot" }, root);
  plot.draw = () => {
    const W = plot.clientWidth, H = plot.clientHeight;
    if (!W || !H) return;
    root.setAttribute("viewBox", `0 0 ${W} ${H}`);
    root.replaceChildren();
    draw(root, W, H);
  };
  return plot;
}

// A step line: a price holds until the next recorded change.
function stepPath(points, x, y, end) {
  let d = `M${x(Date.parse(points[0].date))} ${y(points[0].price)}`;
  for (const p of points.slice(1)) d += `H${x(Date.parse(p.date))}V${y(p.price)}`;
  return end == null ? d : `${d}H${x(end)}`;
}

const describe = (book, points) =>
  `Price history for ${book.name}: ${rupees(points[0].price)} on ${day(points[0].date)} to ${rupees(points.at(-1).price)} on ${day(points.at(-1).date)}.`;

function spark(book) {
  const points = historyOf(book), prices = points.map((p) => p.price);
  const t0 = Date.parse(points[0].date), t1 = Date.parse(points.at(-1).date);
  const lo = Math.min(...prices), hi = Math.max(...prices);
  return plotBox(describe(book, points), (root, W, H) => {
    const x = (t) => 3 + ((t - t0) / (t1 - t0 || 1)) * (W - 9);
    const y = (v) => H - 5 - ((v - lo) / (hi - lo || 1)) * (H - 10);
    root.append(svg("path", { class: "series", d: stepPath(points, x, y) }),
      svg("circle", { class: "dot", r: 4, cx: x(t1), cy: y(prices.at(-1)) }));
  });
}

// Line colours for the dark tile. Lines can cross in any combination, so these
// were picked for every pair to stay distinct, including for colour-blind
// viewers (OKLab difference of 10 or more). Check all pairs before changing one.
const LINES = ["#ff7a6b", "#fff07a", "#bcb5fd", "#386ff1", "#bf3aa7", "#96752a", "#51f8f3", "#50b8a5"];

// Based on a book's place in the list, so pausing one never recolours the rest.
function lineColour(book) {
  const place = state.books.filter((b) => statusOf(b) !== "bought" || b === book).indexOf(book);
  return LINES[place % LINES.length];
}

function paint(node, book) {
  node.style.setProperty("--line", lineColour(book));
  return node;
}

// Every active book on one set of axes. The focused book is drawn strongest and
// is the one the pointer and arrow keys read.
function topChart(books) {
  const lines = books.filter((b) => historyOf(b).length).map((book) => ({ book, points: historyOf(book) }));
  if (!lines.length) return null;
  const all = lines.flatMap((l) => l.points);
  const checked = state.run?.conclusion === "success" ? Date.parse(state.run.run_started_at) : 0;
  // A tracked price still held at the last successful check. Others stop at their last change.
  const endOf = ({ book, points }) =>
    Math.max(Date.parse(points.at(-1).date), statusOf(book) === "tracking" ? checked : 0);
  const t0 = Math.min(...all.map((p) => Date.parse(p.date))), t1 = Math.max(...lines.map(endOf));
  const ticks = niceTicks(Math.min(...all.map((p) => p.price)), Math.max(...all.map((p) => p.price)));
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const tip = el("div", { className: "tip", hidden: true });
  let line = lines[0], index = 0, nearest = () => index, mark = () => {};

  const plot = plotBox("", (root, W, H) => {
    const L = 46, R = 12, T = 14, B = 24;
    const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R);
    const y = (v) => H - B - ((v - ticks[0]) / (ticks.at(-1) - ticks[0] || 1)) * (H - T - B);
    for (const t of ticks) {
      root.append(svg("line", { class: "rule", x1: L, x2: W - R, y1: y(t), y2: y(t) }),
        svg("text", { x: 0, y: y(t) + 4 }, t.toLocaleString("en-IN")));
    }
    root.append(svg("text", { x: L, y: H - 4 }, day(iso(t0), false)),
      svg("text", { x: W - R, y: H - 4, "text-anchor": "end" }, day(iso(t1), false)));
    // Focused line last, so it sits on top.
    for (const l of [...lines.filter((o) => o !== line), line]) {
      const cx = x(endOf(l)), cy = y(l.points.at(-1).price), faint = l === line ? "" : " faint";
      root.append(paint(svg("path", { class: `series${faint}`, d: stepPath(l.points, x, y, endOf(l)) }), l.book),
        paint(svg("circle", { class: `dot${faint}`, r: l === line ? 6 : 4.5, cx, cy }), l.book));
    }
    const cross = svg("line", { class: "cross", y1: T, y2: H - B });
    const halo = svg("circle", { class: "halo", r: 11 }), dot = svg("circle", { class: "dot", r: 5.5 });
    const cursor = svg("g", {});
    cursor.append(cross, halo, dot);
    root.append(cursor);
    paint(cursor, line.book);
    mark = () => {
      cursor.setAttribute("visibility", tip.hidden ? "hidden" : "visible");
      const p = line.points[index], cx = x(Date.parse(p.date)), cy = y(p.price);
      for (const c of [halo, dot]) { c.setAttribute("cx", cx); c.setAttribute("cy", cy); }
      cross.setAttribute("x1", cx);
      cross.setAttribute("x2", cx);
      tip.replaceChildren(el("strong", { textContent: rupees(p.price) }), ` from ${day(p.date)}`);
      tip.style.left = `${Math.min(W - 90, Math.max(90, cx))}px`;
    };
    nearest = (px) => line.points.reduce((best, p, i) =>
      (Math.abs(x(Date.parse(p.date)) - px) < Math.abs(x(Date.parse(line.points[best].date)) - px) ? i : best), 0);
    mark();
  });
  const root = plot.firstChild;
  plot.append(tip);
  root.setAttribute("tabindex", "0");
  const show = (i, active) => { index = i; tip.hidden = !active; mark(); };
  const rest = () => show(line.points.length - 1, false);
  plot.focusOn = (book) => {
    line = lines.find((l) => l.book.url === book.url) || lines[0];
    index = line.points.length - 1;
    tip.hidden = true;
    root.setAttribute("aria-label", `${describe(line.book, line.points)} Use the arrow keys to read each change.`);
    plot.draw();
  };
  root.addEventListener("pointermove", (e) => show(nearest(e.clientX - plot.getBoundingClientRect().left), true));
  root.addEventListener("pointerleave", rest);
  root.addEventListener("focus", () => { if (root.matches(":focus-visible")) show(index, true); });
  root.addEventListener("blur", rest);
  root.addEventListener("keydown", (e) => {
    const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!move) return;
    e.preventDefault();
    show(Math.min(line.points.length - 1, Math.max(0, index + move)), true);
  });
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

// Active books are the tracked ones: checked twice a day and shown at the top.
const activeBooks = () => state.books.filter((b) => statusOf(b) === "tracking");

function chooseActive() {
  if (!state.token) return openDialog("connect");
  $("active-list").replaceChildren(...state.books.filter((b) => statusOf(b) !== "bought").map((b) => {
    const box = el("input", { type: "checkbox", name: "book", value: b.url, checked: statusOf(b) === "tracking" });
    return el("label", { className: "pick" }, box, el("span", {}, b.name, text("small", "", LABELS[statusOf(b)])));
  }));
  openDialog("active");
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

function cover(book) {
  const isbn = isbnOf(book.url);
  const img = el("img", { className: "cover", alt: "", src: `https://www.bookswagon.com/api/cover/${isbn.slice(-3)}/${isbn}.jpg` });
  img.addEventListener("error", () => img.removeAttribute("src"), { once: true });
  return img;
}

const priceOf = (book) => state.history[book.url]?.price;
const optionsFor = (book) => menuButton("more", `Options for ${book.name}`, () => bookMenu(book, historyOf(book)), "•••");

// (latest - lowest) / lowest
function versusLowest(book) {
  const points = historyOf(book);
  if (priceOf(book) == null || !points.length) return statusOf(book) === "tracking" ? "No price yet" : "No price recorded";
  if (points.length === 1) return `First price, ${day(points[0].date)}`;
  const low = lowest(points).price, up = Math.round(((points.at(-1).price - low) / low) * 100);
  return up ? `${up.toLocaleString("en-IN")}% above lowest, ${rupees(low)}` : "At its lowest";
}

// The active books as one element: pick a row to bring its price and line forward.
function topTile(books) {
  const head = el("div", { className: "head" },
    el("div", {}, text("h2", "title", "Active books"), text("p", "sub", "Checked twice a day")),
    state.books.some((b) => statusOf(b) !== "bought") ? el("button", { type: "button", className: "chip", textContent: "Choose books", onclick: chooseActive, disabled: state.busy }) : null);
  if (!books.length) return tile("w4 top-tile", head, text("p", "sub", "No active books. Add one, or choose a paused book to resume."));

  const hero = el("div", { className: "hero" }), plot = topChart(books);
  const rows = books.map((book) => {
    const pick = paint(el("button", { type: "button", className: "pickrow" }, cover(book),
      el("span", { className: "name" }, book.name,
        text("small", "", versusLowest(book))),
      priceOf(book) == null ? null : text("b", "", rupees(priceOf(book)))), book);
    pick.addEventListener("click", () => focus(book, true));
    return { book, pick };
  });
  const focus = (book, byUser) => {
    state.focus = book.url;
    rows.forEach((r) => r.pick.setAttribute("aria-pressed", r.book === book));
    const points = historyOf(book), price = priceOf(book);
    hero.replaceChildren(text("h3", "title", book.name),
      price == null ? text("p", "sub", "No price yet. It will appear after the next check.") : big(price, { before: "₹" }),
      points.length > 1 ? text("p", "sub", `Lowest ${rupees(lowest(points).price)} on ${day(lowest(points).date)}. Last change ${day(points.at(-1).date)}.`)
        : points.length ? text("p", "sub", `First recorded ${day(points[0].date)}. No changes yet.`) : "");
    plot?.focusOn(book);
    if (byUser) {
      Motion.charts(hero);
      showGauge(book);
    }
  };
  focus(books.find((b) => b.url === state.focus) || books[0], false);
  return tile("w4 top-tile", head, el("div", { className: "split" },
    el("ul", { className: "books" }, ...rows.map((r) => el("li", {}, r.pick, optionsFor(r.book)))),
    el("div", { className: "stage" }, hero, plot)));
}

// One tile per shelf: paused and bought.
function shelfTile(title, books, note, empty) {
  return tile("shelf", el("div", { className: "head" },
    el("div", {}, text("h2", "title", title), text("p", "sub", books.length ? note : empty)),
    el("div", { className: "count", textContent: books.length })),
  books.length ? el("ul", { className: "books" }, ...books.map((book) => el("li", {}, cover(book),
    el("span", { className: "name" }, book.name, text("small", "", versusLowest(book))),
    historyOf(book).length > 1 ? spark(book) : null,
    priceOf(book) == null ? null : text("b", "", rupees(priceOf(book))),
    optionsFor(book)))) : null);
}

const movedBooks = () => state.books.filter((b) => new Set(historyOf(b).map((p) => p.price)).size > 1);

// Points the gauge at a book, if that book's price has ever moved.
function showGauge(book) {
  const old = document.querySelector(".gauge-tile"), books = movedBooks();
  if (!old || !books.includes(book)) return;
  state.gauge = book.url;
  const next = gaugeTile(books);
  next.dataset.slot = old.dataset.slot;
  next.className = old.className;
  old.replaceWith(next);
  Motion.hover(next);
  Motion.charts(next);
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
      showGauge(b);
      document.querySelector(".gauge-tile .chip").focus({ preventScroll: true });
    } })), el("span", { textContent: book.name }), "⌄") : null;
  const verdict = share === 0 ? "at its lowest" : share === 100 ? "at its highest" : "from lowest to highest";
  return tile("gauge-tile", el("div", { className: "head" },
    el("div", {}, text("h2", "title", "Price position"), choose ? null : text("p", "sub", book.name)), choose),
  el("div", { className: "gauge" }, dial, el("div", {}, big(share, { after: "%" }), text("p", "sub", verdict))),
  el("div", { className: "ends" },
    el("span", {}, el("b", { textContent: rupees(low.price) }), day(low.date)),
    el("span", {}, el("b", { textContent: rupees(high.price) }), day(high.date))));
}

// Latest recorded change for every active book: (new - old) / old.
function latestTile(books) {
  if (!books.length) return null;
  const rows = books.map((book) => ({ book, points: historyOf(book) }))
    .sort((a, b) => (b.points.length > 1 ? b.points.at(-1).date : "").localeCompare(a.points.length > 1 ? a.points.at(-1).date : ""));
  return tile("shelf", text("h2", "title", "Latest changes"), text("p", "sub", "Most recent price change for each active book"),
    el("ul", { className: "books" }, ...rows.map(({ book, points }) => {
      if (points.length < 2) {
        return el("li", {}, el("span", { className: "name" }, book.name,
          text("small", "", points.length ? `No change since ${day(points[0].date)}` : "No price yet")), text("b", "", "–"));
      }
      const [from, to] = points.slice(-2), change = ((to.price - from.price) / from.price) * 100;
      const amount = Math.abs(change).toLocaleString("en-IN", { maximumFractionDigits: 1 });
      return el("li", {}, el("span", { className: "name" }, book.name,
        text("small", "", `${rupees(from.price)} to ${rupees(to.price)}, ${day(to.date)}`)),
      text("b", "", change < 0 ? `↓ ${amount}%` : `↑ ${amount}%`));
    })));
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
  return tile("", el("div", { className: "month" },
    el("div", {}, text("h2", "title", "Price changes"), text("p", "sub", "Recorded across all books"), big(total)), bars));
}

function addTile() {
  const node = el("button", { type: "button", className: "tile cta", disabled: state.busy },
    text("span", "title", "Track another"), text("span", "huge", "+ Add book"));
  node.addEventListener("click", () => openDialog(state.token ? "add" : "connect"));
  return node;
}

/* ---------- Page ---------- */

function render() {
  $("access").textContent = state.token ? "Disconnect" : "Connect to edit";
  const by = (status) => state.books.filter((b) => statusOf(b) === status);
  $("run").textContent = state.running ? "Checking…" : "Run now";
  $("run").disabled = state.running;
  const active = activeBooks(), moved = movedBooks();
  if (!state.gauge) state.gauge = active.find((b) => moved.includes(b))?.url;

  // Each row fills four columns. Its first or last tile takes the spare width.
  const row = (spare, ...cells) => {
    const kept = cells.filter(([node]) => node);
    const used = kept.reduce((sum, [, , span]) => sum + span, 0);
    return kept.map(([node, slot, span], i) => {
      const wide = i === (spare === "first" ? 0 : kept.length - 1) ? span + 4 - used : span;
      node.classList.add(`w${wide}`);
      node.dataset.slot = slot;
      return node;
    });
  };
  const tiles = [
    ...row("first", [topTile(active), "k", 4]),
    ...row("last", [moved.length ? gaugeTile(moved) : null, "c", 2], [latestTile(active), "a", 2]),
    ...row("first", [shelfTile("Paused", by("paused"), "Not being checked. Prices are the last recorded.", "No paused books."), "e", 2],
      [shelfTile("Bought", by("bought"), "Prices are the last recorded, not what you paid.", "No bought books yet."), "b", 2]),
    ...row("last", [monthTile(state.books), "n", 2], [state.run && checkTile(state.run), "d", 1], [addTile(), "k", 1]),
  ];

  resizes.disconnect();
  $("grid").replaceChildren(...tiles);
  document.querySelectorAll(".plot").forEach((p) => { p.draw(); resizes.observe(p); });
  tiles.forEach(Motion.hover);
}

const RUNS = "/actions/workflows/price-tracker.yml";

async function loadRun() {
  try {
    const res = await github(`${RUNS}/runs?per_page=1&status=completed`, {}, "");
    return (await res.json()).workflow_runs[0] || null;
  } catch { return null; /* Optional: prices still load without it. */ }
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// Starts the price check on GitHub, waits for it, then shows the new prices.
async function runNow() {
  if (!state.token) return openDialog("connect");
  state.running = true;
  render();
  say("Starting a price check…");
  try {
    const newest = async (query = "") => (await (await github(`${RUNS}/runs?event=workflow_dispatch&per_page=1${query}`)).json()).workflow_runs[0];
    const before = (await newest())?.id || 0;
    await github(`${RUNS}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    say("Checking prices. This usually takes under a minute.");
    let run;
    for (let tries = 0; tries < 60; tries++) {
      await pause(5000);
      // One failed poll is not a failed check.
      run = await newest().catch(() => null);
      if (run && run.id > before && run.status === "completed") break;
      run = null;
    }
    if (!run) return say("The check is still running on GitHub. Reload this page in a few minutes.");
    state.run = run;
    [state.books, state.history] = await Promise.all([loadFile("books.json"), loadFile("price_history.json")]);
    say(run.conclusion === "success" ? "Prices checked." : "The check finished with a problem. Open “View run” under Last check for details.");
  } catch (error) {
    say(error.status === 403 || error.status === 404
      ? "This token can't start checks. On GitHub, edit the token and set Actions to “Read and write”."
      : error.status === 401 ? explain(error) : "Could not start or follow the check. Look at the Actions tab on GitHub before trying again.");
  } finally {
    state.running = false;
    render();
  }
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

$("active-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const want = new Map([...e.target.querySelectorAll("input")].map((i) => [i.value, i.checked ? "tracking" : "paused"]));
  const changed = state.books.filter((b) => want.has(b.url) && want.get(b.url) !== statusOf(b));
  if (!changed.length) return $("active").close();
  const resumed = changed.filter((b) => want.get(b.url) === "tracking").length, paused = changed.length - resumed;
  const urls = new Set(changed.map((b) => b.url));
  saveFrom("active", (books) => {
    for (const b of books) {
      delete b.pinned; // left by an earlier version of this page
      if (urls.has(b.url)) b.status = want.get(b.url);
    }
    return books;
  }, "books: choose active books", [
    resumed && `Resumed ${resumed}.`, paused && `Paused ${paused}.`, resumed && "New prices come with the next check.",
  ].filter(Boolean).join(" "));
});
$("run").addEventListener("click", runNow);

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
$("token-link").href = `https://github.com/settings/personal-access-tokens/new?name=Book+prices+dashboard&target_name=${REPO.split("/")[0]}&contents=write&actions=write`;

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
