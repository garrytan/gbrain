require "test_helper"

class PostSourceFinderServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub for these tests — we mock at a lower level
    AnthropicAdapter.any_instance.unstub(:chat)
    ExaService.any_instance.unstub(:search)

    @post = Post.create!(
      title: "SF's Permitting Miracle Has a Name: Lurie",
      status: "draft",
      visibility: "public",
      author: users(:admin_user),
      structured_content: { "tldr" => "Mayor Lurie's permit reforms cut timelines by 60%. Here's what changed and why it matters." }
    )

    @service = PostSourceFinderService.new(@post, verbose: false)
  end

  # ─────────────────────────────────────────────────────────
  # T11: search! calls ExaService with correct kwargs
  # ─────────────────────────────────────────────────────────
  test "search! calls ExaService with correct kwargs" do
    ExaService.any_instance.expects(:search).with(
      has_entries(
        query: "test housing query",
        num_results: 10,
        contents: { summary: { query: "test housing query" } }
      )
    ).returns(few_exa_results(2))

    @service.search!(query: "test housing query")
  end

  # ─────────────────────────────────────────────────────────
  # T12: search! with < 3 Exa results returns empty clusters
  # ─────────────────────────────────────────────────────────
  test "search! with fewer than 3 Exa results returns empty clusters" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(2))

    # LLM should NOT be called
    AnthropicAdapter.any_instance.expects(:chat).never

    result = @service.search!(query: "test query")

    assert_equal [], result[:clusters]
    assert_equal 2, result[:article_count]
    assert_equal "test query", result[:query]
  end

  # ─────────────────────────────────────────────────────────
  # T13: search! with 5+ results calls clustering LLM
  # ─────────────────────────────────────────────────────────
  test "search! with sufficient results calls clustering LLM" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    stub_clustering_llm([
      { "headline" => "Test Cluster", "worthiness_score" => 80, "article_ids" => [1, 2],
        "evidence_preview" => [{ "title" => "Article 1", "url" => "https://example.com/1" }] }
    ])

    result = @service.search!(query: "test query")

    assert_equal 1, result[:clusters].length
    assert_equal "Test Cluster", result[:clusters].first[:headline]
  end

  # ─────────────────────────────────────────────────────────
  # T14: search! returns correctly shaped response
  # ─────────────────────────────────────────────────────────
  test "search! returns correctly shaped response" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    stub_clustering_llm([
      { "headline" => "Reform Cluster", "worthiness_score" => 85, "article_ids" => [1, 2],
        "angle" => "policy",
        "why_interesting" => "Big reform push",
        "evidence_preview" => [{ "title" => "Source", "url" => "https://example.com/1", "date" => "2026-02-20", "key_quote" => "Important quote" }],
        "editorial_brief" => "Cover this angle" }
    ])

    result = @service.search!(query: "test query")

    assert result[:clusters].is_a?(Array)
    assert result[:query].is_a?(String)
    assert result[:article_count].is_a?(Integer)

    cluster = result[:clusters].first
    assert_equal "Reform Cluster", cluster[:headline]
    assert_equal 85, cluster[:worthiness_score]
    assert_equal "policy", cluster[:angle]
    assert_equal "Big reform push", cluster[:why_interesting]
    assert_equal "Cover this angle", cluster[:editorial_brief]

    ev = cluster[:evidence_preview].first
    assert_equal "Source", ev[:title]
    assert_equal "https://example.com/1", ev[:url]
    assert_equal "2026-02-20", ev[:date]
    assert_equal "Important quote", ev[:key_quote]
  end

  # ─────────────────────────────────────────────────────────
  # T16-T20: normalize_url tests
  # ─────────────────────────────────────────────────────────
  test "normalize_url strips www prefix" do
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://www.example.com/path")
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://example.com/path")
  end

  test "normalize_url strips query params" do
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://example.com/path?utm_source=twitter&ref=123")
  end

  test "normalize_url handles http vs https" do
    http = PostSourceFinderService.normalize_url("http://example.com/article")
    https = PostSourceFinderService.normalize_url("https://example.com/article")
    assert_equal http, https
  end

  test "normalize_url handles malformed URLs" do
    assert_nil PostSourceFinderService.normalize_url("not a url at all")
    assert_nil PostSourceFinderService.normalize_url("")
    assert_nil PostSourceFinderService.normalize_url(nil)
  end

  test "normalize_url case-insensitive domain" do
    assert_equal "example.com/Path", PostSourceFinderService.normalize_url("https://Example.COM/Path")
  end

  test "normalize_url strips trailing slash" do
    assert_equal "example.com/path", PostSourceFinderService.normalize_url("https://example.com/path/")
    assert_equal "example.com", PostSourceFinderService.normalize_url("https://example.com/")
  end

  # ─────────────────────────────────────────────────────────
  # C6: Captain supplements Exa results before clustering
  # ─────────────────────────────────────────────────────────
  test "search! appends Captain results to Exa results" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(2))
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).with("housing query", limit_per_dataset: 3).returns({
      results: [
        { title: "WaPo Housing", url: "https://washingtonpost.com/housing", snippet: "Policy details.", date: "2026-02-19", source: "washpost" },
        { title: "NYT Housing", url: "https://nytimes.com/housing", snippet: "NY perspective.", date: "2026-02-18", source: "nytimes" }
      ],
      errors: []
    })

    # 2 Exa + 2 Captain = 4 articles, above MIN_ARTICLES_FOR_CLUSTERING (3)
    stub_clustering_llm([
      { "headline" => "Housing Policy", "worthiness_score" => 75, "article_ids" => [1, 2],
        "evidence_preview" => [{ "title" => "Source", "url" => "https://example.com/1" }] }
    ])

    result = @service.search!(query: "housing query")

    # Should have clustered (got 4 articles, above the 3 minimum)
    assert_equal 4, result[:article_count]
    assert_equal 1, result[:clusters].length
  end

  test "search! works with Exa-only when Captain unavailable" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    CaptainService.stubs(:available?).returns(false)
    CaptainService.expects(:search_all).never

    stub_clustering_llm([
      { "headline" => "Test", "worthiness_score" => 80, "article_ids" => [1],
        "evidence_preview" => [{ "title" => "A", "url" => "https://example.com/1" }] }
    ])

    result = @service.search!(query: "test query")
    assert_equal 5, result[:article_count]
  end

  test "search! handles Captain error gracefully" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).raises(CaptainService::Error.new("Service down"))

    stub_clustering_llm([
      { "headline" => "Test", "worthiness_score" => 80, "article_ids" => [1],
        "evidence_preview" => [{ "title" => "A", "url" => "https://example.com/1" }] }
    ])

    # Should not raise — Captain failure is logged and ignored
    result = @service.search!(query: "test query")
    assert_equal 5, result[:article_count]
  end

  # ─────────────────────────────────────────────────────────
  # T21: search! propagates ExaService::Error
  # ─────────────────────────────────────────────────────────
  test "search! propagates ExaService::Error" do
    ExaService.any_instance.stubs(:search).raises(ExaService::Error.new("API failure"))

    assert_raises(ExaService::Error) do
      @service.search!(query: "test query")
    end
  end

  # ─────────────────────────────────────────────────────────
  # T22: build_prompt includes post title and TLDR
  # ─────────────────────────────────────────────────────────
  test "build_prompt includes post title and TLDR" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))
    stub_clustering_llm([])

    # We can't call build_prompt directly (private), but we can verify the
    # LLM receives a prompt containing post context
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("SF's Permitting Miracle Has a Name: Lurie") &&
        prompt_text.include?("Mayor Lurie's permit reforms")
    }.returns(build_tool_response([]))

    @service.search!(query: "test query")
  end

  # ─────────────────────────────────────────────────────────
  # T23: build_prompt includes existing source URLs
  # ─────────────────────────────────────────────────────────
  test "build_prompt includes existing source URLs to avoid duplication" do
    root_source = ContentSource.create!(source_url: "https://example.com/root2", source_type: "tweet", title: "Root")
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: root_source)
    @post.update!(content_bundle: bundle)
    existing_source = ContentSource.create!(source_url: "https://sfchronicle.com/existing", source_type: "article", title: "Existing")
    ContentBundleItem.create!(content_bundle: bundle, content_source: existing_source, position: 1, role: :linked_article)

    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("https://sfchronicle.com/existing") &&
        prompt_text.include?("EXISTING SOURCES")
    }.returns(build_tool_response([]))

    @service.search!(query: "test query")
  end

  # ─────────────────────────────────────────────────────────
  # T24: ExaService constructor receives verbose: kwarg
  # ─────────────────────────────────────────────────────────
  test "ExaService constructor receives verbose: kwarg" do
    # Verify ExaService.new is called with verbose:, not in search()
    ExaService.expects(:new).with(has_entries(verbose: true)).returns(stub_everything(search: []))

    PostSourceFinderService.new(@post, verbose: true)
  end

  # ─────────────────────────────────────────────────────────
  # T25: AnthropicAdapter constructor receives model: kwarg
  # ─────────────────────────────────────────────────────────
  test "AnthropicAdapter constructor receives model: kwarg" do
    # Verify model goes in AnthropicAdapter constructor, not in chat()
    AnthropicAdapter.expects(:new).with(has_entries(model: AnthropicAdapter::MODEL_HAIKU)).returns(stub_everything)
    LlmClient.stubs(:new).returns(stub_everything)
    ExaService.stubs(:new).returns(stub_everything(search: []))

    PostSourceFinderService.new(@post, verbose: false)
  end

  # ─────────────────────────────────────────────────────────
  # T26: search! uses custom query parameter
  # ─────────────────────────────────────────────────────────
  test "search! uses custom query parameter" do
    ExaService.any_instance.expects(:search).with(
      has_entries(query: "Oakland rent control ruling")
    ).returns(few_exa_results(2))

    @service.search!(query: "Oakland rent control ruling")
  end

  # ─────────────────────────────────────────────────────────
  # build_prompt includes body excerpt
  # ─────────────────────────────────────────────────────────
  test "build_prompt includes body excerpt in clustering prompt" do
    @post.update!(structured_content: {
      "tldr" => "Mayor Lurie's permit reforms cut timelines by 60%.",
      "body" => "The new streamlined permitting process eliminates redundant reviews and cuts approval times significantly."
    })

    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("streamlined permitting process") &&
        prompt_text.include?("BODY EXCERPT")
    }.returns(build_tool_response([]))

    @service.search!(query: "test")
  end

  # ─────────────────────────────────────────────────────────
  # build_prompt strips tweet and card embeds from body
  # ─────────────────────────────────────────────────────────
  test "build_prompt strips tweet and card embeds from body" do
    @post.update!(structured_content: {
      "tldr" => "Test",
      "body" => "Before embed {{tweet:https://x.com/garrytan/status/123}} middle text {{card:https://example.com/link}} after embed"
    })

    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("Before embed") &&
        prompt_text.include?("middle text") &&
        prompt_text.include?("after embed") &&
        !prompt_text.include?("{{tweet:") &&
        !prompt_text.include?("{{card:")
    }.returns(build_tool_response([]))

    @service.search!(query: "test")
  end

  # ─────────────────────────────────────────────────────────
  # build_prompt includes channel names
  # ─────────────────────────────────────────────────────────
  test "build_prompt includes channel names in clustering prompt" do
    housing = Channel.find_or_create_by!(name: "Housing") { |c| c.channel_type = "issue"; c.display_name = "Housing" }
    zoning = Channel.find_or_create_by!(name: "Zoning") { |c| c.channel_type = "issue"; c.display_name = "Zoning" }
    @post.channels = [housing, zoning]

    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("Housing") && prompt_text.include?("Zoning") && prompt_text.include?("TOPICS:")
    }.returns(build_tool_response([]))

    @service.search!(query: "test")
  end

  # ─────────────────────────────────────────────────────────
  # build_prompt handles nil/empty body gracefully
  # ─────────────────────────────────────────────────────────
  test "build_prompt handles post with nil body gracefully" do
    @post.update!(structured_content: { "tldr" => "Test TLDR" })

    ExaService.any_instance.stubs(:search).returns(few_exa_results(4))

    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.expects(:chat).with { |kwargs|
      prompt_text = kwargs[:messages].first[:content]
      prompt_text.include?("SF's Permitting Miracle") &&
        !prompt_text.include?("BODY EXCERPT")
    }.returns(build_tool_response([]))

    @service.search!(query: "test")
  end

  test "search! skips clusters with blank headline" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    stub_clustering_llm([
      { "headline" => "", "worthiness_score" => 80, "article_ids" => [1] },
      { "headline" => "Valid Headline", "worthiness_score" => 75, "article_ids" => [2] }
    ])

    result = @service.search!(query: "test")
    assert_equal 1, result[:clusters].length
    assert_equal "Valid Headline", result[:clusters].first[:headline]
  end

  test "search! clamps worthiness_score to 0-100 range" do
    ExaService.any_instance.stubs(:search).returns(few_exa_results(5))
    stub_clustering_llm([
      { "headline" => "Over 100", "worthiness_score" => 150, "article_ids" => [1] },
      { "headline" => "Below 0", "worthiness_score" => -10, "article_ids" => [2] }
    ])

    result = @service.search!(query: "test")
    assert_equal 100, result[:clusters].first[:worthiness_score]
    assert_equal 0, result[:clusters].second[:worthiness_score]
  end

  private

  def few_exa_results(count)
    count.times.map do |i|
      {
        title: "Article #{i + 1}",
        url: "https://example#{i + 1}.com/article-#{i + 1}",
        published_date: (i + 1).days.ago,
        author: "Author #{i + 1}",
        summary: "Summary of article #{i + 1}",
        text: "Full text of article #{i + 1} about housing policy..."
      }
    end
  end

  def stub_clustering_llm(clusters)
    AnthropicAdapter.any_instance.stubs(:chat).returns(build_tool_response(clusters))
  end

  def build_tool_response(clusters)
    {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: { "clusters" => clusters.map { |c| c.transform_keys(&:to_s) } }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 }
    }
  end
end
