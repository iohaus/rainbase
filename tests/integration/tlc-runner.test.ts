import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHA256Hex } from "../../src/state/index.ts";
import { ClassifyTlcOutput, TlcRunner } from "../../src/tools/verification/index.ts";

const tempDirs: string[] = [];

function CreateTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function LocateTlcJar(): string | null {
  const fromEnv = process.env["TLC_JAR_PATH"];
  if (fromEnv !== undefined && existsSync(fromEnv)) {
    return fromEnv;
  }
  const defaultPath = join(homedir(), "opt", "tla-toolbox", "toolbox", "tla2tools.jar");
  return existsSync(defaultPath) ? defaultPath : null;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TlcRunner formal verification execution and classification", () => {
  it("rejects Apalache requests with a typed unsupported backend error", async () => {
    const runner = new TlcRunner();
    const res = await runner.Run({
      backend: "apalache",
      tlcJarPath: "/nonexistent/tla2tools.jar",
      specPath: "/nonexistent/Spec.tla",
      cfgPath: "/nonexistent/Spec.cfg",
      expectedSpecDigest: SHA256Hex("spec"),
      expectedCfgDigest: SHA256Hex("cfg"),
      sourceDigest: SHA256Hex("src"),
      propertyIds: ["prop-1"],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("UNSUPPORTED_VERIFICATION_BACKEND");
    }
  });

  it("classifies pass, fail with counterexample, OOM, and timeout outputs strictly", () => {
    const pass = ClassifyTlcOutput({
      stdout: "TLC2 Version 2.19\nModel checking completed. No error has been found.",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    });
    expect(pass.outcome).toBe("pass");

    const fail = ClassifyTlcOutput({
      stdout: "Error: Invariant Safe is violated.\nError: The behavior up to this point is:\nState 1: x = 0\nState 2: x = 3",
      stderr: "",
      exitCode: 12,
      timedOut: false,
    });
    expect(fail.outcome).toBe("fail");
    expect(fail.counterexampleText).toContain("State 2: x = 3");

    const oom = ClassifyTlcOutput({
      stdout: "",
      stderr: "java.lang.OutOfMemoryError: Java heap space",
      exitCode: 1,
      timedOut: false,
    });
    expect(oom.outcome).toBe("inconclusive");

    const timeout = ClassifyTlcOutput({
      stdout: "Progress(1000)",
      stderr: "",
      exitCode: 137,
      timedOut: true,
    });
    expect(timeout.outcome).toBe("inconclusive");
  });

  it("returns invalid when spec or cfg digest does not match expected immutable artifact digest", async () => {
    const dir = CreateTempDir("rainbase-tlc-invalid-");
    const jarPath = join(dir, "fake.jar");
    const specPath = join(dir, "Spec.tla");
    const cfgPath = join(dir, "Spec.cfg");
    writeFileSync(jarPath, "placeholder", "utf8");
    writeFileSync(specPath, "---- MODULE Spec ----\n====\n", "utf8");
    writeFileSync(cfgPath, "INIT Init\n", "utf8");

    const runner = new TlcRunner();
    const res = await runner.Run({
      backend: "tlc",
      tlcJarPath: jarPath,
      specPath,
      cfgPath,
      expectedSpecDigest: SHA256Hex("tampered-different-spec"),
      expectedCfgDigest: SHA256Hex("INIT Init\n"),
      sourceDigest: SHA256Hex("src"),
      propertyIds: ["Safe"],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.outcome).toBe("invalid");
    }
  });

  const tlcJar = LocateTlcJar();

  it.skipIf(tlcJar === null)(
    "executes real TLC models for pass, fail with counterexample, and timeout inconclusive",
    async () => {
      if (tlcJar === null) return;
      const runner = new TlcRunner();

      const passDir = CreateTempDir("rainbase-tlc-pass-");
      const passSpec = [
        "---- MODULE CounterPass ----",
        "EXTENDS Integers",
        "VARIABLE x",
        "Init == x = 0",
        "Next == x' = IF x < 3 THEN x + 1 ELSE 0",
        "Safe == x >= 0 /\\ x <= 3",
        "====",
      ].join("\n");
      const passCfg = "INIT Init\nNEXT Next\nINVARIANT Safe\n";
      const passSpecPath = join(passDir, "CounterPass.tla");
      const passCfgPath = join(passDir, "CounterPass.cfg");
      writeFileSync(passSpecPath, passSpec, "utf8");
      writeFileSync(passCfgPath, passCfg, "utf8");

      const passRes = await runner.Run({
        backend: "tlc",
        tlcJarPath: tlcJar,
        specPath: passSpecPath,
        cfgPath: passCfgPath,
        expectedSpecDigest: SHA256Hex(passSpec),
        expectedCfgDigest: SHA256Hex(passCfg),
        sourceDigest: SHA256Hex("src-pass"),
        propertyIds: ["Safe"],
        workers: 1,
        memoryMb: 256,
        timeoutMs: 20_000,
      });
      expect(passRes.ok).toBe(true);
      if (passRes.ok) {
        expect(passRes.value.outcome).toBe("pass");
        expect(passRes.value.tlcVersion).not.toBeNull();
        expect(passRes.value.counterexampleText).toBeNull();
      }

      const failDir = CreateTempDir("rainbase-tlc-fail-");
      const failSpec = [
        "---- MODULE CounterFail ----",
        "EXTENDS Integers",
        "VARIABLE x",
        "Init == x = 0",
        "Next == x' = x + 1",
        "Safe == x < 2",
        "====",
      ].join("\n");
      const failCfg = "INIT Init\nNEXT Next\nINVARIANT Safe\n";
      const failSpecPath = join(failDir, "CounterFail.tla");
      const failCfgPath = join(failDir, "CounterFail.cfg");
      writeFileSync(failSpecPath, failSpec, "utf8");
      writeFileSync(failCfgPath, failCfg, "utf8");

      const failRes = await runner.Run({
        backend: "tlc",
        tlcJarPath: tlcJar,
        specPath: failSpecPath,
        cfgPath: failCfgPath,
        expectedSpecDigest: SHA256Hex(failSpec),
        expectedCfgDigest: SHA256Hex(failCfg),
        sourceDigest: SHA256Hex("src-fail"),
        propertyIds: ["Safe"],
        workers: 1,
        memoryMb: 256,
        timeoutMs: 20_000,
      });
      expect(failRes.ok).toBe(true);
      if (failRes.ok) {
        expect(failRes.value.outcome).toBe("fail");
        expect(failRes.value.counterexampleText).toContain("State 3");
        expect(failRes.value.counterexampleDigest).not.toBeNull();
      }

      const slowDir = CreateTempDir("rainbase-tlc-slow-");
      const slowSpec = [
        "---- MODULE UnboundedSlow ----",
        "EXTENDS Integers",
        "VARIABLE x",
        "Init == x = 0",
        "Next == x' = x + 1",
        "Safe == x >= 0",
        "====",
      ].join("\n");
      const slowCfg = "INIT Init\nNEXT Next\nINVARIANT Safe\n";
      const slowSpecPath = join(slowDir, "UnboundedSlow.tla");
      const slowCfgPath = join(slowDir, "UnboundedSlow.cfg");
      writeFileSync(slowSpecPath, slowSpec, "utf8");
      writeFileSync(slowCfgPath, slowCfg, "utf8");

      const slowRes = await runner.Run({
        backend: "tlc",
        tlcJarPath: tlcJar,
        specPath: slowSpecPath,
        cfgPath: slowCfgPath,
        expectedSpecDigest: SHA256Hex(slowSpec),
        expectedCfgDigest: SHA256Hex(slowCfg),
        sourceDigest: SHA256Hex("src-slow"),
        propertyIds: ["Safe"],
        workers: 1,
        memoryMb: 256,
        timeoutMs: 1_000,
      });
      expect(slowRes.ok).toBe(true);
      if (slowRes.ok) {
        expect(slowRes.value.outcome).toBe("inconclusive");
        expect(slowRes.value.timedOut).toBe(true);
      }
    },
    60_000,
  );
});
