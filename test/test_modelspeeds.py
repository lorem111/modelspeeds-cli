import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import modelspeeds as ms  # noqa: E402

FIXTURE = {
    "source": "https://openrouter.ai/api/v1/models",
    "lastSynced": "2026-12-22",
    "count": 4,
    "models": [
        {
            "slug": "alpha-fast",
            "name": "Alpha Fast",
            "provider": "Alpha",
            "providerSlug": "alpha",
            "openrouterId": "alpha/alpha-fast",
            "tier": "Fast / Mini",
            "inputPer1M": 0.2,
            "outputPer1M": 0.6,
            "cacheReadPer1M": 0.05,
            "cacheWritePer1M": 0.25,
            "blendedPer1M": 0.3,
            "isFree": False,
            "contextWindow": 200000,
            "maxOutput": 32000,
            "inputModalities": ["text"],
            "isOpenWeight": False,
            "supportsTools": True,
            "supportsReasoning": False,
            "snapshotTtftMs": 420,
            "tokensPerSec": 210.5,
            "valueScore": 88,
            "aaIntelligenceIndex": 42,
            "codingScore": 45,
            "endpointCount": 3,
            "uptime1d": 99.9,
            "prominenceScore": 80,
            "telemetryStatus": "live",
        },
        {
            "slug": "beta-flagship",
            "name": "Beta Flagship",
            "provider": "Beta",
            "providerSlug": "beta",
            "openrouterId": "beta/beta-flagship",
            "tier": "Flagship",
            "inputPer1M": 3.0,
            "outputPer1M": 15.0,
            "cacheReadPer1M": 0.3,
            "cacheWritePer1M": 3.75,
            "blendedPer1M": 6.0,
            "isFree": False,
            "contextWindow": 1000000,
            "maxOutput": 128000,
            "inputModalities": ["text", "image"],
            "isOpenWeight": False,
            "supportsTools": True,
            "supportsReasoning": True,
            "snapshotTtftMs": 1850,
            "tokensPerSec": 125.0,
            "valueScore": 62,
            "aaIntelligenceIndex": 64,
            "codingScore": 61,
            "endpointCount": 4,
            "uptime1d": 100,
            "prominenceScore": 95,
            "telemetryStatus": "live",
        },
        {
            "slug": "gamma-turbo",
            "name": "Gamma Turbo",
            "provider": "Gamma",
            "providerSlug": "gamma",
            "openrouterId": "gamma/gamma-turbo",
            "tier": "Balanced",
            "inputPer1M": 0.5,
            "outputPer1M": 2.0,
            "cacheReadPer1M": None,
            "cacheWritePer1M": None,
            "blendedPer1M": 0.875,
            "isFree": False,
            "contextWindow": 128000,
            "maxOutput": 16384,
            "inputModalities": ["text"],
            "isOpenWeight": True,
            "supportsTools": True,
            "supportsReasoning": True,
            "snapshotTtftMs": 910,
            "tokensPerSec": 450.2,
            "valueScore": 79,
            "aaIntelligenceIndex": 50,
            "codingScore": 49,
            "endpointCount": 2,
            "uptime1d": 99.5,
            "prominenceScore": 70,
            "telemetryStatus": "live",
        },
        {
            "slug": "delta-free",
            "name": "Delta (Free)",
            "provider": "Delta",
            "providerSlug": "delta",
            "openrouterId": "delta/delta:free",
            "tier": "Open-Weight / Free",
            "inputPer1M": 0,
            "outputPer1M": 0,
            "cacheReadPer1M": 0,
            "cacheWritePer1M": 0,
            "blendedPer1M": 0,
            "isFree": True,
            "contextWindow": 256000,
            "maxOutput": 65536,
            "inputModalities": ["text", "image"],
            "isOpenWeight": True,
            "supportsTools": True,
            "supportsReasoning": True,
            "snapshotTtftMs": None,
            "tokensPerSec": None,
            "valueScore": 100,
            "aaIntelligenceIndex": None,
            "codingScore": None,
            "endpointCount": 1,
            "uptime1d": 98.2,
            "prominenceScore": 60,
            "telemetryStatus": "synced",
        },
    ],
}


class ModelspeedsCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.fixture_path = os.path.join(self.tmp.name, "models.json")
        Path(self.fixture_path).write_text(json.dumps(FIXTURE), encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def exec_cli(self, argv):
        out = []
        err = []
        code = ms.run(argv, stdout=out.append, stderr=err.append, is_tty=False)
        return code, "\n".join(out), "\n".join(err)

    def test_parse_token_count(self):
        self.assertEqual(ms.parse_token_count("10M"), 10_000_000)
        self.assertEqual(ms.parse_token_count("500k"), 500_000)
        self.assertEqual(ms.parse_token_count("1.5B"), 1_500_000_000)
        self.assertEqual(ms.parse_token_count("1,250,000"), 1_250_000)
        with self.assertRaises(ms.UsageError):
            ms.parse_token_count("invalid")

    def test_version(self):
        code, out, _ = self.exec_cli(["--version"])
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), ms.VERSION)

    def test_top(self):
        code, out, _ = self.exec_cli(["top", "--limit", "2", "--file", self.fixture_path, "--json"])
        self.assertEqual(code, 0)
        rows = json.loads(out)
        self.assertEqual([r["slug"] for r in rows], ["delta-free", "alpha-fast"])

    def test_fastest_under_price(self):
        code, out, _ = self.exec_cli(["fastest", "--under-price", "1.0", "--file", self.fixture_path, "--json"])
        self.assertEqual(code, 0)
        rows = json.loads(out)
        self.assertEqual([r["slug"] for r in rows], ["gamma-turbo", "alpha-fast"])

        _, out_ttft, _ = self.exec_cli(["fastest", "--under-price", "1.0", "--by", "ttft", "--file", self.fixture_path, "--json"])
        rows_ttft = json.loads(out_ttft)
        self.assertEqual(rows_ttft[0]["slug"], "alpha-fast")

    def test_compare(self):
        code, out, _ = self.exec_cli(["compare", "alpha-fast", "beta-flagship", "--file", self.fixture_path])
        self.assertEqual(code, 0)
        self.assertIn("alpha-fast", out)
        self.assertIn("beta-flagship", out)
        self.assertIn("Snapshot TTFT", out)

    def test_cost(self):
        code, out, _ = self.exec_cli(["cost", "--in", "10M", "--out", "3M", "--model", "beta-flagship", "--file", self.fixture_path])
        self.assertEqual(code, 0)
        self.assertIn("$75.00", out)

        _, out_list, _ = self.exec_cli(["cost", "--in", "10M", "--out", "3M", "--paid", "--file", self.fixture_path, "--json"])
        rows = json.loads(out_list)
        self.assertEqual(rows[0]["slug"], "alpha-fast")
        self.assertAlmostEqual(rows[0]["totalCost"], 3.8)

    def test_free_and_json(self):
        _, out_free, _ = self.exec_cli(["free", "--file", self.fixture_path])
        self.assertIn("delta-free", out_free)
        self.assertNotIn("beta-flagship", out_free)

        _, out_json, _ = self.exec_cli(["json", "--free", "--compact", "--file", self.fixture_path])
        parsed = json.loads(out_json)
        self.assertEqual(parsed["count"], 1)
        self.assertNotIn("\n", out_json)

    def test_errors(self):
        with self.assertRaises(ms.UsageError):
            self.exec_cli(["unknown", "--file", self.fixture_path])
        with self.assertRaises(ms.CliError):
            self.exec_cli(["compare", "alpha-fast", "missing", "--file", self.fixture_path])


if __name__ == "__main__":
    unittest.main()
