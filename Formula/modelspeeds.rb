class Modelspeeds < Formula
  desc "Zero-dependency CLI to query live LLM TTFT, throughput, pricing, and value rankings from modelspeeds.com"
  homepage "https://modelspeeds.com"
  url "https://github.com/lorem111/modelspeeds-cli/archive/refs/tags/v1.0.0.tar.gz"
  sha256 "PLACEHOLDER_UPDATE_AFTER_TAG_V1_0_0"
  license "MIT"
  head "https://github.com/lorem111/modelspeeds-cli.git", branch: "main"

  depends_on "node"

  def install
    libexec.install "bin/modelspeeds.mjs"
    chmod 0755, libexec/"modelspeeds.mjs"
    bin.install_symlink libexec/"modelspeeds.mjs" => "modelspeeds"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/modelspeeds --version")
    fixture = testpath/"models.json"
    fixture.write <<~JSON
      {
        "source": "https://openrouter.ai/api/v1/models",
        "lastSynced": "2026-12-22",
        "count": 1,
        "models": [
          {
            "slug": "test-model",
            "name": "Test Model",
            "provider": "TestCo",
            "providerSlug": "testco",
            "openrouterId": "testco/test-model",
            "tier": "Fast / Mini",
            "inputPer1M": 0.5,
            "outputPer1M": 1.5,
            "blendedPer1M": 0.75,
            "isFree": false,
            "contextWindow": 128000,
            "maxOutput": 16384,
            "inputModalities": ["text"],
            "supportsTools": true,
            "supportsReasoning": false,
            "snapshotTtftMs": 450,
            "tokensPerSec": 180.5,
            "valueScore": 91,
            "uptime1d": 99.9,
            "telemetryStatus": "live"
          }
        ]
      }
    JSON
    output = shell_output("#{bin}/modelspeeds fastest --under-price 1.0 --file #{fixture}")
    assert_match "test-model", output
  end
end
