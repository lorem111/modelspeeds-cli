import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import {
  VERSION,
  calcCost,
  findModel,
  parseArgs,
  parseTokenCount,
  run,
} from "../bin/modelspeeds.mjs";

const FIXTURE = {
  source: "https://openrouter.ai/api/v1/models",
  lastSynced: "2026-12-22",
  count: 4,
  models: [
    {
      slug: "alpha-fast",
      name: "Alpha Fast",
      provider: "Alpha",
      providerSlug: "alpha",
      openrouterId: "alpha/alpha-fast",
      tier: "Fast / Mini",
      inputPer1M: 0.2,
      outputPer1M: 0.6,
      cacheReadPer1M: 0.05,
      cacheWritePer1M: 0.25,
      blendedPer1M: 0.3,
      isFree: false,
      contextWindow: 200000,
      maxOutput: 32000,
      inputModalities: ["text"],
      isOpenWeight: false,
      supportsTools: true,
      supportsReasoning: false,
      snapshotTtftMs: 420,
      tokensPerSec: 210.5,
      valueScore: 88,
      aaIntelligenceIndex: 42,
      codingScore: 45,
      endpointCount: 3,
      uptime1d: 99.9,
      prominenceScore: 80,
      telemetryStatus: "live",
    },
    {
      slug: "beta-flagship",
      name: "Beta Flagship",
      provider: "Beta",
      providerSlug: "beta",
      openrouterId: "beta/beta-flagship",
      tier: "Flagship",
      inputPer1M: 3.0,
      outputPer1M: 15.0,
      cacheReadPer1M: 0.3,
      cacheWritePer1M: 3.75,
      blendedPer1M: 6.0,
      isFree: false,
      contextWindow: 1000000,
      maxOutput: 128000,
      inputModalities: ["text", "image"],
      isOpenWeight: false,
      supportsTools: true,
      supportsReasoning: true,
      snapshotTtftMs: 1850,
      tokensPerSec: 125.0,
      valueScore: 62,
      aaIntelligenceIndex: 64,
      codingScore: 61,
      endpointCount: 4,
      uptime1d: 100,
      prominenceScore: 95,
      telemetryStatus: "live",
    },
    {
      slug: "gamma-turbo",
      name: "Gamma Turbo",
      provider: "Gamma",
      providerSlug: "gamma",
      openrouterId: "gamma/gamma-turbo",
      tier: "Balanced",
      inputPer1M: 0.5,
      outputPer1M: 2.0,
      cacheReadPer1M: null,
      cacheWritePer1M: null,
      blendedPer1M: 0.875,
      isFree: false,
      contextWindow: 128000,
      maxOutput: 16384,
      inputModalities: ["text"],
      isOpenWeight: true,
      supportsTools: true,
      supportsReasoning: true,
      snapshotTtftMs: 910,
      tokensPerSec: 450.2,
      valueScore: 79,
      aaIntelligenceIndex: 50,
      codingScore: 49,
      endpointCount: 2,
      uptime1d: 99.5,
      prominenceScore: 70,
      telemetryStatus: "live",
    },
    {
      slug: "delta-free",
      name: "Delta (Free)",
      provider: "Delta",
      providerSlug: "delta",
      openrouterId: "delta/delta:free",
      tier: "Open-Weight / Free",
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0,
      blendedPer1M: 0,
      isFree: true,
      contextWindow: 256000,
      maxOutput: 65536,
      inputModalities: ["text", "image"],
      isOpenWeight: true,
      supportsTools: true,
      supportsReasoning: true,
      snapshotTtftMs: null,
      tokensPerSec: null,
      valueScore: 100,
      aaIntelligenceIndex: null,
      codingScore: null,
      endpointCount: 1,
      uptime1d: 98.2,
      prominenceScore: 60,
      telemetryStatus: "synced",
    },
  ],
};

let tmpDir;
let fixturePath;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "modelspeeds-test-"));
  fixturePath = path.join(tmpDir, "models.json");
  fs.writeFileSync(fixturePath, JSON.stringify(FIXTURE), "utf8");
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function execCli(argv) {
  const out = [];
  const err = [];
  const code = await run(argv, {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    isTTY: false,
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("modelspeeds-cli", () => {
  it("parses human token counts", () => {
    assert.equal(parseTokenCount("10M"), 10_000_000);
    assert.equal(parseTokenCount("3m"), 3_000_000);
    assert.equal(parseTokenCount("500k"), 500_000);
    assert.equal(parseTokenCount("1.5B"), 1_500_000_000);
    assert.equal(parseTokenCount("1,250,000"), 1_250_000);
    assert.throws(() => parseTokenCount("ten-million"));
  });

  it("parses flags including --flag=value", () => {
    const parsed = parseArgs(["fastest", "--under-price=1.0", "-n", "5", "--json"]);
    assert.equal(parsed.command, "fastest");
    assert.equal(parsed.flags["--under-price"], "1.0");
    assert.equal(parsed.flags["-n"], "5");
    assert.equal(parsed.flags["--json"], true);
  });

  it("finds models by slug, openrouterId, or fuzzy name", () => {
    assert.equal(findModel(FIXTURE.models, "alpha-fast").model.slug, "alpha-fast");
    assert.equal(findModel(FIXTURE.models, "beta/beta-flagship").model.slug, "beta-flagship");
    assert.equal(findModel(FIXTURE.models, "BetaFlagship").model.slug, "beta-flagship");
    assert.equal(findModel(FIXTURE.models, "nonexistent"), null);
  });

  it("calculates cost breakdown and generation estimate accurately", () => {
    const model = FIXTURE.models[0]; // in 0.2, out 0.6, cacheRead 0.05, tps 210.5, ttft 420ms
    const res = calcCost(model, 10_000_000, 3_000_000, 2_000_000, 0);
    assert.ok(Math.abs(res.inputCost - 2.0) < 1e-9);
    assert.ok(Math.abs(res.outputCost - 1.8) < 1e-9);
    assert.ok(Math.abs(res.cacheReadCost - 0.1) < 1e-9);
    assert.ok(Math.abs(res.totalCost - 3.9) < 1e-9);
    assert.ok(res.estGenSeconds > 14_000);
  });

  it("returns version", async () => {
    const r = await execCli(["--version"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), VERSION);
  });

  it("runs top with --limit and --sort", async () => {
    const r = await execCli(["top", "--limit", "2", "--sort", "value", "--file", fixturePath, "--json"]);
    assert.equal(r.code, 0);
    const data = JSON.parse(r.stdout);
    assert.equal(data.length, 2);
    assert.equal(data[0].slug, "delta-free");
    assert.equal(data[1].slug, "alpha-fast");

    const rPaid = await execCli(["top", "--paid", "--sort", "intel", "--file", fixturePath, "--json"]);
    const paid = JSON.parse(rPaid.stdout);
    assert.equal(paid[0].slug, "beta-flagship");
  });

  it("runs fastest --under-price and --by ttft", async () => {
    const r = await execCli(["fastest", "--under-price", "1.0", "--file", fixturePath, "--json"]);
    const data = JSON.parse(r.stdout);
    assert.equal(data.length, 2);
    assert.equal(data[0].slug, "gamma-turbo"); // 450.2 tok/s under $1
    assert.equal(data[1].slug, "alpha-fast"); // 210.5 tok/s under $1

    const rTtft = await execCli(["fastest", "--under-price", "1.0", "--by", "ttft", "--file", fixturePath, "--json"]);
    const ttftData = JSON.parse(rTtft.stdout);
    assert.equal(ttftData[0].slug, "alpha-fast"); // 420ms lowest TTFT
  });

  it("runs compare between two models", async () => {
    const r = await execCli(["compare", "alpha-fast", "beta-flagship", "--file", fixturePath]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /alpha-fast/);
    assert.match(r.stdout, /beta-flagship/);
    assert.match(r.stdout, /Snapshot TTFT/);
  });

  it("runs cost with single model and ranked list", async () => {
    const r = await execCli(["cost", "--in", "10M", "--out", "3M", "--model", "beta-flagship", "--file", fixturePath]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /\$75\.00/); // 10*3 + 3*15 = 75

    const rList = await execCli(["cost", "--in", "10M", "--out", "3M", "--paid", "--file", fixturePath, "--json"]);
    const rows = JSON.parse(rList.stdout);
    assert.equal(rows[0].slug, "alpha-fast");
    assert.equal(rows[0].totalCost, 3.8);
  });

  it("runs free command", async () => {
    const r = await execCli(["free", "--file", fixturePath]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /delta-free/);
    assert.doesNotMatch(r.stdout, /beta-flagship/);
  });

  it("runs json command with filters", async () => {
    const r = await execCli(["json", "--free", "--compact", "--file", fixturePath]);
    assert.equal(r.code, 0);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.models[0].slug, "delta-free");
    assert.ok(!r.stdout.includes("\n"));
  });

  it("exits cleanly on unknown command or missing model", async () => {
    await assert.rejects(() => execCli(["bogus", "--file", fixturePath]), /Unknown command/);
    await assert.rejects(() => execCli(["compare", "alpha-fast", "missing", "--file", fixturePath]), /not found/);
  });
});
