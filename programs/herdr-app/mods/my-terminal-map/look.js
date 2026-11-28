// The Marathon look (Bungie, 2023 trailer GUIs), shared by my-terminal-map
// and my-toast: one flooded ultramarine field, deep-navy panels with hard
// corners, a single acid accent for what's selected, hazard stripes for
// danger, barcodes and plus-grids as texture, a wide grotesk (Michroma) for
// labels and a mono (Space Mono) for data, all uppercase. The fonts ship in
// ./fonts (Herdr loads them at start and on a look change).

import { div, svg } from "gpui-kit";

export const NAME = "my-terminal-map";
// Where this mod's art lives (paths are from the app's home).
export const ART = `mods/${NAME}`;
// The app window's size in px at zoom 1, { width, height }, in shared state:
// the overview records both, the full-screen strip keeps the height current.
// my-toast places its frameless notifications with it.
export const WINDOW_KEY = `${NAME}.window`;

export const C = {
  field: "#2329d8", // the flooded background
  fieldHi: "#3038f0", // lighter blocks on the field
  fieldLo: "#161aa6", // darker blocks on the field
  line: "#5a62ff", // rules and outlines on the field
  panel: "#0a0c34", // tiles without an agent
  panelHi: "#1a1fa0",
  ink: "#e8ebff", // text on the field and panels
  inkDim: "#9aa2ff", // secondary text
  inkFaint: "#6a72f0", // tertiary text, decoration
  navy: "#05061f", // text on an accent
  acid: "#19f58a", // THE accent: selection
  cyan: "#1ff5ff",
  lime: "#c6f53a",
  magenta: "#ff2fa8",
  violet: "#7a2ff0",
};
// The red of "an agent needs you".
export const NEEDS_YOU = "#ff2d2d";

export const DISPLAY = "Michroma";
export const MONO = "Space Mono";

// Status colors, and the order every summary lists them in.
export const STATUS_COLOR = { blocked: NEEDS_YOU, error: NEEDS_YOU, working: C.lime, done: C.cyan, idle: C.ink };
export const STATUS_ORDER = ["blocked", "working", "done", "idle"];
export const isAlarm = (status) => status === "blocked" || status === "error";

export const upper = (text) => String(text ?? "").toUpperCase();
// Text in the display face, wide and loud.
export const display = (text, size, color) => div().font_family(DISPLAY).text_size(size)
  .text_color(color).whitespace_nowrap().child(upper(text));
// Text in the mono, small; `spaced` tracks it out (spaces between letters
// fake the tracking GPUI doesn't have).
export const data = (text, size, color, spaced = false) => div().font_family(MONO).text_size(size)
  .text_color(color).whitespace_nowrap()
  .child(spaced ? Array.from(upper(text)).join(" ") : upper(text));

// 45° hazard stripes, `w` × `h`, in `color`, the stripes as big as `h`.
// Herdr scales an SVG to fit its box whatever its preserveAspectRatio says,
// so the art comes at fixed proportions: art/hazard-N.svg is N square tiles,
// drawn N·h wide and cut to `w`. One picture where a file for N exists, else
// rows of 10-tile pieces.
const HAZARD_TILES = [3, 5, 8, 10, 11, 14, 20, 84];
export function hazard(w, h, color) {
  const n = Math.ceil(w / h);
  const box = div().w(w).h(h).flex_none().overflow_hidden().flex().flex_row();
  const piece = (tiles) => svg(`${ART}/art/hazard-${tiles}.svg`).w(tiles * h).h(h).flex_none().text_color(color);
  return HAZARD_TILES.includes(n)
    ? box.child(piece(n))
    : box.children(Array.from({ length: Math.ceil(n / 10) }, () => piece(10)));
}

// A barcode strip, `w` × `h`, one of eight patterns by `seed`. The art comes
// for a few width:height ratios (art/barcode-R-V.svg); the nearest is used.
const BARCODE_RATIOS = [9, 18, 25, 168];
export function barcode(w, h, color, seed) {
  const ratio = BARCODE_RATIOS.reduce((best, r) => (Math.abs(r - w / h) < Math.abs(best - w / h) ? r : best));
  return svg(`${ART}/art/barcode-${ratio}-${seed % 8}.svg`).w(w).h(h).flex_none().text_color(color);
}

// A pulse between `from` and full opacity.
export const pulse = (el, from, period) => el.loop("opacity", { from, to: 1, period });
