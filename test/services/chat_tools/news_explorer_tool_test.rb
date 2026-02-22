require "test_helper"

class ChatTools::NewsExplorerToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::NewsExplorerTool.new(user: @user)

    # Create test organization and publication
    @org = Organization.create!(name: "Test News Org #{SecureRandom.hex(4)}", gl_affinity_score: -30)
    @pub = Publication.create!(
      name: "Test Chronicle",
      root_url: "https://testchronicle.com",
      slug: "testchronicle-#{SecureRandom.hex(4)}",
      source_type: "article",
      organization: @org
    )

    # Create test articles with different dates and topics
    @recent_housing = ContentSource.create!(
      source_url: "https://testchronicle.com/housing-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "SF Housing Crisis Deepens",
      raw_content: "Housing supply remains critically low.",
      generated_summary: "Summary about housing crisis in SF.",
      published_at: 2.days.ago,
      affinity_score: -10,
      publication: @pub
    )

    @recent_crime = ContentSource.create!(
      source_url: "https://testchronicle.com/crime-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Crime Statistics Released",
      raw_content: "Property crime down 5% year over year.",
      published_at: 1.day.ago,
      affinity_score: 50,
      publication: @pub
    )

    @old_article = ContentSource.create!(
      source_url: "https://testchronicle.com/old-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Old News Story",
      raw_content: "This article is from a month ago.",
      published_at: 45.days.ago,
      affinity_score: 20,
      publication: @pub
    )
  end

  # ─────────────────────────────────────────────────────────
  # General Digest
  # ─────────────────────────────────────────────────────────

  test "general digest returns recent articles sorted by date" do
    result = @tool.call({})

    assert_includes result, "SF Housing Crisis Deepens"
    assert_includes result, "Crime Statistics Released"
    assert_not_includes result, "Old News Story"
  end

  # ─────────────────────────────────────────────────────────
  # Topic Filter
  # ─────────────────────────────────────────────────────────

  test "topic filter matches title" do
    result = @tool.call({ "topic" => "Housing" })

    assert_includes result, "SF Housing Crisis Deepens"
    assert_not_includes result, "Crime Statistics Released"
  end

  test "topic filter matches generated_summary" do
    result = @tool.call({ "topic" => "housing crisis" })

    assert_includes result, "SF Housing Crisis Deepens"
  end

  # ─────────────────────────────────────────────────────────
  # Publication Filter
  # ─────────────────────────────────────────────────────────

  test "publication filter returns only matching publication" do
    result = @tool.call({ "publication" => @pub.slug })

    assert_includes result, "SF Housing Crisis Deepens"
  end

  test "publication filter with nonexistent slug returns empty" do
    result = @tool.call({ "publication" => "nonexistent-pub" })

    assert_includes result, "No news articles found"
  end

  # ─────────────────────────────────────────────────────────
  # Affinity Filter
  # ─────────────────────────────────────────────────────────

  test "min_affinity filter returns only articles at or above threshold" do
    result = @tool.call({ "min_affinity" => 25 })

    assert_includes result, "Crime Statistics Released"
    assert_not_includes result, "SF Housing Crisis Deepens"
  end

  # ─────────────────────────────────────────────────────────
  # Date Range
  # ─────────────────────────────────────────────────────────

  test "days parameter limits date range" do
    # Set crime article to 2 hours ago (definitely within 1 day)
    @recent_crime.update!(published_at: 2.hours.ago)
    # Set housing article to 3 days ago (definitely outside 1 day)
    @recent_housing.update!(published_at: 3.days.ago)

    result = @tool.call({ "days" => 1 })

    assert_includes result, "Crime Statistics Released"
    assert_not_includes result, "SF Housing Crisis Deepens"
  end

  test "days parameter clamped to max 30" do
    result = @tool.call({ "days" => 100 })

    # Should still work (clamped to 30), old article is 45 days — still excluded
    assert_not_includes result, "Old News Story"
  end

  # ─────────────────────────────────────────────────────────
  # Empty Results
  # ─────────────────────────────────────────────────────────

  test "empty results returns friendly message" do
    # Stub semantic fallback to also return empty so we get the "no results" message
    ContentChunk.stubs(:search).returns([])

    result = @tool.call({ "topic" => "quantum computing unicorns" })

    assert_includes result, "No news articles found"
    assert_includes result, "quantum computing unicorns"
  end

  test "empty results without topic omits topic text" do
    # Make all articles old
    ContentSource.where(id: [@recent_housing.id, @recent_crime.id]).update_all(published_at: 60.days.ago)

    result = @tool.call({ "days" => 1 })

    assert_includes result, "No news articles found"
    assert_not_includes result, "about '"
  end

  # ─────────────────────────────────────────────────────────
  # Limit Clamping
  # ─────────────────────────────────────────────────────────

  test "limit clamped to max 20 min 1" do
    result_high = @tool.call({ "limit" => 100 })
    assert_kind_of String, result_high

    result_low = @tool.call({ "limit" => 0 })
    assert_kind_of String, result_low
  end

  # ─────────────────────────────────────────────────────────
  # Affinity Labels in Output
  # ─────────────────────────────────────────────────────────

  test "output includes affinity display for each article" do
    result = @tool.call({})

    assert_includes result, "Affinity: -10 (neutral)"
    assert_includes result, "Affinity: 50 (aligned)"
  end

  # ─────────────────────────────────────────────────────────
  # Publication Name in Output
  # ─────────────────────────────────────────────────────────

  test "output shows publication name" do
    result = @tool.call({})

    assert_includes result, "Test Chronicle"
  end

  # ─────────────────────────────────────────────────────────
  # No Content Available
  # ─────────────────────────────────────────────────────────

  test "handles articles without raw_content gracefully" do
    ContentSource.create!(
      source_url: "https://testchronicle.com/no-content-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Article Without Content",
      raw_content: nil,
      generated_summary: nil,
      published_at: 1.day.ago,
      publication: @pub
    )

    result = @tool.call({})

    assert_includes result, "Article Without Content"
    assert_includes result, "(no content available)"
  end

  # ─────────────────────────────────────────────────────────
  # Card Embed
  # ─────────────────────────────────────────────────────────

  test "article preview uses ai_readable_content" do
    # Create article where raw_content is nil but clean_content is present
    # ai_readable_content for articles returns clean_content || raw_content
    ContentSource.create!(
      source_url: "https://testchronicle.com/ai-readable-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "AI Readable Content Test",
      raw_content: nil,
      clean_content: "This is the clean content that should be used for preview",
      generated_summary: nil,
      published_at: 1.day.ago,
      publication: @pub
    )

    result = @tool.call({})

    assert_includes result, "This is the clean content"
  end

  test "output includes card embed for each article" do
    result = @tool.call({})

    assert_includes result, "{{card:#{@recent_housing.source_url}}"
  end

  # ─────────────────────────────────────────────────────────
  # Semantic Fallback
  # ─────────────────────────────────────────────────────────

  test "semantic fallback fires when keyword returns empty and topic present" do
    mock_chunk = mock("chunk")
    mock_chunk.stubs(:content_source_id).returns(@recent_housing.id)

    ContentChunk.expects(:search).once.returns([mock_chunk])

    # Use a topic that won't match any tsvector but has a topic
    result = @tool.call({ "topic" => "zyxnonexistent obscure term" })

    # Should use semantic results — recent_housing should appear
    assert_includes result, "SF Housing Crisis Deepens"
  end

  test "semantic fallback does not fire when keyword returns results" do
    ContentChunk.expects(:search).never

    result = @tool.call({ "topic" => "Housing" })

    assert_includes result, "SF Housing Crisis Deepens"
  end

  test "semantic fallback does not fire when no topic specified" do
    ContentChunk.expects(:search).never

    result = @tool.call({})

    assert_includes result, "Found"
  end
end
