"use strict";
// Decoration only. Every tile is already drawn in its final state, and each
// animation runs from a start value back to it, so nothing depends on this file.
window.Motion = (() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const on = () => window.anime && !reduced.matches;
  const all = (sel, root = document) => [...root.querySelectorAll(sel)];

  function countUp(node, delay = 0) {
    const final = node.textContent, to = Number(node.dataset.count), o = { v: 0 };
    const digits = Number(node.dataset.digits || 0);
    anime.animate(o, {
      v: to, duration: 1200, delay, ease: "out(4)",
      onUpdate: () => {
        node.textContent = o.v.toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
      },
      onComplete: () => { node.textContent = final; },
    });
  }

  function charts(root, delay = 0) {
    if (!on()) return;
    const { animate, stagger } = anime;
    all("[data-count]", root).forEach((n) => countUp(n, delay));
    all(".series", root).forEach((path) => {
      const length = path.getTotalLength();
      if (!length) return;
      path.style.strokeDasharray = length;
      animate(path, {
        strokeDashoffset: [length, 0], duration: 1300, delay, ease: "inOut(3)",
        onComplete: () => { path.style.strokeDasharray = path.style.strokeDashoffset = ""; },
      });
    });
    const ticks = all(".gauge line.on", root), bars = all(".bar i", root), rows = all(".books li", root);
    if (ticks.length) animate(ticks, { opacity: [0.24, 1], duration: 300, delay: stagger(16, { start: delay }) });
    if (bars.length) animate(bars, { scaleY: [0, 1], duration: 900, ease: "outBack(1.3)", delay: stagger(60, { start: delay }) });
    if (rows.length) animate(rows, { x: [-12, 0], opacity: [0, 1], duration: 600, ease: "out(4)", delay: stagger(50, { start: delay }) });
  }

  function intro() {
    if (!on()) return;
    const tiles = all(".tile"), mid = (tiles.length - 1) / 2;
    anime.animate(tiles, {
      opacity: [0, 1], y: [30, 0], scale: [0.94, 1], duration: 900, ease: "out(4)", delay: anime.stagger(55, { from: "center" }),
      onComplete: () => tiles.forEach((t) => { t.style.transform = t.style.opacity = ""; }),
    });
    tiles.forEach((t, i) => charts(t, 200 + Math.abs(i - mid) * 55));
  }

  function hover(tile) {
    const reply = (nodes, props, gap = 0) => nodes.length && anime.animate(nodes, { ...props, delay: anime.stagger(gap) });
    tile.addEventListener("pointerenter", (e) => {
      if (!on() || e.pointerType !== "mouse") return;
      reply(all(".arrow", tile), { y: [{ to: -6, duration: 180 }, { to: 0, duration: 600, ease: "outElastic(1,.5)" }] });
      reply(all(".bar i", tile), { scaleY: [{ to: 0.86, duration: 160 }, { to: 1, duration: 600, ease: "outElastic(1,.5)" }] }, 45);
      reply(all(".gauge line.on", tile), { strokeWidth: [{ to: 8, duration: 140 }, { to: 5.5, duration: 420 }] }, 10);
    });
  }

  let current = null, running = null;
  function recolour(id, mode, origin) {
    const from = current || Palette.vars(Palette.state.id, Palette.state.mode), target = Palette.vars(id, mode);
    Palette.state.id = id;
    Palette.setMode(mode);
    running?.pause();
    if (!on()) { Palette.apply(target); current = target; return; }
    const o = { t: 0 };
    running = anime.animate(o, {
      t: 1, duration: 700, ease: "inOut(3)",
      onUpdate: () => {
        current = Object.fromEntries(Object.keys(target).map((k) => [k, Palette.mix(from[k], target[k], o.t)]));
        Palette.apply(current);
      },
    });
    const r = origin.getBoundingClientRect();
    anime.animate(all(".tile"), {
      scale: [{ to: 0.97, duration: 200 }, { to: 1, duration: 600, ease: "outElastic(1,.6)" }],
      delay: (t) => { const b = t.getBoundingClientRect(); return Math.hypot(b.left + b.width / 2 - r.left, b.top + b.height / 2 - r.top) * 0.3; },
      onComplete: () => all(".tile").forEach((t) => { t.style.transform = ""; }),
    });
  }

  function pop(node) {
    if (on()) anime.animate(node, { opacity: [0, 1], scale: [0.9, 1], duration: 260, ease: "out(4)" });
  }
  return { intro, charts, hover, recolour, pop };
})();
