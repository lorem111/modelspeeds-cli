#!/usr/bin/env node
/**
 * modelspeeds-cli — Zero-dependency CLI for live LLM TTFT, throughput,
 * pricing, and value rankings from https://modelspeeds.com
 *
 * License: MIT
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "1.0.0";
export const DEFAULT_URL = "https://modelspeeds.com/data/models.json";
export const DEFAULT_CACHE_TTL_SEC = 300;
export const HOMEPAGE = "https://modelspeeds.com";

// ---------------------------------------------------------------------------
// Formatting & ANSI helpers
// ---------------------------------------------------------------------------

function makeStyler(useColor) {
  const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    green: wrap("32"),
    cyan: wrap("36"),
    yellow: wrap("33"),
    red: wrap("31"),
    magenta: wrap("35"),
  };
}

export function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, "");
}

export function fmtPrice(val, free = false) {
  if (free || val === 0) return "$0.00";
  if (val == null || Number.isNaN(val)) return "-";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  if (val < 1) return `$${val.toFixed(3)}`;
  if (val < 10) return `$${val.toFixed(2)}`;
  return `$${val.toFixed(2)}`;
}

export function fmtMoney(val) {
  if (val == null || Number.isNaN(val)) return "-";
  if (val === 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  if (val < 1) return `$${val.toFixed(3)}`;
  if (val >= 1000) return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${val.toFixed(2)}`;
}

export function fmtMs(val) {
  if (val == null || Number.isNaN(val)) return "-";
  if (val >= 1000) return `${(val / 1000).toFixed(2)}s`;
  return `${Math.round(val)}ms`;
}

export function fmtTps(val) {
  if (val == null || Number.isNaN(val)) return "-";
  return `${val.toFixed(1)}`;
}

export function fmtCtx(val) {
  if (val == null || Number.isNaN(val)) return "-";
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (val >= 1000) return `${Math.round(val / 1000)}k`;
  return String(val);
}

export function fmtDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "-";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

export function fmtScore(val) {
  if (val == null || Number.isNaN(val)) return "-";
  return String(Math.round(val * 10) / 10);
}

export function fmtBool(val) {
  return val ? "yes" : "no";
}

export function renderTable(headers, rows, aligns = [], style = makeStyler(false)) {
  const widths = headers.map((h, i) => {
    let max = stripAnsi(h).length;
    for (const r of rows) {
      const len = stripAnsi(r[i] ?? "").length;
      if (len > max) max = len;
    }
    return max;
  });

  const pad = (cell, w, align) => {
    const s = String(cell ?? "");
    const extra = Math.max(0, w - stripAnsi(s).length);
    return align === "right" ? " ".repeat(extra) + s : s + " ".repeat(extra);
  };

  const headLine = headers.map((h, i) => style.bold(pad(h, widths[i], aligns[i]))).join("  ");
  const sepLine = style.dim(widths.map((w) => "-".repeat(w)).join("  "));
  const body = rows.map((r) => r.map((c, i) => pad(c, widths[i], aligns[i])).join("  "));
  return [headLine, sepLine, ...body].join("\n");
}

// ---------------------------------------------------------------------------
// Parsing & model lookup
// ---------------------------------------------------------------------------

export function parseTokenCount(raw) {
  if (raw == null) return 0;
  const cleaned = String(raw).trim().replace(/[,_\s]/g, "");
  if (!cleaned) return 0;
  const match = /^([0-9]+(?:\.[0-9]+)?)([kKmMbB]?)$/.exec(cleaned);
  if (!match) {
    throw new UsageError(`Invalid token count "${raw}". Use numbers like 500k, 10M, 1.5B, or 250000.`);
  }
  const num = Number.parseFloat(match[1]);
  const suffix = match[2].toLowerCase();
  const mult = suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : suffix === "b" ? 1e9 : 1;
  return num * mult;
}

export function findModel(models, query) {
  const q = String(query).trim().toLowerCase();
  if (!q) return null;

  // 1. Exact slug or openrouterId or probeModelId
  const exact = models.find(
    (m) =>
      (m.slug || "").toLowerCase() === q ||
      (m.openrouterId || "").toLowerCase() === q ||
      (m.probeModelId || "").toLowerCase() === q ||
      (m.name || "").toLowerCase() === q
  );
  if (exact) return { model: exact };

  // 2. Normalized slug match (ignore slashes/dots/spaces)
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const qn = norm(q);
  const normExact = models.find(
    (m) => norm(m.slug) === qn || norm(m.openrouterId) === qn || norm(m.name) === qn
  );
  if (normExact) return { model: normExact };

  // 3. Substring match
  const partial = models.filter(
    (m) =>
      (m.slug || "").toLowerCase().includes(q) ||
      (m.openrouterId || "").toLowerCase().includes(q) ||
      (m.name || "").toLowerCase().includes(q)
  );
  if (partial.length === 1) return { model: partial[0] };
  if (partial.length > 1) {
    // Prefer shortest exact prefix or highest prominence
    partial.sort((a, b) => (b.prominenceScore ?? 0) - (a.prominenceScore ?? 0));
    return { ambiguous: partial.slice(0, 8) };
  }
  return null;
}

export function calcCost(model, inTokens, outTokens, cacheReadTokens = 0, cacheWriteTokens = 0) {
  const inRate = model.inputPer1M ?? 0;
  const outRate = model.outputPer1M ?? 0;
  const crRate = model.cacheReadPer1M != null ? model.cacheReadPer1M : inRate;
  const cwRate = model.cacheWritePer1M != null ? model.cacheWritePer1M : inRate;

  const inputCost = (inTokens / 1e6) * inRate;
  const outputCost = (outTokens / 1e6) * outRate;
  const cacheReadCost = (cacheReadTokens / 1e6) * crRate;
  const cacheWriteCost = (cacheWriteTokens / 1e6) * cwRate;
  const totalCost = inputCost + outputCost + cacheReadCost + cacheWriteCost;
  const totalTokens = inTokens + outTokens + cacheReadTokens + cacheWriteTokens;
  const effectivePer1M = totalTokens > 0 ? (totalCost / totalTokens) * 1e6 : 0;

  let estGenSeconds = null;
  if (model.tokensPerSec != null && model.tokensPerSec > 0 && outTokens > 0) {
    estGenSeconds = outTokens / model.tokensPerSec + (model.snapshotTtftMs ?? 0) / 1000;
  }

  return {
    slug: model.slug,
    name: model.name,
    provider: model.provider,
    isFree: Boolean(model.isFree),
    inputTokens: inTokens,
    outputTokens: outTokens,
    cacheReadTokens,
    cacheWriteTokens,
    inputCost,
    outputCost,
    cacheReadCost,
    cacheWriteCost,
    totalCost,
    effectivePer1M,
    estGenSeconds,
    tokensPerSec: model.tokensPerSec ?? null,
    snapshotTtftMs: model.snapshotTtftMs ?? null,
  };
}

// ---------------------------------------------------------------------------
// Data fetching with lightweight XDG cache & offline fallback
// ---------------------------------------------------------------------------

function getCachePath() {
  const base =
    process.env.MODELSPEEDS_CACHE_DIR ||
    path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "modelspeeds");
  return path.join(base, "models.json");
}

function readCache() {
  try {
    const p = getCachePath();
    if (!fs.existsSync(p)) return null;
    const stat = fs.statSync(p);
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return { data, ageSec: (Date.now() - stat.mtimeMs) / 1000, path: p };
  } catch {
    return null;
  }
}

function writeCache(rawText) {
  try {
    const p = getCachePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, rawText, "utf8");
  } catch {
    // Non-fatal if cache dir is not writable
  }
}

export async function loadCatalog({
  url = process.env.MODELSPEEDS_URL || DEFAULT_URL,
  file = process.env.MODELSPEEDS_FILE || null,
  cacheTtl = DEFAULT_CACHE_TTL_SEC,
  refresh = false,
  noCache = false,
  warn = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  if (file) {
    const text = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(text);
    return normalizeCatalog(parsed);
  }

  const useCache = !noCache && url === DEFAULT_URL;
  const cached = useCache ? readCache() : null;
  if (cached && !refresh && cached.ageSec <= cacheTtl) {
    return normalizeCatalog(cached.data);
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": `modelspeeds-cli/${VERSION} (+${HOMEPAGE})` },
    });
    clearTimeout(timer);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const text = await resp.text();
    const parsed = JSON.parse(text);
    if (useCache) writeCache(text);
    return normalizeCatalog(parsed);
  } catch (err) {
    if (cached) {
      warn(`Warning: failed to reach ${url} (${err.message}); using stale cache (${Math.round(cached.ageSec)}s old).`);
      return normalizeCatalog(cached.data);
    }
    throw new CliError(`Failed to fetch models from ${url}: ${err.message}`);
  }
}

function normalizeCatalog(raw) {
  if (Array.isArray(raw)) {
    return { source: DEFAULT_URL, lastSynced: null, count: raw.length, models: raw };
  }
  if (!raw || !Array.isArray(raw.models)) {
    throw new CliError("Invalid catalog JSON: expected object with 'models' array.");
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Errors & Argument parser
// ---------------------------------------------------------------------------

export class CliError extends Error {
  constructor(msg, code = 1) {
    super(msg);
    this.code = code;
  }
}

export class UsageError extends CliError {
  constructor(msg) {
    super(msg, 2);
  }
}

const VALUE_FLAGS = new Set([
  "--limit",
  "-n",
  "--sort",
  "--under-price",
  "--by",
  "--tier",
  "--provider",
  "--in",
  "--out",
  "--cache-read",
  "--cache-write",
  "--model",
  "--url",
  "--file",
  "--cache-ttl",
]);

export function parseArgs(argv) {
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      flags[arg.slice(0, idx)] = arg.slice(idx + 1);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) throw new UsageError(`Option ${arg} requires a value.`);
      flags[arg] = argv[++i];
      continue;
    }
    if (arg.startsWith("-")) {
      flags[arg] = true;
      continue;
    }
    positional.push(arg);
  }

  return {
    command: positional[0] || "help",
    args: positional.slice(1),
    flags,
  };
}

function getNumFlag(flags, keys, fallback) {
  for (const k of keys) {
    if (flags[k] !== undefined && flags[k] !== true) {
      const v = Number(flags[k]);
      if (!Number.isFinite(v)) throw new UsageError(`Invalid number for ${k}: ${flags[k]}`);
      return v;
    }
  }
  return fallback;
}

function filterCommon(models, flags) {
  let out = [...models];
  if (flags["--live"]) out = out.filter((m) => m.telemetryStatus === "live" || m.tokensPerSec != null);
  if (flags["--paid"]) out = out.filter((m) => !m.isFree);
  if (flags["--tier"]) {
    const t = String(flags["--tier"]).toLowerCase();
    out = out.filter((m) => (m.tier || "").toLowerCase().includes(t));
  }
  if (flags["--provider"]) {
    const p = String(flags["--provider"]).toLowerCase();
    out = out.filter(
      (m) => (m.provider || "").toLowerCase().includes(p) || (m.providerSlug || "").toLowerCase().includes(p)
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function sortTop(models, sortKey) {
  const by = (sortKey || "value").toLowerCase();
  const cmpNullLast = (a, b, dir = -1) => {
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return (a - b) * dir;
  };
  return [...models].sort((a, b) => {
    switch (by) {
      case "speed":
      case "tps":
        return cmpNullLast(a.tokensPerSec, b.tokensPerSec, -1) || cmpNullLast(a.snapshotTtftMs, b.snapshotTtftMs, 1);
      case "ttft":
        return cmpNullLast(a.snapshotTtftMs, b.snapshotTtftMs, 1) || cmpNullLast(a.tokensPerSec, b.tokensPerSec, -1);
      case "price":
      case "cost":
        return (a.blendedPer1M ?? Infinity) - (b.blendedPer1M ?? Infinity);
      case "coding":
        return cmpNullLast(a.codingScore, b.codingScore, -1) || cmpNullLast(a.valueScore, b.valueScore, -1);
      case "intel":
      case "intelligence":
      case "aa":
        return cmpNullLast(a.aaIntelligenceIndex, b.aaIntelligenceIndex, -1) || cmpNullLast(a.valueScore, b.valueScore, -1);
      case "prominence":
        return cmpNullLast(a.prominenceScore, b.prominenceScore, -1);
      case "value":
      default:
        return (
          cmpNullLast(a.valueScore, b.valueScore, -1) ||
          cmpNullLast(a.tokensPerSec, b.tokensPerSec, -1) ||
          cmpNullLast(a.snapshotTtftMs, b.snapshotTtftMs, 1) ||
          (a.blendedPer1M ?? Infinity) - (b.blendedPer1M ?? Infinity)
        );
    }
  });
}

function cmdTop(catalog, flags, style) {
  const limit = getNumFlag(flags, ["--limit", "-n"], 20);
  const sortKey = flags["--sort"] || "value";
  const rows = sortTop(filterCommon(catalog.models, flags), sortKey).slice(0, limit);

  if (flags["--json"]) {
    return JSON.stringify(rows, null, 2);
  }

  const header = `${style.bold("Top LLM Models")} (sorted by ${sortKey}, ${rows.length} of ${catalog.count}${
    catalog.lastSynced ? `, synced ${catalog.lastSynced}` : ""
  })`;
  const table = renderTable(
    ["#", "Model", "Provider", "Value", "Blended/1M", "TTFT", "Tok/s", "Ctx", "Tier"],
    rows.map((m, i) => [
      style.dim(i + 1),
      style.cyan(m.slug),
      m.provider,
      fmtScore(m.valueScore),
      m.isFree ? style.green("FREE") : fmtPrice(m.blendedPer1M),
      fmtMs(m.snapshotTtftMs),
      fmtTps(m.tokensPerSec),
      fmtCtx(m.contextWindow),
      m.tier || "-",
    ]),
    ["right", "left", "left", "right", "right", "right", "right", "right", "left"],
    style
  );
  return `${header}\n\n${table}\n\n${style.dim(`Live telemetry & charts: ${HOMEPAGE}`)}`;
}

function cmdFastest(catalog, flags, style) {
  const limit = getNumFlag(flags, ["--limit", "-n"], 20);
  const underPrice = flags["--free"] ? 0 : getNumFlag(flags, ["--under-price"], null);
  const by = String(flags["--by"] || "tps").toLowerCase();

  let list = filterCommon(catalog.models, flags);
  if (underPrice !== null) {
    list = list.filter((m) => (m.blendedPer1M ?? Infinity) <= underPrice);
  }

  const metricKey = by === "ttft" ? "snapshotTtftMs" : "tokensPerSec";
  const measured = list.filter((m) => m[metricKey] != null);

  measured.sort((a, b) =>
    by === "ttft" ? a.snapshotTtftMs - b.snapshotTtftMs : b.tokensPerSec - a.tokensPerSec
  );

  const rows = measured.slice(0, limit);
  if (flags["--json"]) {
    return JSON.stringify(rows, null, 2);
  }

  const priceNote = underPrice !== null ? ` under ${fmtPrice(underPrice)}/1M blended` : "";
  const metricNote = by === "ttft" ? "lowest TTFT" : "highest tok/s";
  if (rows.length === 0) {
    return `No live-measured models found${priceNote}.\n${style.dim(
      "Tip: try raising --under-price or check `modelspeeds top --sort value` for unmeasured models."
    )}`;
  }

  const header = `${style.bold("Fastest LLM Models")} (${metricNote}${priceNote}, ${rows.length} live)`;
  const table = renderTable(
    ["#", "Model", "Provider", "Tok/s", "TTFT", "Blended/1M", "In/1M", "Out/1M", "Uptime"],
    rows.map((m, i) => [
      style.dim(i + 1),
      style.cyan(m.slug),
      m.provider,
      by === "tps" ? style.green(fmtTps(m.tokensPerSec)) : fmtTps(m.tokensPerSec),
      by === "ttft" ? style.green(fmtMs(m.snapshotTtftMs)) : fmtMs(m.snapshotTtftMs),
      m.isFree ? style.green("FREE") : fmtPrice(m.blendedPer1M),
      fmtPrice(m.inputPer1M, m.isFree),
      fmtPrice(m.outputPer1M, m.isFree),
      m.uptime1d != null ? `${m.uptime1d.toFixed(1)}%` : "-",
    ]),
    ["right", "left", "left", "right", "right", "right", "right", "right", "right"],
    style
  );
  return `${header}\n\n${table}\n\n${style.dim(
    `Tip: pass --by ttft to rank by lowest time-to-first-token. Live feed: ${HOMEPAGE}`
  )}`;
}

function resolveOrThrow(models, query) {
  const res = findModel(models, query);
  if (!res) {
    throw new CliError(`Model "${query}" not found. Try \`modelspeeds top --limit 81\` to browse slugs.`);
  }
  if (res.ambiguous) {
    const names = res.ambiguous.map((m) => `  - ${m.slug} (${m.name})`).join("\n");
    throw new CliError(`Model "${query}" is ambiguous. Did you mean:\n${names}`);
  }
  return res.model;
}

function cmdCompare(catalog, args, flags, style) {
  if (args.length < 2) {
    throw new UsageError("Usage: modelspeeds compare <modelA> <modelB>");
  }
  const a = resolveOrThrow(catalog.models, args[0]);
  const b = resolveOrThrow(catalog.models, args[1]);

  if (flags["--json"]) {
    return JSON.stringify({ modelA: a, modelB: b }, null, 2);
  }

  const pickWinner = (va, vb, lowerBetter = false) => {
    if (va == null || vb == null || va === vb) return "";
    const aWins = lowerBetter ? va < vb : va > vb;
    const diffPct =
      (lowerBetter ? Math.min(va, vb) : Math.min(va, vb)) === 0
        ? null
        : Math.abs((va - vb) / (lowerBetter ? Math.max(va, vb) : Math.min(va, vb))) * 100;
    const winner = aWins ? a.slug : b.slug;
    if (diffPct != null && Number.isFinite(diffPct)) {
      const verb = lowerBetter ? "lower" : "higher";
      return `${style.green(winner)} (${diffPct.toFixed(0)}% ${verb})`;
    }
    return style.green(winner);
  };

  const rows = [
    ["Provider", a.provider, b.provider, ""],
    ["OpenRouter ID", a.openrouterId || "-", b.openrouterId || "-", ""],
    ["Tier", a.tier || "-", b.tier || "-", ""],
    ["Input / 1M", fmtPrice(a.inputPer1M, a.isFree), fmtPrice(b.inputPer1M, b.isFree), pickWinner(a.inputPer1M, b.inputPer1M, true)],
    ["Output / 1M", fmtPrice(a.outputPer1M, a.isFree), fmtPrice(b.outputPer1M, b.isFree), pickWinner(a.outputPer1M, b.outputPer1M, true)],
    ["Blended / 1M (3:1)", fmtPrice(a.blendedPer1M, a.isFree), fmtPrice(b.blendedPer1M, b.isFree), pickWinner(a.blendedPer1M, b.blendedPer1M, true)],
    ["Cache Read / 1M", fmtPrice(a.cacheReadPer1M), fmtPrice(b.cacheReadPer1M), pickWinner(a.cacheReadPer1M, b.cacheReadPer1M, true)],
    ["Snapshot TTFT", fmtMs(a.snapshotTtftMs), fmtMs(b.snapshotTtftMs), pickWinner(a.snapshotTtftMs, b.snapshotTtftMs, true)],
    ["Throughput (tok/s)", fmtTps(a.tokensPerSec), fmtTps(b.tokensPerSec), pickWinner(a.tokensPerSec, b.tokensPerSec, false)],
    ["Value Score", fmtScore(a.valueScore), fmtScore(b.valueScore), pickWinner(a.valueScore, b.valueScore, false)],
    ["AA Intelligence", fmtScore(a.aaIntelligenceIndex), fmtScore(b.aaIntelligenceIndex), pickWinner(a.aaIntelligenceIndex, b.aaIntelligenceIndex, false)],
    ["Coding Score", fmtScore(a.codingScore), fmtScore(b.codingScore), pickWinner(a.codingScore, b.codingScore, false)],
    ["Context Window", fmtCtx(a.contextWindow), fmtCtx(b.contextWindow), pickWinner(a.contextWindow, b.contextWindow, false)],
    ["Max Output", fmtCtx(a.maxOutput), fmtCtx(b.maxOutput), pickWinner(a.maxOutput, b.maxOutput, false)],
    ["Endpoints", String(a.endpointCount ?? "-"), String(b.endpointCount ?? "-"), pickWinner(a.endpointCount, b.endpointCount, false)],
    ["Uptime (1d)", a.uptime1d != null ? `${a.uptime1d.toFixed(2)}%` : "-", b.uptime1d != null ? `${b.uptime1d.toFixed(2)}%` : "-", pickWinner(a.uptime1d, b.uptime1d, false)],
    ["Open Weight", fmtBool(a.isOpenWeight), fmtBool(b.isOpenWeight), ""],
    ["Tools / Reasoning", `${fmtBool(a.supportsTools)} / ${fmtBool(a.supportsReasoning)}`, `${fmtBool(b.supportsTools)} / ${fmtBool(b.supportsReasoning)}`, ""],
    ["Modalities (in)", (a.inputModalities || []).join(", ") || "-", (b.inputModalities || []).join(", ") || "-", ""],
    ["Telemetry Status", a.telemetryStatus || "-", b.telemetryStatus || "-", ""],
  ];

  const header = `${style.bold("Compare:")} ${style.cyan(a.name)} vs ${style.magenta(b.name)}`;
  const table = renderTable(["Metric", a.slug, b.slug, "Better"], rows, ["left", "right", "right", "left"], style);
  return `${header}\n\n${table}\n\n${style.dim(`Side-by-side charts: ${HOMEPAGE}/models/${a.slug}`)}`;
}

function cmdCost(catalog, flags, style) {
  const inTokens = parseTokenCount(flags["--in"] ?? "1M");
  const outTokens = parseTokenCount(flags["--out"] ?? "0");
  const cacheRead = parseTokenCount(flags["--cache-read"] ?? "0");
  const cacheWrite = parseTokenCount(flags["--cache-write"] ?? "0");
  const limit = getNumFlag(flags, ["--limit", "-n"], 20);

  if (inTokens + outTokens + cacheRead + cacheWrite <= 0) {
    throw new UsageError("Specify positive token counts, e.g. `modelspeeds cost --in 10M --out 3M`.");
  }

  if (flags["--model"]) {
    const model = resolveOrThrow(catalog.models, flags["--model"]);
    const res = calcCost(model, inTokens, outTokens, cacheRead, cacheWrite);
    if (flags["--json"]) {
      return JSON.stringify(res, null, 2);
    }
    const rows = [
      ["Input tokens", fmtCtx(inTokens), `${fmtPrice(model.inputPer1M, model.isFree)}/1M`, fmtMoney(res.inputCost)],
      ["Output tokens", fmtCtx(outTokens), `${fmtPrice(model.outputPer1M, model.isFree)}/1M`, fmtMoney(res.outputCost)],
    ];
    if (cacheRead > 0) {
      rows.push(["Cache read", fmtCtx(cacheRead), `${fmtPrice(model.cacheReadPer1M ?? model.inputPer1M, model.isFree)}/1M`, fmtMoney(res.cacheReadCost)]);
    }
    if (cacheWrite > 0) {
      rows.push(["Cache write", fmtCtx(cacheWrite), `${fmtPrice(model.cacheWritePer1M ?? model.inputPer1M, model.isFree)}/1M`, fmtMoney(res.cacheWriteCost)]);
    }
    rows.push([style.bold("Total"), fmtCtx(inTokens + outTokens + cacheRead + cacheWrite), `${fmtPrice(res.effectivePer1M, model.isFree)}/1M eff.`, style.green(style.bold(fmtMoney(res.totalCost)))]);

    let extra = "";
    if (res.estGenSeconds != null) {
      extra = `\nEstimated generation time (single stream @ ${fmtTps(res.tokensPerSec)} tok/s): ${style.cyan(fmtDuration(res.estGenSeconds))}`;
    }
    return `${style.bold("Cost Estimate:")} ${style.cyan(model.name)} (${model.slug})\n\n${renderTable(
      ["Component", "Tokens", "Rate", "Cost"],
      rows,
      ["left", "right", "right", "right"],
      style
    )}${extra}\n\n${style.dim(`Pricing synced from ${HOMEPAGE}`)}`;
  }

  let models = filterCommon(catalog.models, flags);
  const estimates = models.map((m) => calcCost(m, inTokens, outTokens, cacheRead, cacheWrite));
  estimates.sort((a, b) => a.totalCost - b.totalCost || (b.tokensPerSec ?? -1) - (a.tokensPerSec ?? -1));
  const top = estimates.slice(0, limit);

  if (flags["--json"]) {
    return JSON.stringify(top, null, 2);
  }

  const header = `${style.bold("Cost Comparison")} (in: ${fmtCtx(inTokens)}, out: ${fmtCtx(outTokens)}${
    cacheRead ? `, cache-read: ${fmtCtx(cacheRead)}` : ""
  }${cacheWrite ? `, cache-write: ${fmtCtx(cacheWrite)}` : ""})`;
  const table = renderTable(
    ["#", "Model", "Provider", "Input $", "Output $", "Total $", "Eff/1M", "Est. Time"],
    top.map((e, i) => [
      style.dim(i + 1),
      style.cyan(e.slug),
      e.provider,
      fmtMoney(e.inputCost),
      fmtMoney(e.outputCost),
      e.isFree ? style.green("FREE") : fmtMoney(e.totalCost),
      fmtPrice(e.effectivePer1M, e.isFree),
      fmtDuration(e.estGenSeconds),
    ]),
    ["right", "left", "left", "right", "right", "right", "right", "right"],
    style
  );
  return `${header}\n\n${table}\n\n${style.dim(`Pass --model <slug> for a single-model breakdown, or --paid to hide free models.`)}`;
}

function cmdFree(catalog, flags, style) {
  const limit = getNumFlag(flags, ["--limit", "-n"], 50);
  const sortKey = String(flags["--sort"] || "context").toLowerCase();
  let rows = filterCommon(catalog.models, flags).filter((m) => m.isFree);

  rows.sort((a, b) => {
    if (sortKey === "speed" || sortKey === "tps") return (b.tokensPerSec ?? -1) - (a.tokensPerSec ?? -1);
    if (sortKey === "ttft") return (a.snapshotTtftMs ?? Infinity) - (b.snapshotTtftMs ?? Infinity);
    if (sortKey === "name") return (a.slug || "").localeCompare(b.slug || "");
    return (b.contextWindow ?? 0) - (a.contextWindow ?? 0) || (b.prominenceScore ?? 0) - (a.prominenceScore ?? 0);
  });

  rows = rows.slice(0, limit);
  if (flags["--json"]) {
    return JSON.stringify(rows, null, 2);
  }

  const header = `${style.bold("Free LLM Models")} (${rows.length} available on OpenRouter via ${HOMEPAGE})`;
  const table = renderTable(
    ["#", "Model", "Provider", "Ctx", "MaxOut", "Tools", "Reason", "Modalities", "TTFT", "Tok/s"],
    rows.map((m, i) => [
      style.dim(i + 1),
      style.cyan(m.slug),
      m.provider,
      fmtCtx(m.contextWindow),
      fmtCtx(m.maxOutput),
      fmtBool(m.supportsTools),
      fmtBool(m.supportsReasoning),
      (m.inputModalities || []).join(","),
      fmtMs(m.snapshotTtftMs),
      fmtTps(m.tokensPerSec),
    ]),
    ["right", "left", "left", "right", "right", "left", "left", "left", "right", "right"],
    style
  );
  return `${header}\n\n${table}\n\n${style.dim(`Use OpenRouter IDs with `)}modelspeeds json --free${style.dim(` to inspect exact API identifiers.`)}`;
}

function cmdJson(catalog, flags) {
  let models = filterCommon(catalog.models, flags);
  if (flags["--free"]) models = models.filter((m) => m.isFree);
  if (flags["--under-price"] !== undefined) {
    const p = getNumFlag(flags, ["--under-price"], Infinity);
    models = models.filter((m) => (m.blendedPer1M ?? Infinity) <= p);
  }
  if (flags["--model"]) {
    const m = resolveOrThrow(models, flags["--model"]);
    return JSON.stringify(m, null, flags["--compact"] ? 0 : 2);
  }

  const filtered =
    flags["--free"] || flags["--live"] || flags["--paid"] || flags["--tier"] || flags["--provider"] || flags["--under-price"] !== undefined
      ? { ...catalog, count: models.length, models }
      : catalog;
  return JSON.stringify(filtered, null, flags["--compact"] ? 0 : 2);
}

function helpText() {
  return `modelspeeds v${VERSION} — Live LLM speed, TTFT, pricing & value CLI

Usage:
  modelspeeds <command> [options]

Commands:
  top                         Rank models by value, speed, TTFT, price, coding, or intelligence
    --limit, -n <num>         Max rows (default: 20)
    --sort <metric>           value | speed | ttft | price | coding | intel | prominence
    --live                    Only models with live probe telemetry
    --paid                    Exclude free models
    --tier <name>             Filter by tier substring (e.g. Flagship, Balanced, Fast)
    --provider <name>         Filter by provider substring

  fastest                     Rank live-measured models by throughput or TTFT
    --under-price <usd>       Max blended $/1M tokens (e.g. 1.0)
    --by <metric>             tps (default) | ttft
    --free                    Shortcut for --under-price 0
    --limit, -n <num>         Max rows (default: 20)

  compare <modelA> <modelB>   Side-by-side comparison of two models (slug, name, or OpenRouter ID)

  cost                        Estimate total token cost across models or for one model
    --in <tokens>             Input tokens (supports k, M, B; default: 1M)
    --out <tokens>            Output tokens (default: 0)
    --cache-read <tokens>     Cached input read tokens (default: 0)
    --cache-write <tokens>    Cached input write tokens (default: 0)
    --model <slug>            Detailed single-model breakdown + est. generation time
    --paid / --live           Filter ranked table
    --limit, -n <num>         Max rows (default: 20)

  free                        List zero-cost models with context, tools, and modalities
    --sort <metric>           context (default) | speed | ttft | name

  json                        Emit raw or filtered JSON catalog
    --model <slug>            Emit a single model object
    --free / --live / --paid  Filter models
    --under-price <usd>       Filter by blended $/1M
    --compact                 Single-line JSON

Global Options:
  --json                      Output machine-readable JSON (works on all commands)
  --refresh                   Bypass local 5-minute cache
  --no-cache                  Do not read or write local cache
  --cache-ttl <seconds>       Cache TTL in seconds (default: 300)
  --url <url>                 Override data feed URL (or MODELSPEEDS_URL)
  --file <path>               Read local models.json file (or MODELSPEEDS_FILE)
  --no-color                  Disable ANSI colors (also respects NO_COLOR)
  -h, --help                  Show this help
  -v, --version               Show version

Examples:
  modelspeeds top --limit 10 --sort value
  modelspeeds fastest --under-price 1.0
  modelspeeds compare claude-sonnet-5-6 gemini-3-5-flash-lite
  modelspeeds cost --in 10M --out 3M --model claude-haiku-5-5
  modelspeeds free
  modelspeeds json --free --compact | jq '.models[].openrouterId'

Data source: ${HOMEPAGE} (${DEFAULT_URL})`;
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

export async function run(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const isTTY = io.isTTY !== undefined ? io.isTTY : Boolean(process.stdout.isTTY);

  const { command, args, flags } = parseArgs(argv);
  const useColor = isTTY && !flags["--no-color"] && !process.env.NO_COLOR && !flags["--json"];
  const style = makeStyler(useColor);

  if (flags["--version"] || flags["-v"] || command === "version") {
    stdout(VERSION);
    return 0;
  }
  if (flags["--help"] || flags["-h"] || command === "help") {
    stdout(helpText());
    return 0;
  }

  const catalog = await loadCatalog({
    url: flags["--url"] || process.env.MODELSPEEDS_URL || DEFAULT_URL,
    file: flags["--file"] || process.env.MODELSPEEDS_FILE || null,
    cacheTtl: getNumFlag(flags, ["--cache-ttl"], DEFAULT_CACHE_TTL_SEC),
    refresh: Boolean(flags["--refresh"]),
    noCache: Boolean(flags["--no-cache"]),
    warn: stderr,
  });

  switch (command) {
    case "top":
      stdout(cmdTop(catalog, flags, style));
      return 0;
    case "fastest":
      stdout(cmdFastest(catalog, flags, style));
      return 0;
    case "compare":
      stdout(cmdCompare(catalog, args, flags, style));
      return 0;
    case "cost":
      stdout(cmdCost(catalog, flags, style));
      return 0;
    case "free":
      stdout(cmdFree(catalog, flags, style));
      return 0;
    case "json":
      stdout(cmdJson(catalog, flags));
      return 0;
    default:
      throw new UsageError(`Unknown command "${command}". Run \`modelspeeds --help\` for usage.`);
  }
}

const isMain = (() => {
  try {
    return path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = err instanceof CliError ? err.code : 1;
    }
  );
}
