require "test_helper"

class XThreadToolsTest < ActiveSupport::TestCase
  setup do
    @user = users(:admin_user)
  end

  # ─── BaseTool ──────────────────────────────────────────────────

  test "base tool requires name implementation" do
    assert_raises(NotImplementedError) { XThreadTools::BaseTool.name }
  end

  test "base tool requires description implementation" do
    assert_raises(NotImplementedError) { XThreadTools::BaseTool.description }
  end

  test "base tool requires input_schema implementation" do
    assert_raises(NotImplementedError) { XThreadTools::BaseTool.input_schema }
  end

  test "base tool to_tool_definition returns expected shape" do
    defn = XThreadTools::CreateThreadTool.to_tool_definition
    assert_equal "create_thread", defn[:name]
    assert defn[:description].present?
    assert defn[:input_schema].is_a?(Hash)
  end

  # ─── GetThreadExamplesTool ─────────────────────────────────────

  test "get_thread_examples returns all 4 examples" do
    tool = XThreadTools::GetThreadExamplesTool.new(user: @user)
    result = tool.call({})

    assert_includes result, "4 best-performing"
    assert_includes result, "BOLD CLAIM"
    assert_includes result, "MYSTERY BOX"
    assert_includes result, "PHILOSOPHICAL FOUNDER TAKE"
    assert_includes result, "INSIDER ACCESS"
  end

  test "get_thread_examples includes tweet text" do
    tool = XThreadTools::GetThreadExamplesTool.new(user: @user)
    result = tool.call({})

    assert_includes result, "Larry and Sergey"
    assert_includes result, "Mississippi"
    assert_includes result, "bullshit jobs"
  end

  # ─── CreateThreadTool ──────────────────────────────────────────

  test "create_thread validates minimum tweet count" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "Only one tweet" },
        { "text" => "Two https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "at least 3 tweets"
  end

  test "create_thread validates maximum tweet count" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    tweets = 9.times.map { |i| { "text" => "Tweet #{i}" } }
    tweets.last["text"] = "Last https://garryslist.org/posts/test"

    result = tool.call({
      "tweets" => tweets,
      "thread_rationale" => "test"
    })

    assert_includes result, "at most 8 tweets"
  end

  test "create_thread validates character count" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "a" * 300 },
        { "text" => "Normal tweet" },
        { "text" => "Last https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "chars (max 280)"
  end

  test "create_thread validates last tweet has garryslist.org link" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "First tweet" },
        { "text" => "Second tweet" },
        { "text" => "No link here" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "Last tweet must include the garryslist.org article link"
  end

  test "create_thread rejects last tweet with non-garryslist URL" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "First tweet" },
        { "text" => "Second tweet" },
        { "text" => "Read more: https://example.com/article" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "Last tweet must include the garryslist.org article link"
  end

  test "create_thread accepts garryslist.org link in card_url" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "First tweet" },
        { "text" => "Second tweet" },
        { "text" => "Read the full story", "card_url" => "https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    # Should be valid JSON, not an error
    refute_includes result, "garryslist.org article link"
    parsed = JSON.parse(result)
    assert_equal 3, parsed["tweets"].length
  end

  test "create_thread returns JSON for valid thread" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    result = tool.call({
      "tweets" => [
        { "text" => "Banger opener 🧵" },
        { "text" => "Second develops the point." },
        { "text" => "Full story: https://garryslist.org/posts/test-article" }
      ],
      "thread_rationale" => "Mystery box archetype"
    })

    parsed = JSON.parse(result)
    assert_equal 3, parsed["tweets"].length
    assert_equal 0, parsed["tweets"][0]["position"]
    assert_equal 2, parsed["tweets"][2]["position"]
    assert_equal "Mystery box archetype", parsed["rationale"]
    assert_nil parsed["tweets"][0]["x_tweet_id"]
  end

  test "create_thread URL counts as 23 chars in validation" do
    tool = XThreadTools::CreateThreadTool.new(user: @user)
    # 260 chars of text + a URL (23 chars) = 283 > 280
    long_text = "a" * 260 + " https://garryslist.org/posts/very-long-url-that-is-way-more-than-23-chars"

    result = tool.call({
      "tweets" => [
        { "text" => long_text },
        { "text" => "Second tweet" },
        { "text" => "Link: https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "chars (max 280)"
  end

  # ─── SearchKnowledgeTool ───────────────────────────────────────

  test "search_knowledge returns error for blank query" do
    tool = XThreadTools::SearchKnowledgeTool.new(user: @user)
    result = tool.call({ "query" => "" })
    assert_equal "Please provide a search query.", result
  end

  # Regression: was calling chunk.content (NoMethodError) instead of chunk.chunk_text
  test "search_knowledge formats results using chunk_text" do
    chunk = content_chunks(:la_fire_permits_tweet)
    ContentChunk.stubs(:search).returns([chunk])
    # Also stub the scoped version
    ContentChunk.any_instance.stubs(:search).returns([chunk])

    tool = XThreadTools::SearchKnowledgeTool.new(user: @user)
    result = tool.call({ "query" => "fire permits" })

    assert_includes result, "Found 1 result"
    assert_includes result, chunk.chunk_text.truncate(500)
  end

  # ─── SearchXPostsTool ──────────────────────────────────────────

  test "search_x_posts returns error for blank query" do
    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "" })
    assert_equal "Please provide a search query.", result
  end

  test "search_x_posts happy path finds matching tweets" do
    garry = x_accounts(:garrytan)
    XPost.create!(
      tweet_id: "test_search_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Housing policy in San Francisco needs reform",
      tweeted_at: 1.day.ago,
      x_account: garry,
      raw_api_response: {},
      metrics: { "like_count" => 500, "retweet_count" => 50 }
    )

    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "Housing policy" })

    assert_includes result, "Found 1 tweet"
    assert_includes result, "Housing policy in San Francisco needs reform"
    assert_includes result, "500 likes"
    assert_includes result, "50 RTs"
  end

  test "search_x_posts min_likes filter excludes low engagement" do
    garry = x_accounts(:garrytan)
    XPost.create!(
      tweet_id: "test_low_likes_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "YIMBY zoning reform is critical",
      tweeted_at: 2.days.ago,
      x_account: garry,
      raw_api_response: {},
      metrics: { "like_count" => 50, "retweet_count" => 5 }
    )
    XPost.create!(
      tweet_id: "test_high_likes_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "YIMBY zoning reform wins in California",
      tweeted_at: 1.day.ago,
      x_account: garry,
      raw_api_response: {},
      metrics: { "like_count" => 1000, "retweet_count" => 200 }
    )

    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "YIMBY zoning", "min_likes" => 500 })

    assert_includes result, "Found 1 tweet"
    assert_includes result, "YIMBY zoning reform wins in California"
    assert_includes result, "1000 likes"
    refute_includes result, "50 likes"
  end

  test "search_x_posts filters by channel name" do
    garry = x_accounts(:garrytan)
    housing_channel = channels(:housing)
    XPost.create!(
      tweet_id: "test_channel_match_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Building more homes is the answer",
      tweeted_at: 1.day.ago,
      x_account: garry,
      channel: housing_channel,
      raw_api_response: {},
      metrics: { "like_count" => 300, "retweet_count" => 30 }
    )
    XPost.create!(
      tweet_id: "test_no_channel_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Building a startup is hard",
      tweeted_at: 1.day.ago,
      x_account: garry,
      channel: nil,
      raw_api_response: {},
      metrics: { "like_count" => 400, "retweet_count" => 40 }
    )

    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "Building", "channel" => "housing" })

    assert_includes result, "Found 1 tweet"
    assert_includes result, "Building more homes is the answer"
    refute_includes result, "Building a startup"
  end

  test "search_x_posts returns error when garrytan account not found" do
    # Stub the lookup to simulate missing account
    XAccount.stubs(:find_by).with(username: "garrytan").returns(nil)

    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "anything" })

    assert_equal "Garry's X account not found in database.", result
  end

  test "search_x_posts returns no results message for non-matching query" do
    garry = x_accounts(:garrytan)
    XPost.create!(
      tweet_id: "test_nomatch_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Completely unrelated topic about cooking pasta",
      tweeted_at: 1.day.ago,
      x_account: garry,
      raw_api_response: {},
      metrics: { "like_count" => 100, "retweet_count" => 10 }
    )

    tool = XThreadTools::SearchXPostsTool.new(user: @user)
    result = tool.call({ "query" => "quantum physics blockchain" })

    assert_includes result, "No tweets found matching: quantum physics blockchain"
  end

  # ─── SearchGarryTakesTool ──────────────────────────────────────

  test "search_garry_takes returns error for blank query" do
    tool = XThreadTools::SearchGarryTakesTool.new(user: @user)
    result = tool.call({ "query" => "" })
    assert_equal "Please provide a search query.", result
  end

  # Regression: was calling chunk.content (NoMethodError) instead of chunk.chunk_text
  test "search_garry_takes formats results using chunk_text" do
    chunk = content_chunks(:la_fire_permits_tweet)
    ContentChunk.stubs(:search).returns([chunk])

    tool = XThreadTools::SearchGarryTakesTool.new(user: @user)
    # Stub the complex join query to return our chunk
    ContentChunk.any_instance.stubs(:search).returns([chunk])
    ContentSource.stubs(:where).returns(ContentSource.none)
    # Simpler approach: stub the whole chain
    mock_scope = mock("scope")
    mock_scope.stubs(:search).returns([chunk])
    ContentChunk.stubs(:where).returns(mock_scope)

    result = tool.call({ "query" => "fire permits" })

    assert_includes result, "Found 1"
    assert_includes result, chunk.chunk_text.truncate(500)
  end

  # ─── GrokXSearchTool ───────────────────────────────────────────

  test "grok_x_search returns error for blank query" do
    tool = XThreadTools::GrokXSearchTool.new(user: @user)
    result = tool.call({ "query" => "" })
    assert_equal "Please provide a search query.", result
  end

  test "grok_x_search returns error when no service injected" do
    tool = XThreadTools::GrokXSearchTool.new(user: @user)
    # Don't inject grok_service
    result = tool.call({ "query" => "test" })
    assert_equal "Grok search service not available.", result
  end

  test "grok_x_search works with injected service" do
    tool = XThreadTools::GrokXSearchTool.new(user: @user)
    mock_service = mock("grok_service")
    mock_service.expects(:x_search).with(
      query: "housing SF",
      handles: nil,
      from_date: nil,
      to_date: nil
    ).returns([
      { author: "sfstandard", text: "Housing update", url: "https://x.com/sfstandard/status/111" }
    ])

    tool.grok_service = mock_service
    result = tool.call({ "query" => "housing SF" })

    assert_includes result, "Found 1 tweet"
    assert_includes result, "@sfstandard"
  end

  test "grok_x_search passes handles and date filters" do
    tool = XThreadTools::GrokXSearchTool.new(user: @user)
    mock_service = mock("grok_service")
    mock_service.expects(:x_search).with(
      query: "test",
      handles: ["garrytan"],
      from_date: "2026-01-01",
      to_date: "2026-02-01"
    ).returns([])

    tool.grok_service = mock_service
    tool.call({
      "query" => "test",
      "handles" => ["garrytan"],
      "from_date" => "2026-01-01",
      "to_date" => "2026-02-01"
    })
  end

  # ─── GetStoryContextTool ───────────────────────────────────────

  test "get_story_context returns error for nonexistent post" do
    tool = XThreadTools::GetStoryContextTool.new(user: @user)
    result = tool.call({ "post_id" => 999999 })
    assert_includes result, "not found"
  end

  test "get_story_context returns story context with related posts" do
    post = posts(:published_post)
    tool = XThreadTools::GetStoryContextTool.new(user: @user)
    result = tool.call({ "post_id" => post.id })

    # published_post is in wealth_tax story (via story_posts fixture)
    assert_includes result, "California Wealth Tax"
    # rag_test_housing_post is also in wealth_tax story and is published
    assert_includes result, "Why Housing Matters"
    assert_includes result, "#{AppConstants.site_base_url}/posts/"
  end

  test "get_story_context returns no story cluster for unlinked post" do
    post = posts(:draft_post)
    tool = XThreadTools::GetStoryContextTool.new(user: @user)
    result = tool.call({ "post_id" => post.id })

    assert_includes result, "No story cluster found"
  end

  test "get_story_context excludes draft posts from related posts" do
    # published_post is in both wealth_tax and mahan_governor stories.
    # mahan_governor story has only published_post, so no "other" published posts there.
    # wealth_tax story has published_post + rag_test_housing_post (both published).
    # draft_post is NOT in any story, so it won't appear regardless.
    # To test the published-only filter, we need to add a draft post to wealth_tax story.
    draft = posts(:draft_post)
    wealth_tax = stories(:wealth_tax)
    StoryPost.create!(story: wealth_tax, post: draft)

    tool = XThreadTools::GetStoryContextTool.new(user: @user)
    # Look at the story context for rag_test_housing_post (in wealth_tax)
    rag_post = posts(:rag_test_housing_post)
    result = tool.call({ "post_id" => rag_post.id })

    # Should include published_post (published, in same story)
    assert_includes result, "Published Test Post"
    # Should NOT include draft_post even though we just added it to the story
    refute_includes result, "Draft Post"
  end

  # ─── CreateThreadTool with custom constraints ──────────────────

  test "validate_thread respects custom max_tweet_chars" do
    tool = XThreadTools::CreateThreadTool.new(user: @user, max_tweet_chars: 200)
    # 210 chars of text — under default 280 but over custom 200
    result = tool.call({
      "tweets" => [
        { "text" => "a" * 210 },
        { "text" => "Normal tweet" },
        { "text" => "Full story: https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "chars (max 200)"
  end

  test "validate_thread respects target_tweet_count" do
    tool = XThreadTools::CreateThreadTool.new(user: @user, target_tweet_count: 4)
    # Only 3 tweets when exactly 4 are required
    result = tool.call({
      "tweets" => [
        { "text" => "First tweet" },
        { "text" => "Second tweet" },
        { "text" => "Link: https://garryslist.org/posts/test" }
      ],
      "thread_rationale" => "test"
    })

    assert_includes result, "at least 4 tweets"
  end
end
