require "test_helper"

class ResearchBriefingNormalizableTest < ActiveSupport::TestCase
  # Include the concern in a test harness class
  class TestHarness
    include ResearchBriefingNormalizable
    # Make private methods public for testing
    public :normalize_briefing_output, :normalize_sections, :normalize_key_figures,
           :normalize_open_questions, :normalize_narrative_threads
  end

  setup do
    @harness = TestHarness.new
  end

  # ─── normalize_briefing_output ─────────────────────────────

  test "normalize_briefing_output returns all 5 keys with string keys" do
    input = {
      topic_summary: "Test summary",
      sections: [],
      key_figures: [],
      open_questions: [],
      narrative_threads: []
    }
    result = @harness.normalize_briefing_output(input)

    assert_equal "Test summary", result["topic_summary"]
    assert_equal [], result["sections"]
    assert_equal [], result["key_figures"]
    assert_equal [], result["open_questions"]
    assert_equal [], result["narrative_threads"]
  end

  test "normalize_briefing_output handles nil optional fields with empty arrays" do
    input = { topic_summary: "Summary only" }
    result = @harness.normalize_briefing_output(input)

    assert_equal "Summary only", result["topic_summary"]
    assert_equal [], result["sections"]
    assert_equal [], result["key_figures"]
    assert_equal [], result["open_questions"]
    assert_equal [], result["narrative_threads"]
  end

  test "normalize_briefing_output coerces nil topic_summary to empty string" do
    result = @harness.normalize_briefing_output({})
    assert_equal "", result["topic_summary"]
  end

  # ─── normalize_sections ────────────────────────────────────

  test "normalize_sections handles complete section" do
    sections = [{
      title: "Test Section",
      summary: "Summary text",
      items: [{ type: "statistic", content: "Stat content", source_label: "Source", source_url: "https://example.com" }],
      media: [{ media_id: 42, description: "A chart" }],
      sources: [{ url: "https://example.com", domain: "example.com", title: "Title" }]
    }]

    result = @harness.normalize_sections(sections)
    section = result.first

    assert_equal "Test Section", section["title"]
    assert_equal "Summary text", section["summary"]
    assert_equal 1, section["items"].length
    assert_equal "statistic", section["items"].first["type"]
    assert_equal 42, section["media"].first["media_id"]
    assert_equal "example.com", section["sources"].first["domain"]
  end

  test "normalize_sections strips nil speaker and context via .presence" do
    sections = [{
      title: "T", summary: "S",
      items: [{ type: "statistic", content: "C", source_label: "L", speaker: nil, context: "" }]
    }]

    result = @harness.normalize_sections(sections)
    item = result.first["items"].first

    refute item.key?("speaker"), "nil speaker should be stripped by .compact"
    refute item.key?("context"), "blank context should be stripped by .presence + .compact"
  end

  test "normalize_sections preserves speaker for quotes" do
    sections = [{
      title: "T", summary: "S",
      items: [{ type: "quote", content: "Quote text", source_label: "L", speaker: "Jane Doe" }]
    }]

    result = @harness.normalize_sections(sections)
    assert_equal "Jane Doe", result.first["items"].first["speaker"]
  end

  test "normalize_sections handles non-Hash items gracefully" do
    result = @harness.normalize_sections(["not a hash", nil, 42])
    assert_equal 3, result.length
    result.each { |s| assert_equal "", s["title"] }
  end

  test "normalize_sections defaults missing media and sources to empty arrays" do
    sections = [{ title: "T", summary: "S", items: [] }]
    result = @harness.normalize_sections(sections)

    assert_equal [], result.first["media"]
    assert_equal [], result.first["sources"]
  end

  # ─── normalize_key_figures ─────────────────────────────────

  test "normalize_key_figures normalizes complete figure" do
    figures = [{
      name: "Jane Doe",
      role: "Mayor",
      key_facts: ["Fact 1", "Fact 2"],
      key_quotes: ["Quote 1"],
      source_urls: ["https://example.com"]
    }]

    result = @harness.normalize_key_figures(figures)
    fig = result.first

    assert_equal "Jane Doe", fig["name"]
    assert_equal "Mayor", fig["role"]
    assert_equal ["Fact 1", "Fact 2"], fig["key_facts"]
    assert_equal ["Quote 1"], fig["key_quotes"]
  end

  test "normalize_key_figures handles nil arrays" do
    figures = [{ name: "X", role: "Y" }]
    result = @harness.normalize_key_figures(figures)

    assert_equal [], result.first["key_facts"]
    assert_equal [], result.first["key_quotes"]
    assert_equal [], result.first["source_urls"]
  end

  # ─── normalize_open_questions ──────────────────────────────

  test "normalize_open_questions normalizes question" do
    questions = [{ question: "Why?", context: "Because reasons" }]
    result = @harness.normalize_open_questions(questions)

    assert_equal "Why?", result.first["question"]
    assert_equal "Because reasons", result.first["context"]
  end

  test "normalize_open_questions coerces nil to empty strings" do
    questions = [{}]
    result = @harness.normalize_open_questions(questions)

    assert_equal "", result.first["question"]
    assert_equal "", result.first["context"]
  end

  # ─── normalize_narrative_threads ───────────────────────────

  test "normalize_narrative_threads normalizes thread" do
    threads = [{
      angle: "The story angle",
      supporting_evidence: ["Evidence 1"],
      potential_strength: "strong"
    }]

    result = @harness.normalize_narrative_threads(threads)
    thread = result.first

    assert_equal "The story angle", thread["angle"]
    assert_equal "strong", thread["potential_strength"]
    assert_equal ["Evidence 1"], thread["supporting_evidence"]
  end

  test "normalize_narrative_threads handles nil arrays" do
    threads = [{ angle: "A" }]
    result = @harness.normalize_narrative_threads(threads)

    assert_equal [], result.first["supporting_evidence"]
    assert_equal "", result.first["potential_strength"]
  end
end
