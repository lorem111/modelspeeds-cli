# modelspeeds-cli

Zero-dependency **Node.js** and **Python** CLIs to query live LLM TTFT, streaming throughput (`tok/s`), pricing, value rankings, free models, and token cost estimates from [modelspeeds.com](https://modelspeeds.com).

No API key required. Reads directly from the public feed at `https://modelspeeds.com/data/models.json` with a lightweight 5-minute local cache and offline stale-cache fallback.

## Features

- **Zero runtime dependencies** — pure Node.js (`>=18`) ESM CLI (`bin/modelspeeds.mjs`) and standalone Python (`>=3.9`) stdlib CLI (`modelspeeds.py`).
- **6 focused commands**: `top`, `fastest`, `compare`, `cost`, `free`, and `json`.
- **Machine-readable everywhere**: `--json` works on every command for `jq` pipelines and CI scripts.
- **Smart model lookup**: accepts slugs (`claude-sonnet-5-6`), OpenRouter IDs (`anthropic/claude-sonnet-5.6`), or fuzzy names.
- **TTY-aware formatting**: clean ANSI colors in terminals, plain tables when piped (respects `NO_COLOR` and `--no-color`).

## Installation

### Node.js (npx / npm)

```bash
# Run directly without installing
npx github:lorem111/modelspeeds-cli top --limit 10 --live

# Install globally from GitHub
npm install -g github:lorem111/modelspeeds-cli
modelspeeds --version
```

### Python (pipx / pip / standalone)

```bash
# Install from GitHub
pipx install git+https://github.com/lorem111/modelspeeds-cli.git
# or: pip install git+https://github.com/lorem111/modelspeeds-cli.git

# Or grab the single standalone file
curl -fsSL https://raw.githubusercontent.com/lorem111/modelspeeds-cli/main/modelspeeds.py -o modelspeeds
chmod +x modelspeeds
```

### Homebrew (macOS / Linux)

A ready-to-install formula is included at [`Formula/modelspeeds.rb`](Formula/modelspeeds.rb):

```bash
brew install --formula https://raw.githubusercontent.com/lorem111/modelspeeds-cli/main/Formula/modelspeeds.rb
```

## Usage

### `top` — Rank models

```bash
modelspeeds top --limit 8 --live --sort value
```

```text
Top LLM Models (sorted by value, 8 of 81, synced 2026-12-22)

#  Model                  Provider     Value  Blended/1M   TTFT   Tok/s   Ctx  Tier
-  ---------------------  -----------  -----  ----------  -----  ------  ----  -----------
1  gemini-3-1-flash-lite  Google          63      $0.563  2.78s   174.6  1.0M  Fast / Mini
2  claude-haiku-5-5       Anthropic       60      $0.200  2.53s   205.9    1M  Fast / Mini
3  claude-sonnet-5-6      Anthropic       59       $4.00  2.52s   137.1    1M  Balanced
4  gemini-3-5-flash-lite  Google          58      $0.850  2.74s   211.2  1.0M  Fast / Mini
5  minimax-m4             MiniMax         57       $1.38  3.92s  1070.1  1.0M  Flagship
6  claude-opus-5-6        Anthropic       57       $8.00  3.23s   116.8    1M  Flagship
7  kimi-k2-7-code         Moonshot AI     54       $1.35  5.28s  1138.3  262k  Balanced
8  claude-sonnet-5-5      Anthropic       53       $4.00  2.61s   106.3    1M  Balanced
```

Sort options: `value`, `speed` (`tps`), `ttft`, `price`, `coding`, `intel`, `prominence`. Filter with `--live`, `--paid`, `--tier <name>`, `--provider <name>`.

### `fastest` — Find the fastest live-measured model under a price cap

```bash
modelspeeds fastest --under-price 1.0
modelspeeds fastest --under-price 1.0 --by ttft
```

```text
Fastest LLM Models (highest tok/s under $1.00/1M blended, 4 live)

#  Model                  Provider   Tok/s   TTFT  Blended/1M   In/1M  Out/1M  Uptime
-  ---------------------  ---------  -----  -----  ----------  ------  ------  ------
1  gemini-3-5-flash-lite  Google     211.2  2.74s      $0.850  $0.300   $2.50  100.0%
2  claude-haiku-5-5       Anthropic  205.9  2.53s      $0.200  $0.100  $0.500  100.0%
3  gemini-3-1-flash-lite  Google     174.6  2.78s      $0.563  $0.250   $1.50  100.0%
4  gpt-6-luna             OpenAI      92.4  6.60s      $0.200  $0.100  $0.500  100.0%
```

### `compare` — Side-by-side model comparison

```bash
modelspeeds compare claude-sonnet-5-6 gemini-3-5-flash-lite
```

```text
Compare: Claude Sonnet 5.6 vs Gemini 3.5 Flash Lite

Metric                        claude-sonnet-5-6            gemini-3-5-flash-lite  Better
------------------  ---------------------------  -------------------------------  ----------------------------------
Provider                              Anthropic                           Google
OpenRouter ID       anthropic/claude-sonnet-5.6     google/gemini-3.5-flash-lite
Input / 1M                                $2.00                           $0.300  gemini-3-5-flash-lite (85% lower)
Output / 1M                              $10.00                            $2.50  gemini-3-5-flash-lite (75% lower)
Blended / 1M (3:1)                        $4.00                           $0.850  gemini-3-5-flash-lite (79% lower)
Cache Read / 1M                          $0.100                           $0.030  gemini-3-5-flash-lite (70% lower)
Snapshot TTFT                             2.52s                            2.74s  claude-sonnet-5-6 (8% lower)
Throughput (tok/s)                        137.1                            211.2  gemini-3-5-flash-lite (54% higher)
Value Score                                  59                               58  claude-sonnet-5-6 (2% higher)
```

### `cost` — Token workload cost estimator

Supports `k`, `M`, `B` suffixes, optional prompt cache read/write counts, and single-stream generation time estimates using live `tokensPerSec`:

```bash
# Single model breakdown
modelspeeds cost --in 10M --out 3M --model claude-haiku-5-5

# Compare all paid models sorted by total cost
modelspeeds cost --in 10M --out 3M --paid --limit 15

# Include cached input reads
modelspeeds cost --in 2M --cache-read 8M --out 1M --model claude-sonnet-5-6
```

```text
Cost Estimate: Claude Haiku 5.5 (claude-haiku-5-5)

Component      Tokens            Rate   Cost
-------------  ------  --------------  -----
Input tokens      10M       $0.100/1M  $1.00
Output tokens      3M       $0.500/1M  $1.50
Total             13M  $0.192/1M eff.  $2.50
Estimated generation time (single stream @ 205.9 tok/s): 4h 3m
```

### `free` — List zero-cost models

```bash
modelspeeds free
modelspeeds free --sort name --json
```

### `json` — Raw or filtered feed output for pipelines

```bash
modelspeeds json --free --compact | jq '.models[].openrouterId'
modelspeeds json --live --under-price 1.0 | jq '.models | sort_by(.snapshotTtftMs) | .[0].slug'
modelspeeds json --model claude-haiku-5-5
```

## Global Options & Environment Variables

| Flag | Env var | Description |
| --- | --- | --- |
| `--json` | — | Emit JSON on any command |
| `--refresh` | — | Bypass 5-minute local cache |
| `--no-cache` | — | Disable reading/writing cache |
| `--cache-ttl <sec>` | — | Cache TTL in seconds (default `300`) |
| `--url <url>` | `MODELSPEEDS_URL` | Override feed URL |
| `--file <path>` | `MODELSPEEDS_FILE` | Read local `models.json` snapshot |
| `--no-color` | `NO_COLOR` | Disable ANSI colors |

Cache location defaults to `$XDG_CACHE_HOME/modelspeeds/models.json` (or `~/.cache/modelspeeds/models.json`, overridable via `MODELSPEEDS_CACHE_DIR`).

## Testing

```bash
# Node.js (built-in test runner)
npm test

# Python (unittest)
python3 -m unittest discover -s test -p "test_*.py" -v
```

## Related Projects

- [modelspeeds.com](https://modelspeeds.com) — Interactive charts, historical telemetry, and model comparison pages.
- [llm-routing-bench](https://github.com/lorem111/llm-routing-bench) — Open-source TTFT & streaming throughput benchmark harness with reasoning-token separation (`ttfr_reasoning_ms` vs `ttft_visible_ms`) and GitHub Actions baseline comparison.

## License

MIT © 2026 lorem111
