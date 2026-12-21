// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initBoardNav } from "../src/board-nav.js";

const group = (id: string, formats: string[], fixed = "") =>
  `<section class="sc-board-group" id="${id}" ${fixed}>${formats
    .map((f) => `<div class="sc-board-row" data-format="${f}"></div>`)
    .join("")}</section>`;
const item = (id: string) =>
  `<li data-sc-nav-item="${id}"><a href="#${id}" data-sc-nav-link="${id}">${id}</a></li>`;

let stop = () => {};
const start = async () => {
  stop = await initBoardNav({ ready: () => Promise.resolve() });
};
beforeEach(async () => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  document.body.innerHTML = `
    <nav data-sc-nav>
      <input type="checkbox" value="feed" data-sc-nav-format checked>
      <input type="checkbox" value="landscape" data-sc-nav-format checked>
      <ol>${item("carousel")}${item("singles")}${item("posts")}</ol>
    </nav>
    ${group("carousel", ["feed"])}${group("singles", ["feed", "landscape"])}${group("posts", [], "data-sc-nav-fixed")}`;
  // No layout here: put the groups down the page, the first at its scroll margin.
  document.querySelectorAll(".sc-board-group").forEach((g, i) => {
    g.getBoundingClientRect = () => new DOMRect(0, 16 + i * 1000, 800, 900);
  });
  await start();
});
afterEach(() => stop());

const hidden = (selector: string) => document.querySelector<HTMLElement>(selector)!.hidden;
const box = (format: string) => document.querySelector<HTMLInputElement>(`input[value="${format}"]`)!;
const current = () => document.querySelector("[aria-current]")?.textContent;
const press = (key: string) =>
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

it("hides a format's rows, and a group with none left, but never a fixed one", () => {
  box("feed").click();
  expect(hidden("#carousel")).toBe(true);
  expect(hidden('[data-sc-nav-item="carousel"]')).toBe(true);
  expect(hidden("#singles")).toBe(false);
  expect(hidden('#singles [data-format="feed"]')).toBe(true);
  expect(hidden("#posts")).toBe(false);
});

it("remembers the formats for the next page", async () => {
  box("feed").click();
  stop();
  box("feed").checked = true;
  await start();
  expect(box("feed").checked).toBe(false);
  expect(hidden("#carousel")).toBe(true);
});

it("stops listening when taken off", () => {
  stop();
  press("j");
  expect(current()).toBe("carousel");
});

it("jumps to the next and previous group with j and k", () => {
  expect(current()).toBe("carousel");
  press("j");
  expect(current()).toBe("singles");
  press("k");
  expect(current()).toBe("carousel");
});
