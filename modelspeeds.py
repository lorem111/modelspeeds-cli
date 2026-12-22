#!/usr/bin/env python3
"""
modelspeeds-cli — Standalone zero-dependency Python CLI for live LLM TTFT,
throughput, pricing, and value rankings from https://modelspeeds.com

License: MIT
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

VERSION = "1.0.0"
DEFAULT_URL = "https://modelspeeds.com/data/models.json"
DEFAULT_CACHE_TTL_SEC = 300
HOMEPAGE = "https://modelspeeds.com"

ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")
TOKEN_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)([kKmMbB]?)$")


class CliError(Exception):
    def __init__(self, msg: str, code: int = 1) -> None:
        super().__init__(msg)
        self.code = code


class UsageError(CliError):
    def __init__(self, msg: str) -> None:
        super().__init__(msg, 2)


# ---------------------------------------------------------------------------
# Formatting helpers
# ---------------------------------------------------------------------------


class Styler:
    def __init__(self, enabled: bool) -> None:
        self.enabled = enabled

    def _w(self, code: str, text: Any) -> str:
        s = str(text)
        return f"\x1b[{code}m{s}\x1b[0m" if self.enabled else s

    def bold(self, text: Any) -> str:
        return self._w("1", text)

    def dim(self, text: Any) -> str:
        return self._w("2", text)

    def green(self, text: Any) -> str:
        return self._w("32", text)

    def cyan(self, text: Any) -> str:
        return self._w("36", text)

    def magenta(self, text: Any) -> str:
        return self._w("35", text)


def strip_ansi(s: str) -> str:
    return ANSI_RE.sub("", str(s))


def fmt_price(val: Optional[float], free: bool = False) -> str:
    if free or val == 0:
        return "$0.00"
    if val is None or math.isnan(val):
        return "-"
    if val < 0.01:
        return f"${val:.4f}"
    if val < 1:
        return f"${val:.3f}"
    return f"${val:.2f}"


def fmt_money(val: Optional[float]) -> str:
    if val is None or math.isnan(val):
        return "-"
    if val == 0:
        return "$0.00"
    if val < 0.01:
        return f"${val:.4f}"
    if val < 1:
        return f"${val:.3f}"
    if val >= 1000:
        return f"${val:,.2f}"
    return f"${val:.2f}"


def fmt_ms(val: Optional[float]) -> str:
    if val is None or math.isnan(val):
        return "-"
    if val >= 1000:
        return f"{val / 1000:.2f}s"
    return f"{round(val)}ms"


def fmt_tps(val: Optional[float]) -> str:
    if val is None or math.isnan(val):
        return "-"
    return f"{val:.1f}"


def fmt_ctx(val: Optional[float]) -> str:
    if val is None or math.isnan(val):
        return "-"
    if val >= 1_000_000:
        m = val / 1_000_000
        return f"{int(m)}M" if float(m).is_integer() else f"{m:.1f}M"
    if val >= 1000:
        return f"{round(val / 1000)}k"
    return str(int(val))


def fmt_duration(seconds: Optional[float]) -> str:
    if seconds is None or not math.isfinite(seconds) or seconds < 0:
        return "-"
    if seconds < 60:
        return f"{seconds:.1f}s"
    if seconds < 3600:
        return f"{int(seconds // 60)}m {round(seconds % 60)}s"
    h = int(seconds // 3600)
    m = round((seconds % 3600) / 60)
    return f"{h}h {m}m"


def fmt_score(val: Optional[float]) -> str:
    if val is None or math.isnan(val):
        return "-"
    rounded = round(val * 10) / 10
    return str(int(rounded)) if float(rounded).is_integer() else str(rounded)


def fmt_bool(val: Any) -> str:
    return "yes" if val else "no"


def render_table(
    headers: Sequence[str],
    rows: Sequence[Sequence[Any]],
    aligns: Sequence[str],
    style: Styler,
) -> str:
    widths = [len(strip_ansi(h)) for h in headers]
    for r in rows:
        for i, cell in enumerate(r):
            widths[i] = max(widths[i], len(strip_ansi(str(cell))))

    def pad(cell: Any, w: int, align: str) -> str:
        s = str(cell)
        extra = max(0, w - len(strip_ansi(s)))
        return (" " * extra + s) if align == "right" else (s + " " * extra)

    head_line = "  ".join(style.bold(pad(h, widths[i], aligns[i])) for i, h in enumerate(headers))
    sep_line = style.dim("  ".join("-" * w for w in widths))
    body = ["  ".join(pad(c, widths[i], aligns[i]) for i, c in enumerate(r)) for r in rows]
    return "\n".join([head_line, sep_line, *body])


# ---------------------------------------------------------------------------
# Parsing & domain logic
# ---------------------------------------------------------------------------


def parse_token_count(raw: Any) -> float:
    if raw is None:
        return 0.0
    cleaned = re.sub(r"[,_\s]", "", str(raw).strip())
    if not cleaned:
        return 0.0
    match = TOKEN_RE.match(cleaned)
    if not match:
        raise UsageError(f'Invalid token count "{raw}". Use numbers like 500k, 10M, 1.5B, or 250000.')
    num = float(match.group(1))
    suffix = match.group(2).lower()
    mult = {"k": 1e3, "m": 1e6, "b": 1e9}.get(suffix, 1.0)
    return num * mult


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def find_model(models: Sequence[Dict[str, Any]], query: str) -> Optional[Dict[str, Any]]:
    q = str(query).strip().lower()
    if not q:
        return None

    for m in models:
        if q in (
            (m.get("slug") or "").lower(),
            (m.get("openrouterId") or "").lower(),
            (m.get("probeModelId") or "").lower(),
            (m.get("name") or "").lower(),
        ):
            return {"model": m}

    qn = _norm(q)
    for m in models:
        if qn in (_norm(m.get("slug", "")), _norm(m.get("openrouterId", "")), _norm(m.get("name", ""))):
            return {"model": m}

    partial = [
        m
        for m in models
        if q in (m.get("slug") or "").lower()
        or q in (m.get("openrouterId") or "").lower()
        or q in (m.get("name") or "").lower()
    ]
    if len(partial) == 1:
        return {"model": partial[0]}
    if len(partial) > 1:
        partial.sort(key=lambda m: -(m.get("prominenceScore") or 0))
        return {"ambiguous": partial[:8]}
    return None


def resolve_or_raise(models: Sequence[Dict[str, Any]], query: str) -> Dict[str, Any]:
    res = find_model(models, query)
    if not res:
        raise CliError(f'Model "{query}" not found. Try `modelspeeds top --limit 81` to browse slugs.')
    if "ambiguous" in res:
        lines = "\n".join(f"  - {m.get('slug')} ({m.get('name')})" for m in res["ambiguous"])
        raise CliError(f'Model "{query}" is ambiguous. Did you mean:\n{lines}')
    return res["model"]


def calc_cost(
    model: Dict[str, Any],
    in_tokens: float,
    out_tokens: float,
    cache_read_tokens: float = 0.0,
    cache_write_tokens: float = 0.0,
) -> Dict[str, Any]:
    in_rate = model.get("inputPer1M") or 0.0
    out_rate = model.get("outputPer1M") or 0.0
    cr_rate = model.get("cacheReadPer1M") if model.get("cacheReadPer1M") is not None else in_rate
    cw_rate = model.get("cacheWritePer1M") if model.get("cacheWritePer1M") is not None else in_rate

    in_cost = (in_tokens / 1e6) * in_rate
    out_cost = (out_tokens / 1e6) * out_rate
    cr_cost = (cache_read_tokens / 1e6) * cr_rate
    cw_cost = (cache_write_tokens / 1e6) * cw_rate
    total = in_cost + out_cost + cr_cost + cw_cost
    total_tokens = in_tokens + out_tokens + cache_read_tokens + cache_write_tokens
    eff = (total / total_tokens) * 1e6 if total_tokens > 0 else 0.0

    tps = model.get("tokensPerSec")
    ttft = model.get("snapshotTtftMs") or 0.0
    est_sec = (out_tokens / tps + ttft / 1000.0) if (tps and tps > 0 and out_tokens > 0) else None

    return {
        "slug": model.get("slug"),
        "name": model.get("name"),
        "provider": model.get("provider"),
        "isFree": bool(model.get("isFree")),
        "inputTokens": in_tokens,
        "outputTokens": out_tokens,
        "cacheReadTokens": cache_read_tokens,
        "cacheWriteTokens": cache_write_tokens,
        "inputCost": in_cost,
        "outputCost": out_cost,
        "cacheReadCost": cr_cost,
        "cacheWriteCost": cw_cost,
        "totalCost": total,
        "effectivePer1M": eff,
        "estGenSeconds": est_sec,
        "tokensPerSec": tps,
        "snapshotTtftMs": model.get("snapshotTtftMs"),
    }


# ---------------------------------------------------------------------------
# Data loading & XDG cache
# ---------------------------------------------------------------------------


def _cache_path() -> Path:
    base = os.environ.get("MODELSPEEDS_CACHE_DIR") or os.path.join(
        os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache"),
        "modelspeeds",
    )
    return Path(base) / "models.json"


def _read_cache() -> Optional[Tuple[Dict[str, Any], float]]:
    try:
        p = _cache_path()
        if not p.exists():
            return None
        age = time.time() - p.stat().st_mtime
        return json.loads(p.read_text(encoding="utf-8")), age
    except Exception:
        return None


def _write_cache(raw: str) -> None:
    try:
        p = _cache_path()
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(raw, encoding="utf-8")
    except Exception:
        pass


def _normalize_catalog(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, list):
        return {"source": DEFAULT_URL, "lastSynced": None, "count": len(raw), "models": raw}
    if not isinstance(raw, dict) or not isinstance(raw.get("models"), list):
        raise CliError("Invalid catalog JSON: expected object with 'models' array.")
    return raw


def load_catalog(
    url: str = DEFAULT_URL,
    file_path: Optional[str] = None,
    cache_ttl: float = DEFAULT_CACHE_TTL_SEC,
    refresh: bool = False,
    no_cache: bool = False,
    warn: Callable[[str], None] = lambda m: sys.stderr.write(m + "\n"),
) -> Dict[str, Any]:
    if file_path:
        return _normalize_catalog(json.loads(Path(file_path).read_text(encoding="utf-8")))

    use_cache = (not no_cache) and (url == DEFAULT_URL)
    cached = _read_cache() if use_cache else None
    if cached and not refresh and cached[1] <= cache_ttl:
        return _normalize_catalog(cached[0])

    req = urllib.request.Request(
        url,
        headers={"User-Agent": f"modelspeeds-cli-py/{VERSION} (+{HOMEPAGE})"},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            text = resp.read().decode("utf-8")
        parsed = json.loads(text)
        if use_cache:
            _write_cache(text)
        return _normalize_catalog(parsed)
    except Exception as exc:
        if cached:
            warn(f"Warning: failed to reach {url} ({exc}); using stale cache ({round(cached[1])}s old).")
            return _normalize_catalog(cached[0])
        raise CliError(f"Failed to fetch models from {url}: {exc}") from exc


# ---------------------------------------------------------------------------
# Argument parser
# ---------------------------------------------------------------------------

VALUE_FLAGS = {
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
}


def parse_args(argv: Sequence[str]) -> Tuple[str, List[str], Dict[str, Any]]:
    flags: Dict[str, Any] = {}
    positional: List[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            positional.extend(argv[i + 1 :])
            break
        if arg.startswith("--") and "=" in arg:
            k, v = arg.split("=", 1)
            flags[k] = v
            i += 1
            continue
        if arg in VALUE_FLAGS:
            if i + 1 >= len(argv):
                raise UsageError(f"Option {arg} requires a value.")
            flags[arg] = argv[i + 1]
            i += 2
            continue
        if arg.startswith("-"):
            flags[arg] = True
            i += 1
            continue
        positional.append(arg)
        i += 1
    cmd = positional[0] if positional else "help"
    return cmd, positional[1:], flags


def _num_flag(flags: Dict[str, Any], keys: Sequence[str], fallback: Any) -> Any:
    for k in keys:
        if k in flags and flags[k] is not True:
            try:
                v = float(flags[k])
            except ValueError as exc:
                raise UsageError(f"Invalid number for {k}: {flags[k]}") from exc
            if not math.isfinite(v):
                raise UsageError(f"Invalid number for {k}: {flags[k]}")
            return v
    return fallback


def filter_common(models: Sequence[Dict[str, Any]], flags: Dict[str, Any]) -> List[Dict[str, Any]]:
    out = list(models)
    if flags.get("--live"):
        out = [m for m in out if m.get("telemetryStatus") == "live" or m.get("tokensPerSec") is not None]
    if flags.get("--paid"):
        out = [m for m in out if not m.get("isFree")]
    if flags.get("--tier"):
        t = str(flags["--tier"]).lower()
        out = [m for m in out if t in (m.get("tier") or "").lower()]
    if flags.get("--provider"):
        p = str(flags["--provider"]).lower()
        out = [
            m
            for m in out
            if p in (m.get("provider") or "").lower() or p in (m.get("providerSlug") or "").lower()
        ]
    return out


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------


def _sort_top(models: List[Dict[str, Any]], sort_key: str) -> List[Dict[str, Any]]:
    by = (sort_key or "value").lower()

    def key_fn(m: Dict[str, Any]) -> Tuple[Any, ...]:
        def desc(v: Any) -> Tuple[int, float]:
            return (1, 0.0) if v is None else (0, -float(v))

        def asc(v: Any) -> Tuple[int, float]:
            return (1, 0.0) if v is None else (0, float(v))

        if by in ("speed", "tps"):
            return (desc(m.get("tokensPerSec")), asc(m.get("snapshotTtftMs")))
        if by == "ttft":
            return (asc(m.get("snapshotTtftMs")), desc(m.get("tokensPerSec")))
        if by in ("price", "cost"):
            return (asc(m.get("blendedPer1M")),)
        if by == "coding":
            return (desc(m.get("codingScore")), desc(m.get("valueScore")))
        if by in ("intel", "intelligence", "aa"):
            return (desc(m.get("aaIntelligenceIndex")), desc(m.get("valueScore")))
        if by == "prominence":
            return (desc(m.get("prominenceScore")),)
        return (
            desc(m.get("valueScore")),
            desc(m.get("tokensPerSec")),
            asc(m.get("snapshotTtftMs")),
            asc(m.get("blendedPer1M")),
        )

    return sorted(models, key=key_fn)


def cmd_top(catalog: Dict[str, Any], flags: Dict[str, Any], style: Styler) -> str:
    limit = int(_num_flag(flags, ("--limit", "-n"), 20))
    sort_key = str(flags.get("--sort") or "value")
    rows = _sort_top(filter_common(catalog["models"], flags), sort_key)[:limit]
    if flags.get("--json"):
        return json.dumps(rows, indent=2)

    synced = f", synced {catalog['lastSynced']}" if catalog.get("lastSynced") else ""
    header = f"{style.bold('Top LLM Models')} (sorted by {sort_key}, {len(rows)} of {catalog.get('count', len(catalog['models']))}{synced})"
    table = render_table(
        ["#", "Model", "Provider", "Value", "Blended/1M", "TTFT", "Tok/s", "Ctx", "Tier"],
        [
            [
                style.dim(i + 1),
                style.cyan(m.get("slug", "")),
                m.get("provider", "-"),
                fmt_score(m.get("valueScore")),
                style.green("FREE") if m.get("isFree") else fmt_price(m.get("blendedPer1M")),
                fmt_ms(m.get("snapshotTtftMs")),
                fmt_tps(m.get("tokensPerSec")),
                fmt_ctx(m.get("contextWindow")),
                m.get("tier") or "-",
            ]
            for i, m in enumerate(rows)
        ],
        ["right", "left", "left", "right", "right", "right", "right", "right", "left"],
        style,
    )
    return f"{header}\n\n{table}\n\n{style.dim(f'Live telemetry & charts: {HOMEPAGE}')}"


def cmd_fastest(catalog: Dict[str, Any], flags: Dict[str, Any], style: Styler) -> str:
    limit = int(_num_flag(flags, ("--limit", "-n"), 20))
    under_price = 0.0 if flags.get("--free") else _num_flag(flags, ("--under-price",), None)
    by = str(flags.get("--by") or "tps").lower()

    items = filter_common(catalog["models"], flags)
    if under_price is not None:
        items = [m for m in items if (m.get("blendedPer1M") if m.get("blendedPer1M") is not None else math.inf) <= under_price]

    metric_key = "snapshotTtftMs" if by == "ttft" else "tokensPerSec"
    measured = [m for m in items if m.get(metric_key) is not None]
    measured.sort(key=(lambda m: m["snapshotTtftMs"]) if by == "ttft" else (lambda m: -m["tokensPerSec"]))
    rows = measured[:limit]

    if flags.get("--json"):
        return json.dumps(rows, indent=2)

    price_note = f" under {fmt_price(under_price)}/1M blended" if under_price is not None else ""
    metric_note = "lowest TTFT" if by == "ttft" else "highest tok/s"
    if not rows:
        return f"No live-measured models found{price_note}.\n{style.dim('Tip: try raising --under-price or check `modelspeeds top --sort value`.')}"

    header = f"{style.bold('Fastest LLM Models')} ({metric_note}{price_note}, {len(rows)} live)"
    table = render_table(
        ["#", "Model", "Provider", "Tok/s", "TTFT", "Blended/1M", "In/1M", "Out/1M", "Uptime"],
        [
            [
                style.dim(i + 1),
                style.cyan(m.get("slug", "")),
                m.get("provider", "-"),
                style.green(fmt_tps(m.get("tokensPerSec"))) if by == "tps" else fmt_tps(m.get("tokensPerSec")),
                style.green(fmt_ms(m.get("snapshotTtftMs"))) if by == "ttft" else fmt_ms(m.get("snapshotTtftMs")),
                style.green("FREE") if m.get("isFree") else fmt_price(m.get("blendedPer1M")),
                fmt_price(m.get("inputPer1M"), bool(m.get("isFree"))),
                fmt_price(m.get("outputPer1M"), bool(m.get("isFree"))),
                f"{m['uptime1d']:.1f}%" if m.get("uptime1d") is not None else "-",
            ]
            for i, m in enumerate(rows)
        ],
        ["right", "left", "left", "right", "right", "right", "right", "right", "right"],
        style,
    )
    return f"{header}\n\n{table}\n\n{style.dim(f'Tip: pass --by ttft to rank by lowest TTFT. Live feed: {HOMEPAGE}')}"


def cmd_compare(catalog: Dict[str, Any], args: Sequence[str], flags: Dict[str, Any], style: Styler) -> str:
    if len(args) < 2:
        raise UsageError("Usage: modelspeeds compare <modelA> <modelB>")
    a = resolve_or_raise(catalog["models"], args[0])
    b = resolve_or_raise(catalog["models"], args[1])
    if flags.get("--json"):
        return json.dumps({"modelA": a, "modelB": b}, indent=2)

    def winner(va: Any, vb: Any, lower_better: bool = False) -> str:
        if va is None or vb is None or va == vb:
            return ""
        a_wins = (va < vb) if lower_better else (va > vb)
        denom = max(va, vb) if lower_better else min(va, vb)
        name = a["slug"] if a_wins else b["slug"]
        if denom:
            pct = abs((va - vb) / denom) * 100
            verb = "lower" if lower_better else "higher"
            return f"{style.green(name)} ({pct:.0f}% {verb})"
        return style.green(name)

    rows = [
        ["Provider", a.get("provider", "-"), b.get("provider", "-"), ""],
        ["OpenRouter ID", a.get("openrouterId") or "-", b.get("openrouterId") or "-", ""],
        ["Tier", a.get("tier") or "-", b.get("tier") or "-", ""],
        ["Input / 1M", fmt_price(a.get("inputPer1M"), bool(a.get("isFree"))), fmt_price(b.get("inputPer1M"), bool(b.get("isFree"))), winner(a.get("inputPer1M"), b.get("inputPer1M"), True)],
        ["Output / 1M", fmt_price(a.get("outputPer1M"), bool(a.get("isFree"))), fmt_price(b.get("outputPer1M"), bool(b.get("isFree"))), winner(a.get("outputPer1M"), b.get("outputPer1M"), True)],
        ["Blended / 1M (3:1)", fmt_price(a.get("blendedPer1M"), bool(a.get("isFree"))), fmt_price(b.get("blendedPer1M"), bool(b.get("isFree"))), winner(a.get("blendedPer1M"), b.get("blendedPer1M"), True)],
        ["Cache Read / 1M", fmt_price(a.get("cacheReadPer1M")), fmt_price(b.get("cacheReadPer1M")), winner(a.get("cacheReadPer1M"), b.get("cacheReadPer1M"), True)],
        ["Snapshot TTFT", fmt_ms(a.get("snapshotTtftMs")), fmt_ms(b.get("snapshotTtftMs")), winner(a.get("snapshotTtftMs"), b.get("snapshotTtftMs"), True)],
        ["Throughput (tok/s)", fmt_tps(a.get("tokensPerSec")), fmt_tps(b.get("tokensPerSec")), winner(a.get("tokensPerSec"), b.get("tokensPerSec"), False)],
        ["Value Score", fmt_score(a.get("valueScore")), fmt_score(b.get("valueScore")), winner(a.get("valueScore"), b.get("valueScore"), False)],
        ["AA Intelligence", fmt_score(a.get("aaIntelligenceIndex")), fmt_score(b.get("aaIntelligenceIndex")), winner(a.get("aaIntelligenceIndex"), b.get("aaIntelligenceIndex"), False)],
        ["Coding Score", fmt_score(a.get("codingScore")), fmt_score(b.get("codingScore")), winner(a.get("codingScore"), b.get("codingScore"), False)],
        ["Context Window", fmt_ctx(a.get("contextWindow")), fmt_ctx(b.get("contextWindow")), winner(a.get("contextWindow"), b.get("contextWindow"), False)],
        ["Max Output", fmt_ctx(a.get("maxOutput")), fmt_ctx(b.get("maxOutput")), winner(a.get("maxOutput"), b.get("maxOutput"), False)],
        ["Endpoints", str(a.get("endpointCount", "-")), str(b.get("endpointCount", "-")), winner(a.get("endpointCount"), b.get("endpointCount"), False)],
        ["Uptime (1d)", f"{a['uptime1d']:.2f}%" if a.get("uptime1d") is not None else "-", f"{b['uptime1d']:.2f}%" if b.get("uptime1d") is not None else "-", winner(a.get("uptime1d"), b.get("uptime1d"), False)],
        ["Open Weight", fmt_bool(a.get("isOpenWeight")), fmt_bool(b.get("isOpenWeight")), ""],
        ["Tools / Reasoning", f"{fmt_bool(a.get('supportsTools'))} / {fmt_bool(a.get('supportsReasoning'))}", f"{fmt_bool(b.get('supportsTools'))} / {fmt_bool(b.get('supportsReasoning'))}", ""],
        ["Modalities (in)", ", ".join(a.get("inputModalities") or []) or "-", ", ".join(b.get("inputModalities") or []) or "-", ""],
        ["Telemetry Status", a.get("telemetryStatus") or "-", b.get("telemetryStatus") or "-", ""],
    ]
    header = f"{style.bold('Compare:')} {style.cyan(a.get('name', a['slug']))} vs {style.magenta(b.get('name', b['slug']))}"
    table = render_table(["Metric", a["slug"], b["slug"], "Better"], rows, ["left", "right", "right", "left"], style)
    return f"{header}\n\n{table}\n\n{style.dim(f'Side-by-side charts: {HOMEPAGE}/models/' + a['slug'])}"


def cmd_cost(catalog: Dict[str, Any], flags: Dict[str, Any], style: Styler) -> str:
    in_tok = parse_token_count(flags.get("--in", "1M"))
    out_tok = parse_token_count(flags.get("--out", "0"))
    cr_tok = parse_token_count(flags.get("--cache-read", "0"))
    cw_tok = parse_token_count(flags.get("--cache-write", "0"))
    limit = int(_num_flag(flags, ("--limit", "-n"), 20))

    if in_tok + out_tok + cr_tok + cw_tok <= 0:
        raise UsageError("Specify positive token counts, e.g. `modelspeeds cost --in 10M --out 3M`.")

    if flags.get("--model"):
        m = resolve_or_raise(catalog["models"], str(flags["--model"]))
        res = calc_cost(m, in_tok, out_tok, cr_tok, cw_tok)
        if flags.get("--json"):
            return json.dumps(res, indent=2)
        rows = [
            ["Input tokens", fmt_ctx(in_tok), f"{fmt_price(m.get('inputPer1M'), bool(m.get('isFree')))}/1M", fmt_money(res["inputCost"])],
            ["Output tokens", fmt_ctx(out_tok), f"{fmt_price(m.get('outputPer1M'), bool(m.get('isFree')))}/1M", fmt_money(res["outputCost"])],
        ]
        if cr_tok > 0:
            rate = m.get("cacheReadPer1M") if m.get("cacheReadPer1M") is not None else m.get("inputPer1M")
            rows.append(["Cache read", fmt_ctx(cr_tok), f"{fmt_price(rate, bool(m.get('isFree')))}/1M", fmt_money(res["cacheReadCost"])])
        if cw_tok > 0:
            rate = m.get("cacheWritePer1M") if m.get("cacheWritePer1M") is not None else m.get("inputPer1M")
            rows.append(["Cache write", fmt_ctx(cw_tok), f"{fmt_price(rate, bool(m.get('isFree')))}/1M", fmt_money(res["cacheWriteCost"])])
        rows.append([style.bold("Total"), fmt_ctx(in_tok + out_tok + cr_tok + cw_tok), f"{fmt_price(res['effectivePer1M'], bool(m.get('isFree')))}/1M eff.", style.green(style.bold(fmt_money(res["totalCost"])))])

        extra = ""
        if res["estGenSeconds"] is not None:
            extra = f"\nEstimated generation time (single stream @ {fmt_tps(res['tokensPerSec'])} tok/s): {style.cyan(fmt_duration(res['estGenSeconds']))}"
        return f"{style.bold('Cost Estimate:')} {style.cyan(m.get('name', m['slug']))} ({m['slug']})\n\n{render_table(['Component', 'Tokens', 'Rate', 'Cost'], rows, ['left', 'right', 'right', 'right'], style)}{extra}\n\n{style.dim(f'Pricing synced from {HOMEPAGE}')}"

    models = filter_common(catalog["models"], flags)
    estimates = [calc_cost(m, in_tok, out_tok, cr_tok, cw_tok) for m in models]
    estimates.sort(key=lambda e: (e["totalCost"], -(e["tokensPerSec"] if e["tokensPerSec"] is not None else -1)))
    top = estimates[:limit]
    if flags.get("--json"):
        return json.dumps(top, indent=2)

    parts = [f"in: {fmt_ctx(in_tok)}, out: {fmt_ctx(out_tok)}"]
    if cr_tok:
        parts.append(f"cache-read: {fmt_ctx(cr_tok)}")
    if cw_tok:
        parts.append(f"cache-write: {fmt_ctx(cw_tok)}")
    header = f"{style.bold('Cost Comparison')} ({', '.join(parts)})"
    table = render_table(
        ["#", "Model", "Provider", "Input $", "Output $", "Total $", "Eff/1M", "Est. Time"],
        [
            [
                style.dim(i + 1),
                style.cyan(e["slug"]),
                e["provider"],
                fmt_money(e["inputCost"]),
                fmt_money(e["outputCost"]),
                style.green("FREE") if e["isFree"] else fmt_money(e["totalCost"]),
                fmt_price(e["effectivePer1M"], e["isFree"]),
                fmt_duration(e["estGenSeconds"]),
            ]
            for i, e in enumerate(top)
        ],
        ["right", "left", "left", "right", "right", "right", "right", "right"],
        style,
    )
    return f"{header}\n\n{table}\n\n{style.dim('Pass --model <slug> for a single-model breakdown, or --paid to hide free models.')}"


def cmd_free(catalog: Dict[str, Any], flags: Dict[str, Any], style: Styler) -> str:
    limit = int(_num_flag(flags, ("--limit", "-n"), 50))
    sort_key = str(flags.get("--sort") or "context").lower()
    rows = [m for m in filter_common(catalog["models"], flags) if m.get("isFree")]

    if sort_key in ("speed", "tps"):
        rows.sort(key=lambda m: -(m.get("tokensPerSec") if m.get("tokensPerSec") is not None else -1))
    elif sort_key == "ttft":
        rows.sort(key=lambda m: (m.get("snapshotTtftMs") if m.get("snapshotTtftMs") is not None else math.inf))
    elif sort_key == "name":
        rows.sort(key=lambda m: m.get("slug") or "")
    else:
        rows.sort(key=lambda m: (-(m.get("contextWindow") or 0), -(m.get("prominenceScore") or 0)))

    rows = rows[:limit]
    if flags.get("--json"):
        return json.dumps(rows, indent=2)

    header = f"{style.bold('Free LLM Models')} ({len(rows)} available on OpenRouter via {HOMEPAGE})"
    table = render_table(
        ["#", "Model", "Provider", "Ctx", "MaxOut", "Tools", "Reason", "Modalities", "TTFT", "Tok/s"],
        [
            [
                style.dim(i + 1),
                style.cyan(m.get("slug", "")),
                m.get("provider", "-"),
                fmt_ctx(m.get("contextWindow")),
                fmt_ctx(m.get("maxOutput")),
                fmt_bool(m.get("supportsTools")),
                fmt_bool(m.get("supportsReasoning")),
                ",".join(m.get("inputModalities") or []),
                fmt_ms(m.get("snapshotTtftMs")),
                fmt_tps(m.get("tokensPerSec")),
            ]
            for i, m in enumerate(rows)
        ],
        ["right", "left", "left", "right", "right", "left", "left", "left", "right", "right"],
        style,
    )
    return f"{header}\n\n{table}\n\n{style.dim('Use `modelspeeds json --free` to inspect exact OpenRouter API identifiers.')}"


def cmd_json(catalog: Dict[str, Any], flags: Dict[str, Any]) -> str:
    models = filter_common(catalog["models"], flags)
    if flags.get("--free"):
        models = [m for m in models if m.get("isFree")]
    if "--under-price" in flags:
        p = _num_flag(flags, ("--under-price",), math.inf)
        models = [m for m in models if (m.get("blendedPer1M") if m.get("blendedPer1M") is not None else math.inf) <= p]
    indent = None if flags.get("--compact") else 2
    if flags.get("--model"):
        m = resolve_or_raise(models, str(flags["--model"]))
        return json.dumps(m, indent=indent)

    filtered = any(flags.get(k) for k in ("--free", "--live", "--paid", "--tier", "--provider")) or ("--under-price" in flags)
    payload = {**catalog, "count": len(models), "models": models} if filtered else catalog
    return json.dumps(payload, indent=indent)


def help_text() -> str:
    return f"""modelspeeds v{VERSION} (Python) — Live LLM speed, TTFT, pricing & value CLI

Usage:
  modelspeeds <command> [options]

Commands:
  top [--limit 20] [--sort value|speed|ttft|price|coding|intel|prominence] [--live] [--paid]
  fastest [--under-price 1.0] [--by tps|ttft] [--free] [--limit 20]
  compare <modelA> <modelB>
  cost --in 10M --out 3M [--model slug] [--cache-read 0] [--cache-write 0] [--paid] [--live]
  free [--sort context|speed|ttft|name] [--limit 50]
  json [--model slug] [--free] [--live] [--paid] [--under-price <usd>] [--compact]

Global Options:
  --json, --refresh, --no-cache, --cache-ttl <sec>, --url <url>, --file <path>, --no-color
  -h, --help, -v, --version

Data source: {HOMEPAGE} ({DEFAULT_URL})"""


def run(
    argv: Optional[Sequence[str]] = None,
    stdout: Callable[[str], None] = lambda s: sys.stdout.write(s + "\n"),
    stderr: Callable[[str], None] = lambda s: sys.stderr.write(s + "\n"),
    is_tty: Optional[bool] = None,
) -> int:
    args_list = list(sys.argv[1:] if argv is None else argv)
    cmd, args, flags = parse_args(args_list)
    tty = sys.stdout.isatty() if is_tty is None else is_tty
    use_color = tty and not flags.get("--no-color") and not os.environ.get("NO_COLOR") and not flags.get("--json")
    style = Styler(use_color)

    if flags.get("--version") or flags.get("-v") or cmd == "version":
        stdout(VERSION)
        return 0
    if flags.get("--help") or flags.get("-h") or cmd == "help":
        stdout(help_text())
        return 0

    catalog = load_catalog(
        url=str(flags.get("--url") or os.environ.get("MODELSPEEDS_URL") or DEFAULT_URL),
        file_path=str(flags["--file"]) if flags.get("--file") else os.environ.get("MODELSPEEDS_FILE"),
        cache_ttl=_num_flag(flags, ("--cache-ttl",), DEFAULT_CACHE_TTL_SEC),
        refresh=bool(flags.get("--refresh")),
        no_cache=bool(flags.get("--no-cache")),
        warn=stderr,
    )

    if cmd == "top":
        stdout(cmd_top(catalog, flags, style))
    elif cmd == "fastest":
        stdout(cmd_fastest(catalog, flags, style))
    elif cmd == "compare":
        stdout(cmd_compare(catalog, args, flags, style))
    elif cmd == "cost":
        stdout(cmd_cost(catalog, flags, style))
    elif cmd == "free":
        stdout(cmd_free(catalog, flags, style))
    elif cmd == "json":
        stdout(cmd_json(catalog, flags))
    else:
        raise UsageError(f'Unknown command "{cmd}". Run `modelspeeds --help` for usage.')
    return 0


def main() -> None:
    try:
        sys.exit(run())
    except CliError as exc:
        sys.stderr.write(f"Error: {exc}\n")
        sys.exit(exc.code)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
