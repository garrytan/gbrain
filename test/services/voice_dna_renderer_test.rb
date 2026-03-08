# frozen_string_literal: true

require "test_helper"

class VoiceDnaRendererTest < ActiveSupport::TestCase
  test "renders full voice DNA" do
    dna = {
      "author_name" => "Garry",
      "core_energy" => "Direct, high-momentum.",
      "tonal_signature" => "Unvarnished, profane.",
      "rhythm" => "Short punches + long runs.",
      "hates" => ["Hedging", "Jargon"],
      "does" => ["Lead with the point", "Ground in specifics"],
      "signature_phrases" => ["Look, here's the deal", "Follow the incentives"],
      "anti_patterns" => ["Corporate PR", "Academic hedging"]
    }

    output = VoiceDnaRenderer.render(dna)

    assert_includes output, "## How Garry Actually Sounds"
    assert_includes output, "**Core Energy**: Direct, high-momentum."
    assert_includes output, "**Tonal Signature**: Unvarnished, profane."
    assert_includes output, "**Rhythm**: Short punches + long runs."
    assert_includes output, "- Hedging"
    assert_includes output, "- Lead with the point"
    assert_includes output, "\"Look, here's the deal\""
    assert_includes output, "- Corporate PR"
  end

  test "handles missing optional fields" do
    dna = {
      "core_energy" => "Direct.",
      "tonal_signature" => "Sharp.",
      "rhythm" => "Punchy."
    }

    output = VoiceDnaRenderer.render(dna)
    assert_includes output, "## How the Author Actually Sounds"
    assert_includes output, "**Core Energy**: Direct."
    assert_not_includes output, "**What You Hate**"
    assert_not_includes output, "**What You Do**"
  end

  test "handles nil input" do
    assert_equal "", VoiceDnaRenderer.render(nil)
  end

  test "handles empty hash" do
    assert_equal "", VoiceDnaRenderer.render({})
  end

  test "handles symbol keys" do
    dna = {
      core_energy: "Direct.",
      tonal_signature: "Sharp.",
      rhythm: "Punchy."
    }
    output = VoiceDnaRenderer.render(dna)
    assert_includes output, "**Core Energy**: Direct."
  end
end
