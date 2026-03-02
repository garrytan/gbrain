require "test_helper"

class AntiAiWritingConcernTest < ActiveSupport::TestCase
  # Create a simple test class that includes the concern
  class TestWriter
    include AntiAiWritingConcern
  end

  setup do
    @writer = TestWriter.new
    @guide = @writer.dont_sound_like_ai_guide
  end

  test "includes Richness Floor section" do
    assert_includes @guide, "Richness Floor"
    assert_includes @guide, "Never cut a paragraph that introduces a DISTINCT concept"
    assert_includes @guide, "Minimum concept count"
  end

  test "Delete first sentence rule includes contrast exception" do
    assert_includes @guide, "EXCEPTION: A setup sentence that creates CONTRAST"
    assert_includes @guide, "does the setup CHANGE the meaning"
  end

  test "Once is enough rule includes bridging contrast clarification" do
    assert_includes @guide, "Bridging contrasts"
    assert_includes @guide, "Cross-domain examples are free"
  end

  test "Richness Floor includes three techniques" do
    assert_includes @guide, "Generalizing examples"
    assert_includes @guide, "Concrete lived experiences"
    assert_includes @guide, "Bridging contrasts"
  end

  test "Richness Floor ASCII diagram is present" do
    assert_includes @guide, "TOO VERBOSE"
    assert_includes @guide, "SWEET SPOT"
    assert_includes @guide, "TOO BRIEF"
  end

  test "vague attributions covers three failure pattern categories" do
    # Generic attributions
    assert_includes @guide, "Which expert? Name them"
    # Unnamed group accusations
    assert_includes @guide, "WHICH supervisors? List them"
    # Unsourced sweeping claims
    assert_includes @guide, "Says who? Based on what evidence?"
    # Self-test instruction
    assert_includes @guide, "The test:"
  end

  # --- dont_sound_like_ai_guide(article_type:) ---

  test "dont_sound_like_ai_guide with nil article_type returns base guide without exemption" do
    guide = @writer.dont_sound_like_ai_guide(article_type: nil)
    assert_includes guide, "Richness Floor"
    refute_includes guide, "Voice Energy Exemption"
  end

  test "dont_sound_like_ai_guide with community_defense no longer includes Voice Energy Exemption" do
    guide = @writer.dont_sound_like_ai_guide(article_type: "community_defense")
    refute_includes guide, "Voice Energy Exemption"
  end

  test "dont_sound_like_ai_guide with policy_argument does not include Voice Energy Exemption" do
    guide = @writer.dont_sound_like_ai_guide(article_type: "policy_argument")
    refute_includes guide, "Voice Energy Exemption"
  end

  test "dont_sound_like_ai_guide with tech_showcase does not include Voice Energy Exemption" do
    guide = @writer.dont_sound_like_ai_guide(article_type: "tech_showcase")
    refute_includes guide, "Voice Energy Exemption"
  end

  test "dont_sound_like_ai_guide never uses the word ordinary" do
    guide = @writer.dont_sound_like_ai_guide(article_type: "policy_argument")
    refute_match(/\bordinary\b/i, guide, "Guide should not contain 'ordinary' — use 'clear' or 'direct' instead")
  end
end
