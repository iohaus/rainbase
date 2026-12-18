import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BuildHardenedContainerArgs, IsolatedCommandRunner } from "../../src/tools/verification/index.ts";

const TEST_IMAGE = "docker.io/library/node:26.15.0-slim";
const tempDirs: string[] = [];

function CreateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function HasPodmanAndImage(): boolean {
  try {
    execFileSync("podman", ["image", "exists", TEST_IMAGE], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("IsolatedCommandRunner hardening and container security", () => {
  it("builds hardened rootless container arguments with read-only source, cap-drop, and no-network default", () => {
    const args = BuildHardenedContainerArgs({
      containerName: "rainbase-test-1",
      imageRef: TEST_IMAGE,
      sourceSnapshotDir: "/tmp/source",
      scratchWorkspaceDir: "/tmp/scratch",
      readOnlyCacheDir: "/tmp/cache",
      workingDir: "/workspace",
      cpuLimit: 1,
      memoryMb: 256,
      pidsLimit: 64,
      allowNetwork: false,
      env: { CI: "true", NODE_ENV: "test" },
      command: ["node", "-v"],
    });

    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges");
    expect(args).toContain("none");
    expect(args).toContain("/tmp/source:/source:ro");
    expect(args).toContain("/tmp/scratch:/workspace:rw");
    expect(args).toContain("/tmp/cache:/cache:ro");
    expect(args).toContain("CI=true");
  });

  it("rejects empty commands and missing source directories before invoking runtime", async () => {
    const runner = new IsolatedCommandRunner("podman");

    const emptyCmd = await runner.Run({
      imageRef: TEST_IMAGE,
      sourceSnapshotDir: tmpdir(),
      command: [],
    });
    expect(emptyCmd.ok).toBe(false);
    if (!emptyCmd.ok) {
      expect(emptyCmd.error.code).toBe("EMPTY_CONTAINER_COMMAND");
    }

    const missingSource = await runner.Run({
      imageRef: TEST_IMAGE,
      sourceSnapshotDir: join(tmpdir(), "rainbase-nonexistent-snapshot-dir"),
      command: ["node", "-v"],
    });
    expect(missingSource.ok).toBe(false);
    if (!missingSource.ok) {
      expect(missingSource.error.code).toBe("MISSING_SOURCE_SNAPSHOT_DIR");
    }
  });

  it.skipIf(!HasPodmanAndImage())(
    "enforces read-only rootfs, source immutability, network isolation, and deterministic timeout cleanup in rootless Podman",
    async () => {
      const sourceDir = CreateTempDir("rainbase-iso-src-");
      const originalContent = "immutable-snapshot-bytes\n";
      writeFileSync(join(sourceDir, "input.txt"), originalContent, "utf8");

      const runner = new IsolatedCommandRunner("podman");

      const probeScript = [
        "const fs = require('node:fs');",
        "let roRootBlocked = false;",
        "try { fs.writeFileSync('/etc/rainbase-escape', 'x'); } catch { roRootBlocked = true; }",
        "let roSourceBlocked = false;",
        "try { fs.writeFileSync('/source/input.txt', 'mutated'); } catch { roSourceBlocked = true; }",
        "fs.writeFileSync('/workspace/input.txt', 'scratch-modified');",
        "const hostSecretMissing = !fs.existsSync('/host-secret');",
        "console.log(JSON.stringify({ roRootBlocked, roSourceBlocked, hostSecretMissing }));",
      ].join(" ");

      const isolationRes = await runner.Run({
        imageRef: TEST_IMAGE,
        sourceSnapshotDir: sourceDir,
        command: ["node", "-e", probeScript],
        memoryMb: 256,
        pidsLimit: 64,
        timeoutMs: 15_000,
      });

      expect(isolationRes.ok).toBe(true);
      if (!isolationRes.ok) return;

      expect(isolationRes.value.exitCode).toBe(0);
      expect(isolationRes.value.timedOut).toBe(false);
      expect(isolationRes.value.imageDigest).not.toBeNull();
      const parsed = JSON.parse(isolationRes.value.stdout.trim()) as {
        readonly roRootBlocked: boolean;
        readonly roSourceBlocked: boolean;
        readonly hostSecretMissing: boolean;
      };
      expect(parsed.roRootBlocked).toBe(true);
      expect(parsed.roSourceBlocked).toBe(true);
      expect(parsed.hostSecretMissing).toBe(true);
      expect(readFileSync(join(sourceDir, "input.txt"), "utf8")).toBe(originalContent);

      const netRes = await runner.Run({
        imageRef: TEST_IMAGE,
        sourceSnapshotDir: sourceDir,
        command: ["node", "-e", "fetch('https://1.1.1.1').then(() => process.exit(0)).catch(() => process.exit(42))"],
        timeoutMs: 10_000,
      });
      expect(netRes.ok).toBe(true);
      if (netRes.ok) {
        expect(netRes.value.exitCode).toBe(42);
      }

      const timeoutRes = await runner.Run({
        imageRef: TEST_IMAGE,
        sourceSnapshotDir: sourceDir,
        command: ["node", "-e", "setTimeout(() => {}, 30000)"],
        timeoutMs: 1_500,
      });
      expect(timeoutRes.ok).toBe(true);
      if (timeoutRes.ok) {
        expect(timeoutRes.value.timedOut).toBe(true);
        const psOut = execFileSync("podman", ["ps", "-a", "--format", "{{.Names}}"], { encoding: "utf8" });
        expect(psOut).not.toContain(timeoutRes.value.containerName);
      }
    },
    45_000,
  );
});
