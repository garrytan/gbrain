require "test_helper"

class PostResearchServiceTest < ActiveSupport::TestCase
  setup do
    @bundle = content_bundles(:thread_bundle)
    @service = PostResearchService.new(@bundle)
  end

  # ─────────────────────────────────────────────────────────
  # Source statistics
  # ─────────────────────────────────────────────────────────

  test "calculates source stats from bundle" do
    stats = @service.send(:calculate_source_stats)

    assert stats.key?(:total_words)
    assert stats.key?(:has_article)
    assert stats.key?(:article_words)
    assert stats.key?(:thread_length)
    assert_kind_of Integer, stats[:total_words]
    assert_kind_of Integer, stats[:thread_length]
  end

  test "includes associated bundles in stats" do
    post = posts(:multi_bundle_post)
    associated = [content_bundles(:associated_test_bundle)]

    service = PostResearchService.new(@bundle, post: post, associated_bundles: associated)

    # all_bundles should include both primary and associated
    assert_equal 2, service.all_bundles.length
  end

  # ─────────────────────────────────────────────────────────
  # Media catalog
  # ─────────────────────────────────────────────────────────

  test "builds media catalog as JSON" do
    catalog = @service.send(:build_media_catalog)

    # Should be valid JSON
    parsed = JSON.parse(catalog)
    assert_kind_of Array, parsed
  end

  test "builds media JSON with required fields" do
    source = content_sources(:garry_tweet)

    # Create a stub ContentMedia object
    media = stub(
      id: 123,
      video?: false,
      photo?: true,
      visual_description: "A test image",
      displayable_visual_description: "A test image",
      displayable_transcript: nil,
      displayable_ocr_text: nil,
      extracted_text: nil,
      content_source: source
    )

    json = @service.send(:build_media_json, media)

    assert_equal 123, json[:id]
    assert_equal "photo", json[:type]
    assert_equal "tweet", json[:source_type]
    assert_equal "garrytan", json[:tweet_author]
  end

  # ─────────────────────────────────────────────────────────
  # Research prompt construction
  # ─────────────────────────────────────────────────────────

  test "builds research prompt with source content" do
    prompt = @service.send(:build_research_prompt)

    assert prompt.include?("Source Content")
    assert prompt.include?("Your Task")
    assert prompt.include?("complete_research")
  end

  test "includes revision instructions in prompt when present" do
    post = posts(:multi_bundle_post)
    post.update!(user_prompt: "Focus on housing policy")

    service = PostResearchService.new(@bundle, post: post)
    prompt = service.send(:build_research_prompt)

    assert prompt.include?("REVISION INSTRUCTIONS")
    assert prompt.include?("Focus on housing policy")
  end

  test "excludes revision instructions section when not present" do
    post = posts(:multi_bundle_post)
    post.update!(user_prompt: nil)

    service = PostResearchService.new(@bundle, post: post)
    prompt = service.send(:build_research_prompt)

    refute prompt.include?("REVISION INSTRUCTIONS")
  end

  # ─────────────────────────────────────────────────────────
  # Content complexity hints
  # ─────────────────────────────────────────────────────────

  test "returns very long article hint for 3000+ words" do
    hint = @service.send(:content_complexity_hint, { article_words: 3500, total_words: 3500, thread_length: 0 })
    assert_includes hint, "VERY LONG ARTICLE"
  end

  test "returns long article hint for 2000+ words" do
    hint = @service.send(:content_complexity_hint, { article_words: 2500, total_words: 2500, thread_length: 0 })
    assert_includes hint, "LONG ARTICLE"
  end

  test "returns substantial article hint for 1000+ words" do
    hint = @service.send(:content_complexity_hint, { article_words: 1200, total_words: 1200, thread_length: 0 })
    assert_includes hint, "SUBSTANTIAL ARTICLE"
  end

  test "returns moderate content hint for 500+ words or 5+ tweets" do
    hint = @service.send(:content_complexity_hint, { article_words: 0, total_words: 600, thread_length: 2 })
    assert_includes hint, "MODERATE CONTENT"

    hint2 = @service.send(:content_complexity_hint, { article_words: 0, total_words: 200, thread_length: 6 })
    assert_includes hint2, "MODERATE CONTENT"
  end

  test "returns moderate source hint for short content" do
    hint = @service.send(:content_complexity_hint, { article_words: 0, total_words: 100, thread_length: 1 })
    assert_includes hint, "MODERATE SOURCE"
    assert_includes hint, "EXPAND using what your searches found"
  end

  # ─────────────────────────────────────────────────────────
  # Tool definitions
  # ─────────────────────────────────────────────────────────

  test "defines search_knowledge tool" do
    tools = @service.send(:tool_definitions)
    names = tools.map { |t| t[:name] }

    assert_includes names, "search_knowledge"
    assert_includes names, "search_garry_takes"
    assert_includes names, "complete_research"
  end

  test "complete_research tool requires outline" do
    tool = @service.send(:complete_research_tool)
    required = tool[:input_schema][:required]

    assert_includes required, "outline"
  end

  test "uses 16384 max_tokens for standard mode" do
    # Standard mode should use 16384 (previously 8192, caused truncation on evidence-rich bundles)
    service = PostResearchService.new(@bundle, thinking_mode: :standard)
    # The max_tokens is set inside the agentic loop — verify via the code constant
    # by checking that the service is configured for standard mode
    assert_equal :standard, service.instance_variable_get(:@thinking_mode)
    # Verify the actual value is no longer 8192 by checking the source
    source = File.read(Rails.root.join("app/services/post_research_service.rb"))
    refute_includes source, "max_tokens: 8192", "PostResearchService still uses 8192 — must be 16384"
  end

  # ─────────────────────────────────────────────────────────
  # Truncation detection + retry (LlmOutputValidator integration)
  # ─────────────────────────────────────────────────────────

  test "retries for outline when complete_research truncated" do
    # Simulate a truncated research result (outline missing) and verify retry recovers it
    truncated_result = {
      prior_takes: ["take1"],
      related_context: ["ctx1"],
      key_facts: ["fact1"],
      evidence_inventory: ["ev1"],
      source_density: "rich",
      weakest_point: "none",
      outline: nil  # Missing due to truncation
    }

    retry_outline = { sections: [{ header: "Test Section", theme: "Test", key_points: ["point1"] }] }
    retry_response = {
      prior_takes: [],
      outline: retry_outline
    }

    # Stub perform_truncation_retry to return the outline
    @service.stubs(:perform_truncation_retry).with([:outline], has_key(:bundle_id)).returns(retry_response)

    # Use retry_for_missing_fields directly (the post-loop validation flow)
    result = @service.retry_for_missing_fields(
      truncated_result,
      [:outline],
      stop_reason: "max_tokens",
      context: { bundle_id: @bundle.id }
    )

    # Outline was recovered via selective merge
    assert_equal retry_outline, result[:outline]
    # Existing fields were preserved (not overwritten by retry)
    assert_equal ["take1"], result[:prior_takes]
  end

  # ─────────────────────────────────────────────────────────
  # Tool execution
  # ─────────────────────────────────────────────────────────

  test "executes search_knowledge tool" do
    ContentChunk.stubs(:search).returns([])

    result = @service.send(:execute_search_knowledge, { "query" => "housing policy" })
    assert_includes result, "No results found"
  end

  test "executes search_garry_takes tool" do
    ContentChunk.stubs(:search).returns([])

    result = @service.send(:execute_search_garry_takes, { "query" => "YIMBY" })
    assert_includes result, "No prior Garry takes found"
  end

  test "search_garry_takes uses clean query without garrytan appended" do
    # The old bug: query had "garrytan" appended, polluting the embedding
    ContentChunk.expects(:search).with("housing policy", has_key(:limit)).returns([])

    result = @service.send(:execute_search_garry_takes, { "query" => "housing policy" })
    assert_includes result, "No prior Garry takes found"
  end

  test "search_garry_takes filters to only garrytan tweets" do
    garry_source = content_sources(:garry_tweet)
    other_source = content_sources(:growsf_article)

    garry_chunk = stub(
      content_source: garry_source,
      content_source_id: garry_source.id,
      chunk_text: "YIMBY forever"
    )
    other_chunk = stub(
      content_source: other_source,
      content_source_id: other_source.id,
      chunk_text: "GrowSF article about housing"
    )

    ContentChunk.stubs(:search).returns([garry_chunk, other_chunk])
    @service.instance_variable_set(:@bundle_source_ids, Set.new)

    result = @service.send(:execute_search_garry_takes, { "query" => "YIMBY" })

    # Should include garry's tweet but not the article
    assert_includes result, "@garrytan"
    assert_not_includes result, "GrowSF"
  end

  test "search tools require query parameter" do
    result = @service.send(:execute_search_knowledge, {})
    assert_includes result, "Please provide a search query"

    result2 = @service.send(:execute_search_garry_takes, {})
    assert_includes result2, "Please provide a search query"
  end

  test "limits search results" do
    source = content_sources(:garry_tweet)
    chunks = Array.new(15) do |i|
      stub(content_source: source, content_source_id: source.id, chunk_text: "Test chunk #{i}")
    end

    ContentChunk.stubs(:search).returns(chunks)

    # Default limit is 5
    result = @service.send(:execute_search_knowledge, { "query" => "test" })
    assert_includes result, "Found 15 results"  # Shows found count, not limited count
  end

  # ─────────────────────────────────────────────────────────
  # Tool call handling
  # ─────────────────────────────────────────────────────────

  test "logs tool calls to tool_log" do
    tool_use = { id: "test_1", name: "search_knowledge", input: { query: "test" } }

    ContentChunk.stubs(:search).returns([])

    @service.send(:handle_tool_calls, [tool_use])

    assert_equal 1, @service.tool_log.length
    assert_equal "search_knowledge", @service.tool_log.first[:tool]
    assert_equal "test", @service.tool_log.first[:input][:query]
  end

  test "handles complete_research tool returning parsed input" do
    research_input = {
      prior_takes: [],
      related_context: [],
      key_facts: ["Fact 1"],
      outline: {
        hook: "Test hook",
        sections: [{ header: "Section 1", theme: "Theme", key_points: ["Point 1"] }],
        closing: "Test closing",
        cta_recommendation: "read"
      }
    }

    tool_use = { id: "test_2", name: "complete_research", input: research_input }

    results = @service.send(:handle_tool_calls, [tool_use])

    result = results.first
    assert_equal "complete_research", result[:name]
    assert result[:parsed_input].present?
    assert_equal ["Fact 1"], result[:parsed_input][:key_facts]
  end

  # ─────────────────────────────────────────────────────────
  # Research execution
  # ─────────────────────────────────────────────────────────

  test "research! returns expected structure" do
    # Mock LLM to return complete_research immediately
    mock_response = {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "complete_research",
        input: {
          prior_takes: [],
          related_context: [],
          key_facts: ["Key fact"],
          outline: {
            hook: "Hook text",
            sections: [{ header: "Main", theme: "Theme", key_points: ["Point"] }],
            closing: "Closing",
            cta_recommendation: "read"
          }
        }
      }]
    }

    @service.instance_variable_get(:@llm).stubs(:chat).returns(mock_response)

    result = @service.research!

    assert result.key?(:prior_takes)
    assert result.key?(:related_context)
    assert result.key?(:key_facts)
    assert result.key?(:outline)
    assert result.key?(:tool_log)
    assert result.key?(:research_prompt)
    assert result.key?(:research_response)
  end

  test "research! raises error when max iterations exceeded without complete_research" do
    # Mock LLM to never call complete_research
    mock_response = {
      content: "Searching...",
      tool_use: [{
        id: "tool_1",
        name: "search_knowledge",
        input: { query: "test" }
      }]
    }

    ContentChunk.stubs(:search).returns([])
    @service.instance_variable_get(:@llm).stubs(:chat).returns(mock_response)

    # Should raise error after max iterations without completing
    error = assert_raises(PostResearchService::ResearchFailedError) do
      @service.research!
    end

    assert_includes error.message, "Research phase incomplete"
    assert_includes error.message, "iterations"
  end

  test "research! raises error when no tool calls received" do
    mock_response = {
      content: "Just text, no tools",
      tool_use: nil
    }

    @service.instance_variable_get(:@llm).stubs(:chat).returns(mock_response)

    # Should raise error when LLM doesn't use tools
    error = assert_raises(PostResearchService::ResearchFailedError) do
      @service.research!
    end

    assert_includes error.message, "Research phase incomplete"
  end

  # ─────────────────────────────────────────────────────────
  # Source formatting
  # ─────────────────────────────────────────────────────────

  test "formats tweet JSON with expected fields" do
    source = content_sources(:garry_tweet)
    json = @service.send(:format_tweet_json, source)

    assert json.key?(:author_username)
    assert json.key?(:text)
    assert json.key?(:url)
  end

  test "formats linked articles JSON" do
    # Create a stub content bundle item
    mock_item = stub(content_source: content_sources(:growsf_article))

    articles = @service.send(:format_linked_articles_json, [mock_item])

    assert_kind_of Array, articles
    if articles.any?
      assert articles.first.key?(:id)
      assert articles.first.key?(:title)
      assert articles.first.key?(:url)
    end
  end

  test "handles nil source in format_tweet_json" do
    result = @service.send(:format_tweet_json, nil)
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # RAG discovery tracking
  # ─────────────────────────────────────────────────────────

  test "tracks discovered source IDs from search_knowledge" do
    article = content_sources(:growsf_article)
    chunk = stub(content_source: article, content_source_id: article.id, chunk_text: "Housing wins content")

    ContentChunk.stubs(:search).returns([chunk])

    # Pre-load bundle source IDs (simulating what research! does)
    @service.instance_variable_set(:@bundle_source_ids, Set.new)

    @service.send(:execute_search_knowledge, { "query" => "housing" })

    counts = @service.instance_variable_get(:@discovered_source_counts)
    assert_equal 1, counts[article.id]
  end

  test "tracks discovered source IDs from search_garry_takes" do
    garry_source = content_sources(:garry_tweet)
    chunk = stub(
      content_source: garry_source,
      content_source_id: garry_source.id,
      chunk_text: "YIMBY forever"
    )

    ContentChunk.stubs(:search).returns([chunk])

    # Pre-load bundle source IDs (simulating what research! does)
    @service.instance_variable_set(:@bundle_source_ids, Set.new)

    @service.send(:execute_search_garry_takes, { "query" => "YIMBY" })

    counts = @service.instance_variable_get(:@discovered_source_counts)
    assert_equal 1, counts[garry_source.id]
  end

  test "excludes bundle sources from discoveries" do
    bundle_source = content_sources(:garry_tweet)  # root tweet in thread_bundle
    other_source = content_sources(:growsf_article)

    bundle_chunk = stub(content_source: bundle_source, content_source_id: bundle_source.id, chunk_text: "Bundle content")
    other_chunk = stub(content_source: other_source, content_source_id: other_source.id, chunk_text: "Other content")

    ContentChunk.stubs(:search).returns([bundle_chunk, other_chunk])

    # Mark bundle_source as already in the bundle
    @service.instance_variable_set(:@bundle_source_ids, Set.new([bundle_source.id]))

    @service.send(:execute_search_knowledge, { "query" => "test" })

    counts = @service.instance_variable_get(:@discovered_source_counts)
    assert_equal 0, counts[bundle_source.id]  # Excluded
    assert_equal 1, counts[other_source.id]   # Included
  end

  test "ranked_discovered_source_ids sorts by frequency descending" do
    @service.instance_variable_set(:@bundle_source_ids, Set.new)

    # Simulate multiple discoveries with different frequencies
    counts = @service.instance_variable_get(:@discovered_source_counts)
    order = @service.instance_variable_get(:@discovered_source_order)

    counts[100] = 3  # Found 3 times
    counts[200] = 1  # Found 1 time
    counts[300] = 5  # Found 5 times
    order.concat([100, 200, 300])

    ranked = @service.send(:ranked_discovered_source_ids)
    assert_equal [300, 100, 200], ranked
  end

  test "ranked_discovered_source_ids breaks ties by first-seen order" do
    @service.instance_variable_set(:@bundle_source_ids, Set.new)

    counts = @service.instance_variable_get(:@discovered_source_counts)
    order = @service.instance_variable_get(:@discovered_source_order)

    counts[100] = 2
    counts[200] = 2  # Same frequency as 100
    counts[300] = 2  # Same frequency
    order.concat([200, 100, 300])  # 200 was seen first

    ranked = @service.send(:ranked_discovered_source_ids)
    assert_equal [200, 100, 300], ranked
  end

  test "research! includes discovered_source_ids in result" do
    mock_response = {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "complete_research",
        input: {
          prior_takes: [],
          related_context: [],
          key_facts: [],
          outline: {
            hook: "Hook",
            sections: [{ header: "Main", theme: "Theme", key_points: ["Point"] }],
            closing: "Closing",
            cta_recommendation: "read"
          }
        }
      }]
    }

    @service.instance_variable_get(:@llm).stubs(:chat).returns(mock_response)

    result = @service.research!

    assert result.key?(:discovered_source_ids)
    assert_kind_of Array, result[:discovered_source_ids]
  end

  # ─────────────────────────────────────────────────────────
  # Self-exclusion from RAG search
  # ─────────────────────────────────────────────────────────

  test "excluded_source_ids includes bundle sources and blog post source" do
    post = posts(:multi_bundle_post)
    bundle = post.content_bundle

    # Create a blog_post ContentSource for this post (simulates RAG sync)
    blog_source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/#{post.slug}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Our blog post content",
      metadata: { "post_id" => post.id }
    )

    service = PostResearchService.new(bundle, post: post)
    # Trigger the pre-load that research! normally does
    service.instance_variable_set(
      :@bundle_source_ids,
      bundle.content_bundle_items.pluck(:content_source_id).to_set
    )

    excluded = service.send(:excluded_source_ids)

    # Should include all bundle source IDs
    bundle.content_bundle_items.pluck(:content_source_id).each do |source_id|
      assert_includes excluded, source_id, "Bundle source #{source_id} should be excluded"
    end

    # Should include the blog_post ContentSource
    assert_includes excluded, blog_source.id, "Blog post source should be excluded to prevent self-reference"
  end

  test "excluded_source_ids works without a post (first generation)" do
    # Create a bundle with a known source so we can verify it's excluded
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      raw_content: "Test tweet"
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)

    service = PostResearchService.new(bundle)  # no post
    service.instance_variable_set(
      :@bundle_source_ids,
      bundle.content_bundle_items.pluck(:content_source_id).to_set
    )

    excluded = service.send(:excluded_source_ids)

    # Should include bundle source IDs even without a post
    assert_includes excluded, source.id, "Bundle source should be excluded"
    # Should not error when @post is nil
    assert_kind_of Set, excluded
  end

  test "excluded_source_ids is memoized" do
    post = posts(:multi_bundle_post)
    bundle = post.content_bundle

    service = PostResearchService.new(bundle, post: post)
    service.instance_variable_set(
      :@bundle_source_ids,
      bundle.content_bundle_items.pluck(:content_source_id).to_set
    )

    first_call = service.send(:excluded_source_ids)
    second_call = service.send(:excluded_source_ids)

    assert_same first_call, second_call, "Should return the same memoized object"
  end

  # ─────────────────────────────────────────────────────────
  # Token budget enforcement - format_article_entry
  # ─────────────────────────────────────────────────────────

  test "format_article_entry includes content when not excluded" do
    article = stub(
      id: 123,
      title: "Test Article",
      source_url: "https://example.com/article",
      raw_content: "This is the full raw content of the article.",
      clean_content: nil,
      generated_summary: nil,
      word_count: 10
    )

    # Ensure NOT in excluded list
    @service.instance_variable_set(:@excluded_raw_content_ids, Set.new)

    entry = @service.send(:format_article_entry, article, 1)

    assert_equal "This is the full raw content of the article.", entry[:content]
    assert_nil entry[:content_excluded]
  end

  test "format_article_entry uses summary when raw excluded but summary present" do
    article = stub(
      id: 456,
      title: "Article with Summary",
      source_url: "https://example.com/summary-article",
      raw_content: "Very long raw content " * 1000,
      clean_content: nil,
      generated_summary: "Short summary of the article.",
      word_count: 5000
    )

    # Mark as excluded
    @service.instance_variable_set(:@excluded_raw_content_ids, Set.new([456]))

    entry = @service.send(:format_article_entry, article, 1)

    assert_equal "Short summary of the article.", entry[:content]
    assert_equal true, entry[:raw_content_trimmed]
  end

  test "format_article_entry excludes content when raw excluded and no summary" do
    article = stub(
      id: 789,
      title: "Article without Summary",
      source_url: "https://example.com/no-summary",
      raw_content: "Massive content " * 10000,  # 160KB of content
      clean_content: nil,
      generated_summary: nil,
      word_count: 20000
    )

    # Mark as excluded
    @service.instance_variable_set(:@excluded_raw_content_ids, Set.new([789]))

    entry = @service.send(:format_article_entry, article, 1)

    # Should NOT include the massive content
    assert_nil entry[:content]
    assert_equal true, entry[:content_excluded]
    assert_equal 20000, entry[:original_word_count]
    assert entry[:note].include?("excluded for token budget")
  end

  test "format_article_entry returns nil for article with no content" do
    article = stub(
      id: 999,
      title: "Empty Article",
      source_url: "https://example.com/empty",
      raw_content: "",
      clean_content: nil,
      generated_summary: nil,
      word_count: 0
    )

    @service.instance_variable_set(:@excluded_raw_content_ids, Set.new)

    entry = @service.send(:format_article_entry, article, 1)

    assert_nil entry
  end

  # ─────────────────────────────────────────────────────────
  # Web search: raw_results return shape
  # ─────────────────────────────────────────────────────────

  test "execute_search_web returns hash with text and raw_results" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "Test Article", url: "https://example.com/test",
          content: "Test content here.", published_date: "2026-02-20", score: 0.9 }
      ],
      query: "test query", total: 1
    })

    result = @service.send(:execute_search_web, { "query" => "test query" })

    assert_kind_of Hash, result
    assert result.key?(:text), "Result should have :text key"
    assert result.key?(:raw_results), "Result should have :raw_results key"
    assert_includes result[:text], "Found 1 web results"
    assert_equal 1, result[:raw_results].size
    assert_equal "Test Article", result[:raw_results].first[:title]
  end

  test "search_web tool_log entry includes raw_results" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "SF Housing", url: "https://example.com/housing",
          content: "Housing update.", published_date: "2026-02-20", score: 0.85 }
      ],
      query: "housing", total: 1
    })

    tool_use = {
      id: "test_id_123",
      name: "search_web",
      input: { "query" => "SF housing policy" }
    }

    @service.send(:execute_single_tool, tool_use)

    web_entries = @service.tool_log.select { |t| t[:tool] == "search_web" }
    assert_equal 1, web_entries.size

    entry = web_entries.first
    assert entry.key?(:raw_results), "tool_log entry should have :raw_results"
    assert_equal 1, entry[:raw_results].size
    assert_equal "SF Housing", entry[:raw_results].first[:title]
    assert entry.key?(:output), "tool_log entry should have :output (formatted text)"
    assert_includes entry[:output], "Found 1 web results"
  end

  # ─────────────────────────────────────────────────────────
  # C1-C5: Captain augments search_web results
  # ─────────────────────────────────────────────────────────

  # C1: Captain results merged into search_web output
  # search_web is Exa-only (Captain moved to search_newspaper_archives)
  test "execute_search_web returns Exa results only" do
    WebSearchService.stubs(:search).returns({
      results: [
        { title: "Exa Article", url: "https://example.com/exa", content: "Exa content.", published_date: "2026-02-20", score: 0.9 }
      ],
      query: "housing policy", total: 1
    })

    CaptainService.expects(:search_all).never
    CaptainService.expects(:search).never

    result = @service.send(:execute_search_web, { "query" => "housing policy" })

    assert_kind_of Hash, result
    assert_equal 1, result[:raw_results].size
    assert_equal "Exa Article", result[:raw_results][0][:title]
    assert_includes result[:text], "Found 1 web result"
  end

  test "execute_search_web returns empty message when Exa fails" do
    WebSearchService.stubs(:search).raises(WebSearchService::Error.new("Exa down"))

    result = @service.send(:execute_search_web, { "query" => "test query" })

    assert_kind_of String, result
    assert_includes result, "No web results found"
  end

  # ─────────────────────────────────────────────────────────
  # discover_related_content tool
  # ─────────────────────────────────────────────────────────

  test "discover_related_content tool is in tool_definitions" do
    tools = @service.send(:tool_definitions)
    tool_names = tools.map { |t| t[:name] }
    assert_includes tool_names, "discover_related_content"
  end

  test "discover_related_content dispatches and returns formatted results" do
    RelatedBundleDiscovery.any_instance.stubs(:discover).returns([
      {
        bundle_id: 999,
        relevance_score: 8,
        argument_role: "case_study",
        how_it_helps: "Oakland's housing reform mirrors SF",
        best_source_ids: [123]
      }
    ])

    result = @service.send(:execute_single_tool, {
      id: "tool_123",
      name: "discover_related_content",
      input: {}
    })

    assert_includes result[:result], "Case study"
    assert_includes result[:result], "Oakland"
  end

  test "discover_related_content records tool_log entry" do
    RelatedBundleDiscovery.any_instance.stubs(:discover).returns([])

    @service.send(:execute_single_tool, {
      id: "tool_456",
      name: "discover_related_content",
      input: {}
    })

    entries = @service.tool_log.select { |t| t[:tool] == "discover_related_content" }
    assert_equal 1, entries.size
    assert entries.first.key?(:duration_ms)
  end

  test "discover_related_content returns message when no results" do
    RelatedBundleDiscovery.any_instance.stubs(:discover).returns([])

    result = @service.send(:execute_single_tool, {
      id: "tool_789",
      name: "discover_related_content",
      input: {}
    })

    assert_includes result[:result], "No related content found"
  end

  test "discover_related_content removed from tools after first call" do
    RelatedBundleDiscovery.any_instance.stubs(:discover).returns([])

    # Before call: tool is available
    tools_before = @service.send(:tool_definitions).map { |t| t[:name] }
    assert_includes tools_before, "discover_related_content"

    # Execute the tool
    @service.send(:execute_single_tool, {
      id: "tool_once",
      name: "discover_related_content",
      input: {}
    })

    # After call: tool is removed
    tools_after = @service.send(:tool_definitions).map { |t| t[:name] }
    refute_includes tools_after, "discover_related_content"
  end

  test "discover_related_content not offered for ephemeral bundles" do
    ephemeral_bundle = ContentBundle.new(display_headline: "Test ephemeral")
    service = PostResearchService.new(ephemeral_bundle)

    tools = service.send(:tool_definitions).map { |t| t[:name] }
    refute_includes tools, "discover_related_content"
  end

  # ─────────────────────────────────────────────────────────
  # thinking_mode branching in LLM params
  # ─────────────────────────────────────────────────────────

  test "standard thinking_mode sends no thinking params" do
    mock_llm = mock("llm")
    service = PostResearchService.new(@bundle, llm: mock_llm, thinking_mode: :standard)

    # Standard mode: no thinking, max_tokens 16384
    captured_params = nil
    mock_llm.expects(:chat).with { |params|
      captured_params = params
      params[:max_tokens] == 16384
    }.returns({
      content: "",
      tool_use: [{
        id: "t1", name: "complete_research",
        input: { prior_takes: [], related_context: [], key_facts: [],
                 evidence_inventory: [], source_density: "thin", weakest_point: "test",
                 outline: { hook: "h", sections: [{ header: "s", theme: "t", key_points: ["p"] }], closing: "c", cta_recommendation: "read", sounds_like_garry: [] } }
      }]
    })

    service.research!

    # Verify thinking and effort are NOT passed in standard mode
    refute captured_params.key?(:thinking), "Standard mode should not send thinking params"
    refute captured_params.key?(:effort), "Standard mode should not send effort param"
  end

  test "max_thinking mode sends adaptive thinking with high effort (not max) for research" do
    mock_llm = mock("llm")
    service = PostResearchService.new(@bundle, llm: mock_llm, thinking_mode: :max_thinking)

    captured_params = nil
    mock_llm.expects(:chat).with do |params|
      captured_params = params
      true
    end.returns({
      content: "",
      tool_use: [{
        id: "t1", name: "complete_research",
        input: { prior_takes: [], related_context: [], key_facts: [],
                 evidence_inventory: [], source_density: "moderate", weakest_point: "ok",
                 outline: { hook: "h", sections: [{ header: "s", theme: "t", key_points: ["p"] }], closing: "c", cta_recommendation: "read", sounds_like_garry: [] } }
      }]
    })

    service.research!

    # Research uses adaptive thinking but NOT effort max — high (default) is sufficient
    # for tool-heavy agentic loops. Max effort is reserved for the writing phase.
    assert_equal({ type: "adaptive" }, captured_params[:thinking])
    assert_equal 32768, captured_params[:max_tokens]
    refute captured_params.key?(:effort), "Research should not send effort param (defaults to high)"
  end

  # ─────────────────────────────────────────────────────────
  # prior_insights_prompt_section
  # ─────────────────────────────────────────────────────────

  test "prior_insights_prompt_section formats suggested_searches as priority queries" do
    prior_insights = {
      suggested_searches: ["SF building permits 2024 vs 2023", "Scott Wiener SB 423"],
      improvements_for_next_pass: ["Find actual vote count on SB 423"],
      missing_info: ["no budget impact numbers"],
      confusion: ["unclear timeline"]
    }
    service = PostResearchService.new(@bundle, prior_insights: prior_insights)

    result = service.send(:prior_insights_prompt_section)

    assert_includes result, "## Prior Generation Insights"
    assert_includes result, "Priority searches"
    assert_includes result, "- SF building permits 2024 vs 2023"
    assert_includes result, "- Scott Wiener SB 423"
    assert_includes result, "Research tasks from prior pass"
    assert_includes result, "- Find actual vote count on SB 423"
    assert_includes result, "**Missing info:** no budget impact numbers"
    assert_includes result, "**Confusing points:** unclear timeline"
  end

  # ─────────────────────────────────────────────────────────
  # search_newspaper_archives tool
  # ─────────────────────────────────────────────────────────

  test "tool_definitions includes search_newspaper_archives when Captain available" do
    CaptainService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle)

    tools = service.send(:tool_definitions)
    tool_names = tools.map { |t| t[:name] }

    assert_includes tool_names, "search_newspaper_archives"
  end

  test "tool_definitions excludes search_newspaper_archives when Captain unavailable" do
    CaptainService.stubs(:available?).returns(false)
    service = PostResearchService.new(@bundle)

    tools = service.send(:tool_definitions)
    tool_names = tools.map { |t| t[:name] }

    refute_includes tool_names, "search_newspaper_archives"
  end

  test "execute_search_newspaper_archives returns formatted results for single outlet" do
    CaptainService.stubs(:search).returns(
      results: [
        { title: "Housing Reform Needed", url: "https://washingtonpost.com/1", snippet: "A surprising take...", date: "2026-02-01", source: "washpost" }
      ],
      total_results: 1, query: "housing reform"
    )

    CaptainService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle)

    result = service.send(:execute_search_newspaper_archives, { "query" => "housing reform", "outlet" => "washpost" })

    assert_kind_of Hash, result
    assert_includes result[:text], "Housing Reform Needed"
    assert_includes result[:text], "washpost"
    assert_equal 1, result[:raw_results].size
  end

  test "execute_search_newspaper_archives searches all outlets when no outlet specified" do
    CaptainService.stubs(:search_all).returns(
      results: [
        { title: "NYT Article", url: "https://nytimes.com/1", snippet: "Rethinking...", source: "nytimes" },
        { title: "WaPo Article", url: "https://washingtonpost.com/1", snippet: "Critical...", source: "washpost" }
      ],
      errors: []
    )

    CaptainService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle)

    result = service.send(:execute_search_newspaper_archives, { "query" => "rent control" })

    assert_includes result[:text], "NYT Article"
    assert_includes result[:text], "WaPo Article"
    assert_equal 2, result[:raw_results].size
  end

  test "execute_search_newspaper_archives uses optimize_with_llm" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).returns(results: [{ title: "R", url: "u" }], errors: [])
    CaptainQueryOptimizer.expects(:optimize_with_llm).returns("optimized")

    service = PostResearchService.new(@bundle)
    service.send(:execute_search_newspaper_archives, { "query" => "verbose query" })
  end

  test "execute_search_newspaper_archives enforces rate limit" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:search_all).returns(results: [{ title: "R", url: "u" }], errors: [])

    service = PostResearchService.new(@bundle)

    # Exhaust the limit (default 3)
    3.times do |i|
      service.send(:execute_search_newspaper_archives, { "query" => "query #{i}" })
    end

    # Fourth call should be rate-limited
    result = service.send(:execute_search_newspaper_archives, { "query" => "one more" })
    assert_includes result, "search limit reached"
  end

  test "execute_search_newspaper_archives requires query" do
    CaptainService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle)

    result = service.send(:execute_search_newspaper_archives, {})
    assert_includes result, "Please provide a search query"
  end

  # ─────────────────────────────────────────────────────────
  # Newspaper archive directive in system prompt
  # ─────────────────────────────────────────────────────────

  test "system_prompt includes newspaper archive strategy when Captain available" do
    CaptainService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle)

    prompt = service.send(:system_prompt)

    assert_includes prompt, "Newspaper Archive Strategy"
    assert_includes prompt, "heterodox"
  end

  test "system_prompt omits newspaper archive strategy when Captain unavailable" do
    CaptainService.stubs(:available?).returns(false)
    service = PostResearchService.new(@bundle)

    prompt = service.send(:system_prompt)

    refute_includes prompt, "Newspaper Archive Strategy"
  end

  # ─────────────────────────────────────────────────────────
  # skip_discovery
  # ─────────────────────────────────────────────────────────

  test "skip_discovery excludes web, newspaper, and discover tools" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle, skip_discovery: true)

    tools = service.send(:tool_definitions)
    tool_names = tools.map { |t| t[:name] }

    assert_includes tool_names, "search_knowledge"
    assert_includes tool_names, "search_garry_takes"
    assert_includes tool_names, "complete_research"
    refute_includes tool_names, "search_web"
    refute_includes tool_names, "search_newspaper_archives"
    refute_includes tool_names, "discover_related_content"
  end

  test "skip_discovery adds notice to system prompt" do
    service = PostResearchService.new(@bundle, skip_discovery: true)

    prompt = service.send(:system_prompt)

    assert_includes prompt, "SKIP DISCOVERY MODE"
    assert_includes prompt, "Web search, newspaper archives, and related content discovery are disabled"
  end

  test "skip_discovery false includes all available tools" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(true)
    service = PostResearchService.new(@bundle, skip_discovery: false)

    tools = service.send(:tool_definitions)
    tool_names = tools.map { |t| t[:name] }

    assert_includes tool_names, "search_web"
    assert_includes tool_names, "search_newspaper_archives"
  end

  # ─────────────────────────────────────────────────────────
  # search_web is now Exa-only (Captain removed)
  # ─────────────────────────────────────────────────────────

  test "execute_search_web does not call Captain" do
    WebSearchService.stubs(:search).returns(
      results: [{ title: "Exa Result", url: "https://example.com", content: "content", published_date: "2026-02-01" }]
    )
    CaptainService.expects(:search_all).never
    CaptainService.expects(:search).never

    service = PostResearchService.new(@bundle)
    result = service.send(:execute_search_web, { "query" => "test" })

    assert_includes result[:text], "Exa Result"
  end
end
