import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { ArchiveSecurityError, extractArchive } from "../infra/archive.js";

/** Extracts a hostile archive into a folder of parentDir: it must be refused and write nothing. */
export async function expectExtractionStaysInside(archivePath: string, parentDir: string) {
  const destDir = path.join(parentDir, "extract");
  fs.mkdirSync(destDir);
  await expect(extractArchive({ archivePath, destDir, timeoutMs: 10_000 })).rejects.toBeInstanceOf(
    ArchiveSecurityError,
  );
  expect(fs.readdirSync(parentDir, { recursive: true })).toEqual(["extract"]);
}
