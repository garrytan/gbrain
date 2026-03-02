require "test_helper"

class ArticleBiasAnalyzerTest < ActiveSupport::TestCase
  LONG_CONTENT = ("San Francisco's housing policy has made great progress this year. " * 10).freeze

  setup do
    @source = content_sources(:growsf_article)
    # Ensure source has enough content for the MIN_CONTENT_LENGTH guard
    @source.stubs(:raw_content).returns(LONG_CONTENT)

    # Default stubs: Pass 1 (Haiku extraction) then Pass 2 (Sonnet judgment)
    @extraction_response = {
      content: "",
      tool_use: [{
        name: "extract_article_data",
        input: {
          article_type: "advocacy",
          quoted_sources: [{ "name" => "SF Planning", "affiliation" => "City Government" }],
          factual_claims: [{ "claim" => "Housing permits up 20%", "substantiated" => true }],
          loaded_phrases: [{ "phrase" => "housing crisis", "neutral_alternative" => "housing shortage" }],
          framing_cues: {
            "headline_frame" => "Progress narrative",
            "emphasis" => "Permit numbers",
            "omissions" => "Displacement concerns",
            "tone" => "optimistic"
          },
          mentioned_figures: [
            { "name" => "Garry Tan", "affiliation" => "Y Combinator CEO", "role" => "quoted" },
            { "name" => "London Breed", "affiliation" => "Mayor", "role" => "mentioned" }
          ],
          mentioned_entities: [
            { "name" => "SF Planning", "entity_type" => "government", "role" => "source" }
          ]
        }
      }],
      metadata: { input_tokens: 1500, output_tokens: 400 }
    }

    @judgment_response = {
      content: "",
      tool_use: [{
        name: "judge_article_bias",
        input: {
          bias_score: 35,
          quality_score: 72,
          bias_reasoning: "Pro-housing advocacy with good sourcing but one-sided perspective",
          logical_fallacies: [],
          loaded_language: [{ "phrase" => "housing crisis", "neutral_alternative" => "housing shortage", "context" => "headline" }],
          sourcing_analysis: {
            "quoted_sources" => [{ "name" => "SF Planning", "affiliation" => "City Government" }],
            "missing_perspectives" => ["housing opponents"],
            "one_sided" => false
          },
          unsubstantiated_claims: [],
          framing_analysis: {
            "frame_description" => "Housing as progress",
            "alternative_frames" => ["displacement concern"],
            "headline_vs_content" => "aligned"
          },
          key_concerns: ["mildly one-sided sourcing"]
        }
      }],
      metadata: { input_tokens: 2000, output_tokens: 600 }
    }

    # Stub both passes using sequence
    call_seq = sequence("llm_calls")
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)
  end

  # ─────────────────────────────────────────────────────────
  # Guard clauses
  # ─────────────────────────────────────────────────────────

  test "raises Error for blank content" do
    @source.stubs(:clean_content).returns(nil)
    @source.stubs(:raw_content).returns(nil)

    error = assert_raises(ArticleBiasAnalyzer::Error) do
      ArticleBiasAnalyzer.new(@source).analyze!
    end
    assert_match(/No content to analyze/, error.message)
  end

  test "raises Error for content under minimum length" do
    @source.stubs(:clean_content).returns("Short text.")
    @source.stubs(:raw_content).returns(nil)

    error = assert_raises(ArticleBiasAnalyzer::Error) do
      ArticleBiasAnalyzer.new(@source).analyze!
    end
    assert_match(/Content too short/, error.message)
    assert_match(/minimum #{ArticleBiasAnalyzer::MIN_CONTENT_LENGTH}/, error.message)
  end

  # ─────────────────────────────────────────────────────────
  # Two-pass integration
  # ─────────────────────────────────────────────────────────

  test "analyze! returns complete result hash" do
    result = ArticleBiasAnalyzer.new(@source).analyze!

    assert_equal "advocacy", result[:article_type]
    assert_equal 35, result[:bias_score]
    assert_equal 72, result[:quality_score]
    assert_kind_of String, result[:bias_reasoning]
    assert_kind_of Array, result[:logical_fallacies]
    assert_kind_of Array, result[:loaded_language]
    assert_kind_of Hash, result[:sourcing_analysis]
    assert_kind_of Array, result[:unsubstantiated_claims]
    assert_kind_of Hash, result[:framing_analysis]
    assert_kind_of Array, result[:key_concerns]
    assert_equal "haiku+sonnet", result[:model_used]
    assert_equal 3500, result[:input_token_count]
    assert_equal 1000, result[:output_token_count]
  end

  test "bias_score is clamped to -100..100" do
    @judgment_response[:tool_use].first[:input][:bias_score] = 200
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(@source).analyze!
    assert_equal 100, result[:bias_score]
  end

  test "quality_score is clamped to 0..100" do
    @judgment_response[:tool_use].first[:input][:quality_score] = -10
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(@source).analyze!
    assert_equal 0, result[:quality_score]
  end

  test "tracks token usage across both passes" do
    result = ArticleBiasAnalyzer.new(@source).analyze!

    # 1500 + 2000 = 3500 input, 400 + 600 = 1000 output
    assert_equal 3500, result[:input_token_count]
    assert_equal 1000, result[:output_token_count]
  end

  # ─────────────────────────────────────────────────────────
  # LLM error handling
  # ─────────────────────────────────────────────────────────

  test "raises Error when extraction returns no tool_use" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't analyze this",
      tool_use: nil,
      metadata: { input_tokens: 100, output_tokens: 50 }
    })

    assert_raises(ArticleBiasAnalyzer::Error) do
      ArticleBiasAnalyzer.new(@source).analyze!
    end
  end

  test "raises Error when judgment returns no tool_use" do
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns({ content: "", tool_use: nil, metadata: {} })

    assert_raises(ArticleBiasAnalyzer::Error) do
      ArticleBiasAnalyzer.new(@source).analyze!
    end
  end

  # ─────────────────────────────────────────────────────────
  # Content selection
  # ─────────────────────────────────────────────────────────

  test "prefers clean_content over raw_content" do
    @source.stubs(:clean_content).returns("A" * 300)
    @source.stubs(:raw_content).returns("B" * 300)

    analyzer = ArticleBiasAnalyzer.new(@source)
    content = analyzer.send(:effective_content)
    assert content.start_with?("A")
  end

  test "falls back to raw_content when clean_content is blank" do
    fallback_text = "Bay Area housing policy reform is making progress. " * 6
    @source.stubs(:clean_content).returns("")
    @source.stubs(:raw_content).returns(fallback_text)

    analyzer = ArticleBiasAnalyzer.new(@source)
    content = analyzer.send(:effective_content)
    assert content.start_with?("Bay Area"), "Should use cleaned raw_content when clean_content is blank"
  end

  test "truncates content to MAX_CONTENT_LENGTH" do
    @source.stubs(:clean_content).returns("A" * 20_000)

    analyzer = ArticleBiasAnalyzer.new(@source)
    content = analyzer.send(:effective_content)
    assert content.length <= ArticleBiasAnalyzer::MAX_CONTENT_LENGTH + 3  # truncate adds "..."
  end

  # ─────────────────────────────────────────────────────────
  # Prompt building
  # ─────────────────────────────────────────────────────────

  test "extraction prompt includes article metadata" do
    analyzer = ArticleBiasAnalyzer.new(@source)
    prompt = analyzer.send(:build_extraction_prompt)

    assert_includes prompt, "ARTICLE TITLE:"
    assert_includes prompt, @source.title
    assert_includes prompt, "AUTHOR:"
    assert_includes prompt, "ARTICLE TEXT:"
  end

  test "judgment prompt includes extraction data" do
    extraction = {
      article_type: "news",
      quoted_sources: [{ name: "Jane Doe", affiliation: "City Hall" }],
      factual_claims: [{ claim: "Crime is up", substantiated: false }],
      loaded_phrases: [{ phrase: "skyrocketing crime", neutral_alternative: "increasing crime" }],
      framing_cues: { headline_frame: "Crisis", emphasis: "Numbers", omissions: "Context", tone: "alarming" }
    }

    analyzer = ArticleBiasAnalyzer.new(@source)
    prompt = analyzer.send(:build_judgment_prompt, extraction)

    assert_includes prompt, "ARTICLE TYPE: news"
    assert_includes prompt, "Jane Doe"
    assert_includes prompt, "City Hall"
    assert_includes prompt, "unsubstantiated"
    assert_includes prompt, "skyrocketing crime"
    assert_includes prompt, "FRAMING:"
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────

  test "handles empty arrays in judgment response" do
    @judgment_response[:tool_use].first[:input][:logical_fallacies] = []
    @judgment_response[:tool_use].first[:input][:loaded_language] = []
    @judgment_response[:tool_use].first[:input][:unsubstantiated_claims] = []
    @judgment_response[:tool_use].first[:input][:key_concerns] = []
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(@source).analyze!
    assert_equal [], result[:logical_fallacies]
    assert_equal [], result[:loaded_language]
    assert_equal [], result[:unsubstantiated_claims]
    assert_equal [], result[:key_concerns]
  end

  test "handles nil arrays in judgment response gracefully" do
    @judgment_response[:tool_use].first[:input][:logical_fallacies] = nil
    @judgment_response[:tool_use].first[:input][:loaded_language] = nil
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(@source).analyze!
    assert_equal [], result[:logical_fallacies]
    assert_equal [], result[:loaded_language]
  end

  # ─────────────────────────────────────────────────────────
  # ai_readable_content integration
  # ─────────────────────────────────────────────────────────

  test "effective_content calls ai_readable_content" do
    known_content = "A" * 500
    @source.stubs(:ai_readable_content).returns(known_content)

    analyzer = ArticleBiasAnalyzer.new(@source)
    content = analyzer.send(:effective_content)
    assert_equal known_content, content
  end

  test "effective_content truncates ai_readable_content to MAX_CONTENT_LENGTH" do
    long_content = "A" * 20_000
    @source.stubs(:ai_readable_content).returns(long_content)

    analyzer = ArticleBiasAnalyzer.new(@source)
    content = analyzer.send(:effective_content)
    assert content.length <= ArticleBiasAnalyzer::MAX_CONTENT_LENGTH
  end

  test "analyze! succeeds for blog_post with valid ai_readable_content" do
    blog_source = content_sources(:garryslist_housing_post)
    blog_source.update_columns(raw_content: LONG_CONTENT)

    # Stub both passes
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(blog_source).analyze!
    assert_equal 35, result[:bias_score]
    assert_equal 72, result[:quality_score]
  end

  test "sourcing_analysis has string keys" do
    result = ArticleBiasAnalyzer.new(@source).analyze!
    # Ensure keys are strings (for JSONB storage consistency)
    assert result[:sourcing_analysis].keys.all? { |k| k.is_a?(String) }
  end

  # ─────────────────────────────────────────────────────────
  # Entity extraction (mentioned_figures / mentioned_entities)
  # ─────────────────────────────────────────────────────────

  test "analyze! returns mentioned_figures from extraction" do
    result = ArticleBiasAnalyzer.new(@source).analyze!

    assert_kind_of Array, result[:mentioned_figures]
    assert_equal 2, result[:mentioned_figures].length
    assert_equal "Garry Tan", result[:mentioned_figures].first["name"]
  end

  test "analyze! returns mentioned_entities from extraction" do
    result = ArticleBiasAnalyzer.new(@source).analyze!

    assert_kind_of Array, result[:mentioned_entities]
    assert_equal 1, result[:mentioned_entities].length
    assert_equal "SF Planning", result[:mentioned_entities].first["name"]
  end

  test "analyze! returns empty arrays when extraction has no mentions" do
    @extraction_response[:tool_use].first[:input].delete(:mentioned_figures)
    @extraction_response[:tool_use].first[:input].delete(:mentioned_entities)
    AnthropicAdapter.any_instance.stubs(:chat)
      .returns(@extraction_response).then
      .returns(@judgment_response)

    result = ArticleBiasAnalyzer.new(@source).analyze!
    assert_equal [], result[:mentioned_figures]
    assert_equal [], result[:mentioned_entities]
  end
end
