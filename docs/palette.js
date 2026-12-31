"use strict";
// Runs in <head>, before first paint, so the page never flashes the wrong colours.
window.Palette = (() => {
  const LIST = [
    { id: "sorbet", name: "Sorbet", a: "#FF7A6B", b: "#FFC2D1", c: "#FFF07A", d: "#A8F0D1", e: "#C9B6FF", f: "#2B1E3A", pop: "#FF7A6B", glow: "#FFC2D1" },
    { id: "citrus", name: "Citrus Night", a: "#D4FF5A", b: "#F2793A", c: "#FBE78A", d: "#93B4FB", e: "#9C8CF7", f: "#1C2E1F", pop: "#1F9D55", glow: "#CBFF4D" },
    { id: "cobalt", name: "Cobalt", a: "#0A64F5", b: "#6FA2FF", c: "#C9DAFA", d: "#A9C4FF", e: "#3D3DF5", f: "#0B1B3F", pop: "#0A64F5", glow: "#6FA2FF" },
    { id: "forest", name: "Forest", a: "#CBFF4D", b: "#1F9D55", c: "#F3EEDC", d: "#BDEBCB", e: "#3A5A3F", f: "#14241A", pop: "#1F9D55", glow: "#CBFF4D" },
    { id: "ember", name: "Mono Ember", a: "#FF5A1F", b: "#E9DFCF", c: "#D9CBB4", d: "#A3A39E", e: "#3A3A3A", f: "#141414", pop: "#FF5A1F", glow: "#FF5A1F" },
  ];
  const MODES = {
    light: { g1: "#D5D8DF", g2: "#BCC0CA", n: "#FFFFFF", k: "#161616", fg: "#121212", fgm: "#4A4E55", chrome: "#FFFFFF" },
    dark: { g1: "#0B0B0C", g2: "#000000", n: "#1A1A1A", k: "#242424", fg: "#F4F4F2", fgm: "#A3A39F", chrome: "#1A1A1A" },
  };
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, t) => {
    const B = rgb(b);
    return "#" + rgb(a).map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join("");
  };
  const luminance = (h) => {
    const [r, g, b] = rgb(h).map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  // Same rule as the design guide, moved to the point where both inks contrast equally.
  const ink = (h) => (luminance(h) > 0.2 ? "#141414" : "#F7F7F5");
  const contrast = (x, y) => {
    const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
    return (hi + 0.05) / (lo + 0.05);
  };
  // The softest small-text colour that is still readable (4.5:1) on this fill.
  const muted = (fill, text) => {
    let t = 0.7;
    while (t < 1 && contrast(fill, mix(fill, text, t)) < 4.6) t += 0.03;
    return mix(fill, text, Math.min(t, 1));
  };

  function vars(id, mode) {
    const p = LIST.find((x) => x.id === id), v = { ...MODES[mode], pop: p.pop, glow: p.glow };
    for (const s of "abcdef") v[s] = p[s];
    for (const s of "abcdefnk") {
      v[`${s}-ink`] = ink(v[s]);
      v[`${s}-muted`] = muted(v[s], v[`${s}-ink`]);
    }
    return v;
  }
  function apply(v) {
    for (const [k, value] of Object.entries(v)) document.documentElement.style.setProperty(`--${k}`, value);
  }
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* not remembered */ } };

  const device = matchMedia("(prefers-color-scheme: dark)");
  const savedMode = read("bookswagon-mode"), savedId = read("bookswagon-palette");
  const state = {
    id: LIST.some((p) => p.id === savedId) ? savedId : "sorbet",
    mode: MODES[savedMode] ? savedMode : device.matches ? "dark" : "light",
    followsDevice: !MODES[savedMode],
  };
  const setMode = (mode) => { state.mode = mode; document.documentElement.dataset.mode = mode; };
  setMode(state.mode);
  apply(vars(state.id, state.mode));
  return { LIST, state, device, vars, apply, mix, write, setMode };
})();
