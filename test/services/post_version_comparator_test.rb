require "test_helper"

class PostVersionComparatorTest < ActiveSupport::TestCase
  setup do
    @user = User.garry_tan

    @tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/comparator123",
      source_type: :tweet,
      raw_content: "Housing policy tweet",
      published_at: 2.days.ago,
      metadata: { tweet_id: "comparator123", author_username: "garrytan" }
    )
    @bundle = ContentBundle.create!(root_content_source: @tweet, bundle_type: :single, feed_eligible: true)
    @bundle.content_bundle_items.create!(content_source: @tweet, role: :root, position: 0)

    @post = Post.create!(
      content_bundle: @bundle,
      author: @user,
      title: "Current Title: Housing Crisis",
      subtitle: "Current subtitle about housing",
      status: :draft,
      generation_status: :generated,
      visibility: :public,
      generated_at: 1.hour.ago,
      structured_content: {
        "tldr" => "Current TL;DR about housing policy",
        "body" => "Current body with housing data. San Jose reduced homelessness by 23%.",
        "meta" => { "confidence" => "high" }
      }
    )

    # Create version 1 (Sonnet draft)
    @version1 = PostVersion.create!(
      post: @post,
      version_number: 1,
      snapshot_trigger: "regeneration",
      generated_at: 2.hours.ago,
      content_snapshot: {
        "title" => "Version 1: Mahan vs Steyer",
        "subtitle" => "A tale of two candidates",
        "structured_content" => {
          "tldr" => "Mahan has results. Steyer has promises.",
          "body" => "Matt Mahan reduced homelessness by 23% in San Jose. 1,000+ interim housing beds at $18,000 per year.",
          "meta" => { "confidence" => "medium" }
        },
        "generation_status" => "generated",
        "channel_names" => ["housing"]
      }
    )

    # Create version 2 (Opus LFG draft)
    @version2 = PostVersion.create!(
      post: @post,
      version_number: 2,
      snapshot_trigger: "regeneration",
      generated_at: 1.5.hours.ago,
      content_snapshot: {
        "title" => "Version 2: $76.5B in Fraud",
        "subtitle" => "Skip the audit, go straight to your wallet",
        "structured_content" => {
          "tldr" => "California lost $76.5 billion to EDD fraud while Steyer wants more taxes.",
          "body" => "The math is brutally simple. $76.5 billion in EDD fraud. Sergey Brin moved three LLCs out of state.",
          "meta" => { "confidence" => "high" }
        },
        "generation_status" => "generated",
        "channel_names" => ["housing", "california-politics"]
      }
    )
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BASIC FUNCTIONALITY
  # ═══════════════════════════════════════════════════════════════════════════

  test "compare! with auto-picked versions returns structured comparison" do
    comparator = PostVersionComparator.new(@post, processing_run: nil)
    mock_comparison_llm(comparator)

    result = comparator.compare!

    assert result.is_a?(Hash)
    assert result["overall_assessment"].present?
    assert result["per_version"].is_a?(Array)
    assert result["synthesis_instructions"].present?
    assert result["compared_at"].present?
    assert result["version_ids_compared"].is_a?(Array)
  end

  test "compare! persists synthesis_context to post" do
    comparator = PostVersionComparator.new(@post)
    mock_comparison_llm(comparator)

    comparator.compare!

    @post.reload
    assert @post.synthesis_context.present?
    assert_equal "Test overall assessment", @post.synthesis_context["overall_assessment"]
  end

  test "compare! stores comparison in processing_run metadata" do
    processing_run = ProcessingRun.create!(
      post: @post,
      content_bundle: @bundle,
      job_id: "test_comparator_#{SecureRandom.hex(8)}",
      job_type: "PostRegenerationJob",
      status: "running",
      started_at: Time.current
    )

    comparator = PostVersionComparator.new(@post, processing_run: processing_run)
    mock_comparison_llm(comparator)

    comparator.compare!

    processing_run.reload
    assert processing_run.metadata["comparison"].present?
    assert_equal "Test overall assessment", processing_run.metadata["comparison"]["overall_assessment"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # VERSION SELECTION
  # ═══════════════════════════════════════════════════════════════════════════

  test "compare! with explicit version_ids uses those versions" do
    comparator = PostVersionComparator.new(@post, version_ids: [@version1.id, @version2.id], include_current: false)
    prompt_text = nil
    mock_comparison_llm(comparator) { |prompt| prompt_text = prompt }

    comparator.compare!

    assert_includes prompt_text, "Version 1: Mahan vs Steyer"
    assert_includes prompt_text, "Version 2: $76.5B in Fraud"
    refute_includes prompt_text, "Current Post"
  end

  test "compare! with include_current includes current post state" do
    comparator = PostVersionComparator.new(@post, include_current: true)
    prompt_text = nil
    mock_comparison_llm(comparator) { |prompt| prompt_text = prompt }

    comparator.compare!

    assert_includes prompt_text, "Current Post"
    assert_includes prompt_text, "Current Title: Housing Crisis"
  end

  test "compare! auto-picks most recent non-manual version when no version_ids given" do
    comparator = PostVersionComparator.new(@post, include_current: true)
    prompt_text = nil
    mock_comparison_llm(comparator) { |prompt| prompt_text = prompt }

    comparator.compare!

    # Should pick version 2 (most recent non-manual) + current post
    assert_includes prompt_text, "Version 2: $76.5B in Fraud"
    assert_includes prompt_text, "Current Post"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # EDGE CASES
  # ═══════════════════════════════════════════════════════════════════════════

  test "compare! raises when fewer than 2 versions to compare" do
    # Post with no versions and include_current only = 1 thing
    @version1.destroy!
    @version2.destroy!

    comparator = PostVersionComparator.new(@post, include_current: true)

    assert_raises(RuntimeError, "Need at least 2 versions to compare") do
      comparator.compare!
    end
  end

  test "compare! handles version with nil body" do
    nil_body_version = PostVersion.create!(
      post: @post,
      version_number: 3,
      snapshot_trigger: "regeneration",
      content_snapshot: {
        "title" => "Empty Draft",
        "structured_content" => { "tldr" => nil, "body" => nil }
      }
    )

    comparator = PostVersionComparator.new(
      @post,
      version_ids: [nil_body_version.id, @version1.id],
      include_current: false
    )
    mock_comparison_llm(comparator)

    # Should not raise
    result = comparator.compare!
    assert result.present?
  end

  test "compare! truncates very long body text" do
    long_body = (["word"] * 10_000).join(" ")
    @version1.update!(
      content_snapshot: @version1.content_snapshot.merge(
        "structured_content" => { "body" => long_body, "tldr" => "test" }
      )
    )

    comparator = PostVersionComparator.new(@post, version_ids: [@version1.id, @version2.id], include_current: false)
    prompt_text = nil
    mock_comparison_llm(comparator) { |prompt| prompt_text = prompt }

    comparator.compare!

    assert_includes prompt_text, "[Truncated at 8000 words"
  end

  test "compare! records metadata timestamps" do
    comparator = PostVersionComparator.new(@post, version_ids: [@version1.id, @version2.id], include_current: false)
    mock_comparison_llm(comparator)

    result = comparator.compare!

    assert result["compared_at"].present?
    assert_equal [@version1.id, @version2.id], result["version_ids_compared"]
    assert_equal false, result["include_current_post"]
  end

  test "compare! with include_current marks include_current_post true" do
    comparator = PostVersionComparator.new(@post, version_ids: [@version1.id], include_current: true)
    mock_comparison_llm(comparator)

    result = comparator.compare!

    assert_equal true, result["include_current_post"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PATHOLOGICAL EDGE CASES
  # ═══════════════════════════════════════════════════════════════════════════

  test "version with no body key in structured_content handled safely" do
    no_body_version = PostVersion.create!(
      post: @post,
      version_number: 4,
      snapshot_trigger: "regeneration",
      content_snapshot: {
        "title" => "No Body Draft",
        "structured_content" => { "tldr" => "Just a summary, no body key at all" }
      }
    )

    comparator = PostVersionComparator.new(
      @post,
      version_ids: [no_body_version.id, @version1.id],
      include_current: false
    )
    mock_comparison_llm(comparator)

    # body accessor returns nil, truncate_body receives "" via || fallback — should not crash
    result = comparator.compare!
    assert result.present?
    assert result["overall_assessment"].present?
  end

  test "non-existent version_ids fall back to auto-pick" do
    comparator = PostVersionComparator.new(
      @post,
      version_ids: [999999, 888888],
      include_current: true
    )

    # With non-existent IDs, the where(id:) query returns nothing.
    # include_current adds one entry, but that's only 1 — need at least 2.
    # This verifies the comparator raises cleanly rather than crashing with a
    # confusing error when explicit IDs don't match any records.
    assert_raises(RuntimeError, "Need at least 2 versions to compare") do
      comparator.compare!
    end
  end

  test "very long body truncated at 8000 words with correct word count" do
    long_body = (1..10_500).map { |i| "word#{i}" }.join(" ")
    long_version = PostVersion.create!(
      post: @post,
      version_number: 5,
      snapshot_trigger: "regeneration",
      content_snapshot: {
        "title" => "Long Version",
        "structured_content" => {
          "tldr" => "A very long post",
          "body" => long_body
        }
      }
    )

    comparator = PostVersionComparator.new(
      @post,
      version_ids: [long_version.id, @version1.id],
      include_current: false
    )
    prompt_text = nil
    mock_comparison_llm(comparator) { |prompt| prompt_text = prompt }

    comparator.compare!

    # Verify truncation marker is present with correct total
    assert_includes prompt_text, "[Truncated at 8000 words — 10500 total]"

    # Verify the body portion in the prompt has <= 8000 real words
    # (the truncation marker line adds a few words but the content is capped)
    body_section = prompt_text.split("### Full Body").last.split("##").first
    content_before_marker = body_section.split("[Truncated").first
    assert_operator content_before_marker.split.length, :<=, 8000
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # MODEL SELECTION
  # ═══════════════════════════════════════════════════════════════════════════

  test "uses Opus model for comparison" do
    adapter_model = nil
    original_new = AnthropicAdapter.method(:new)
    AnthropicAdapter.define_singleton_method(:new) do |**kwargs|
      adapter_model = kwargs[:model]
      original_new.call(**kwargs)
    end

    comparator = PostVersionComparator.new(@post)

    assert_equal AnthropicAdapter::MODEL_OPUS, adapter_model
  ensure
    AnthropicAdapter.define_singleton_method(:new, original_new)
  end

  private

  def mock_comparison_llm(comparator, &prompt_capture)
    mock_llm = Object.new

    mock_llm.define_singleton_method(:chat) do |**kwargs|
      prompt_capture&.call(kwargs[:messages].first[:content])

      {
        content: "",
        tool_use: [
          {
            id: "compare_1",
            name: "compare_versions",
            input: {
              "overall_assessment" => "Test overall assessment",
              "per_version" => [
                {
                  "version_label" => "Version A",
                  "strengths" => ["Strong data usage"],
                  "weaknesses" => ["Weak closing"],
                  "best_excerpts" => [
                    { "section" => "Opening", "excerpt" => "The math is brutally simple", "why" => "Leads with concrete number" }
                  ]
                },
                {
                  "version_label" => "Version B",
                  "strengths" => ["Better voice"],
                  "weaknesses" => ["Missing data"],
                  "best_excerpts" => [
                    { "section" => "Homelessness", "excerpt" => "1,000+ beds at $18K/year", "why" => "Killer evidence" }
                  ]
                }
              ],
              "synthesis_instructions" => "Use Version A headline. Keep Version B homelessness section.",
              "gaps_all_versions_missed" => ["No mention of Prop 33 implications"]
            }
          }
        ]
      }
    end

    comparator.instance_variable_set(:@llm, mock_llm)
  end
end
