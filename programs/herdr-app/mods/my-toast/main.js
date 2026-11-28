// Notifications in the terminal map's Marathon look (see my-terminal-map and
// its look.js): wide hazard stripes in the status color, see-through between,
// with solid color only behind the text (the title in the wide face, the body
// in mono, both dark). The terminal-map layout picks it with its root
// "toast": "my-toast". Anything can post one with notify({ title, body,
// level, icon, action }); a click runs its action (e.g. go to the agent) and
// dismisses it.
//
// Herdr draws its own frame (rounded, in the layout's black) under a toast,
// which showed between the stripes. So the toast Herdr opens only hands the
// notification on: it opens this mod again as a frameless window in the
// bottom-right corner (placed with the window size my-terminal-map records),
// stacked above any still showing, and closes itself. That window closes
// itself after TIMEOUT_MS, or on a click. Without a recorded size it draws
// itself in Herdr's frame.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, run, setShared, shared } from "herdr";

// From my-terminal-map/look.js. Herdr doesn't let a mod import from another
// mod's folder (not even through a symlink), so the few pieces needed here
// are copied: keep them in step with look.js.
const C = { navy: "#05061f", acid: "#19f58a", cyan: "#1ff5ff" };
const NEEDS_YOU = "#ff2d2d";
const STATUS_COLOR = { done: C.cyan };
const DISPLAY = "Michroma";
const MONO = "Space Mono";
const WINDOW_KEY = "my-terminal-map.window";
const upper = (text) => String(text ?? "").toUpperCase();
const display = (text, size, color) => div().font_family(DISPLAY).text_size(size)
  .text_color(color).whitespace_nowrap().child(upper(text));
const data = (text, size, color) => div().font_family(MONO).text_size(size)
  .text_color(color).whitespace_nowrap().child(upper(text));
// Stripes w × h, cut from my-terminal-map's art/hazard-8.svg (8 square
// tiles; WIDTH / STRIPE needs 8).
const hazard = (w, h, color) => div().w(w).h(h).flex_none().overflow_hidden()
  .child(svg("mods/my-terminal-map/art/hazard-8.svg").w(8 * h).h(h).flex_none().text_color(color));

// Stripe size, px (the stripes are as big as a band is tall).
const STRIPE = 48;
// The frameless window: size, gap to the corner and between stacked ones, px;
// the full-screen layout's count strip on the right is left uncovered.
const WIDTH = 380;
const HEIGHT = 68;
const MARGIN = 12;
const RIGHT_STRIP = 30;
const TIMEOUT_MS = 6000;
// Which stack places are taken: { [slot]: { token, until } } in shared state.
// A place is free again once its toast should be gone (plus a margin), even
// if that toast never freed it (a crash, a reload).
const SLOTS_KEY = "my-toast.slots";
const SLOT_MARGIN_MS = 2000;

// Level -> color, as the map colors statuses: needs you red, done cyan.
const COLOR = { error: NEEDS_YOU, warning: NEEDS_YOU, success: STATUS_COLOR.done, info: C.acid };

// The lowest free stack place, taken for `token` for `ms`.
function takeSlot(token, ms) {
  const slots = { ...(shared(SLOTS_KEY) ?? {}) };
  const now = Date.now();
  let slot = 0;
  while (slots[slot] && now < (slots[slot].until ?? 0)) slot++;
  slots[slot] = { token, until: now + ms + SLOT_MARGIN_MS };
  setShared(SLOTS_KEY, slots);
  return slot;
}

function freeSlot(slot, token) {
  const slots = { ...(shared(SLOTS_KEY) ?? {}) };
  if (slots[slot]?.token !== token) return;
  delete slots[slot];
  setShared(SLOTS_KEY, slots);
}

export default class Toast extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.hosted) {
      cx.timer.after(p.timeout ?? TIMEOUT_MS, () => this.dismiss());
      return;
    }
    // The full-screen layout keeps width (a 1 px probe row) and height (the
    // count strip) current; a width only the overview saw (`widthFor`) is
    // trusted while the height still matches (within the 1 px probe row and
    // rounding), else Herdr's frame is used.
    const win = shared(WINDOW_KEY);
    if (!win?.width || !win?.height || (win.widthFor != null && Math.abs(win.widthFor - win.height) > 2)) return;
    const { overlay, ...note } = p;
    const token = `${overlay}-${Date.now()}`;
    const slot = takeSlot(token, p.timeout ?? TIMEOUT_MS);
    // Inside the window even if the recorded size is out of date.
    const x = Math.max(MARGIN, win.width - RIGHT_STRIP - WIDTH - MARGIN);
    const y = Math.max(MARGIN, win.height - (HEIGHT + MARGIN) * (slot + 1));
    openOverlay({
      mod: "my-toast", kind: "window", frame: "none", key: `my-toast.${token}`,
      width: WIDTH, height: HEIGHT, at: { x, y },
      props: { ...note, hosted: true, slot, token },
    });
    this.handedOn = true;
    closeOverlay(overlay);
  }

  dismiss() {
    const p = props() ?? {};
    if (p.hosted) freeSlot(p.slot, p.token);
    closeOverlay(p.overlay);
  }

  async close() {
    const p = props() ?? {};
    if (p.hosted) freeSlot(p.slot, p.token);
  }

  render() {
    if (this.handedOn) return div();
    const p = props() ?? {};
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    // "needs you" in the title reads as an alert whatever its level, and
    // "finished" is a done agent.
    const color = /needs you/i.test(p.title ?? "") ? NEEDS_YOU
      : /finished/i.test(p.title ?? "") ? STATUS_COLOR.done : COLOR[p.level] ?? C.acid;
    const title = login ? `${login[1]} needs a login` : p.title ?? "";
    const body = login ? command : p.body ?? "";
    const solid = (el) => el.flex_none().max_w_full().px(6).py(1).bg(color);

    return div().id("toast").size_full().relative().overflow_hidden()
      .cursor_pointer()
      .hover((s) => s.opacity(0.9))
      // A window is dragged by any press it doesn't stop.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        this.dismiss();
      })
      // Stripes in the color over the whole rectangle (see-through between).
      .child(v_flex().absolute().left(0).top(0).size_full().overflow_hidden()
        .children(Array.from({ length: Math.ceil(HEIGHT / STRIPE) + 1 }, () => hazard(WIDTH, STRIPE, color))))
      .child(v_flex().absolute().left(0).top(0).size_full().pl(28).pr(14).gap(4).justify_center().items_start()
        .child(solid(display(title, 11.5, C.navy)).truncate())
        .when(Boolean(body), (el) => el.child(solid(h_flex()).gap(8).items_center()
          .child(div().min_w(0).truncate().font_family(MONO).text_size(10).text_color(C.navy)
            .when(Boolean(login), (d) => d.tooltip(command))
            .child(login ? body : String(body).toUpperCase()))
          .when(Boolean(login), (row) => row.child(div().id("toast-login-copy").flex_none().px(6)
            .bg(C.navy).cursor_pointer()
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = true; cx.notify(); })
            .child(data(this.copied ? "copied" : "copy", 10, color)))))));
  }
}
