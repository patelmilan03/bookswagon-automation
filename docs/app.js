"use strict";

const REPO = "patelmilan03/bookswagon-automation";
const BRANCH = "master";
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const TOKEN_KEY = "bookswagon-token";

const SHELVES = [
  { status: "tracking", title: "Tracking", empty: "No books are being tracked." },
  { status: "paused", title: "Paused" },
  { status: "bought", title: "Bought" },
];
const MOVES = {
  tracking: [["bought", "Mark as bought"], ["paused", "Pause"]],
  paused: [["tracking", "Resume tracking"], ["bought", "Mark as bought"]],
  bought: [["tracking", "Track again"]],
};
const DONE = { tracking: "Now tracking", paused: "Paused", bought: "Marked as bought:" };

const $ = (id) => document.getElementById(id);
const state = { books: [], history: {}, token: readToken(), renaming: null, busy: false };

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

function say(text, isError = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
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
      state.renaming = null;
      say(doneMessage);
      return true;
    }
  } catch (error) {
    say(explain(error), true);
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

// A step line: a price holds until the next recorded change.
function chart(points, name) {
  const W = 340, H = 132, L = 44, R = 8, T = 10, B = 22;
  const times = points.map((p) => Date.parse(p.date));
  const prices = points.map((p) => p.price);
  const ticks = niceTicks(Math.min(...prices), Math.max(...prices));
  const [t0, t1] = [times[0], times[times.length - 1]];
  const [y0, y1] = [ticks[0], ticks[ticks.length - 1]];
  const x = (t) => L + ((t - t0) / (t1 - t0 || 1)) * (W - L - R);
  const y = (v) => H - B - ((v - y0) / (y1 - y0 || 1)) * (H - T - B);

  const root = svg("svg", {
    viewBox: `0 0 ${W} ${H}`, role: "img", tabindex: "0",
    "aria-label": `Price history for ${name}: ${rupees(prices[0])} on ${day(points[0].date)} to ${rupees(prices.at(-1))} on ${day(points.at(-1).date)}. Use the arrow keys to read each change.`,
  });
  for (const t of ticks) {
    root.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: y(t), y2: y(t) }));
    root.append(svg("text", { x: L - 8, y: y(t) + 4, "text-anchor": "end" }, t.toLocaleString("en-IN")));
  }
  root.append(svg("text", { x: L, y: H - 4 }, day(points[0].date, false)));
  root.append(svg("text", { x: W - R, y: H - 4, "text-anchor": "end" }, day(points.at(-1).date, false)));

  let path = `M${x(times[0])} ${y(prices[0])}`;
  for (let i = 1; i < points.length; i++) path += `H${x(times[i])}V${y(prices[i])}`;
  root.append(svg("path", { class: "series", d: path }));
  const cross = svg("line", { class: "cross", y1: T, y2: H - B, visibility: "hidden" });
  const dot = svg("circle", { class: "dot", r: 5 });
  root.append(cross, dot);

  const tip = el("div", { className: "tip", hidden: true });
  let current = points.length - 1;
  const show = (i, active) => {
    current = i;
    const cx = x(times[i]);
    dot.setAttribute("cx", cx);
    dot.setAttribute("cy", y(prices[i]));
    cross.setAttribute("x1", cx);
    cross.setAttribute("x2", cx);
    cross.setAttribute("visibility", active ? "visible" : "hidden");
    tip.hidden = !active;
    tip.replaceChildren(el("strong", { textContent: rupees(prices[i]) }), ` from ${day(points[i].date)}`);
    tip.style.left = `${Math.min(80, Math.max(20, (cx / W) * 100))}%`;
  };
  const rest = () => show(points.length - 1, false);
  rest();
  root.addEventListener("pointermove", (e) => {
    const box = root.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    let near = 0;
    times.forEach((t, i) => { if (Math.abs(x(t) - px) < Math.abs(x(times[near]) - px)) near = i; });
    show(near, true);
  });
  root.addEventListener("pointerleave", rest);
  root.addEventListener("focus", () => { if (root.matches(":focus-visible")) show(current, true); });
  root.addEventListener("blur", rest);
  root.addEventListener("keydown", (e) => {
    const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!move) return;
    e.preventDefault();
    show(Math.min(points.length - 1, Math.max(0, current + move)), true);
  });
  return el("div", { className: "plot" }, root, tip);
}

/* ---------- Page ---------- */

function button(label, onclick, className = "button") {
  return el("button", { type: "button", className, textContent: label, onclick, disabled: state.busy });
}

function bookRow(book) {
  const status = statusOf(book);
  const entry = state.history[book.url];
  const points = entry?.history || [];
  const isbn = isbnOf(book.url);
  const info = el("div");

  if (state.renaming === book.url) {
    const input = el("input", { value: book.name, required: true, maxLength: 120, ariaLabel: "Book name" });
    const form = el("form", { className: "rename" }, input,
      el("button", { className: "button primary", textContent: "Save name", disabled: state.busy }),
      button("Cancel", () => { state.renaming = null; render(); }));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (name) save(updateBook(book.url, { name }), `books: rename to ${name}`, `Renamed to ${name}.`);
    });
    info.append(form);
  } else {
    // cleanUrl keeps a hand-edited books.json from producing an unsafe link.
    const link = cleanUrl(book.url);
    info.append(el("h3", {}, link
      ? el("a", { href: link, target: "_blank", rel: "noopener noreferrer", textContent: book.name })
      : book.name));
  }

  if (entry) {
    info.append(el("div", { className: "sticker", textContent: rupees(entry.price) }));
    if (points.length) {
      const low = points.reduce((a, b) => (b.price < a.price ? b : a));
      info.append(el("p", { className: "facts", textContent: `Last price change ${day(points.at(-1).date)}` }));
      info.append(el("p", { className: "facts", textContent: `Lowest ${rupees(low.price)} on ${day(low.date)}` }));
    }
  } else {
    info.append(el("p", { className: "facts", textContent: status === "tracking"
      ? "No price yet. It will appear after the next check." : "No price was recorded." }));
  }

  if (state.token && state.renaming !== book.url) {
    const actions = el("div", { className: "actions" });
    for (const [next, label] of MOVES[status] || []) {
      actions.append(button(label, () => save(
        updateBook(book.url, { status: next }), `books: ${book.name} is now ${next}`, `${DONE[next]} ${book.name}.`)));
    }
    actions.append(
      button("Rename", () => { state.renaming = book.url; render(); document.querySelector(".rename input").select(); }, "button quiet"),
      button("Remove", () => {
        if (!confirm(`Remove “${book.name}” from this page? To keep its price history visible, mark it as bought instead.`)) return;
        save((books) => books.filter((b) => b.url !== book.url), `books: remove ${book.name}`, `Removed ${book.name}.`);
      }, "button quiet"));
    info.append(actions);
  }

  const cover = el("img", {
    className: "cover", alt: "", loading: "lazy",
    src: `https://www.bookswagon.com/api/cover/${isbn.slice(-3)}/${isbn}.jpg`,
  });
  cover.addEventListener("error", () => cover.removeAttribute("src"), { once: true });

  const history = el("div", { className: "history" });
  if (points.length > 1) {
    const rows = [...points].reverse().map((p) => el("tr", {},
      el("td", { textContent: day(p.date) }), el("td", { textContent: rupees(p.price) })));
    history.append(chart(points, book.name), el("details", {},
      el("summary", { textContent: `All ${points.length} recorded prices` }),
      el("table", {},
        el("thead", {}, el("tr", {}, el("th", { scope: "col", textContent: "From" }), el("th", { scope: "col", textContent: "Price" }))),
        el("tbody", {}, ...rows))));
  }
  return el("li", { className: status === "tracking" ? "book" : "book settled" }, cover, info, history);
}

function render() {
  $("access").textContent = state.token ? "Disconnect" : "Connect to edit";
  $("add").hidden = !state.token;
  $("add").querySelector("button").disabled = state.busy;
  $("shelves").replaceChildren(...SHELVES.flatMap(({ status, title, empty }) => {
    const books = state.books.filter((b) => statusOf(b) === status);
    if (!books.length && !empty) return [];
    return [el("section", { className: "shelf" }, el("h2", { textContent: title }),
      books.length ? el("ul", {}, ...books.map(bookRow)) : el("p", { className: "empty", textContent: empty }))];
  }));
}

async function showLastRun() {
  try {
    const res = await github("/actions/workflows/price-tracker.yml/runs?per_page=1&status=completed", {}, "");
    const run = (await res.json()).workflow_runs[0];
    if (!run) return;
    const when = new Date(run.run_started_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
    const ok = run.conclusion === "success";
    $("run").classList.toggle("failed", !ok);
    $("run").replaceChildren(ok ? `Last checked ${when}. ` : `The check on ${when} failed. `,
      el("a", { href: `https://github.com/${REPO}/actions/runs/${Number(run.id)}`, target: "_blank", rel: "noopener noreferrer", textContent: "View run" }));
  } catch { /* The run line is optional; prices still load without it. */ }
}

/* ---------- Events ---------- */

$("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const url = cleanUrl(form.url.value);
  if (!url) return say("Use a Bookswagon product link that ends in a 13-digit ISBN.", true);
  const slug = url.split("/").at(-2).replace(/-/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
  const name = form.name.value.trim() || slug;
  const saved = await save((books) => {
    const same = books.find((b) => isbnOf(b.url) === isbnOf(url));
    if (same) throw new Error(`Already in your list under ${statusOf(same)}: ${same.name}`);
    return [...books, { name, url, status: "tracking" }];
  }, `books: add ${name}`, `Added ${name}.`);
  if (saved) form.reset();
});

$("access").addEventListener("click", () => {
  if (state.token) {
    state.token = "";
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* nothing stored */ }
    say("Disconnected. The token was removed from this browser.");
    return render();
  }
  $("connect-error").hidden = true;
  $("connect").showModal();
});
$("connect-cancel").addEventListener("click", () => $("connect").close());
$("connect-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const field = e.target.token;
  const token = field.value.trim();
  try {
    await github("", {}, token);
  } catch (error) {
    $("connect-error").textContent = error.status
      ? "GitHub did not accept this token. Check that you copied all of it."
      : "Could not reach GitHub. Check your internet connection.";
    $("connect-error").hidden = false;
    return;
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
  showLastRun();
  try {
    [state.books, state.history] = await Promise.all([loadFile("books.json"), loadFile("price_history.json")]);
    render();
  } catch {
    $("shelves").replaceChildren();
    say("Could not load your books from GitHub. Check your connection and reload.", true);
  }
})();
