import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import {
  agents, closeOverlay, exec, focused, home, machines, nextCommand, notify, panes,
  props, run, setShared, settings, shared, spaces, terminals, theme,
} from "herdr";
import {
  ART, C, DISPLAY, MONO, NAME, NEEDS_YOU, STATUS_COLOR, STATUS_ORDER, WINDOW_KEY,
  barcode, data, display, hazard, isAlarm, pulse,
} from "./look.js";

const DIRECTIONS = {
  h: "left", j: "down", k: "up", l: "right",
  left: "left", down: "down", up: "up", right: "right",
};
// Overview keys that move the selected terminal (H / L, within its workspace)
// or its whole workspace (J / K, up and down the overview, across hosts).
const MOVE_KEYS = {
  H: "left", "shift-h": "left", L: "right", "shift-l": "right",
  J: "down", "shift-j": "down", K: "up", "shift-k": "up",
};
// Overview keys that add a terminal (tab) or a workspace, and where it goes.
// Shifted letters may arrive as "A" or "shift-a", so both are listed.
const ADD_KEYS = {
  a: "after", i: "before",
  A: "last", "shift-a": "last",
  I: "first", "shift-i": "first",
  o: "below",
  O: "above", "shift-o": "above",
};
// The overview's own workspace order (space ids, top to bottom), in shared
// state so it survives restarts. Herdr keeps a machine's spaces together
// (space.move stays inside its machine's block); this order mixes hosts
// freely. Spaces not in it yet go after the one before them in Herdr's order.
const ORDER_KEY = `${NAME}.order`;

const TILE_WIDTH = 504;
const TILE_HEIGHT = 296;
// Largest preview text size (px); smaller when a terminal is wide or tall.
const PREVIEW_TEXT_MAX = 12;
const GAP = 12;
const PADDING = 18;
// Column on the left with each workspace's number, name and host.
const LABEL_WIDTH = 200;
const LABEL_COLUMN = PADDING + LABEL_WIDTH + GAP;
// Line above each block of a host's workspaces.
const HOST_HEADER = 52;
// A host with no workspaces gets one short row, "No workspaces", selectable;
// o / enter / a click there makes its first workspace.
const EMPTY_ROW_HEIGHT = 64;
// How long to wait for a new tab or workspace to appear (ms): on another
// machine it takes a round trip.
const NEW_WAIT_MS = 8000;
// The keyboard watchdog (see init), ms.
const FOCUS_CHECK_MS = 300;
// Summary at the top of the overview, one item per line.
const TOP_LINE_HEIGHT = 18;
// Room kept free of the selected tile at the top: the summary's usual height.
const TOP_BAR = PADDING + TOP_LINE_HEIGHT * 6;
// How many blocked agents the summary names before "+N more".
const BLOCKED_NAMED = 3;
// The key bar along the bottom, px.
const KEY_BAR = 26;
// The pixel-sorted column down the right edge, px.
const STREAK_WIDTH = 64;
// Screen previews: how often they're read, and how long one read may take
// before it's given up (a sleeping remote must not hold the others), ms.
const READ_EVERY_MS = 1600;
const READ_TIMEOUT_MS = 2500;
// Machine connection states are fetched, not live: how often (ms).
const SLOW_REFRESH = 15000;
// Window size changes are recorded once they settle (ms).
const RECORD_WINDOW_MS = 300;
const ICONS = "mods/workspace-chrome";
const ZOOM = { duration: 100, easing: "ease-in-out" };
const PAN = { duration: 160, easing: "ease-out" };
// The zoom-out waits for the origin's screen, at most this long (ms).
const ZOOM_WAIT_MS = 500;

// Sub-agents (terminals an agent started with `hc run`) are layers under
// their parent's tile: a see-through rectangle per sub-agent in its status
// color, LAYER px further down-right each. ctrl-j steps down a layer: that
// sub-agent takes the tile's place, layers above it slide up-left, deeper
// ones stay down-right. A row keeps room for its deepest stack (up to
// MAX_STACK layers drawn).
const LAYER = 6;
const MAX_STACK = 6;

// Tiles flooded with a status color carry hazard bands this tall at the top
// and bottom (black: needs you, white: working).
const STRIPE_BAND = 26;

// ── Data ─────────────────────────────────────────────────────────────────────

// Every host, in Herdr's space order (this computer, then machines by name):
// the ones with spaces, every machine Herdr knows (machines()) and every one
// herdr-core knows (`extra`, from `hc machine ls`), so a host shows even with
// no workspaces or while unreachable. null = this computer.
function hostList(rows, extra) {
  const remote = new Set(extra);
  for (const m of machines()) if (m.name) remote.add(m.name);
  for (const row of rows) if (row.machine) remote.add(row.machine);
  return [null, ...[...remote].sort()];
}

const hostKey = (machine) => `host:${machine ?? ""}`;
const isHostKey = (selected) => String(selected ?? "").startsWith("host:");
// A space id or terminal address names its machine before a "/" ("maliketh/t2").
const machineOf = (id) => (String(id).includes("/") ? String(id).split("/")[0] : null);
// A host that's there: connected, or still connecting.
const reachable = (state) => !state || state === "loading";

// Every space id in the overview's order: the saved order (closed spaces
// dropped), with each space it doesn't have yet put right after the space
// before it in Herdr's order (else last).
function spaceOrder(all = spaces()) {
  const ids = all.map((space) => space.id);
  const live = new Set(ids);
  const saved = shared(ORDER_KEY);
  const order = (Array.isArray(saved) ? saved : []).filter((id) => live.has(id));
  const known = new Set(order);
  ids.forEach((id, i) => {
    if (known.has(id)) return;
    const after = order.indexOf(ids[i - 1]);
    order.splice(after >= 0 ? after + 1 : order.length, 0, id);
    known.add(id);
  });
  return order;
}

// Saves `order` (live spaces only). Spaces of a machine that's away right now
// aren't in it, but keep their places in the saved order (after the space
// they followed, not counting `moved`, which may have gone elsewhere), so
// they come back where they were.
function saveOrder(order, moved = null) {
  const saved = shared(ORDER_KEY);
  const result = [...order];
  if (Array.isArray(saved)) {
    const kept = new Set(order);
    const away = new Set(machines().filter((m) => m.name && m.layout !== "ready").map((m) => m.name));
    saved.forEach((id, i) => {
      if (kept.has(id) || !away.has(machineOf(id))) return;
      const before = saved.slice(0, i).reverse().find((other) => kept.has(other) && other !== moved);
      result.splice(before ? result.indexOf(before) + 1 : 0, 0, id);
      kept.add(id);
    });
  }
  setShared(ORDER_KEY, result);
}

// Puts space `id` in the overview's order where `indexIn(orderWithoutIt)` says.
function placeInOrder(id, indexIn) {
  const order = spaceOrder().filter((other) => other !== id);
  const index = indexIn(order);
  order.splice(index >= 0 ? index : order.length, 0, id);
  saveOrder(order, id);
}

// Live sub-agents by parent address ("t40", "maliketh/t2"), in core order.
// One kept as a pane (terminal.keep) is a tile of its own, not a layer.
function subAgentsByParent(terms = terminals(), paned = new Set(panes().map((pane) => pane.terminal))) {
  const map = new Map();
  for (const k of terms) {
    if (!k.parent || k.state !== "live" || paned.has(k.address)) continue;
    if (!map.has(k.parent)) map.set(k.parent, []);
    map.get(k.parent).push(k);
  }
  return map;
}

// A terminal's sub-agents as layers: at most MAX_STACK.
const stackOf = (children, address) => (children.get(address) ?? []).slice(0, MAX_STACK);

// One row per workspace with terminals, in the overview's order (a host header
// wherever the host changes); a host without any gets one empty row at the
// end (`empty: true`, no terminals) so it can be selected.
function mapRows(extraMachines = [], children = subAgentsByParent()) {
  const all = spaces();
  const byTab = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    if (!byTab.has(pane.tab)) byTab.set(pane.tab, []);
    byTab.get(pane.tab).push(pane);
  }

  const spaceRows = all.map((space) => {
    const terminals = space.tabs.flatMap((tab) => byTab.get(tab.id) ?? []);
    return {
      space: space.id,
      name: space.name,
      info: space,
      machine: space.machine ?? null,
      terminals,
      stack: Math.max(0, ...terminals.map((item) => stackOf(children, item.terminal).length)),
    };
  }).filter((row) => row.terminals.length);
  const rank = new Map(spaceOrder(all).map((id, i) => [id, i]));
  spaceRows.sort((a, b) => rank.get(a.space) - rank.get(b.space));

  const used = new Set(spaceRows.map((row) => row.machine));
  const empty = hostList(spaceRows, extraMachines).filter((machine) => !used.has(machine))
    .map((machine) => ({ space: null, name: "", machine, empty: true, terminals: [], stack: 0 }));
  return [...spaceRows, ...empty];
}

// `selected`: a pane id, or hostKey(machine) for a host's empty row.
function position(rows, selected, space) {
  for (let row = 0; row < rows.length; row++) {
    if (rows[row].empty && hostKey(rows[row].machine) === selected) return { row, col: 0 };
    const col = rows[row].terminals.findIndex((item) => item.pane === selected);
    if (col >= 0) return { row, col };
  }
  return { row: Math.max(0, rows.findIndex((row) => row.space === space)), col: 0 };
}

// What's selected at `at`: its pane id, or the empty row's host key.
function selectionAt(rows, at) {
  const row = rows[at.row];
  if (!row) return undefined;
  return row.empty ? hostKey(row.machine) : row.terminals[at.col]?.pane;
}

const rowHeight = (row) => (row?.empty ? EMPTY_ROW_HEIGHT : TILE_HEIGHT + (row?.stack ?? 0) * LAYER);

function step(rows, at, direction, preferredColumn) {
  const vertical = direction === "up" || direction === "down";
  const delta = direction === "up" || direction === "left" ? -1 : 1;
  const row = at.row + (vertical ? delta : 0);
  if (!rows[row]) return at;
  if (rows[row].empty) return vertical ? { row, col: 0 } : at;
  const col = vertical
    ? Math.min(preferredColumn, rows[row].terminals.length - 1)
    : at.col + delta;
  return rows[row].terminals[col] ? { row, col } : at;
}

function focusedSplit() {
  const current = focused();
  const tab = spaces().find((space) => space.id === current?.space)
    ?.tabs.find((tab) => tab.id === current?.tab);
  return current?.terminal && tab?.panes > 1 && !tab.zoomed ? current.pane : null;
}

const tileLeft = (col) => LABEL_COLUMN + col * (TILE_WIDTH + GAP);

// Each row's top and workspace number, and a header above every block of
// one host's rows (the overview's order can mix hosts, so a host may head
// several blocks). `hosts`: each block's header: where, which host, its
// number among hosts, how many workspaces in that block.
function rowLayout(rows) {
  const tops = [];
  const numbers = [];
  const hosts = [];
  const hostNumbers = new Map();
  let y = PADDING;
  let workspace = 0;
  rows.forEach((row, i) => {
    if (i === 0 || row.machine !== rows[i - 1].machine) {
      if (!hostNumbers.has(row.machine)) hostNumbers.set(row.machine, hostNumbers.size + 1);
      hosts.push({ machine: row.machine, top: y, number: hostNumbers.get(row.machine), block: hosts.length, count: 0 });
      y += HOST_HEADER;
    }
    if (!row.empty) hosts.at(-1).count++;
    numbers.push(row.empty ? 0 : ++workspace);
    tops.push(y);
    y += rowHeight(row) + GAP;
  });
  return { tops, numbers, hosts };
}

function renderedRange(offset, viewport, size) {
  const stride = size + GAP;
  const first = Math.floor((offset - PADDING) / stride);
  const last = Math.ceil((offset + viewport - PADDING) / stride);
  // Keep the neighboring tiles drawn while the camera is in motion.
  return { first: Math.max(0, first - 1), end: last + 1 };
}

// A terminal's screen as one block of text (one element per preview, not one
// per line), with its size in lines and columns.
function plainScreen(raw) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return {
    raw,
    text: lines.join("\n") || " ",
    lines: lines.length,
    columns: Math.max(60, ...lines.map((line) => Array.from(line).length)),
  };
}

function shortPath(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

// How long until duration(age) shows something else, ms.
function untilNextDuration(age) {
  const unit = age < 60000 ? 1000 : age < 3600000 ? 60000 : age < 86400000 ? 3600000 : 86400000;
  return unit - (age % unit);
}

function programIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

// Herdr's status for a pane (as the agents list and the counts use: "done"
// turns "idle" once seen), except "error", which only the core reports.
// Without a pane (a sub-agent), the core's word.
function statusOf(item, k) {
  const word = typeof k?.status === "string" ? k.status : k?.status?.state;
  if (word === "error" || !item.pane) return word ?? null;
  return item.status ?? null;
}
const subStatus = (k) => statusOf({}, k);

// Status counts over every agent, and the blocked ones by name.
function summary() {
  const all = agents();
  const counts = { blocked: 0, working: 0, done: 0, idle: 0 };
  const blocked = [];
  for (const a of all) {
    if (a.status in counts) counts[a.status]++;
    if (a.status === "blocked") blocked.push(a);
  }
  return { counts, blocked, total: all.length };
}

function agentLabel(a) {
  const tab = /^\d+$/.test(a.tab_name) ? `${a.tab_index}` : a.tab_name;
  return `${a.program?.name ?? a.app ?? "agent"} · ${a.space_name}/${tab}`;
}

// A sub-agent's name: its program, else its own name.
const subName = (k) => k.program?.name || k.name || k.agent || "agent";

// ── Look ─────────────────────────────────────────────────────────────────────

// Small deterministic random numbers, so decoration holds still between
// redraws: the same seed draws the same thing.
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashOf(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

const pad2 = (n) => String(n).padStart(2, "0");
const panned = (el) => el.transition("left", PAN).transition("top", PAN);


// Hazard bands along the top and bottom of a `w`-wide box filling its parent,
// over `bg` (none: see-through).
const hazardBands = (w, band, color, bg = null) => div().absolute().left(0).top(0).size_full()
  .when(Boolean(bg), (el) => el.bg(bg))
  .child(div().absolute().left(0).top(0).child(hazard(w, band, color)))
  .child(div().absolute().left(0).bottom(0).child(hazard(w, band, color)));

// A ticking code readout.
const ticker = (id, codes, ms, size, color) => div().id(id).font_family(MONO).text_size(size).text_color(color).frames(codes, ms);

// Misregistered copies of a frame, offset down-right like a print that
// slipped: behind the selected tile, and (pulsing) tiles that need you.
// It fills its parent; the copies stick out of it. `key` makes the pulsing
// copies' ids unique.
function focusShadow(color = C.acid, key = null) {
  const copies = [[14, 0.18], [9, 0.35], [4, 0.7]];
  return div().absolute().left(0).top(0).size_full()
    .children(copies.map(([offset, opacity], i) => {
      const el = div().absolute().left(offset).top(offset).size_full()
        .border(i === copies.length - 1 ? 2 : 1).border_color(color).opacity(opacity);
      return key ? el.id(`echo-${key}-${i}`).loop("opacity", { from: opacity * 0.2, to: opacity, period: 700 + i * 140 }) : el;
    }));
}

// Corner brackets just outside a box `w` × `h`.
function brackets(w, h, color, arm = 14, thick = 2, out = 5) {
  const bar = (x, y, bw, bh) => div().absolute().left(x).top(y).w(bw).h(bh).bg(color);
  const l = -out;
  const r = w + out;
  const t = -out;
  const b = h + out;
  return div().absolute().left(0).top(0).w(w).h(h).children([
    bar(l, t, arm, thick), bar(l, t, thick, arm),
    bar(r - arm, t, arm, thick), bar(r - thick, t, thick, arm),
    bar(l, b - thick, arm, thick), bar(l, b - arm, thick, arm),
    bar(r - arm, b - thick, arm, thick), bar(r - thick, b - arm, thick, arm),
  ]);
}

// A tile's colors for a status: flooded with the status color and dark text,
// or (no agent) navy with pale text. `stripes`: hazard bands' color, black on
// a tile that needs you, white on one that's working. `select`: the color the
// selection's marks take on it.
function tileStyle(status) {
  const color = STATUS_COLOR[status];
  if (!color) return { bg: C.panel, ink: C.ink, soft: C.inkDim, text: C.ink, bright: false, stripes: null, select: C.acid };
  const stripes = isAlarm(status) ? "#000000" : status === "working" ? "#ffffff" : null;
  return { bg: color, ink: C.navy, soft: "#05061fb0", text: C.navy, bright: true, stripes, select: color };
}

const tileStripes = (color) => hazardBands(TILE_WIDTH, STRIPE_BAND, color);
// Where a tile's screen starts, and how tall it may be: below the top band.
const screenTop = (style) => (style.stripes ? STRIPE_BAND + 6 : 9);
const screenRoom = (style) => TILE_HEIGHT - (style.stripes ? STRIPE_BAND * 2 + 12 : 18);

// Decoration that depends only on the window size, worked out once per size.
function backdropShapes(w, h) {
  const next = random(42);
  const boxes = Array.from({ length: 3 }, () => {
    const bw = 160 + Math.floor(next() * 220);
    const bh = 90 + Math.floor(next() * 140);
    return {
      x: Math.floor(next() * Math.max(1, w - bw - STREAK_WIDTH)),
      y: TOP_BAR + Math.floor(next() * Math.max(1, h - bh - TOP_BAR - KEY_BAR)),
      w: bw, h: bh,
    };
  });
  // Pixel-sorted streaks down the right edge: tall blocks in field blues.
  const shades = [C.fieldLo, C.fieldHi, C.panel, "#0f12c0", "#2a31e6", C.panelHi];
  const streaks = [];
  const streak = random(7);
  for (let x = 0; x < STREAK_WIDTH;) {
    const bw = 4 + Math.floor(streak() * 22);
    for (let y = 0; y < h;) {
      const bh = 40 + Math.floor(streak() * 260);
      streaks.push({ x, y, w: bw, h: bh, color: shades[Math.floor(streak() * shades.length)], rule: streak() < 0.35 });
      y += bh;
    }
    x += bw;
  }
  // The plus-grid: one text line per row.
  const GRID = 36;
  const SIZE = 11;
  const per = Math.max(1, Math.round(GRID / (SIZE * 0.6)));
  const line = ("+" + " ".repeat(per - 1)).repeat(Math.ceil(w / GRID) + 1);
  return { boxes, streaks, grid: { step: GRID, size: SIZE, line, rows: Math.ceil(h / GRID) + 1 } };
}

// ── The view ─────────────────────────────────────────────────────────────────

export default class TerminalMap extends View {
  init(options, cx) {
    this.controller = options?.controller ?? props()?.controller;
    this.probe = options?.probe ?? props()?.probe;
    this.handle = cx.focus_handle();
    // The full-screen layout's strip of counts: live data redraws it; it
    // also keeps split tabs zoomed (from render).
    if (this.controller || this.probe) return;

    // r: the workspace name field, made once and reused (it can't be made
    // in render).
    this.renameInput = InputState.new({ placeholder: "workspace name" });
    this.renameInput.on("submit", (_e, cx) => this.endRename(true, cx));
    // Losing focus (Tab moves it to the next tab stop) doesn't end a rename:
    // the field takes it back. Esc, or a click outside the field, cancels.
    this.renameInput.on("blur", (_e, cx) => {
      if (this.renaming) cx.timer.after(0, () => { if (this.renaming) this.renameInput.focus(); });
    });

    const current = focused();
    this.origin = current?.terminal;
    this.selected = current?.pane ?? panes().find((pane) => this.origin && pane.terminal === this.origin)?.pane;
    this.zoomPhase = this.origin && this.selected ? "waiting" : "done";
    this.screens = new Map(); // address -> plainScreen
    this.reading = new Set(); // addresses with a read in flight
    // address -> when its status last changed (ms), from `hc get` (the app's
    // terminals() keeps a stale status_ms), and the status word it was for.
    this.since = new Map();
    this.sinceFor = new Map();
    this.machineStates = new Map(); // machine name -> "connected" | "asleep" | ...
    this.width = 1080;
    this.height = 680;
    this.handle.focus();
    cx.timer.after(0, () => this.handle.focus());
    // Tab moves the keyboard to the next tab stop before the overview sees
    // the key (GPUI focus_next), onto something hidden behind it, and every
    // key after goes nowhere. There is no focus-lost event: check, and take
    // the keyboard back. Not while renaming (the name field has it), and not
    // after a key the overview doesn't use (it may have opened a dialog over
    // the map, which keeps the keyboard until focus comes back here).
    cx.timer.every(FOCUS_CHECK_MS, () => {
      if (this.handle.is_focused()) this.yielded = false;
      else if (!this.renaming && !this.yielded) this.handle.focus();
    });
    // `my-terminal-map.sub-down` / `.sub-up` (keys.json or `herdr-app do`)
    // step through the stack like ctrl-j / ctrl-k; `.close` closes the map.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        try {
          if (command === "sub-down" || command === "sub-up") this.stepSub(command === "sub-down" ? 1 : -1);
          else if (command === "close") closeOverlay(props().overlay);
        } catch (error) {
          console.log(`${NAME}: ${command}: ${error}`);
        }
        cx.notify();
      }
    });
    // Read the origin's screen at once: the zoom-out starts when it's there
    // (or after ZOOM_WAIT_MS without it).
    if (this.origin) this.visible = [this.origin];
    this.refresh(cx);
    cx.timer.after(ZOOM_WAIT_MS, (cx) => this.startZoom(cx));
    // Opened without the zoom-out (no focused terminal): glitch in at once.
    if (this.zoomPhase === "done") cx.timer.after(40, (cx) => this.glitch(cx));
    cx.timer.every(READ_EVERY_MS, (cx) => this.refresh(cx));
    this.refreshSlow(cx);
    cx.timer.every(SLOW_REFRESH, (cx) => this.refreshSlow(cx));
  }

  // Each machine's connection state (for the host labels).
  refreshSlow(cx) {
    cx.spawn(async (cx) => {
      try {
        const result = await exec("hc", ["machine", "ls", "--json"], { timeout: READ_TIMEOUT_MS });
        if (result.code === 0) {
          const states = new Map();
          for (const m of JSON.parse(result.stdout).machines ?? []) if (!m.temporary) states.set(m.name, m.state);
          this.machineStates = states;
        }
      } catch {}
      cx.notify();
    });
  }

  // Hosts herdr-core knows, from the last `hc machine ls`.
  extraMachines() {
    return [...(this.machineStates?.keys() ?? [])];
  }

  // A host's state for its header: null when connected and its layout ready.
  hostState(machine) {
    if (!machine) return null;
    const core = this.machineStates?.get(machine);
    if (core && core !== "connected") return String(core).replace(/_/g, " ");
    const layout = machines().find((m) => m.name === machine)?.layout;
    if (layout === "unavailable") return "unavailable";
    if (layout === "loading") return "loading";
    return null;
  }

  // Whether `machine` can take a new tab or workspace; if not, says why.
  canReach(machine) {
    const state = this.hostState(machine);
    if (reachable(state)) return true;
    notify({ title: `Can't reach ${machine}`, body: `It's ${state}: new terminals there need a connection.`, level: "warning" });
    return false;
  }

  // Where the selection is: the rows, the position, the row and its terminal.
  selection(rows = mapRows(this.extraMachines())) {
    const at = this.at(rows);
    const row = rows[at.row];
    return { rows, at, row, item: row?.terminals[at.col] };
  }

  ensureFullTerminal(cx) {
    if (this.zoomPending || !focusedSplit()) return;
    this.zoomPending = true;
    cx.timer.after(0, (cx) => {
      this.zoomPending = false;
      if (shared("layout") !== NAME) return;
      const pane = focusedSplit();
      if (pane) run("pane.zoom", { pane });
      cx.notify();
    });
  }

  // run() applies the command, but spaces()/panes() only show the result a
  // moment later: poll until `find` sees it.
  waitFor(cx, find, then, tries, timedOut) {
    const found = find();
    if (found) return then(found);
    if (tries > 0) cx.timer.after(25, (cx) => this.waitFor(cx, find, then, tries - 1, timedOut));
    else timedOut?.();
  }

  // Waits for something new that `command` makes (a tab or a space and its
  // first terminal), one at a time: a second add key while one is pending is
  // ignored, so both don't claim the same new tab.
  create(cx, command, args, find, then, what) {
    if (this.creating) return;
    this.creating = true;
    try {
      run(command, args);
    } catch (error) {
      this.creating = false;
      notify({ title: `No new ${what}`, body: String(error), level: "warning" });
      return;
    }
    this.waitFor(cx, find, (found) => {
      this.creating = false;
      then(found);
    }, NEW_WAIT_MS / 25, () => {
      this.creating = false;
      notify({ title: `No new ${what}`, body: `None showed up within ${NEW_WAIT_MS / 1000}s.`, level: "warning" });
    });
  }

  // Where the selection is. When it's gone (its terminal closed, or a host's
  // empty row that no longer exists), stay at the same row number rather
  // than jumping elsewhere, and select what's there now.
  at(rows) {
    const found = position(rows, this.selected, null);
    const lost = rows.length > 0 && selectionAt(rows, found) !== this.selected;
    if (!lost) return found;
    const fallback = this.lastRow != null
      ? { row: Math.min(this.lastRow, rows.length - 1), col: 0 }
      : position(rows, null, focused()?.space);
    this.selected = selectionAt(rows, fallback);
    return fallback;
  }

  // tab.move / space.move take the final position (1 = first). `k` is the
  // anchor's position among the others, so k puts the new one just before
  // it and k + 1 just after it.
  targetIndex(ids, anchor, created, after) {
    const k = ids.filter((id) => id !== created).indexOf(anchor) + 1;
    return after ? k + 1 : k;
  }

  // a / i: new terminal in its own tab, right after / before the selected
  // terminal's tab in the same space; A / I: last / first in that space.
  // Then focused. `where`: "after" | "before" | "last" | "first".
  addTerminal(row, item, where, cx) {
    const space = row?.info;
    if (!space || !item || !this.canReach(row.machine)) return;
    const before = new Set(space.tabs.map((tab) => tab.id));
    this.create(cx, "tab.new", { space: space.id, ...(item.cwd ? { folder: item.cwd } : {}) }, () => {
      const tabs = spaces().find((s) => s.id === space.id)?.tabs ?? [];
      const tab = tabs.find((tab) => !before.has(tab.id));
      const pane = tab && panes().find((pane) => pane.tab === tab.id && pane.terminal);
      return pane && { tabs, tab, pane };
    }, ({ tabs, tab, pane }) => {
      const ids = tabs.map((tab) => tab.id);
      const index = where === "first" ? 1
        : where === "last" ? ids.length
        : this.targetIndex(ids, item.tab, tab.id, where === "after");
      run("tab.move", { id: tab.id, index });
      this.openTerminal(pane);
    }, "terminal");
  }

  // o / O: new workspace right below / above the selected one.
  addSpace(row, item, below, cx) {
    const space = row?.info;
    if (!space) return;
    this.newSpace(space.machine ?? null, item?.cwd, cx, (created, all) => {
      // Herdr's own order (the sidebar): a position among all spaces.
      const ids = all.map((s) => s.id);
      run("space.move", { id: created.id, index: this.targetIndex(ids, space.id, created.id, below) });
      // The overview's order: right below / above it, whatever host sits around.
      placeInOrder(created.id, (order) => order.indexOf(space.id) + (below ? 1 : 0));
    });
  }

  // H / L: move the selected terminal one place left / right in its
  // workspace. Next to a terminal of the same tab (a split), the two swap
  // places; otherwise its whole tab moves past the neighbouring tab.
  shiftTerminal(direction, cx) {
    const { at, row, item } = this.selection();
    const other = row?.terminals[at.col + (direction === "left" ? -1 : 1)];
    if (!item || !other) return;
    if (other.tab === item.tab) {
      run("pane.swap", { pane: item.pane, target: other.pane });
    } else {
      const tabs = row.info.tabs.map((tab) => tab.id);
      run("tab.move", { id: item.tab, index: tabs.indexOf(other.tab) + 1 });
    }
    cx.notify();
  }

  // J / K: move the selected workspace one row down / up in the overview,
  // past a workspace of any host (the host headers follow).
  shiftWorkspace(direction, cx) {
    // A host's empty row has no workspace to move (and position() would fall
    // back to the focused workspace).
    if (isHostKey(this.selected)) return;
    const { rows, at, row } = this.selection(mapRows(this.extraMachines()).filter((r) => !r.empty));
    const other = rows[at.row + (direction === "up" ? -1 : 1)];
    if (!row || !other) return;
    placeInOrder(row.space, (order) => order.indexOf(other.space) + (direction === "down" ? 1 : 0));
    this.zoomPhase = "done";
    this.glitch(cx);
  }

  // A new workspace on `machine` (null: this computer), in `folder` or that
  // machine's home; then `place(created, allSpaces)` and open its terminal.
  // An unreachable host can't take one: say so instead of waiting.
  newSpace(machine, folder, cx, place) {
    if (!this.canReach(machine)) return;
    const before = new Set(spaces().map((space) => space.id));
    this.create(cx, "space.new", { machine: machine ?? "", ...(folder ? { folder } : {}) }, () => {
      const all = spaces();
      const created = all.find((space) => !before.has(space.id));
      const tabs = new Set(created?.tabs.map((tab) => tab.id));
      const pane = created && panes().find((pane) => tabs.has(pane.tab) && pane.terminal);
      return pane && { all, created, pane };
    }, ({ all, created, pane }) => {
      if (place) {
        place(created, all);
      } else {
        // From a host's empty row: after that host's last workspace in the
        // overview's order, else at the bottom.
        const hostOf = new Map(all.map((space) => [space.id, space.machine ?? null]));
        placeInOrder(created.id, (order) => {
          const last = order.findLastIndex((id) => hostOf.get(id) === machine);
          return last >= 0 ? last + 1 : order.length;
        });
      }
      this.openTerminal(pane);
    }, "workspace");
  }

  // x: close the selected terminal; the selection moves to its neighbour.
  // The workspace's last terminal tile closes the workspace. Herdr would ask
  // in a dialog, which takes the keyboard from the overview and never gives
  // it back; so the overview asks itself: the first x marks the tile, a
  // second x closes it (any other key cancels).
  closeTerminal(cx) {
    const { rows, at, row, item } = this.selection();
    if (!item) return;
    const next = row.terminals[at.col + 1] ?? row.terminals[at.col - 1];
    // By terminal tiles, not panes: a mod pane beside it (a viewer) isn't one.
    const lastOfSpace = !next;
    if (lastOfSpace && this.pendingClose !== item.pane) {
      this.pendingClose = item.pane;
      cx.notify();
      return;
    }
    this.pendingClose = null;
    if (lastOfSpace) return this.removeSpace(rows, at, cx);
    this.zoomPhase = "done";
    this.selected = next.pane;
    run("pane.close", { pane: item.pane });
    this.keepKeyboard(cx);
    cx.notify();
  }

  // d d: close the selected workspace, all its terminals. The first d marks
  // its row, a second d closes it; any other key cancels.
  closeWorkspace(cx) {
    const { rows, at, row } = this.selection();
    if (!row || row.empty) return;
    if (this.pendingSpace !== row.space) {
      this.pendingSpace = row.space;
      cx.notify();
      return;
    }
    this.pendingSpace = null;
    this.removeSpace(rows, at, cx);
  }

  // Closes the workspace at `at` (confirmed: the overview asked already) and
  // selects a workspace below (else above), whatever its host; with none
  // left, a host's empty row.
  removeSpace(rows, at, cx) {
    const row = rows[at.row];
    const others = rows.filter((r) => r !== row);
    const below = rows.slice(at.row + 1).find((r) => !r.empty);
    const above = rows.slice(0, at.row).reverse().find((r) => !r.empty);
    const near = below ?? above ?? others[0];
    this.zoomPhase = "done";
    this.selected = near
      ? selectionAt(others, { row: others.indexOf(near), col: Math.min(at.col, Math.max(0, near.terminals.length - 1)) })
      : hostKey(row.machine);
    run("space.close", { id: row.space, confirmed: true });
    this.keepKeyboard(cx);
    this.glitch(cx);
  }

  // Closing the focused workspace makes Herdr focus another one, and its
  // terminal can take the keyboard from the overview: take it back.
  keepKeyboard(cx) {
    if (this.renaming) return;
    this.yielded = false;
    for (const ms of [0, 60, 200]) cx.timer.after(ms, () => { if (!this.renaming) this.handle.focus(); });
  }

  openTerminal(item) {
    closeOverlay(props().overlay);
    if (!item) return;
    if (shared("layout") !== NAME) run("layout.switch", { name: NAME });
    run("pane.focus", { pane: item.pane });
  }

  // r: rename the selected workspace in place, in its label on the left.
  // Enter saves (empty: Herdr's own name again), Esc or clicking away cancels.
  startRename(cx) {
    const { row } = this.selection();
    if (!row || row.empty) return;
    const name = row.info.named ? row.name : "";
    this.renaming = row.space;
    this.renameInput.set_value(name);
    this.renameInput.set_selected_range({ start: 0, end: name.length });
    this.renameInput.focus();
    cx.notify();
  }

  endRename(save, cx) {
    if (!this.renaming) return;
    if (save) {
      run("space.rename", { id: this.renaming, name: this.renameInput.value().trim() });
      this.glitch(cx);
    }
    this.renaming = null;
    // The Enter / Esc that ended it may still reach overviewKey: ignore it.
    this.renameJustEnded = true;
    cx.timer.after(0, () => { this.renameJustEnded = false; });
    this.handle.focus();
    cx.notify();
  }

  overviewKey(event, cx) {
    const key = event.keystroke;
    // Tab / shift-tab would move the keyboard off the overview (to nothing
    // that shows), leaving it stuck until ctrl-esc: swallow them.
    if (key === "tab" || key === "shift-tab") {
      cx.stop_propagation();
      this.keepKeyboard(cx);
      return;
    }
    if (this.renaming || this.renameJustEnded) {
      // Typing goes to the name field; only Esc is the overview's.
      if (key === "escape") {
        this.endRename(false, cx);
        cx.stop_propagation();
      }
      return;
    }
    const pending = this.pendingClose ? "x" : this.pendingSpace ? "d" : null;
    if (pending && key !== pending) {
      // Any other key cancels "x / d again to close workspace"; Esc only that.
      this.pendingClose = null;
      this.pendingSpace = null;
      cx.notify();
      if (key === "escape") return cx.stop_propagation();
    }
    // ctrl-j / ctrl-k: down into the selected terminal's sub-agents and back
    // up; enter peeks at the one in front. Esc leaves the stack (not the
    // map); any other key leaves it and does what it does.
    if (key === "ctrl-j" || key === "ctrl-k") {
      this.stepSub(key === "ctrl-j" ? 1 : -1);
      cx.notify();
      return cx.stop_propagation();
    }
    if (this.subSel) {
      const front = this.frontSub(this.selection().item);
      if (key === "enter" && front) {
        this.peekSub(front.k);
        return cx.stop_propagation();
      }
      this.subSel = null;
      cx.notify();
      if (key === "escape") return cx.stop_propagation();
    }
    if (key === "escape") {
      closeOverlay(props().overlay);
    } else if (Object.hasOwn(ADD_KEYS, key) || key === "enter") {
      const { row, item } = this.selection();
      const where = ADD_KEYS[key];
      // A host's empty row: any add key or enter makes its first workspace.
      if (row?.empty) this.newSpace(row.machine, null, cx);
      else if (key === "enter") this.openTerminal(item);
      else if (where === "below" || where === "above") this.addSpace(row, item, where === "below", cx);
      else this.addTerminal(row, item, where, cx);
    } else if (Object.hasOwn(MOVE_KEYS, key)) {
      const direction = MOVE_KEYS[key];
      if (direction === "left" || direction === "right") this.shiftTerminal(direction, cx);
      else this.shiftWorkspace(direction, cx);
    } else if (key === "x") {
      this.closeTerminal(cx);
    } else if (key === "d") {
      this.closeWorkspace(cx);
    } else if (key === "r") {
      this.startRename(cx);
    } else if (Object.hasOwn(DIRECTIONS, key)) {
      const { rows, at } = this.selection();
      const preferred = this.preferredColumn ?? at.col;
      this.zoomPhase = "done";
      const direction = DIRECTIONS[key];
      const next = step(rows, at, direction, preferred);
      this.selected = selectionAt(rows, next);
      this.preferredColumn = direction === "left" || direction === "right" ? next.col : preferred;
      cx.notify();
    } else {
      // Not the overview's key: it may open a dialog over the map (the
      // palette, help), which then keeps the keyboard.
      this.yielded = true;
      return;
    }
    cx.stop_propagation();
  }

  // The sub-agent in front of `item`'s tile: { k, index, subs }, or null.
  // Remembered by address (an earlier one may end); if it ended itself, the
  // one now at its place.
  frontSub(item, children = subAgentsByParent()) {
    if (!this.subSel || !item || item.pane !== this.subSel.pane) return null;
    const subs = stackOf(children, item.terminal);
    if (subs.length === 0) return null;
    const found = subs.findIndex((k) => k.address === this.subSel.address);
    const index = found >= 0 ? found : Math.min(this.subSel.index, subs.length - 1);
    return { k: subs[index], index, subs };
  }

  // Move down (+1) or up (-1) the stack; above the first layer is the parent.
  stepSub(delta) {
    const { item } = this.selection();
    if (!item) return;
    const subs = stackOf(subAgentsByParent(), item.terminal);
    if (subs.length === 0) return;
    const index = (this.frontSub(item)?.index ?? -1) + delta;
    if (index < 0) {
      this.subSel = null;
      return;
    }
    const n = Math.min(index, subs.length - 1);
    this.subSel = { pane: item.pane, address: subs[n].address, index: n };
  }

  // A sub-agent has no pane: show it in Herdr's peek over its parent's tab.
  peekSub(k) {
    closeOverlay(props().overlay);
    run("terminal.peek", { terminal: k.address });
  }

  startZoom(cx) {
    if (this.zoomPhase !== "waiting") return;
    this.zoomPhase = "full";
    cx.notify();
    // Submit the full-size frame before changing the native motion targets.
    cx.timer.after(32, (cx) => {
      if (this.zoomPhase !== "full") return;
      this.zoomPhase = "shrinking";
      cx.notify();
      cx.timer.after(ZOOM.duration + 20, (cx) => {
        this.zoomPhase = "done";
        this.glitch(cx);
      });
    });
  }

  // Reads the screens of the visible terminals, each on its own (one slow
  // or sleeping machine doesn't hold the others; down hosts are skipped),
  // and redraws when a screen changed. A terminal's time in status is asked
  // for only when its status word changes.
  refresh(cx) {
    for (const address of this.visible ?? []) {
      if (this.reading.has(address) || !reachable(this.hostState(machineOf(address)))) continue;
      this.reading.add(address);
      cx.spawn(async (cx) => {
        try {
          const result = await exec("hc", ["read", address, "--json", "--lines", "0"], { timeout: READ_TIMEOUT_MS });
          if (result.code !== 0) return;
          const raw = JSON.parse(result.stdout).text;
          if (this.screens.get(address)?.raw === raw) return;
          this.screens.set(address, plainScreen(raw));
          if (address === this.origin) this.startZoom(cx);
          cx.notify();
        } catch {
          // Timed out or unreachable: keep the last screen.
        } finally {
          this.reading.delete(address);
        }
      });
    }
    for (const [address, key] of this.statusWords ?? []) {
      if (!key || this.sinceFor.get(address) === key) continue;
      if (!reachable(this.hostState(machineOf(address)))) continue;
      this.sinceFor.set(address, key);
      // Not the old status's age while the new one is asked for.
      this.since.delete(address);
      cx.spawn(async (cx) => {
        try {
          const result = await exec("hc", ["get", address, "--json"], { timeout: READ_TIMEOUT_MS });
          if (result.code !== 0) throw new Error(`hc get: ${result.code}`);
          // A reply for a status that has changed since is out of date.
          if (this.sinceFor.get(address) !== key) return;
          this.since.set(address, JSON.parse(result.stdout).status_ms ?? null);
          cx.notify();
        } catch {
          if (this.sinceFor.get(address) === key) this.sinceFor.delete(address);
        }
      });
    }
  }

  // Redraws when the soonest "time in status" shown changes (every second
  // while one is under a minute, else every minute or less often).
  scheduleTick(ages, cx) {
    if (ages.length === 0) return;
    const at = Date.now() + Math.min(...ages.map(untilNextDuration)) + 20;
    if (this.tickAt && this.tickAt <= at) return;
    this.tickAt = at;
    cx.timer.after(at - Date.now(), (cx) => {
      if (this.tickAt !== at) return;
      this.tickAt = null;
      cx.notify();
    });
  }

  // The window's size for my-toast, once it stops changing.
  recordWindowSoon(size, cx) {
    this.pendingWindow = { ...this.pendingWindow, ...size };
    if (this.recordingWindow) return;
    this.recordingWindow = true;
    cx.timer.after(RECORD_WINDOW_MS, () => {
      this.recordingWindow = false;
      const old = shared(WINDOW_KEY) ?? {};
      const next = { ...old, ...this.pendingWindow };
      this.pendingWindow = null;
      if (["width", "height", "widthFor"].some((k) => next[k] !== old[k])) setShared(WINDOW_KEY, next);
    });
  }

  // A screen as one block of text, scaled to fit `width` × `height`.
  screenText(screen, width, height, maxSize, color) {
    if (!screen) return div();
    const fontSize = Math.min(maxSize, (width - 19) / (screen.columns * 0.62), (height - 19) / (Math.max(20, screen.lines) * 1.24));
    return div().flex_none().overflow_hidden()
      .w(screen.columns * fontSize * 0.62).h(screen.lines * fontSize * 1.24)
      .font_family(this.font).text_color(color).text_size(fontSize)
      .line_height(1.24) // a multiple of the font size, not px
      .whitespace_nowrap().child(screen.text);
  }

  // A tile-sized box at `col` / `row`, `offset` px down-right.
  tileBox(col, row, offset = 0) {
    return div().absolute().left(tileLeft(col) + offset).top(this.tops[row] + offset).w(TILE_WIDTH).h(TILE_HEIGHT);
  }

  // A tile's screen, below its top stripe band if it has one.
  previewScreen(screen, style) {
    return div().absolute().top(screenTop(style)).left(10)
      .child(this.screenText(screen, TILE_WIDTH, screenRoom(style), PREVIEW_TEXT_MAX, style.text));
  }

  // A full tile (a terminal, or a sub-agent in front): its status color, its
  // screen, its stripe bands.
  tileFace(id, col, row, style, screen) {
    return panned(this.tileBox(col, row).id(id)).overflow_hidden().bg(style.bg)
      .child(this.previewScreen(screen, style))
      .when(Boolean(style.stripes), (el) => el.child(tileStripes(style.stripes)));
  }

  // Bottom-right of a tile, on the tile's own color: an icon, a name, extra
  // bits, and a code in a dark block.
  tag(style, { icon = null, name, extras = [], code }) {
    return h_flex().absolute().right(0).bottom(style.stripes ? STRIPE_BAND : 3).h(18).pl(6).gap(6).items_center().bg(style.bg)
      .when(Boolean(icon), (el) => el.child(icon))
      .child(display(name, 8, style.ink).max_w(160).truncate())
      .children(extras)
      .child(div().h_full().px(6).flex().items_center().bg(style.bright ? C.navy : C.fieldLo)
        .child(data(code, 10, style.bright ? style.bg : C.inkDim)));
  }

  // A terminal's tag: its program, time in status, sub-agents, its code.
  tileTag(item, k, subs, tab, code, style) {
    const program = item.program;
    const name = tab?.named ? tab.name
      : ((program?.agent || program?.shell) && program.name) || item.title || program?.name || "shell";
    const since = this.since.get(item.terminal);
    const subsBlocked = subs.filter((s) => isAlarm(subStatus(s))).length;
    const extras = [];
    if (statusOf(item, k) && since) extras.push(data(duration(Date.now() - since), 10, style.soft));
    if (subs.length > 0) {
      extras.push(div().px(4).bg(subsBlocked ? C.navy : "#05061f30")
        .child(data(subsBlocked ? `+${subs.length}·${subsBlocked}!` : `+${subs.length}`, 10, subsBlocked ? NEEDS_YOU : style.ink)));
    }
    return this.tag(style, { icon: programIcon(program, 11, style.ink), name, extras, code });
  }

  // A terminal's tile, flooded with its status color (needs you red, working
  // lime, done cyan, idle pale; no agent: navy), its screen on it, a tag
  // bottom-right, the close marks while x / d d wait for a second press.
  preview(item, col, row, selected, ctx) {
    const k = ctx.terms.get(item.terminal);
    const style = tileStyle(statusOf(item, k));
    const subs = ctx.children.get(item.terminal) ?? [];
    const space = this.rowsNow[row]?.space;
    return this.tileFace(item.pane, col, row, style, this.screens.get(item.terminal))
      .when(!selected && !style.bright, (el) => el.border(1).border_color(C.line))
      .cursor_pointer().on_click(() => this.openTerminal(item))
      // A thin barcode along the bottom edge (under no stripe band).
      .when(!style.stripes, (el) => el.child(div().absolute().left(0).bottom(0)
        .child(barcode(TILE_WIDTH, 3, style.bright ? "#05061f66" : C.panelHi, hashOf(item.pane)))))
      .child(this.tileTag(item, k, subs, ctx.tabs.get(item.tab), this.tileCode(row, col), style))
      .when(this.pendingClose === item.pane, (el) => el.child(this.closeMark(
        "close workspace?", "x again: close · its last terminal · any other key cancels")))
      // d d: every tile of the workspace marked; the selected one says why.
      .when(Boolean(this.pendingSpace) && this.pendingSpace === space, (el) => el.child(selected
        ? this.closeMark("close workspace?",
          `d again: close all ${this.rowsNow[row].terminals.length} terminals · any other key cancels`)
        : hazardBands(TILE_WIDTH, 36, NEEDS_YOU, "#05061fcc")));
  }

  // A sub-agent in front, in its parent's place, tagged with its depth.
  subTile(front, col, row) {
    const { k, index, subs } = front;
    const style = tileStyle(subStatus(k));
    return this.tileFace(`sub-${k.address}`, col, row, style, this.screens.get(k.address))
      .cursor_pointer().on_click(() => this.peekSub(k))
      .child(this.tag(style, {
        name: subName(k),
        extras: [data(`layer ${index + 1}/${subs.length}`, 10, style.soft)],
        code: `↳ ${k.address}`,
      }));
  }

  // One layer that isn't in front: a see-through rectangle in its status
  // color, `offset` px from the tile (down-right: deeper, up-left: above the
  // one in front). Same id as the layer's full tile, so it slides when the
  // front layer changes. Blocked or erroring ones pulse.
  layerFrame(id, col, row, offset, status) {
    return panned(this.tileBox(col, row, offset).id(id)).bg(`${tileStyle(status).select}59`)
      .when(isAlarm(status), (el) => pulse(el, 0.35, 700));
  }

  // "02.3": workspace number and terminal number.
  tileCode(row, col) {
    return `${pad2(this.numbers[row])}.${col + 1}`;
  }

  // Over a tile marked for closing: hazard bands top and bottom, dark, the
  // question big and red.
  closeMark(title, detail) {
    return hazardBands(TILE_WIDTH, 48, NEEDS_YOU, "#05061fe6")
      .child(v_flex().absolute().left(0).top(0).size_full().items_center().justify_center().gap(10)
        .child(pulse(svg(`${ART}/quatrefoil-x.svg`).size(34).text_color(NEEDS_YOU).id("close-mark-icon"), 0.35, 600))
        .child(display(title, 17, NEEDS_YOU))
        .child(data(detail, 10.5, C.ink)));
  }

  // Left of its row, level with its tiles: a big faint number, the name in
  // the display face, a data line (terminals, host). Selected: acid, with a
  // bar above and a barcode below.
  workspaceLabel(workspace, row, selected) {
    const center = this.tops[row] + TILE_HEIGHT / 2;
    const meta = `${pad2(workspace.terminals.length)} TERM · ${workspace.machine ?? "LOCAL"}`;
    const numeral = div().absolute().left(PADDING - 4).top(center - 92)
      .font_family(DISPLAY).text_size(64).whitespace_nowrap()
      .text_color(selected ? "#19f58a40" : C.fieldHi).child(pad2(this.numbers[row]));
    const label = div().id(`ws-${workspace.space}`).absolute().left(0).top(0).child(numeral);

    if (this.renaming === workspace.space) {
      const FIELD_HEIGHT = 32;
      return label.child(v_flex().id("rename-field").absolute().left(PADDING - 6).top(center - FIELD_HEIGHT / 2 - 10)
        // A click in the field stays there (the overview's own click cancels).
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .w(LABEL_WIDTH + 6).gap(5)
        .child(data("rename //", 10, C.acid, true))
        .child(Input.new(this.renameInput).h(FIELD_HEIGHT).px(8)
          .border_2().border_color(C.acid).bg(C.navy)
          .font_family(DISPLAY).text_size(13).text_color(C.acid))
        .child(data(`enter saves · esc cancels${workspace.info.named ? "" : ` · empty: ${workspace.name}`}`, 9.5, C.inkDim)));
    }

    return label.child(v_flex().absolute().left(PADDING).top(center - 26).w(LABEL_WIDTH).gap(6)
      .child(div().w(selected ? 46 : 22).h(selected ? 5 : 2).bg(selected ? C.acid : C.line))
      .child(display(workspace.name, selected ? 15 : 13, selected ? C.acid : C.ink).truncate())
      .child(data(meta, 10, selected ? C.ink : C.inkDim).truncate())
      .when(selected, (el) => el.child(barcode(LABEL_WIDTH - 20, 10, C.acid, hashOf(workspace.space)))));
  }

  // Above each block of a host's workspaces, across the screen: its number,
  // the name big, a rule, how many workspaces in the block, and its state
  // (hazard stripes when it's down).
  hostHeader(host) {
    const state = this.hostState(host.machine);
    const down = !reachable(state);
    const color = down ? NEEDS_YOU : C.ink;
    const id = `${host.machine ?? ""}:${host.block}`;
    return h_flex().id(`host:${id}`).absolute().left(PADDING).top(host.top + 8)
      .w(this.width - PADDING * 2 - STREAK_WIDTH).h(HOST_HEADER - 18).gap(10).items_center()
      .child(div().h_full().px(8).flex().items_center().flex_none().bg(down ? NEEDS_YOU : C.ink)
        .child(data(`HST.${pad2(host.number)}`, 11, C.navy)))
      .child(svg(`${ART}/quatrefoil.svg`).size(18).flex_none().text_color(color))
      .child(display(host.machine ?? "this computer", 17, color).flex_none())
      .child(v_flex().flex_1().min_w(20).gap(3)
        .child(div().h(1).w_full().bg(down ? NEEDS_YOU : C.line))
        .child(div().h(4).w(60).bg(down ? NEEDS_YOU : C.line)))
      .child(data(`${pad2(host.count)} WS`, 11, C.inkDim, true).flex_none())
      .child(down
        ? h_flex().flex_none().gap(6).items_center()
          .child(hazard(60, 14, NEEDS_YOU))
          .child(pulse(data(state, 11, NEEDS_YOU, true).id(`host-state:${id}`), 0.4, 900))
        : state === "loading"
          ? pulse(data("linking", 11, C.lime, true).flex_none().id(`host-load:${id}`), 0.3, 500)
          : h_flex().flex_none().gap(6).items_center()
            .child(div().size(7).bg(C.acid))
            .child(data("online", 11, C.acid, true)));
  }

  // A host's row when it has no workspaces: a plus-grid panel, what o /
  // enter / a click does, or (host down) hazard stripes and why not.
  emptyRow(row, index, selected) {
    const state = this.hostState(row.machine);
    const up = reachable(state);
    const accent = up ? (selected ? C.acid : C.inkDim) : NEEDS_YOU;
    const w = TILE_WIDTH;
    const h = EMPTY_ROW_HEIGHT;
    const gridLine = "+ ".repeat(Math.ceil(w / 10));
    return div().id(`empty:${row.machine ?? ""}`).absolute().left(tileLeft(0)).top(this.tops[index]).w(w).h(h)
      .when(selected, (el) => el.child(focusShadow(accent)))
      .child(div().absolute().left(0).top(0).size_full().overflow_hidden()
        .bg(C.panel).border(selected ? 2 : 1).border_color(selected ? accent : C.line)
        .child(div().absolute().left(0).top(0).size_full().font_family(MONO).text_size(9)
          .line_height(16 / 9).text_color(selected ? "#19f58a30" : "#5a62ff40").whitespace_nowrap()
          .child(Array.from({ length: Math.ceil(h / 16) }, () => gridLine).join("\n")))
        .when(!up, (el) => el.child(hazardBands(w, 6, NEEDS_YOU)))
        .child(h_flex().absolute().left(0).top(0).size_full().px(16).gap(12).items_center()
          .when(up, (el) => el.id(`empty-new:${row.machine ?? ""}`).cursor_pointer()
            .on_click((_e, cx) => this.newSpace(row.machine, null, cx)))
          .child(svg(`${ART}/${up ? "quatrefoil-plus" : "quatrefoil-x"}.svg`).size(26).flex_none().text_color(accent))
          .child(v_flex().gap(4).min_w(0)
            .child(display("no workspaces", 12, up ? (selected ? C.acid : C.ink) : NEEDS_YOU))
            .child(data(up ? "o / enter / click — initialise" : `${state} — none until it's back`, 10, C.inkDim).truncate()))))
      .when(selected, (el) => el.child(brackets(w, h, accent)));
  }

  // Right, one per line, right-aligned: a title block, then "2 NEEDS YOU",
  // each blocked agent ("Claude · ws/1", up to BLOCKED_NAMED, then "+N more"),
  // working, done, idle, total.
  summaryLines() {
    const { counts, blocked, total } = summary();
    const line = (text, color) => data(text, 11, color).h(TOP_LINE_HEIGHT).flex().items_center();
    const count = (status) => {
      const n = counts[status];
      const color = n ? STATUS_COLOR[status] : C.inkFaint;
      return h_flex().h(TOP_LINE_HEIGHT).gap(7).items_center()
        .child(data(`${pad2(n)} ${status}`, 11, color, true))
        .child(div().size(7).flex_none().bg(color));
    };

    return v_flex().id("terminal-map-summary").absolute().right(PADDING + STREAK_WIDTH).top(PADDING / 2).items_end().gap(1)
      .child(h_flex().gap(8).items_center().mb(4)
        .child(ticker("sys-code", ["sys.7f1", "sys.a03", "sys.c4e", "sys.09b", "sys.e62", "sys.31d"], 140, 10, C.inkDim))
        .child(display("terminal map", 15, C.ink))
        .child(div().px(6).py(2).bg(C.ink).child(data("2999", 11, C.navy))))
      .child(h_flex().h(TOP_LINE_HEIGHT + 2).gap(7).items_center()
        .child(display(`${counts.blocked} needs you`, 11, counts.blocked ? NEEDS_YOU : C.inkFaint)
          .id("needs-you-count").when(counts.blocked > 0, (el) => pulse(el, 0.45, 800)))
        .child(counts.blocked > 0 ? hazard(34, 12, NEEDS_YOU) : div().size(7).bg(C.inkFaint)))
      .children(blocked.slice(0, BLOCKED_NAMED).map((a) => line(`${agentLabel(a)} ‹`, NEEDS_YOU).pr(13)))
      .when(blocked.length > BLOCKED_NAMED, (el) => el.child(
        line(`+${blocked.length - BLOCKED_NAMED} more`, NEEDS_YOU).pr(13)))
      .children(STATUS_ORDER.slice(1).map(count))
      .child(data(`${pad2(total)} agents total`, 10, C.inkDim, true).h(TOP_LINE_HEIGHT).flex().items_center());
  }

  // Left: the selected tile's code, its folder and branch, over a barcode.
  selectedLines(item, row, col, front) {
    const line = (label, icon, text) => h_flex().h(TOP_LINE_HEIGHT + 2).gap(8).items_center()
      .child(div().w(54).px(4).bg(C.fieldLo).child(data(label, 10, C.inkDim)))
      .child(svg(`${ICONS}/${icon}.svg`).size(12).flex_none().text_color(C.acid))
      .child(data(text, 11, C.ink).max_w(420).truncate());
    const code = item ? `${this.tileCode(row, col)}${front ? ` ↳ ${front.index + 1}` : ""}` : "--.-";

    return v_flex().id("terminal-map-selected").absolute().left(PADDING).top(PADDING / 2).items_start().gap(2)
      .child(h_flex().gap(8).items_center().mb(4)
        .child(div().px(6).py(2).bg(C.acid).child(data(code, 11, C.navy)))
        .child(data("// selected", 10, C.inkDim, true)))
      .when(Boolean(item?.cwd), (el) => el.child(line("DIR", "folder", shortPath(item.cwd))))
      .when(Boolean(item?.branch), (el) => el.child(line("BRANCH", "git-branch", item.branch)))
      .child(div().mt(4).child(barcode(200, 8, C.ink, hashOf(item?.pane ?? "none"))));
  }

  // The bottom: a dark strip under a hairline, the keys as readouts (key in
  // the wide face, what it does in faint tracked mono) between thin dividers;
  // one acid block leads, a ticking code and a faint barcode end.
  keyBar() {
    const keys = [
      ["hjkl", "move"], ["⇧hjkl", "reorder"], ["enter", "open"], ["o / O", "new ws"],
      ["a / i", "new term"], ["r", "rename"], ["x", "close"], ["dd", "close ws"], ["^j / ^k", "subagents"], ["esc", "exit"],
    ];
    const items = keys.flatMap(([key, what], i) => [
      ...(i > 0 ? [div().w(1).h(12).flex_none().bg(C.line)] : []),
      h_flex().gap(7).items_center().flex_none()
        .child(display(key, 9, C.ink))
        .child(data(what, 9.5, C.inkFaint, true)),
    ]);
    return div().id("terminal-map-keys").absolute().left(0).bottom(0).w(this.width).h(KEY_BAR + 6)
      // Hairline across, a short thick acid bar riding on it at the left.
      .child(div().absolute().left(0).top(5).w(this.width).h(1).bg(C.line))
      .child(div().absolute().left(PADDING).top(3).w(120).h(3).bg(C.acid))
      .child(div().absolute().left(PADDING + 128).top(4).w(28).h(2).bg(C.line))
      .child(h_flex().absolute().left(0).bottom(0).w(this.width).h(KEY_BAR).pl(PADDING).pr(PADDING + STREAK_WIDTH)
        .gap(14).items_center().bg("#05061fd9")
        .child(h_flex().h(16).px(6).gap(5).items_center().flex_none().bg(C.acid)
          .child(div().size(5).bg(C.navy))
          .child(data("input", 9.5, C.navy, true)))
        .children(items)
        .child(div().flex_1())
        .child(ticker("key-bar-code", ["0x2999.A1", "0x2999.A2", "0x2999.B7", "0x2999.C4"], 260, 9.5, C.inkFaint))
        .child(barcode(90, 10, C.inkFaint, 1999)));
  }

  // The flooded field behind everything: a plus-grid, faint outline boxes
  // with an X (placeholder frames), and the streaked right edge. The shapes
  // are worked out once per window size.
  backdrop() {
    const w = this.width;
    const h = this.height;
    if (this.backdropFor !== `${w}x${h}`) {
      this.backdropFor = `${w}x${h}`;
      this.backdropShapes = backdropShapes(w, h);
    }
    const { boxes, streaks, grid } = this.backdropShapes;
    return div().id("terminal-map-backdrop").absolute().left(0).top(0).size_full()
      .child(div().absolute().left(0).top(0).w(w).h(h).overflow_hidden()
        .font_family(MONO).text_size(grid.size).line_height(grid.step / grid.size).text_color("#6a72ff66")
        .whitespace_nowrap().child(Array.from({ length: grid.rows }, () => grid.line).join("\n")))
      .children(boxes.map((box) => div().absolute().left(box.x).top(box.y).w(box.w).h(box.h)
        .border(1).border_color("#5a62ff55")
        .child(svg(`${ART}/cross.svg`).absolute().left(0).top(0).w(box.w).h(box.h).text_color("#5a62ff40"))))
      .child(div().absolute().left(w - STREAK_WIDTH).top(0).w(STREAK_WIDTH).h(h).overflow_hidden()
        .children(streaks.map((s) => div().absolute().left(s.x).top(s.y).w(s.w).h(s.h).bg(s.color)
          .when(s.rule, (el) => el.border_l(1).border_color(C.line)))))
      // A thin rule down the label column's edge.
      .child(div().absolute().left(LABEL_COLUMN - GAP / 2 - 2).top(TOP_BAR).w(1).h(h - TOP_BAR).bg("#5a62ff66"));
  }

  // A burst of misregistered slices over the screen for a moment: on open,
  // and when a workspace closes, moves or is renamed.
  glitch(cx) {
    const seed = Math.floor(Math.random() * 1e9);
    this.glitchSeed = seed;
    cx.notify();
    cx.timer.after(150, (cx) => {
      if (this.glitchSeed !== seed) return;
      this.glitchSeed = null;
      cx.notify();
    });
  }

  glitchLayer() {
    const next = random(this.glitchSeed);
    const colors = [C.acid, C.magenta, C.cyan, C.fieldHi, C.violet, C.panel];
    const slices = Array.from({ length: 7 + Math.floor(next() * 6) }, () => {
      const top = Math.floor(next() * this.height);
      const h = 2 + Math.floor(next() * (next() < 0.3 ? 46 : 10));
      const left = Math.floor((next() - 0.5) * 80);
      return div().absolute().left(left).top(top).w(this.width).h(h)
        .bg(colors[Math.floor(next() * colors.length)]).opacity(0.25 + next() * 0.5);
    });
    return div().id("terminal-map-glitch").absolute().left(0).top(0).size_full().children(slices);
  }

  // The focused terminal at full size shrinking into its tile on open.
  zoomingTerminal(at, style, t) {
    const shrinking = this.zoomPhase === "shrinking";
    const screen = this.screens.get(this.origin);
    const left = tileLeft(at.col) - this.cameraX;
    const top = this.tops[at.row] - this.cameraY;

    return div().id("terminal-map-zoom").absolute()
      .left(shrinking ? left : 0).top(shrinking ? top : 0)
      .w(shrinking ? TILE_WIDTH : this.width).h(shrinking ? TILE_HEIGHT : this.height)
      .transition("left", ZOOM).transition("top", ZOOM)
      .transition("width", ZOOM).transition("height", ZOOM)
      .when(shrinking, (el) => el.child(focusShadow(style.select)))
      .child(div().relative().size_full().bg(shrinking ? style.bg : t.background).overflow_hidden()
        .when(shrinking && Boolean(style.stripes), (el) => el.child(tileStripes(style.stripes)))
        .child(div().id("terminal-map-zoom-full").absolute().top(8).left(8)
          .opacity(shrinking ? 0 : 1).transition("opacity", { duration: 55, easing: "ease-out" })
          .child(this.screenText(screen, this.width, this.height, 24, t.foreground)))
        .child(this.previewScreen(screen, style).id("terminal-map-zoom-preview")
          .opacity(shrinking ? 1 : 0).transition("opacity", { duration: 70, delay: 25, easing: "ease-out" })));
  }

  // Full screen's strip down the right edge: one block per status, number
  // only, stacked from the top, on the terminal's own black.
  statusBlocks() {
    const { counts } = summary();
    const block = (status) => {
      const n = counts[status];
      return div().id(`count-${status}`).h(16).min_w(22).px(5).flex().items_center().justify_center()
        .bg(n ? STATUS_COLOR[status] : "#ffffff14")
        .child(data(String(n), 11, n ? C.navy : C.inkFaint).font_weight(700))
        .when(status === "blocked" && n > 0, (el) => pulse(el, 0.5, 800));
    };
    return v_flex().id("terminal-map-counts").size_full().pt(6).gap(3).items_center().bg("#000000")
      .on_size_change((size, cx) => this.recordWindowSoon({ height: Math.round(size.height / settings().zoom) }, cx))
      .children(STATUS_ORDER.map(block));
  }

  render(cx) {
    const t = theme();
    if (this.probe) {
      // A 1 px row across the top of the full-screen layout (black on the
      // terminals' black): it keeps the window width current for my-toast,
      // as the count strip keeps the height.
      return div().id("terminal-map-probe").size_full().bg("#000000")
        .on_size_change((size, cx) => this.recordWindowSoon({ width: Math.round(size.width / settings().zoom), widthFor: null }, cx));
    }
    if (this.controller) {
      // The thin strip right of the terminal: the map's agent counts as
      // colored blocks with just the number; it also keeps split tabs zoomed.
      this.ensureFullTerminal(cx);
      return this.statusBlocks();
    }
    const font = settings().font_family;
    this.font = typeof font === "string" && font ? font : "JetBrains Mono";

    // Live data, read once per frame.
    const terms = terminals();
    const children = subAgentsByParent(terms);
    const rows = mapRows(this.extraMachines(), children);
    // A rename whose workspace went away (closed elsewhere, its machine gone):
    // its field isn't drawn any more but would keep the keyboard.
    if (this.renaming && !rows.some((row) => row.space === this.renaming)) {
      this.renaming = null;
      cx.timer.after(0, () => this.handle.focus());
    }
    const { at, row: selectedRow, item: selectedItem } = this.selection(rows);
    this.lastRow = at.row;
    this.rowsNow = rows;
    const { tops, numbers, hosts } = rowLayout(rows);
    this.tops = tops;
    this.numbers = numbers;
    this.cameraX = tileLeft(at.col) + (TILE_WIDTH - this.width) / 2;
    // Center the selected tile in the area between the top and key bars.
    this.cameraY = (tops[at.row] ?? PADDING) + (rowHeight(selectedRow) - (this.height - TOP_BAR - KEY_BAR)) / 2 - TOP_BAR;

    const ctx = { terms: new Map(terms.map((k) => [k.address, k])), children, tabs: new Map() };
    for (const row of rows) for (const tab of row.info?.tabs ?? []) ctx.tabs.set(tab.id, tab);

    // ctrl-j / ctrl-k: a sub-agent of the selected terminal in front.
    const front = this.frontSub(selectedItem, children);
    if (!front) this.subSel = null;
    // A close mark whose tile or workspace went away by itself is dropped,
    // so it doesn't swallow the next Esc.
    if (this.pendingClose && this.pendingClose !== selectedItem?.pane) this.pendingClose = null;
    if (this.pendingSpace && this.pendingSpace !== selectedRow?.space) this.pendingSpace = null;

    const xRange = renderedRange(this.cameraX - LABEL_COLUMN + PADDING, this.width, TILE_WIDTH);
    const tiles = [];
    const glows = [];
    const labels = hosts
      .filter((host) => host.top - this.cameraY > -HOST_HEADER * 2 && host.top - this.cameraY < this.height + HOST_HEADER)
      .map((host) => this.hostHeader(host));
    const visible = [];
    const statusWords = new Map();
    const ages = [];
    for (let row = 0; row < rows.length; row++) {
      const top = tops[row] - this.cameraY;
      // Draw a row's neighbours too, so they're there while the camera pans.
      if (top + TILE_HEIGHT < -TILE_HEIGHT || top > this.height + TILE_HEIGHT) continue;
      const workspace = rows[row];
      const onScreen = top < this.height && top + rowHeight(workspace) > 0;
      if (workspace.empty) {
        tiles.push(this.emptyRow(workspace, row, row === at.row));
        continue;
      }
      labels.push(this.workspaceLabel(workspace, row, row === at.row));
      const items = workspace.terminals;
      for (let col = xRange.first; col < Math.min(xRange.end, items.length); col++) {
        const item = items[col];
        const left = tileLeft(col) - this.cameraX;
        const isSelected = row === at.row && col === at.col;
        const status = statusOf(item, ctx.terms.get(item.terminal));
        const subs = stackOf(children, item.terminal);
        // Layers: -1 the terminal itself, 0.. its sub-agents; `inFront` is
        // the one shown as the tile, the rest are see-through rectangles
        // offset by their distance from it (farthest drawn first). With a
        // sub-agent in front, every other tile fades: the map is a layer down.
        const inFront = isSelected && front ? front.index : -1;
        const layers = [-1, ...subs.map((_, i) => i)].filter((l) => l !== inFront)
          .sort((a, b) => Math.abs(b - inFront) - Math.abs(a - inFront));
        for (const l of layers) {
          const offset = (l - inFront) * LAYER;
          tiles.push(l < 0
            ? this.layerFrame(item.pane, col, row, offset, status)
            : this.layerFrame(`sub-${subs[l].address}`, col, row, offset, subStatus(subs[l])));
        }
        if (inFront >= 0) tiles.push(this.subTile(front, col, row));
        else tiles.push(this.preview(item, col, row, isSelected, ctx).when(Boolean(front) && !isSelected, (el) => el.opacity(0.3)));
        if (subs.length === 0 && isAlarm(status)) {
          glows.push(this.tileBox(col, row).child(focusShadow(NEEDS_YOU, item.pane)));
        }
        if (onScreen && left < this.width && left + TILE_WIDTH > 0) {
          visible.push(item.terminal);
          // A new turn or status (even one missed while off screen) asks again.
          const k = ctx.terms.get(item.terminal);
          statusWords.set(item.terminal, status ? `${status}:${k?.turn ?? ""}` : null);
          const since = this.since.get(item.terminal);
          if (status && since) ages.push(Date.now() - since);
        }
      }
    }
    // The selected terminal's sub-agents' screens too, for the one in front.
    for (const k of stackOf(children, selectedItem?.terminal)) visible.push(k.address);
    this.statusWords = statusWords;
    if (visible.join("\n") !== this.visible?.join("\n")) {
      this.visible = visible;
      cx.timer.after(0, (cx) => this.refresh(cx));
    }
    this.scheduleTick(ages, cx);

    const full = this.zoomPhase === "full";
    const shrinking = this.zoomPhase === "shrinking";
    const done = this.zoomPhase === "done";
    const selectedTile = done && Boolean(selectedItem);
    // The selection's echoes and brackets take the selected tile's color
    // (acid on a navy tile); a tile with sub-agents shows them instead.
    const selectedStyle = tileStyle(front ? subStatus(front.k)
      : selectedItem && statusOf(selectedItem, ctx.terms.get(selectedItem.terminal)));
    const decoEchoes = stackOf(children, selectedItem?.terminal).length === 0;
    const gridElement = panned(div().id("terminal-map-grid").absolute().size_full()
      .left(-this.cameraX).top(-this.cameraY))
      .when(selectedTile && decoEchoes, (el) => el.child(this.tileBox(at.col, at.row).child(focusShadow(selectedStyle.select))))
      .when(done, (el) => el.children(glows))
      .children(tiles)
      .when(selectedTile, (el) => el.child(div().absolute().left(tileLeft(at.col)).top(tops[at.row])
        .child(brackets(TILE_WIDTH, TILE_HEIGHT, selectedStyle.select, 22, 3, 8))));
    // Host and workspace labels pan up and down with the grid but stay put
    // sideways, with no background: tiles scrolled left show through them.
    const labelLayer = div().id("terminal-map-workspace-labels").absolute()
      .left(0).top(-this.cameraY).w(this.width).h(this.height)
      .transition("top", PAN).children(labels);
    const overview = div().id("terminal-map-content").relative().size_full()
      .opacity(done || shrinking ? 1 : 0)
      .transition("opacity", { duration: 85, delay: 10, easing: "ease-out" })
      .child(this.backdrop())
      .child(gridElement).child(labelLayer)
      .child(div().id("terminal-map-top").absolute().left(0).top(0).w_full().h(TOP_BAR)
        .child(this.summaryLines())
        .child(this.selectedLines(selectedItem, at.row, at.col, front)))
      .child(this.keyBar())
      .when(this.glitchSeed != null, (el) => el.child(this.glitchLayer()));

    return div().id("terminal-map-overview").relative().size_full().overflow_hidden()
      .font_family(MONO)
      .when(done || full || shrinking, (el) => el.bg(C.field))
      .track_focus(this.handle)
      // A window overlay (so Esc reaches the mod: a dialog's Esc closes it
      // before the mod sees it) is dragged by any press it doesn't stop. A
      // click also gives the overview the keyboard back.
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        if (this.renaming) this.endRename(false, cx);
        this.keepKeyboard(cx);
      })
      .on_key_down((event, cx) => this.overviewKey(event, cx))
      .on_size_change((size, cx) => {
        const zoom = settings().zoom;
        const width = Math.round(size.width / zoom);
        const height = Math.round(size.height / zoom);
        if (width === this.width && height === this.height) return;
        this.width = width;
        this.height = height;
        // `widthFor`: the height the width was seen with; my-toast trusts the
        // width only while the height still matches (the strip keeps height).
        this.recordWindowSoon({ width, height, widthFor: height }, cx);
        cx.notify();
      })
      .child(overview)
      .when(Boolean(selectedItem) && (full || shrinking), (el) => el.child(this.zoomingTerminal(at, selectedStyle, t)));
  }
}
