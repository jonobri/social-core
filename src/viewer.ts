/**
 * The card viewer for a studio's set page: a click on a card opens it large in a dialog, and
 * the arrow keys (or a swipe) move through the cards beside it. A carousel's slides sit edge
 * to edge, as they do on Instagram and LinkedIn.
 *
 * For the browser, with no framework: call `initViewer()` once the page is up. It reads the
 * page only when a card is clicked. Import it from `@jonobri/social-core/viewer`, not from the
 * package's index, which needs Node.
 *
 * A tile with a `data-image` (the URL of its rendered PNG, from `thumbs().shotImage`) gets a
 * button that downloads it.
 *
 * A click with a modifier key still follows the tile's link, to the card at true size.
 *
 * It takes its look from custom properties on `:root`, each with a neutral default:
 * `--sc-viewer-paper`, `--sc-viewer-ink`, `--sc-viewer-hover`, `--sc-viewer-link`,
 * `--sc-viewer-border` and `--sc-viewer-font`.
 */
export interface ViewerOptions {
  /** A tile: a link that holds a card, usually scaled down. Default `a.sc-tile`. */
  tile?: string;
  /** The card in a tile, sized in px by its own style. Default `.sc-card`. */
  card?: string;
  /** What holds the tiles viewed together. Only those of one size are. Default `.sc-board-row`. */
  group?: string;
  /** Links that open the tile with the same address, such as a post's thumbnails. Default `.sc-post-thumb a`. */
  thumb?: string;
  /** What holds the thumbnails viewed together. Default `ol`. */
  thumbGroup?: string;
}

const CHROME = 72; // px the bar takes under the card
const MARGIN = 24;
const SETTLE = 120; // ms without a scroll event before a swipe counts as finished

const CSS = `
.sc-viewer { position: fixed; inset: 0; width: 100vw; height: 100dvh; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: transparent; color: var(--sc-viewer-ink, #111); overflow: hidden; }
.sc-viewer::backdrop { background: rgb(0 0 0 / 0.85); }
.sc-viewer[open] { display: flex; flex-direction: column; align-items: center; justify-content: center; }
.sc-viewer-track { flex: none; display: flex; overflow-x: auto; overflow-y: hidden; scroll-snap-type: x mandatory; scrollbar-width: none; overscroll-behavior: contain; outline: none; }
.sc-viewer-track::-webkit-scrollbar { display: none; }
.sc-viewer-slide { flex: none; overflow: hidden; scroll-snap-align: start; scroll-snap-stop: always; }
.sc-viewer-slide > div { transform-origin: 0 0; text-align: left; }
.sc-viewer-bar { flex: none; box-sizing: border-box; height: 48px; margin-top: 16px; display: flex; align-items: center; gap: 16px; padding: 0 8px; background: var(--sc-viewer-paper, #fff); border: var(--sc-viewer-border, 1px solid #111); font: 500 15px var(--sc-viewer-font, system-ui, sans-serif); white-space: nowrap; }
.sc-viewer-bar button { all: unset; box-sizing: border-box; min-width: 36px; padding: 4px 8px; text-align: center; font-size: 20px; line-height: 1; cursor: pointer; }
.sc-viewer-bar button:hover:not(:disabled) { background: var(--sc-viewer-hover, #e5e5e5); }
.sc-viewer-bar :is(button, a):focus-visible { outline: 2px solid currentColor; }
.sc-viewer-bar button:disabled { opacity: 0.25; cursor: default; }
.sc-viewer-bar a { color: var(--sc-viewer-link, inherit); }
.sc-viewer-bar .sc-viewer-save { padding: 6px 12px; background: var(--sc-viewer-hover, #e5e5e5); color: inherit; text-decoration: none; }
.sc-viewer-save:hover { text-decoration: underline; }
.sc-viewer-save[hidden] { display: none; }
.sc-viewer-count { font-variant-numeric: tabular-nums; }
@media (max-width: 600px) { .sc-viewer-name { display: none; } }
`;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = "",
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

interface Slide {
  /** What was clicked, or could have been. Focus returns to it. */
  link: HTMLAnchorElement;
  name: string;
  /** Its rendered PNG, if there is one. */
  image: string | undefined;
  node: HTMLElement;
  width: number;
  height: number;
}

/** Wires the viewer to the page. Returns a function that takes it off again. */
export function initViewer({
  tile = "a.sc-tile",
  card = ".sc-card",
  group = ".sc-board-row",
  thumb = ".sc-post-thumb a",
  thumbGroup = "ol",
}: ViewerOptions = {}): () => void {
  const style = el("style", "", CSS);
  const dialog = el("dialog", "sc-viewer");
  dialog.setAttribute("aria-label", "Card viewer");
  const track = el("div", "sc-viewer-track");
  track.tabIndex = -1;
  const bar = el("div", "sc-viewer-bar");
  const button = (label: string, text: string) => {
    const b = el("button", "", text);
    b.type = "button";
    b.setAttribute("aria-label", label);
    return b;
  };
  const back = button("Previous card", "←");
  const next = button("Next card", "→");
  const shut = button("Close", "×");
  const count = el("span", "sc-viewer-count");
  count.setAttribute("aria-live", "polite");
  const name = el("span", "sc-viewer-name");
  const full = el("a", "", "True size");
  const save = el("a", "sc-viewer-save", "Download PNG");
  bar.append(back, count, next, name, save, full, shut);
  dialog.append(track, bar);
  document.head.append(style);
  document.body.append(dialog);

  /** A tile's card, copied. */
  function slideFor(link: HTMLAnchorElement): Slide | undefined {
    const from = link.matches(tile)
      ? link
      : [...document.querySelectorAll<HTMLAnchorElement>(tile)].find((t) => t.href === link.href);
    const found = from?.querySelector<HTMLElement>(card);
    if (!from || !found) return undefined;
    const node = el("div", "");
    node.append(found.cloneNode(true));
    // `offsetWidth` is the true size, whatever scale the tile draws it at. In a row the page
    // hides, a card has none: read it from the card's own style.
    return {
      link,
      name: from.title,
      image: from.dataset.image,
      node,
      width: found.offsetWidth || parseFloat(found.style.width),
      height: found.offsetHeight || parseFloat(found.style.height),
    };
  }

  let slides: Slide[] = [];
  let at = 0;
  let step = 0; // a slide's width on screen
  let settling: ReturnType<typeof setTimeout> | undefined;

  function label(): void {
    const slide = slides[at];
    if (!slide) return;
    count.textContent = `${at + 1} / ${slides.length}`;
    name.textContent = slide.name;
    full.href = slide.link.href;
    save.hidden = !slide.image;
    if (slide.image) {
      save.href = slide.image;
      // "/thumbs/<set>/<card>-<format>.png" saves as "<set>-<card>-<format>.png".
      save.download = new URL(save.href).pathname.split("/").slice(-2).join("-");
    }
    back.disabled = at === 0;
    next.disabled = at === slides.length - 1;
  }

  function go(to: number, smooth = true): void {
    at = Math.min(slides.length - 1, Math.max(0, to));
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    track.scrollTo({
      left: at * step,
      behavior: smooth && !still ? "smooth" : "instant",
    });
    label();
  }

  /** The slides are one size, so one scale fits them all. */
  function layout(): void {
    const first = slides[0];
    if (!first) return;
    const { width, height } = first;
    const scale = Math.min(
      1,
      (innerWidth - MARGIN * 2) / width,
      (innerHeight - MARGIN * 2 - CHROME) / height,
    );
    step = Math.floor(width * scale); // whole pixels, so slides meet without a seam
    const tall = Math.floor(height * scale);
    track.style.width = `${step}px`;
    track.style.height = `${tall}px`;
    for (const { node } of slides) {
      node.style.transform = `scale(${step / width}, ${tall / height})`;
      const slide = node.parentElement;
      if (!slide) continue;
      slide.style.width = `${step}px`;
      slide.style.height = `${tall}px`;
    }
    go(at, false);
  }

  function open(link: HTMLAnchorElement): boolean {
    const isTile = link.matches(tile);
    const around = link.closest(isTile ? group : thumbGroup);
    const links = around
      ? [...around.querySelectorAll<HTMLAnchorElement>(isTile ? tile : thumb)]
      : [link];
    const all = links.map(slideFor).filter((s) => s !== undefined);
    const chosen = all.find((s) => s.link === link);
    if (!chosen) return false;
    slides = all.filter((s) => s.width === chosen.width && s.height === chosen.height);
    at = slides.indexOf(chosen);
    track.replaceChildren(
      ...slides.map((s) => {
        const slide = el("div", "sc-viewer-slide");
        slide.append(s.node);
        return slide;
      }),
    );
    document.documentElement.style.overflow = "hidden";
    dialog.showModal();
    layout();
    track.focus();
    return true;
  }

  const onClick = (e: MouseEvent) => {
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = (e.target as Element).closest<HTMLAnchorElement>(
      `${tile}, ${thumb}`,
    );
    if (link && !dialog.contains(link) && open(link)) e.preventDefault();
  };
  const onKey = (e: KeyboardEvent) => {
    e.stopPropagation(); // the page behind has its own keys (`j`, `k`)
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const to = {
      ArrowLeft: at - 1,
      ArrowRight: at + 1,
      Home: 0,
      End: slides.length - 1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    go(to);
  };
  const onScroll = () => {
    clearTimeout(settling);
    settling = setTimeout(() => {
      if (!dialog.open || !step) return;
      at = Math.round(track.scrollLeft / step);
      label();
    }, SETTLE);
  };
  const onResize = () => {
    if (dialog.open) layout();
  };

  document.addEventListener("click", onClick);
  window.addEventListener("resize", onResize);
  dialog.addEventListener("keydown", onKey);
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    clearTimeout(settling);
    document.documentElement.style.overflow = "";
    track.replaceChildren();
    slides[at]?.link.focus();
  });
  track.addEventListener("scroll", onScroll, { passive: true });
  back.addEventListener("click", () => go(at - 1));
  next.addEventListener("click", () => go(at + 1));
  shut.addEventListener("click", () => dialog.close());

  return () => {
    clearTimeout(settling);
    document.removeEventListener("click", onClick);
    window.removeEventListener("resize", onResize);
    document.documentElement.style.overflow = "";
    dialog.remove();
    style.remove();
  };
}
