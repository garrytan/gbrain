require "test_helper"

class ArticleContentClassifierTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  LONG_CONTENT = ("San Francisco's housing policy has made great progress this year. " * 10).freeze

  setup do
    @source = content_sources(:growsf_article)
  end

  # ─────────────────────────────────────────────────────────
  # Signal 1: URL patterns
  # ─────────────────────────────────────────────────────────

  test "url_signal detects /opinion/ in URL" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/opinion/article/housing-crisis-123")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "high", result[:confidence]
    assert_equal "url_pattern", result[:reason]
  end

  test "url_signal detects /editorial/ in URL" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/editorial/housing-plan")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "editorial", result[:content_type]
    assert_equal "url_pattern", result[:reason]
  end

  test "url_signal detects /letters-to-editor/ in URL" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/letters-to-editor/housing-feedback")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "editorial", result[:content_type]
    assert_equal "url_pattern", result[:reason]
  end

  test "url_signal detects /column/ in URL" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/columns/heather-knight/transit")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "url_pattern", result[:reason]
  end

  test "url_signal detects /op-ed/ in URL" do
    @source.stubs(:source_url).returns("https://example.com/op-ed/housing-debate")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "url_pattern", result[:reason]
  end

  test "url_signal does not trigger on regular news URL" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/bayarea/article/housing-plan-123")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "high", "Standard news reporting")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]
  end

  # ─────────────────────────────────────────────────────────
  # Signal 2: Metadata fields
  # ─────────────────────────────────────────────────────────

  test "metadata_signal detects Chronicle sections=Opinion" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({ "sections" => "Opinion, Editorials" })
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "metadata_signal", result[:reason]
  end

  test "metadata_signal detects Chronicle eyebrows" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({ "eyebrows" => "Commentary" })
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "metadata_signal", result[:reason]
  end

  test "metadata_signal detects Standard sailthru.tags" do
    @source.stubs(:source_url).returns("https://sfstandard.com/article/123")
    @source.stubs(:metadata).returns({ "sailthru" => { "tags" => "category-opinion, local" } })
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "metadata_signal", result[:reason]
  end

  test "metadata_signal ignores empty metadata" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "high", "No opinion signals")
    result = ArticleContentClassifier.new(@source).classify
    assert_not_equal "metadata_signal", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Signal 3: Author patterns
  # ─────────────────────────────────────────────────────────

  test "author_signal detects Editorial Board" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("The Editorial Board")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "editorial", result[:content_type]
    assert_equal "author_signal", result[:reason]
  end

  test "author_signal detects Chronicle readers" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Chronicle Readers")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "editorial", result[:content_type]
    assert_equal "author_signal", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Signal 4: Title prefix
  # ─────────────────────────────────────────────────────────

  test "title_signal detects Opinion: prefix" do
    @source.stubs(:source_url).returns("https://sfstandard.com/article/123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("John Smith")
    @source.stubs(:title).returns("Opinion: SF needs more housing")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "title_signal", result[:reason]
  end

  test "title_signal detects Editorial: prefix" do
    @source.stubs(:source_url).returns("https://sfstandard.com/article/123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("John Smith")
    @source.stubs(:title).returns("Editorial: Time to act on transit")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "title_signal", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Signal 5: Source type
  # ─────────────────────────────────────────────────────────

  test "source_type_signal classifies blog_post as opinion" do
    blog_source = ContentSource.new(
      source_url: "https://garryslist.org/posts/housing",
      source_type: "blog_post",
      title: "Why housing matters"
    )
    # blog_post triggers before LLM
    result = ArticleContentClassifier.new(blog_source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "source_type_signal", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Signal 6: LLM fallback
  # ─────────────────────────────────────────────────────────

  test "llm_classify calls Haiku when heuristics are inconclusive" do
    @source.stubs(:source_url).returns("https://48hills.org/2026/01/some-article")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Tim Redmond")
    @source.stubs(:title).returns("The real story behind the housing push")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("opinion", "high", "Author inserts personal views throughout")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "opinion", result[:content_type]
    assert_equal "llm_judge", result[:reason]
    assert_equal "Author inserts personal views throughout", result[:reasoning]
  end

  test "llm_classify returns news for standard reporting" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/bayarea/article/housing-plan-123")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Sarah Jones")
    @source.stubs(:title).returns("City council approves housing plan")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "high", "Standard inverted-pyramid news reporting with attributed quotes")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]
    assert_equal "llm_judge", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases (Decision 9A)
  # ─────────────────────────────────────────────────────────

  test "handles nil publication gracefully" do
    @source.stubs(:source_url).returns("https://unknown.com/article")
    @source.stubs(:metadata).returns({})
    @source.stubs(:publication).returns(nil)
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "medium", "Standard reporting")

    result = ArticleContentClassifier.new(@source).classify
    assert_includes ArticleContentClassifier::VALID_TYPES, result[:content_type]
  end

  test "handles empty URL gracefully" do
    @source.stubs(:source_url).returns("")
    @source.stubs(:metadata).returns({})
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "high", "Default classification")

    result = ArticleContentClassifier.new(@source).classify
    assert_includes ArticleContentClassifier::VALID_TYPES, result[:content_type]
  end

  test "handles LLM returning unexpected value" do
    @source.stubs(:source_url).returns("https://48hills.org/article")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Tim Redmond")
    @source.stubs(:title).returns("Some article")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)

    # LLM returns an invalid type
    stub_llm_response("satire", "high", "This is satirical content")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]  # Falls back to news
    assert_equal "llm_judge", result[:reason]
  end

  test "handles LLM timeout gracefully" do
    @source.stubs(:source_url).returns("https://48hills.org/article")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Tim Redmond")
    @source.stubs(:title).returns("Some article")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)

    # LLM raises error
    LlmClient.any_instance.stubs(:chat).raises(Timeout::Error, "request timed out")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]
    assert_equal "low", result[:confidence]
    assert_equal "llm_error", result[:reason]
  end

  test "handles ambiguous heuristics — URL has no signal, metadata has no signal" do
    @source.stubs(:source_url).returns("https://sfstandard.com/2026/01/15/housing-plan-review")
    @source.stubs(:metadata).returns({ "published_date" => "2026-01-15", "sections" => "Local News" })
    @source.stubs(:author).returns("Jane Reporter")
    @source.stubs(:title).returns("Housing plan faces challenges at city hall")
    @source.stubs(:ai_readable_content).returns(LONG_CONTENT)
    stub_llm_response("news", "high", "Factual reporting with attributed quotes")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]
    assert_equal "llm_judge", result[:reason]
  end

  test "content too short for LLM defaults to news" do
    @source.stubs(:source_url).returns("https://48hills.org/article")
    @source.stubs(:metadata).returns({})
    @source.stubs(:author).returns("Tim Redmond")
    @source.stubs(:title).returns("Brief")
    @source.stubs(:ai_readable_content).returns("Short text")

    result = ArticleContentClassifier.new(@source).classify
    assert_equal "news", result[:content_type]
    assert_equal "low", result[:confidence]
    assert_equal "default", result[:reason]
  end

  # ─────────────────────────────────────────────────────────
  # Cascade priority
  # ─────────────────────────────────────────────────────────

  test "url_signal takes priority over metadata_signal" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/opinion/article/housing-crisis-123")
    @source.stubs(:metadata).returns({ "sections" => "Opinion" })
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "url_pattern", result[:reason]
  end

  test "metadata_signal takes priority over author_signal" do
    @source.stubs(:source_url).returns("https://sfchronicle.com/article/123")
    @source.stubs(:metadata).returns({ "sections" => "Opinion" })
    @source.stubs(:author).returns("The Editorial Board")
    result = ArticleContentClassifier.new(@source).classify
    assert_equal "metadata_signal", result[:reason]
  end

  private

  def stub_llm_response(content_type, confidence, reasoning)
    LlmClient.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        name: "classify_content",
        input: {
          content_type: content_type,
          confidence: confidence,
          reasoning: reasoning
        }
      }],
      metadata: { input_tokens: 500, output_tokens: 100 }
    })
  end
end
