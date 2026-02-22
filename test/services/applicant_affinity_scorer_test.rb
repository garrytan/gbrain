require "test_helper"

class ApplicantAffinityScorerTest < ActiveSupport::TestCase
  setup do
    @user = users(:regular_user)
    @user.create_membership!(status: "draft")
    @screening = @user.create_applicant_screening!(
      screening_status: "scoring",
      profile_snapshot: {
        "x" => {
          "profile" => {
            "username" => "testuser",
            "name" => "Test User",
            "description" => "YIMBY builder",
            "public_metrics" => { "followers_count" => 500, "following_count" => 200 }
          },
          "tweets" => [
            { "text" => "We need more housing in SF", "created_at" => "2026-01-15T10:00:00Z" },
            { "text" => "Great to see new construction downtown", "created_at" => "2026-01-14T10:00:00Z" }
          ]
        }
      }
    )

    # Default: LLM goes straight to score_applicant (no tool searches)
    @score_response = {
      content: "",
      tool_use: [{
        id: "tu_score",
        name: "score_applicant",
        input: {
          affinity_score: 65,
          reasoning: "Pro-housing, YIMBY signals detected",
          flags: [
            { "category" => "pro_housing", "severity" => "positive", "detail" => "Pro-housing tweets" }
          ],
          recommendation: "approve",
          admin_summary: "YIMBY builder, pro-housing tweets. SF based."
        }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(@score_response)

    # Stub preprocessing dependencies
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({ results: [] })
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).returns([])
  end

  # ============================================
  # Preprocessing: name extraction + web search
  # ============================================

  test "preprocessing extracts name from X profile and runs web search" do
    WebSearchService.expects(:search)
      .with("Test User San Francisco Bay Area politics civic", num_results: 3)
      .returns({ results: [{ title: "Test User civic leader", url: "https://example.com", content: "Active in housing" }] })

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_kind_of Integer, result[:affinity_score]
    assert result[:web_search_results][:preprocessing].any?
  end

  test "preprocessing uses group memories for org search queries" do
    # Memory extraction returns a group memory
    group_memory = UserMemory.new(category: "group", content: "Member of Housing Action Coalition")
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).returns([group_memory])

    search_calls = []
    WebSearchService.stubs(:search).with { |query, **_opts| search_calls << query; true }.returns({ results: [] })

    scorer = ApplicantAffinityScorer.new(@screening)
    scorer.score

    assert_includes search_calls, "Test User San Francisco Bay Area politics civic"
    assert_includes search_calls, "Member of Housing Action Coalition"
  end

  test "preprocessing with no name skips name search" do
    @screening.update!(profile_snapshot: {})
    @user.update!(name: nil) if @user.respond_to?(:name=)

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    # Should still score successfully without preprocessing
    assert_kind_of Integer, result[:affinity_score]
  end

  test "preprocessing with no memories does name-only search" do
    ApplicationMemoryExtractor.any_instance.stubs(:extract!).returns([])

    search_calls = []
    WebSearchService.stubs(:search).with { |query, **_opts| search_calls << query; true }.returns({ results: [] })

    scorer = ApplicantAffinityScorer.new(@screening)
    scorer.score

    assert_equal 1, search_calls.length
    assert_includes search_calls.first, "Test User"
  end

  test "WebSearchService failure degrades gracefully" do
    WebSearchService.stubs(:search).raises(WebSearchService::ServerError.new("Exa down"))

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    # Should still produce a valid score
    assert_kind_of Integer, result[:affinity_score]
    assert_equal "approve", result[:recommendation]
  end

  # ============================================
  # Agentic loop: direct scoring (no searches)
  # ============================================

  test "LLM goes straight to score_applicant without searching" do
    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_equal 65, result[:affinity_score]
    assert_equal "Pro-housing, YIMBY signals detected", result[:reasoning]
    assert_equal "approve", result[:recommendation]
    assert result[:flags].any? { |f| f["category"] == "pro_housing" }
    assert result[:admin_summary].present?
  end

  # ============================================
  # Agentic loop: multi-turn with web search
  # ============================================

  test "LLM searches web then scores in multi-turn loop" do
    ChatTools::WebSearchTool.any_instance.stubs(:call).returns("Found 1 result: Test User ran for office in 2024")

    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(
        # First turn: LLM decides to search
        {
          content: "Let me verify this applicant's claims...",
          tool_use: [{
            id: "tu_search",
            name: "search_web",
            input: { "query" => "Test User city council election" }
          }]
        }
      )
      .then.returns(@score_response)  # Second turn: LLM scores
      .then.returns({ content: "Done", metadata: {} })  # After score_applicant tool result

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_equal 65, result[:affinity_score]
    assert result[:web_search_results][:agentic].any?
  end

  # ============================================
  # Fallback: loop exhausts without scoring
  # ============================================

  test "fallback to single-shot when loop finishes without score_applicant" do
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(
        # Loop: LLM just responds with text, no tool calls
        { content: "This applicant seems aligned...", metadata: {} }
      )
      .then.returns(@score_response)  # Fallback: forced tool use

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_equal 65, result[:affinity_score]
  end

  # ============================================
  # Integration: full flow
  # ============================================

  test "full flow returns all required fields including web_search_results" do
    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_kind_of Integer, result[:affinity_score]
    assert_kind_of String, result[:reasoning]
    assert_kind_of Array, result[:flags]
    assert_includes %w[approve flag_for_review decline], result[:recommendation]
    assert result.key?(:web_search_results)
    assert result[:web_search_results].key?(:preprocessing)
    assert result[:web_search_results].key?(:agentic)
  end

  test "score is clamped to -100..100" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tu_score",
        name: "score_applicant",
        input: { affinity_score: 200, reasoning: "Off the charts", flags: [], recommendation: "approve", admin_summary: "test" }
      }]
    })

    result = ApplicantAffinityScorer.new(@screening).score
    assert_equal 100, result[:affinity_score]
  end

  test "LLM error raises ApplicantAffinityScorer::Error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("LLM crashed"))

    assert_raises ApplicantAffinityScorer::Error do
      ApplicantAffinityScorer.new(@screening).score
    end
  end

  # ============================================
  # Prompt content
  # ============================================

  test "prompt includes X profile when present" do
    scorer = ApplicantAffinityScorer.new(@screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "X/TWITTER PROFILE"
    assert_includes prompt, "testuser"
    assert_includes prompt, "RECENT TWEETS"
  end

  test "prompt includes essays when membership present" do
    @user.membership.update!(
      grew_up: "I grew up in San Francisco and still live here",
      civic_anger_story: "a" * 140,
      most_broken: "a" * 140,
      influential_leader: "a" * 140
    )

    scorer = ApplicantAffinityScorer.new(@screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "APPLICATION ESSAYS"
    assert_includes prompt, "grew up in San Francisco"
  end

  test "prompt includes web context when provided" do
    scorer = ApplicantAffinityScorer.new(@screening)
    prompt = scorer.send(:build_prompt, web_context: "PUBLIC RECORD: Found civic leader")

    assert_includes prompt, "PUBLIC RECORD: Found civic leader"
  end

  test "no data returns fallback message" do
    @screening.destroy!

    empty_screening = @user.create_applicant_screening!(
      screening_status: "scoring",
      profile_snapshot: {}
    )

    scorer = ApplicantAffinityScorer.new(empty_screening)
    prompt = scorer.send(:build_prompt)

    assert_includes prompt, "No social media data available"
  end

  # ============================================
  # WebSearchService unavailable
  # ============================================

  test "works without web search when service unavailable" do
    WebSearchService.stubs(:available?).returns(false)

    scorer = ApplicantAffinityScorer.new(@screening)
    result = scorer.score

    assert_equal 65, result[:affinity_score]
    assert_empty result[:web_search_results][:preprocessing]
  end

  test "tool_classes excludes WebSearchTool when service unavailable" do
    WebSearchService.stubs(:available?).returns(false)

    scorer = ApplicantAffinityScorer.new(@screening)
    tool_names = scorer.send(:tool_classes).map(&:name)

    assert_includes tool_names, "search_knowledge"
    assert_includes tool_names, "score_applicant"
    refute_includes tool_names, "search_web"
  end

  test "tool_classes includes WebSearchTool when service available" do
    WebSearchService.stubs(:available?).returns(true)

    scorer = ApplicantAffinityScorer.new(@screening)
    tool_names = scorer.send(:tool_classes).map(&:name)

    assert_includes tool_names, "search_knowledge"
    assert_includes tool_names, "search_web"
    assert_includes tool_names, "score_applicant"
  end
end
