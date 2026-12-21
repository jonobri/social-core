# @jonobri/social-core

What social-card studios share: Buffer's API, card hosting, LinkedIn PDFs, post checks, scheduling, the ledger of what was sent (with claims, so a post can't go twice), sync with Buffer, a set's status, card thumbnails, the `social:buffer` command, and a viewer for a set's page.

A studio keeps its own cards, sets, copy and pages, and hands the core its settings. Studios that use it:

| Studio | Repo |
|---|---|
| Inflection Points | [jonobri/ip-socials](https://github.com/jonobri/ip-socials) (private) |
| YIMBY Melbourne | [yimbymelbourne/ym-styles](https://github.com/yimbymelbourne/ym-styles), `studio/` |
| jonobri.com (O'Mail) | [jonobri/jonobri-socials](https://github.com/jonobri/jonobri-socials) (private) |

## Install

It's on GitHub Packages. That registry asks for a token even for a public package, so:

```sh
# once per machine: any GitHub token with read:packages
gh auth refresh -s read:packages
echo "//npm.pkg.github.com/:_authToken=$(gh auth token)" >> ~/.npmrc

# in the studio's repo
echo "@jonobri:registry=https://npm.pkg.github.com" >> .npmrc
pnpm add @jonobri/social-core
```

In GitHub Actions, the workflow's own `GITHUB_TOKEN` with `permissions: packages: read` can install it.

## Use

A studio's `social:buffer` script is a few lines:

```ts
import { runBufferCli } from "@jonobri/social-core";

await runBufferCli({
  repo: process.cwd(),
  envFile: ".env.local",          // BUFFER_API_KEY and the hosting token; gitignored
  outDir: "social-out",           // where the studio's shoot writes <set>/<card>-<format>.jpg
  sets: () => [{ slug, title, postSet: () => postSet, issues: () => [] }],
  setsHint: "add one to sets/index.ts",
  formatSize: (format) => FORMATS[format],
  ledger: { kind: "file", dir: "sets" },   // or { kind: "blob", … } for a shared Blob store
  host: { default: "blob" },               // or Sanity, with its project and prefix
});
```

Then `pnpm social:buffer channels | plan | send | update | schedule | sync | release | ledger`. `plan`, `channels`, `ledger` and `sync` post nothing.

On X a post's link goes in a reply, never in the first post, because X shows a post with a link to fewer people. A studio puts the link in the X variant's `reply`, saying what it is (“Listen here: <url>”): `plan` refuses a link in X's first post and a reply that is only a link, and `send` posts the reply as a thread. For a longer thread, `thread` holds the posts between the two, each with its own cards.

The types (`PostSet`, `LedgerConfig`, `HostConfig`, `StatusSpec`) are in `src/buffer/types.ts`, `src/buffer/ledger.ts`, `src/buffer/host.ts` and `src/status.ts`.

### The card viewer

On a set's page, a click on a card opens it large, and the arrow keys or a swipe move through the cards beside it. It runs in the browser and needs no framework:

```ts
import { initViewer } from "@jonobri/social-core/viewer";

const stop = initViewer(); // or initViewer({ tile: "a.tile", card: ".my-card", group: ".row" })
```

By default a tile is an `a.sc-tile` holding a `.sc-card`, viewed with the tiles of the same size in its `.sc-board-row`. `ViewerOptions` in `src/viewer.ts` lists the other selectors. Give each tile a `title`: the viewer shows it. Give it a `data-image` too, from `thumbs().shotImage`, and the viewer has a button that downloads the card's rendered PNG. Set the look with `--sc-viewer-paper`, `-ink`, `-hover`, `-link`, `-border` and `-font` on `:root`.

### The sidebar

`initBoardNav` from `@jonobri/social-core/board-nav` wires a set page's sidebar: format checkboxes that hide rows, the current group marked as you scroll, and `j` / `k` to jump between groups. `src/board-nav.ts` lists the markup it expects.

## Change and release

1. Change `src/`, with tests, and run `pnpm run ci` (typecheck, test, build).
2. Bump `package.json`'s version, merge to `main` and wait for CI.
3. Tag `v<version>` and push the tag. The release workflow checks CI passed on that commit, then publishes.
4. Raise each studio's `@jonobri/social-core` to the new version and check it (`pnpm test`, `pnpm social:buffer plan <set>`).
