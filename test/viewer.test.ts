// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from "vitest";
import { initViewer } from "../src/viewer.js";

const tile = (id: string, width = 1080, height = 1350) =>
  `<a class="sc-tile" href="/set/${id}" title="${id}"><div><div class="sc-card" style="width:${width}px;height:${height}px">${id}</div></div></a>`;

let stop = () => {};
beforeEach(() => {
  document.body.innerHTML = `
    <div class="sc-board-row">${tile("one")}${tile("wide", 1600, 900)}${tile("two")}${tile("three")}</div>
    <ol><li class="sc-post-thumb"><a id="thumb" href="/set/two"></a></li></ol>`;
  stop = initViewer();
});
afterEach(() => stop());

const dialog = () => document.querySelector("dialog")!;
const count = () => dialog().querySelector(".sc-viewer-count")!.textContent;
const name = () => dialog().querySelector(".sc-viewer-name")!.textContent;
const click = (selector: string, init: MouseEventInit = {}) => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  document.querySelector(selector)!.dispatchEvent(event);
  return event;
};
const press = (key: string) => dialog().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

it("opens the card clicked, with the others of its size, and stops at each end", () => {
  expect(click('[title="two"]').defaultPrevented).toBe(true);
  expect([dialog().open, count(), name()]).toEqual([true, "2 / 3", "two"]);
  press("ArrowRight");
  press("ArrowRight");
  expect([count(), name()]).toEqual(["3 / 3", "three"]);
  press("Home");
  press("ArrowLeft");
  expect([count(), name()]).toEqual(["1 / 3", "one"]);
});

it("keeps its keys from the page behind", () => {
  let heard = 0;
  const listen = () => heard++;
  document.addEventListener("keydown", listen);
  click('[title="one"]');
  press("j");
  document.removeEventListener("keydown", listen);
  expect(heard).toBe(0);
});

it("opens a thumbnail as the tile with its link", () => {
  click("#thumb");
  expect([count(), name()]).toEqual(["1 / 1", "two"]);
  expect(dialog().querySelector(".sc-viewer-track .sc-card")!.textContent).toBe("two");
});

it("offers the rendered PNG of a card that has one", () => {
  document.querySelector<HTMLElement>('[title="one"]')!.dataset.image = "/thumbs/my-set/01-one-feed.png";
  click('[title="one"]');
  const save = dialog().querySelector<HTMLAnchorElement>(".sc-viewer-save")!;
  expect([save.hidden, save.getAttribute("href"), save.download]).toEqual([
    false,
    "/thumbs/my-set/01-one-feed.png",
    "my-set-01-one-feed.png",
  ]);
  press("ArrowRight");
  expect(save.hidden).toBe(true);
});

it("leaves a click with a modifier key to the link", () => {
  click('[title="one"]', { metaKey: true });
  expect(dialog().open).toBe(false);
});

it("takes itself off the page", () => {
  stop();
  expect(document.querySelector("dialog")).toBeNull();
});
