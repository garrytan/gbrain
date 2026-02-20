require "test_helper"

class ArticleCommentaryAnalyzerTest < ActiveSupport::TestCase
  LONG_CONTENT = ("The housing crisis in San Francisco demands urgent action. " \
    "We must build more housing to address the affordability problem. " \
    "NIMBY opponents of development have blocked every major project for decades. " \
    "Studies show that restrictive zoning drives up housing costs by 30 percent. " \
    "Yet the Board of Supervisors continues to cave to special interests. " * 5).freeze

  FULL_VIOLATION_RESPONSE = {
    "thesis_absence" => { "severity" => 0, "evidence" => [] },
    "unsupported_claims" => { "severity" => 1, "evidence" => ["Studies show costs rose 30%"] },
    "strawmanning" => { "severity" => 2, "evidence" => ["They want to block all housing"], "sub_type" => "Strawman" },
    "no_counterevidence" => { "severity" => 1, "evidence" => ["No acknowledgment of zoning benefits"] },
    "evidence_claim_mismatch" => { "severity" => 0, "evidence" => [] },
    "cherry_picked_data" => { "severity" => 0, "evidence" => [] },
    "logical_fallacy" => { "severity" => 0, "evidence" => [] },
    "ad_hominem" => { "severity" => 0, "evidence" => [] },
    "motive_attribution" => { "severity" => 1, "evidence" => ["They only care about property values"] },
    "emotional_manipulation" => { "severity" => 0, "evidence" => [] },
    "absent_qualifiers" => { "severity" => 0, "evidence" => [] },
    "prediction_as_fact" => { "severity" => 0, "evidence" => [] },
    "scope_inflation" => { "severity" => 0, "evidence" => [] },
    "undisclosed_conflict" => { "severity" => 0, "evidence" => [] },
    "vague_attribution" => { "severity" => 1, "evidence" => ["Studies show..."] },
    "passive_evasion" => { "severity" => 0, "evidence" => [] },
    "headline_thesis_mismatch" => { "severity" => 0, "evidence" => [] },
    "disproportionate_prescription" => { "severity" => 0, "evidence" => [] },
    "manipulative_framing" => { "severity" => 0, "evidence" => [] },
    "astroturf" => { "severity" => 0, "evidence" => [] }
  }.freeze

  setup do
    @source = content_sources(:growsf_article)
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
  end

  # ─────────────────────────────────────────────────────────
  # Happy Path
  # ─────────────────────────────────────────────────────────

  test "analyze! returns complete commentary analysis result" do
    stub_extraction_response
    stub_judgment_response

    result = ArticleCommentaryAnalyzer.new(@source).analyze!

    assert_equal 55, result[:commentary_quality_score]
    assert result[:commentary_violation_scores].is_a?(Hash)
    assert_equal 20, result[:commentary_violation_scores].keys.size
    assert result[:figure_sentiments].is_a?(Array)
    assert result[:implied_beliefs].is_a?(Array)
    assert result[:key_concerns].is_a?(Array)
    assert result[:topic_tags].is_a?(Array)
    assert result[:mentioned_figures].is_a?(Array)
    assert_equal "haiku+sonnet", result[:model_used]
    assert result[:input_token_count] > 0
    assert result[:output_token_count] > 0
  end

  # ─────────────────────────────────────────────────────────
  # Violation Scoring
  # ─────────────────────────────────────────────────────────

  test "violation_scores are properly extracted and stringified" do
    stub_extraction_response
    stub_judgment_response

    result = ArticleCommentaryAnalyzer.new(@source).analyze!
    violations = result[:commentary_violation_scores]

    # Verify structure: all keys are strings, values are hashes
    violations.each do |key, value|
      assert key.is_a?(String), "Expected string key, got #{key.class}"
      assert value.is_a?(Hash), "Expected hash value for #{key}, got #{value.class}"
      assert value.key?("severity"), "Missing severity for #{key}"
    end

    # Check specific values
    assert_equal 2, violations["strawmanning"]["severity"]
    assert_equal "Strawman", violations["strawmanning"]["sub_type"]
    assert_equal 0, violations["thesis_absence"]["severity"]
  end

  test "sub_type is preserved for categories 3, 7, 8, 19" do
    stub_extraction_response

    violations_with_subtypes = FULL_VIOLATION_RESPONSE.merge(
      "logical_fallacy" => { "severity" => 2, "evidence" => ["If we allow this, everything collapses"], "sub_type" => "Slippery Slope" },
      "ad_hominem" => { "severity" => 1, "evidence" => ["The author is a known shill"], "sub_type" => "Name Calling" },
      "manipulative_framing" => { "severity" => 1, "evidence" => ["Everyone knows this is true"], "sub_type" => "Sloganeering" }
    )
    stub_judgment_response(violation_scores: violations_with_subtypes)

    result = ArticleCommentaryAnalyzer.new(@source).analyze!
    violations = result[:commentary_violation_scores]

    assert_equal "Slippery Slope", violations["logical_fallacy"]["sub_type"]
    assert_equal "Name Calling", violations["ad_hominem"]["sub_type"]
    assert_equal "Sloganeering", violations["manipulative_framing"]["sub_type"]
    assert_equal "Strawman", violations["strawmanning"]["sub_type"]
  end

  # ─────────────────────────────────────────────────────────
  # Quality Score
  # ─────────────────────────────────────────────────────────

  test "quality score is clamped to 0-100" do
    stub_extraction_response

    # Over 100
    stub_judgment_response(commentary_quality_score: 150)
    result = ArticleCommentaryAnalyzer.new(@source).analyze!
    assert_equal 100, result[:commentary_quality_score]

    # Under 0
    stub_judgment_response(commentary_quality_score: -10)
    result = ArticleCommentaryAnalyzer.new(@source).analyze!
    assert_equal 0, result[:commentary_quality_score]
  end

  # ─────────────────────────────────────────────────────────
  # Commentary-only fields
  # ─────────────────────────────────────────────────────────

  test "returns figure_sentiments, implied_beliefs, and topic_tags" do
    stub_extraction_response
    stub_judgment_response

    result = ArticleCommentaryAnalyzer.new(@source).analyze!

    assert_equal 1, result[:figure_sentiments].length
    assert_equal "Jane Doe", result[:figure_sentiments].first[:name] || result[:figure_sentiments].first["name"]

    assert result[:implied_beliefs].any?
    assert result[:implied_beliefs].all? { |b| b.is_a?(String) }

    assert result[:topic_tags].any?
    assert result[:topic_tags].all? { |t| ArticleAnalyzerBase::TOPIC_TAGS.include?(t) }
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "raises Error when content is blank" do
    @source.stubs(:ai_readable_content).returns(nil)

    error = assert_raises(ArticleAnalyzerBase::Error) do
      ArticleCommentaryAnalyzer.new(@source).analyze!
    end
    assert_match(/No content/, error.message)
  end

  test "raises Error when content is too short" do
    @source.stubs(:ai_readable_content).returns("Short")

    error = assert_raises(ArticleAnalyzerBase::Error) do
      ArticleCommentaryAnalyzer.new(@source).analyze!
    end
    assert_match(/too short/, error.message)
  end

  test "raises Error when Pass 1 returns no tool use" do
    LlmClient.any_instance.stubs(:chat).returns({
      content: "I couldn't analyze this",
      tool_use: [],
      metadata: { input_tokens: 100, output_tokens: 50 }
    })

    assert_raises(ArticleAnalyzerBase::Error) do
      ArticleCommentaryAnalyzer.new(@source).analyze!
    end
  end

  test "raises Error when Pass 2 returns no tool use" do
    stub_extraction_response
    # First call succeeds (extraction), second call fails (judgment)
    call_count = 0
    LlmClient.any_instance.stubs(:chat).with { |**_args|
      call_count += 1
      true
    }.returns(
      nil  # placeholder
    )

    # Re-stub properly: first call returns extraction, second returns empty
    responses = [
      extraction_llm_response,
      { content: "Unable to judge", tool_use: [], metadata: { input_tokens: 100, output_tokens: 50 } }
    ]
    call_idx = 0
    LlmClient.any_instance.stubs(:chat).with { true }.returns(nil)
    LlmClient.any_instance.unstub(:chat)
    LlmClient.any_instance.stubs(:chat).returns(*responses)

    assert_raises(ArticleAnalyzerBase::Error) do
      ArticleCommentaryAnalyzer.new(@source).analyze!
    end
  end

  # ─────────────────────────────────────────────────────────
  # Token tracking
  # ─────────────────────────────────────────────────────────

  test "tracks tokens across both passes" do
    stub_extraction_response(input_tokens: 400, output_tokens: 200)
    stub_judgment_response(input_tokens: 800, output_tokens: 500)

    result = ArticleCommentaryAnalyzer.new(@source).analyze!
    assert_equal 1200, result[:input_token_count]
    assert_equal 700, result[:output_token_count]
  end

  private

  def extraction_llm_response(input_tokens: 500, output_tokens: 300)
    {
      content: "",
      tool_use: [{
        name: "extract_commentary_data",
        input: {
          thesis_statement: "San Francisco must build more housing",
          evidence_items: [
            { claim: "Zoning drives up costs by 30%", source: "Studies", type: "statistic" }
          ],
          opponent_characterizations: [
            { target: "NIMBY opponents", characterization: "block every project", fair: false }
          ],
          prescriptive_statements: ["We must build more housing"],
          emotional_appeals: [
            { passage: "demands urgent action", emotion: "fear", has_evidence_support: false }
          ],
          attribution_phrases: [
            { phrase: "Studies show", specificity: "vague" }
          ],
          hedging_language: [],
          future_predictions: [],
          author_affiliations: [],
          article_structure: "thesis_evidence_conclusion",
          mentioned_figures: [
            { name: "Jane Doe", affiliation: "Board of Supervisors", role: "opponent" }
          ],
          topic_tags: %w[housing],
          implied_beliefs: ["Development is inherently good", "NIMBYs act in bad faith"]
        }
      }],
      metadata: { input_tokens: input_tokens, output_tokens: output_tokens }
    }
  end

  def judgment_llm_response(
    commentary_quality_score: 55,
    violation_scores: FULL_VIOLATION_RESPONSE,
    input_tokens: 800,
    output_tokens: 500
  )
    {
      content: "",
      tool_use: [{
        name: "judge_commentary_quality",
        input: {
          commentary_quality_score: commentary_quality_score,
          violation_scores: violation_scores,
          figure_sentiments: [
            { name: "Jane Doe", sentiment: "negative", intensity: 3, evidence: "characterized as obstructionist", framing: "villain" }
          ],
          implied_beliefs: ["Development is inherently good"],
          key_concerns: ["Strawmans opposition", "Vague attribution"]
        }
      }],
      metadata: { input_tokens: input_tokens, output_tokens: output_tokens }
    }
  end

  def stub_extraction_response(**opts)
    # Stub first LLM call (extraction)
    response = extraction_llm_response(**opts)
    # We need the stub to return different values on successive calls
    @extraction_stubbed = response
  end

  def stub_judgment_response(**opts)
    response = judgment_llm_response(**opts)
    @judgment_stubbed = response

    # Build the sequence of responses
    extraction = @extraction_stubbed || extraction_llm_response
    judgment = response

    LlmClient.any_instance.stubs(:chat).returns(extraction).then.returns(judgment)
  end
end
