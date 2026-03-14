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

  test "renders identity dimension keys" do
    dna = {
      "author_name" => "Garry",
      "core_energy" => "Direct.",
      "political_identity" => "Radical centrist — pro-housing, pro-business, anti-corruption.",
      "vulnerability_thread" => "Not just a war drum. The fighter AND the dad.",
      "builder_epistemology" => "Pattern recognition across thousands of founders."
    }

    output = VoiceDnaRenderer.render(dna)

    # Known key renders normally
    assert_includes output, "**Core Energy**: Direct."

    # Identity dimensions render after separator
    assert_includes output, "---"
    assert_includes output, "**Political Identity**: Radical centrist"
    assert_includes output, "**Vulnerability Thread**: Not just a war drum"
    assert_includes output, "**Builder Epistemology**: Pattern recognition"
  end

  test "renders array values in dynamic keys" do
    dna = {
      "author_name" => "Garry",
      "core_energy" => "Direct.",
      "example_structures" => [
        "Bold claim + evidence",
        "Criticism that ends with action"
      ],
      "voice_checklist" => [
        "Did I name specific people?",
        "Does the closing have a path to action?"
      ]
    }

    output = VoiceDnaRenderer.render(dna)

    assert_includes output, "**Example Structures**:"
    assert_includes output, "- Bold claim + evidence"
    assert_includes output, "- Criticism that ends with action"
    assert_includes output, "**Voice Checklist**:"
    assert_includes output, "- Did I name specific people?"
  end

  test "hostile QA: identity-only keys with no core fields" do
    # Renderer should still produce valid output even with no known keys
    dna = {
      "political_identity" => "Radical centrist.",
      "operator_voice" => "Dispatch from someone in the fight.",
      "example_structures" => ["Bold claim + evidence"]
    }

    output = VoiceDnaRenderer.render(dna)

    assert_includes output, "## How the Author Actually Sounds"
    assert_includes output, "**Political Identity**: Radical centrist."
    assert_includes output, "**Operator Voice**: Dispatch from someone in the fight."
    assert_includes output, "- Bold claim + evidence"
    # No crash, no empty output
    assert output.length > 100
  end

  test "skips blank dynamic values" do
    dna = {
      "core_energy" => "Direct.",
      "political_identity" => "",
      "vulnerability_thread" => nil,
      "builder_epistemology" => "Pattern recognition."
    }

    output = VoiceDnaRenderer.render(dna)

    assert_not_includes output, "Political Identity"
    assert_not_includes output, "Vulnerability Thread"
    assert_includes output, "**Builder Epistemology**: Pattern recognition."
  end
end
