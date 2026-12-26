import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { privateFileStore, privateFileStoreSync } from "./private-file-store.js";

let base: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "private-file-store-"));
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

// GoClaw port: an agent directory created before fs-safe 0.8 can be 0755.
describe.skipIf(process.platform === "win32")("private file store on an existing directory", () => {
  const openDir = () => {
    const dir = path.join(base, "agent");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    return dir;
  };
  const mode = (target: string) => fs.statSync(target).mode & 0o777;

  it("tightens it and writes", async () => {
    const dir = openDir();
    await privateFileStore(dir).writeText("models.json", "{}");
    expect(fs.readFileSync(path.join(dir, "models.json"), "utf8")).toBe("{}");
    expect([mode(dir), mode(path.join(dir, "models.json"))]).toEqual([0o700, 0o600]);
  });

  it("tightens it and writes, sync", () => {
    const dir = openDir();
    privateFileStoreSync(dir).writeText("prefs.json", "{}");
    expect([mode(dir), mode(path.join(dir, "prefs.json"))]).toEqual([0o700, 0o600]);
  });

  it("does not follow or change a symlinked root", async () => {
    const dir = openDir();
    const link = path.join(base, "link");
    fs.symlinkSync(dir, link);
    await expect(privateFileStore(link).writeText("models.json", "{}")).rejects.toThrow();
    expect(mode(dir)).toBe(0o755);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
