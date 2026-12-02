import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fileLedgerStore,
  LedgerConflict,
  readLedgerFile,
  updateLedger,
} from "../src/buffer/ledger.js";
import type { Ledger } from "../src/buffer/types.js";

const entry = (id: string) => ({
  id,
  kind: "draft" as const,
  service: "linkedin" as const,
  at: "2026-12-01T00:00:00Z",
});

describe("the committed-file ledger store", () => {
  it("reads a missing ledger as empty, writes <slug>.buffer.json, and lists the sets that have one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "file-ledger-"));
    const store = fileLedgerStore(dir);
    expect(await store.read("a-set")).toEqual({ ledger: {}, etag: undefined });
    await store.write("a-set", { "launch/li": entry("p1") }, undefined);
    expect(JSON.parse(readFileSync(path.join(dir, "a-set.buffer.json"), "utf8"))).toEqual({
      "launch/li": entry("p1"),
    });
    expect(readLedgerFile(dir, "a-set")).toEqual({ "launch/li": entry("p1") });
    expect(readLedgerFile(dir, "none")).toEqual({});
    expect(await store.list()).toEqual(["a-set"]);
    expect(existsSync(path.join(dir, `a-set.buffer.json.${process.pid}.tmp`))).toBe(false);
  });

  it("refuses a first write over an existing file, and a write over a file that changed since it was read", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "file-ledger-"));
    const store = fileLedgerStore(dir);
    await store.write("s", { a: entry("p1") }, undefined);
    await expect(store.write("s", {}, undefined)).rejects.toBeInstanceOf(LedgerConflict);
    const { etag } = await store.read("s");
    writeFileSync(path.join(dir, "s.buffer.json"), JSON.stringify({ b: entry("p2") }));
    await expect(store.write("s", { a: entry("p1"), c: entry("p3") }, etag)).rejects.toBeInstanceOf(
      LedgerConflict,
    );
  });

  it("merges through updateLedger: a change re-applies to the file as it is now", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "file-ledger-"));
    const store = fileLedgerStore(dir);
    await store.write("s", { a: entry("p1") }, undefined);
    const ledger: Ledger = await updateLedger(store, "s", (l) => {
      l.b = entry("p2");
      return true;
    });
    expect(Object.keys(ledger)).toEqual(["a", "b"]);
    expect(readLedgerFile(dir, "s")).toEqual(ledger);
  });
});
