require "test_helper"

class ThinkingStrategyTest < ActiveSupport::TestCase
  # ── Presets ──────────────────────────────────────────────

  test "quick preset has no thinking and forced tool_choice" do
    strategy = ThinkingStrategy.quick
    assert_nil strategy.thinking
    assert_equal :forced, strategy.tool_choice_mode
    assert_equal({ type: "tool", name: "create_post" }, strategy.tool_choice)
    assert_equal "quick", strategy.label
    assert_equal "max", strategy.effort
    assert_equal 16384, strategy.max_tokens_research
    assert_equal 65536, strategy.max_tokens_write
    assert_nil strategy.reason
  end

  test "standard preset has adaptive thinking and auto tool_choice" do
    strategy = ThinkingStrategy.standard
    assert_equal({ type: "adaptive" }, strategy.thinking)
    assert_equal :auto, strategy.tool_choice_mode
    assert_equal({ type: "auto" }, strategy.tool_choice)
    assert_equal "lfg", strategy.label
    assert_equal 32768, strategy.max_tokens_research
    assert_equal 65536, strategy.max_tokens_write
  end

  test "deep preset has enabled thinking with 32K budget" do
    strategy = ThinkingStrategy.deep
    assert_equal({ type: "enabled", budget_tokens: 32768 }, strategy.thinking)
    assert_equal :auto, strategy.tool_choice_mode
    assert_equal "lfg", strategy.label
  end

  # ── deep? ────────────────────────────────────────────────

  test "deep? returns false for quick (nil thinking)" do
    refute ThinkingStrategy.quick.deep?
  end

  test "deep? returns false for standard (adaptive thinking)" do
    refute ThinkingStrategy.standard.deep?
  end

  test "deep? returns true for deep (enabled thinking)" do
    assert ThinkingStrategy.deep.deep?
  end

  # ── tool_choice ──────────────────────────────────────────

  test "tool_choice returns forced for quick" do
    assert_equal({ type: "tool", name: "create_post" }, ThinkingStrategy.quick.tool_choice)
  end

  test "tool_choice returns auto for standard" do
    assert_equal({ type: "auto" }, ThinkingStrategy.standard.tool_choice)
  end

  test "tool_choice returns auto for deep" do
    assert_equal({ type: "auto" }, ThinkingStrategy.deep.tool_choice)
  end

  # ── to_metadata ──────────────────────────────────────────

  test "to_metadata for quick" do
    meta = ThinkingStrategy.quick.to_metadata
    assert_equal "quick", meta["thinking_strategy"]
    assert_equal false, meta["deep_thinking"]
    refute meta.key?("deep_thinking_reason")
  end

  test "to_metadata for standard" do
    meta = ThinkingStrategy.standard.to_metadata
    assert_equal "lfg", meta["thinking_strategy"]
    assert_equal false, meta["deep_thinking"]
    refute meta.key?("deep_thinking_reason")
  end

  test "to_metadata for deep" do
    meta = ThinkingStrategy.deep.to_metadata
    assert_equal "lfg", meta["thinking_strategy"]
    assert_equal true, meta["deep_thinking"]
    refute meta.key?("deep_thinking_reason") # preset deep has no reason
  end

  test "to_metadata includes reason when set" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "community_defense" },
      synthesis_context: nil
    )
    meta = strategy.to_metadata
    assert_equal true, meta["deep_thinking"]
    assert_equal "sensitive_article_type:community_defense", meta["deep_thinking_reason"]
  end

  # ── from_research: trigger 1 — synthesis ─────────────────

  test "from_research triggers deep for synthesis context" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: {},
      synthesis_context: { "compared_at" => Time.current.iso8601 }
    )
    assert strategy.deep?
    assert_equal "synthesis", strategy.reason
  end

  # ── from_research: trigger 2 — sensitive article types ───

  test "from_research triggers deep for community_defense" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "community_defense" }
    )
    assert strategy.deep?
    assert_equal "sensitive_article_type:community_defense", strategy.reason
  end

  test "from_research triggers deep for expose_accountability" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "expose_accountability" }
    )
    assert strategy.deep?
    assert_equal "sensitive_article_type:expose_accountability", strategy.reason
  end

  # ── from_research: trigger 3 — satire/creative ──────────

  test "from_research triggers deep for satire_creative" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "satire_creative" }
    )
    assert strategy.deep?
    assert_equal "creative_article_type:satire_creative", strategy.reason
  end

  # ── from_research: trigger 4 — long-form ────────────────

  test "from_research triggers deep for 6+ sections" do
    sections = 6.times.map { |i| { header: "Section #{i + 1}", theme: "theme" } }
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "policy_argument", sections: sections }
    )
    assert strategy.deep?
    assert_equal "long_form:6_sections", strategy.reason
  end

  test "from_research does not trigger deep for 5 sections" do
    sections = 5.times.map { |i| { header: "Section #{i + 1}", theme: "theme" } }
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "policy_argument", sections: sections }
    )
    refute strategy.deep?
    assert_nil strategy.reason
  end

  # ── from_research: trigger 5 — contradictory sources ────

  test "from_research triggers deep for 5+ evidence with speculative threads" do
    evidence = 5.times.map { |i| { fact: "fact #{i}", type: "statistic" } }
    threads = [
      { potential_strength: "STRONG" },
      { potential_strength: "SPECULATIVE" }
    ]
    strategy = ThinkingStrategy.from_research(
      research: { evidence_inventory: evidence, narrative_threads: threads },
      outline: { article_type: "policy_argument", sections: [{ header: "A" }] }
    )
    assert strategy.deep?
    assert_equal "contradictory_sources:5_evidence_with_speculative_threads", strategy.reason
  end

  test "from_research does not trigger deep for 5+ evidence without speculative threads" do
    evidence = 5.times.map { |i| { fact: "fact #{i}", type: "statistic" } }
    threads = [
      { potential_strength: "STRONG" },
      { potential_strength: "MODERATE" }
    ]
    strategy = ThinkingStrategy.from_research(
      research: { evidence_inventory: evidence, narrative_threads: threads },
      outline: { article_type: "policy_argument", sections: [{ header: "A" }] }
    )
    refute strategy.deep?
  end

  test "from_research does not trigger deep for 4 evidence even with speculative threads" do
    evidence = 4.times.map { |i| { fact: "fact #{i}", type: "statistic" } }
    threads = [{ potential_strength: "SPECULATIVE" }]
    strategy = ThinkingStrategy.from_research(
      research: { evidence_inventory: evidence, narrative_threads: threads },
      outline: { article_type: "policy_argument", sections: [{ header: "A" }] }
    )
    refute strategy.deep?
  end

  # ── from_research: no triggers → standard ────────────────

  test "from_research returns standard when no triggers match" do
    strategy = ThinkingStrategy.from_research(
      research: { evidence_inventory: [], narrative_threads: [] },
      outline: { article_type: "policy_argument", sections: [{ header: "A" }] }
    )
    refute strategy.deep?
    assert_equal "lfg", strategy.label
    assert_equal({ type: "adaptive" }, strategy.thinking)
    assert_nil strategy.reason
  end

  # ── from_research: edge cases ────────────────────────────

  test "from_research handles nil research and outline" do
    strategy = ThinkingStrategy.from_research(research: nil, outline: nil)
    refute strategy.deep?
    assert_equal "lfg", strategy.label
  end

  test "from_research handles string keys (normalizes via deep_symbolize_keys)" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { "article_type" => "community_defense" }
    )
    assert strategy.deep?
    assert_equal "sensitive_article_type:community_defense", strategy.reason
  end

  # ── trigger priority ─────────────────────────────────────

  test "synthesis takes priority over article type" do
    strategy = ThinkingStrategy.from_research(
      research: {},
      outline: { article_type: "community_defense" },
      synthesis_context: { "compared_at" => Time.current.iso8601 }
    )
    assert_equal "synthesis", strategy.reason
  end
end
