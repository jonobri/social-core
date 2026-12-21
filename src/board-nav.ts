/**
 * The sidebar on a studio's set page, for the browser and with no framework. Import it from
 * `@jonobri/social-core/board-nav`, not from the package's index, which needs Node.
 *
 * - Each format checkbox hides that format's rows. A group with no rows left is hidden too,
 *   and so is its sidebar link, unless it is marked `data-sc-nav-fixed` (the Posts section).
 * - The link for the group at the top of the window is marked `aria-current="location"`.
 * - `j` / `k` jump to the next or previous visible group.
 *
 * The page's markup:
 * - the sidebar: `[data-sc-nav]`, its checkboxes `[data-sc-nav-format]` (the format is the
 *   value), its links `[data-sc-nav-link="<group id>"]` in items `[data-sc-nav-item="<group id>"]`
 * - the groups: `.sc-board-group[id]`, holding `.sc-board-row[data-format]`
 *
 * The format choice is remembered in this browser only (localStorage), for every board page.
 * It is applied after `ready`, because a card hidden before its text has been fitted would be
 * measured at zero size.
 */
export interface BoardNavOptions {
  /** Resolves once the cards have been measured. Default: fonts loaded and no `[data-fit=""]` left, or five seconds. */
  ready?: () => Promise<void>;
}

const STORE = "sc-board-formats";
const TOP = 96; // px below the window top that counts as "in view"
const SNAP = 16; // a group's `scroll-margin-top` (1rem)

function load(): string[] {
  try {
    const raw = localStorage.getItem(STORE);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list)
      ? list.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return []; // storage blocked or corrupt: show everything
  }
}

function save(hidden: string[]): void {
  try {
    localStorage.setItem(STORE, JSON.stringify(hidden));
  } catch {
    /* storage blocked: the choice lasts for this page view only */
  }
}

const fitted = (): Promise<void> =>
  new Promise((resolve) => {
    const start = Date.now();
    const tick = () =>
      !document.querySelector('[data-fit=""]') || Date.now() - start > 5000
        ? resolve()
        : setTimeout(tick, 100);
    void document.fonts.ready.then(tick);
  });

/** Wires the sidebar. Resolves, once the format choice is applied, to a function that takes it off again. */
export async function initBoardNav({ ready = fitted }: BoardNavOptions = {}): Promise<() => void> {
  const found = document.querySelector<HTMLElement>("[data-sc-nav]");
  if (!found) return () => {};
  const nav: HTMLElement = found;
  const formatBoxes = [
    ...nav.querySelectorAll<HTMLInputElement>("[data-sc-nav-format]"),
  ];
  const groups = [
    ...document.querySelectorAll<HTMLElement>(".sc-board-group[id]"),
  ];
  const links = new Map(
    [...nav.querySelectorAll<HTMLAnchorElement>("[data-sc-nav-link]")].map(
      (a) => [a.dataset.scNavLink ?? "", a],
    ),
  );
  let hidden = load();
  for (const box of formatBoxes) box.checked = !hidden.includes(box.value);

  const visibleGroups = () => groups.filter((g) => !g.hidden);

  function apply(): void {
    const off = new Set(hidden);
    for (const row of document.querySelectorAll<HTMLElement>(
      ".sc-board-row[data-format]",
    ))
      row.hidden = off.has(row.dataset.format ?? "");
    // A group marked `data-sc-nav-fixed` (the Posts section) has no format rows to hide.
    for (const group of groups)
      group.hidden =
        !group.hasAttribute("data-sc-nav-fixed") &&
        !group.querySelector(".sc-board-row:not([hidden])");
    for (const li of nav.querySelectorAll<HTMLElement>("[data-sc-nav-item]"))
      li.hidden =
        document.getElementById(li.dataset.scNavItem ?? "")?.hidden ?? true;
    spy();
  }

  /**
   * Scroll the sidebar's own box to show `link`, only while the sidebar scrolls by itself
   * (wide screens). Never `scrollIntoView`: on a phone the sidebar is in the page flow, and
   * that would scroll the window back up to it.
   */
  function keepInNav(link: HTMLElement): void {
    if (nav.scrollHeight <= nav.clientHeight) return;
    const l = link.getBoundingClientRect();
    const n = nav.getBoundingClientRect();
    if (l.top < n.top) nav.scrollTop += l.top - n.top;
    else if (l.bottom > n.bottom) nav.scrollTop += l.bottom - n.bottom;
  }

  const atEnd = () =>
    scrollY + innerHeight >= document.documentElement.scrollHeight - 1;

  let current: HTMLAnchorElement | undefined;
  function mark(link: HTMLAnchorElement | undefined): void {
    if (link === current) return;
    current?.removeAttribute("aria-current");
    link?.setAttribute("aria-current", "location");
    if (link) keepInNav(link);
    current = link;
  }

  /**
   * After `j` / `k`, the group jumped to stays marked until the window scrolls somewhere
   * else, even when it can't reach the top (a short last group, a short page).
   */
  let pinnedAt: number | undefined;

  /** Mark the last group whose top is above the line, or the last group once at the end. */
  function spy(): void {
    if (pinnedAt !== undefined && Math.abs(scrollY - pinnedAt) < 2) return;
    pinnedAt = undefined;
    const visible = visibleGroups();
    let active = visible[0];
    for (const g of visible) {
      if (g.getBoundingClientRect().top <= TOP) active = g;
      else break;
    }
    if (atEnd() && visible.length && scrollY > 0)
      active = visible[visible.length - 1];
    mark(active ? links.get(active.id) : undefined);
  }

  for (const box of formatBoxes) {
    box.addEventListener("change", () => {
      // Keep formats this page doesn't show as they were, for the pages that do.
      const here = new Set(formatBoxes.map((b) => b.value));
      hidden = [
        ...hidden.filter((f) => !here.has(f)),
        ...formatBoxes.filter((b) => !b.checked).map((b) => b.value),
      ];
      save(hidden);
      apply();
    });
  }

  let queued = false;
  const onScroll = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      spy();
    });
  };
  window.addEventListener("scroll", onScroll, { passive: true });

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "j" && e.key !== "k") return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    if (
      (e.target as Element).closest(
        "input, select, textarea, [contenteditable]",
      )
    )
      return;
    const visible = visibleGroups();
    const at = current
      ? visible.findIndex((g) => g.id === current?.dataset.scNavLink)
      : -1;
    const top = visible[at]?.getBoundingClientRect().top ?? 0;
    // At the current group's start (or as near as the page lets it get): `k` goes to the one
    // before it. Part way through a group, `k` goes back to its start first.
    const onStart =
      pinnedAt !== undefined ||
      Math.abs(top - SNAP) < 4 ||
      (top > SNAP && atEnd());
    // Still above the first group (in the page head): `j` goes to it, `k` has nowhere to go.
    const before = at <= 0 && top > SNAP + 4 && pinnedAt === undefined;
    const next =
      e.key === "j"
        ? visible[before ? 0 : at + 1]
        : before
          ? undefined
          : visible[onStart ? at - 1 : at];
    if (!next) return;
    e.preventDefault();
    next.scrollIntoView({ block: "start" });
    pinnedAt = scrollY;
    mark(links.get(next.id));
    history.replaceState(null, "", `#${next.id}`);
  };
  document.addEventListener("keydown", onKey);

  await ready();
  apply();
  return () => {
    window.removeEventListener("scroll", onScroll);
    document.removeEventListener("keydown", onKey);
  };
}
