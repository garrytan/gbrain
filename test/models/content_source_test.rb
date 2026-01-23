require "test_helper"

class ContentSourceTest < ActiveSupport::TestCase
  setup do
    @tweet = content_sources(:garry_tweet)
    @article = content_sources(:growsf_article)
    @unscored = content_sources(:unscored_article)
    @news = content_sources(:news_article)
  end

  # Validations
  test "validates source_url presence" do
    source = ContentSource.new(source_type: :blog_post)
    assert_not source.valid?
    assert_includes source.errors[:source_url], "can't be blank"
  end

  test "validates source_url uniqueness" do
    source = ContentSource.new(source_url: @tweet.source_url, source_type: :tweet)
    assert_not source.valid?
    assert_includes source.errors[:source_url], "has already been taken"
  end

  test "validates source_type presence" do
    source = ContentSource.new(source_url: "https://example.com/new")
    assert_not source.valid?
    assert_includes source.errors[:source_type], "can't be blank"
  end

  test "validates affinity_score in range" do
    @tweet.affinity_score = 150
    assert_not @tweet.valid?

    @tweet.affinity_score = -150
    assert_not @tweet.valid?

    @tweet.affinity_score = 50
    assert @tweet.valid?
  end

  test "allows nil affinity_score" do
    @unscored.affinity_score = nil
    assert @unscored.valid?
  end

  # Enums
  test "source_type enum includes all types" do
    assert_equal "tweet", ContentSource.source_types[:tweet]
    assert_equal "news", ContentSource.source_types[:news]
    assert_equal "blog_post", ContentSource.source_types[:blog_post]
    assert_equal "substack", ContentSource.source_types[:substack]
    assert_equal "growsf", ContentSource.source_types[:growsf]
    assert_equal "cayimby", ContentSource.source_types[:cayimby]
  end

  # Scopes
  test "scored scope returns sources with affinity_score" do
    scored = ContentSource.scored
    assert_includes scored, @tweet
    assert_includes scored, @article
    assert_not_includes scored, @unscored
  end

  test "needs_scoring scope returns sources without affinity_score" do
    needs = ContentSource.needs_scoring
    assert_includes needs, @unscored
    assert_not_includes needs, @tweet
  end

  test "by_affinity scope orders by affinity_score descending" do
    sources = ContentSource.scored.by_affinity
    scores = sources.map(&:affinity_score)
    assert_equal scores, scores.sort.reverse
  end

  # Instance methods
  test "effective_organization returns direct organization" do
    assert_equal organizations(:growsf), @article.effective_organization
  end

  test "effective_organization returns nil when no organization" do
    assert_nil @unscored.effective_organization
  end

  test "inherited_affinity_score returns org score" do
    assert_equal 100, @article.inherited_affinity_score
  end

  test "inherited_affinity_score returns 0 when no organization" do
    assert_equal 0, @unscored.inherited_affinity_score
  end

  test "needs_scoring? returns true when no score" do
    assert @unscored.needs_scoring?
    assert_not @tweet.needs_scoring?
  end

  test "garry_content? returns true for garry tweets" do
    assert @tweet.garry_content?
  end

  test "garry_content? returns false for non-garry content" do
    assert_not @article.garry_content?
    assert_not content_sources(:opposition_tweet).garry_content?
  end

  test "tweet? returns true for tweet source type" do
    assert @tweet.tweet?
    assert_not @article.tweet?
  end

  # Associations
  test "has many tweet_links as linked_content" do
    assert_respond_to @article, :tweet_links
    assert @article.tweet_links.count >= 1
  end

  test "has many linking_tweets through tweet_links" do
    assert_respond_to @article, :linking_tweets
  end

  # URL Canonicalization
  test "canonicalize_url removes trailing slash" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article/")
  end

  test "canonicalize_url preserves root path" do
    assert_equal "https://example.com/",
                 ContentSource.canonicalize_url("https://example.com/")
  end

  test "canonicalize_url removes www prefix" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://www.example.com/article")
  end

  test "canonicalize_url normalizes http to https" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("http://example.com/article")
  end

  test "canonicalize_url lowercases host" do
    assert_equal "https://example.com/Article",
                 ContentSource.canonicalize_url("https://EXAMPLE.COM/Article")
  end

  test "canonicalize_url removes tracking params" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article?utm_source=twitter&utm_medium=social")
  end

  test "canonicalize_url preserves non-tracking params" do
    assert_equal "https://example.com/article?page=2",
                 ContentSource.canonicalize_url("https://example.com/article?page=2&utm_source=twitter")
  end

  test "canonicalize_url removes fragment" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article#section")
  end

  test "canonicalizes URL on save" do
    source = ContentSource.create!(
      source_url: "https://www.example.com/test-article/",
      source_type: :blog_post,
      raw_content: "Test content"
    )
    assert_equal "https://example.com/test-article", source.source_url
  end

  test "find_by_url canonicalizes before lookup" do
    source = ContentSource.create!(
      source_url: "https://example.com/unique-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    # Should find with trailing slash
    found = ContentSource.find_by_url("https://example.com/unique-test/")
    assert_equal source, found

    # Should find with www
    found = ContentSource.find_by_url("https://www.example.com/unique-test")
    assert_equal source, found
  end

  test "url_exists? canonicalizes before checking" do
    ContentSource.create!(
      source_url: "https://example.com/exists-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    assert ContentSource.url_exists?("https://example.com/exists-test/")
    assert ContentSource.url_exists?("https://www.example.com/exists-test")
    assert_not ContentSource.url_exists?("https://example.com/other-url")
  end

  test "uniqueness validation considers canonicalized URL" do
    ContentSource.create!(
      source_url: "https://example.com/dup-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    # Try to create with trailing slash - should fail as duplicate
    dup = ContentSource.new(
      source_url: "https://example.com/dup-test/",
      source_type: :blog_post,
      raw_content: "Different content"
    )
    assert_not dup.valid?
    assert_includes dup.errors[:source_url], "has already been taken"
  end
end
