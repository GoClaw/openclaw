// GoClaw port: memory.write never reports a cleared file while its old text can still be found.
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const forgetActiveWorkspaceMemoryFile = vi.hoisted(() => vi.fn());
const warn = vi.fn();

vi.mock("../../plugins/memory-runtime.js", () => ({
  forgetActiveWorkspaceMemoryFile,
  getActiveMemorySearchManagerCore: vi.fn(async () => ({ manager: null })),
}));

import { memoryHandlers } from "./memory.js";

describe("memory.write", () => {
  let testState: OpenClawTestState;
  let workspaceDir: string;
  let cfg: OpenClawConfig;

  beforeEach(async () => {
    testState = await createOpenClawTestState({ label: "memory-write" });
    workspaceDir = path.join(testState.stateDir, "workspace");
    cfg = {
      agents: { defaults: { workspace: workspaceDir }, list: [{ id: "main", default: true }] },
    };
    forgetActiveWorkspaceMemoryFile.mockReset().mockResolvedValue(true);
    warn.mockReset();
  });

  afterEach(async () => {
    await testState.cleanup();
  });

  async function write(file: string, content: string) {
    const respond = vi.fn();
    await expectDefined(
      memoryHandlers["memory.write"],
      "memory.write handler",
    )({
      req: { id: "memory-write-test" } as never,
      params: { path: file, content } as never,
      respond: respond as unknown as RespondFn,
      context: {
        getRuntimeConfig: () => cfg,
        logGateway: { warn },
      } as unknown as GatewayRequestContext,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledTimes(1);
    return respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
  }

  it("forgets the previous copies after the file has its new content", async () => {
    forgetActiveWorkspaceMemoryFile.mockImplementation(async () => {
      expect(await fs.readFile(path.join(workspaceDir, "MEMORY.md"), "utf8")).toBe("");
      return true;
    });
    const [ok] = await write("./MEMORY.md", "");
    expect(ok).toBe(true);
    expect(forgetActiveWorkspaceMemoryFile).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      workspaceDir,
      relativePath: "MEMORY.md",
      cleared: true,
    });
  });

  it("reports a failure when a copy could not be removed", async () => {
    forgetActiveWorkspaceMemoryFile.mockRejectedValue(new Error("index is busy"));
    const [ok, , error] = await write("memory/2026-12-24.md", "");
    expect(ok).toBe(false);
    expect(error?.message).toContain("index is busy");
  });

  it("keeps a saved edit as saved when the previous text could not be removed yet", async () => {
    forgetActiveWorkspaceMemoryFile.mockRejectedValue(new Error("index is busy"));
    const [ok, payload] = await write("MEMORY.md", "- nueva nota\n");
    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true, path: "MEMORY.md", previousTextRemains: true });
    expect(await fs.readFile(path.join(workspaceDir, "MEMORY.md"), "utf8")).toBe("- nueva nota\n");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { content: "", expected: false },
    { content: "- nueva nota\n", expected: true },
  ])(
    "without a memory plugin, writing $content answers $expected",
    async ({ content, expected }) => {
      forgetActiveWorkspaceMemoryFile.mockResolvedValue(false);
      const [ok] = await write("MEMORY.md", content);
      expect(ok).toBe(expected);
    },
  );
});
