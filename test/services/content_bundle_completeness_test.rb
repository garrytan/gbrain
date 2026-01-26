require "test_helper"

# Comprehensive tests for ensuring bundles capture ALL related content:
# - Thread tweets
# - Quote tweets
# - Linked articles (via TweetLinks)
# - Media/images from tweets
# - OG images from crawled articles
# - Full article text
#
# NOTE: These tests build bundles manually (simulating what ThreadIngestionService creates)
# to verify that formatters and prompt builders work correctly once bundles exist.
class ContentBundleCompletenessTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THREAD COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════

  test "bundle includes all tweets in a thread" do
    # Create a 3-tweet thread
    thread_root = create_tweet("111", "garrytan", "Thread starts here 1/3", conversation_id: "111")
    thread_2 = create_tweet("112", "garrytan", "Continues here 2/3", conversation_id: "111", parent: thread_root)
    thread_3 = create_tweet("113", "garrytan", "Concludes here 3/3", conversation_id: "111", parent: thread_2)

    # Set thread positions
    thread_root.update!(thread_position: 0)
    thread_2.update!(thread_position: 1, relationship_type: "thread_item")
    thread_3.update!(thread_position: 2, relationship_type: "thread_item")

    # Build bundle manually (as ThreadIngestionService would)
    bundle = ContentBundle.create!(
      root_content_source: thread_root,
      bundle_type: :thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: thread_root, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: thread_2, role: :thread_item, position: 1)
    bundle.content_bundle_items.create!(content_source: thread_3, role: :thread_item, position: 2)

    # Should have root + 2 thread items
    assert_equal 3, bundle.content_sources.count
    assert bundle.content_sources.include?(thread_root)
    assert bundle.content_sources.include?(thread_2)
    assert bundle.content_sources.include?(thread_3)

    # Verify roles
    assert_equal "root", bundle.content_bundle_items.find_by(content_source: thread_root).role
    assert_equal "thread_item", bundle.content_bundle_items.find_by(content_source: thread_2).role
    assert_equal "thread_item", bundle.content_bundle_items.find_by(content_source: thread_3).role
  end

  test "bundle includes linked articles from all thread tweets" do
    # Create a 2-tweet thread where each tweet links to a different article
    thread_root = create_tweet("211", "garrytan", "Check this out https://t.co/abc", conversation_id: "211")
    thread_2 = create_tweet("212", "garrytan", "And this too https://t.co/def", conversation_id: "211", parent: thread_root)
    thread_2.update!(thread_position: 1, relationship_type: "thread_item")

    # Create linked articles
    article_1 = create_article("https://example.com/article1", "Article One", "Full text of article one...")
    article_2 = create_article("https://example.com/article2", "Article Two", "Full text of article two...")

    # Create TweetLinks
    TweetLink.create!(tweet: thread_root, linked_content: article_1, x_account: @x_account)
    TweetLink.create!(tweet: thread_2, linked_content: article_2, x_account: @x_account)

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: thread_root,
      bundle_type: :thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: thread_root, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: thread_2, role: :thread_item, position: 1)
    bundle.content_bundle_items.create!(content_source: article_1, role: :linked_article, position: 2)
    bundle.content_bundle_items.create!(content_source: article_2, role: :linked_article, position: 3)

    # Should include both articles as linked_article items
    linked_items = bundle.content_bundle_items.where(role: :linked_article)
    assert_equal 2, linked_items.count

    linked_urls = linked_items.map { |i| i.content_source.source_url }
    assert_includes linked_urls, "https://example.com/article1"
    assert_includes linked_urls, "https://example.com/article2"
  end

  test "bundle includes media from all thread tweets" do
    # Create thread with media attachments
    thread_root = create_tweet("311", "garrytan", "Photo 1", conversation_id: "311")
    thread_2 = create_tweet("312", "garrytan", "Photo 2", conversation_id: "311", parent: thread_root)
    thread_2.update!(thread_position: 1, relationship_type: "thread_item")

    # Attach media to both tweets
    media_1 = create_media(thread_root, "https://pbs.twimg.com/media/photo1.jpg")
    media_2 = create_media(thread_2, "https://pbs.twimg.com/media/photo2.jpg")

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: thread_root,
      bundle_type: :thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: thread_root, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: thread_2, role: :thread_item, position: 1)

    formatter = ContentBundleFormatter.new(bundle)
    all_images = formatter.all_bundle_images

    # Should have both images
    assert_equal 2, all_images.count
    image_urls = all_images.map(&:original_url)
    assert_includes image_urls, "https://pbs.twimg.com/media/photo1.jpg"
    assert_includes image_urls, "https://pbs.twimg.com/media/photo2.jpg"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUOTE TWEET COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════

  test "bundle includes quoted tweet and its thread" do
    # Original thread being quoted
    quoted_root = create_tweet("411", "journalist", "Breaking news 1/2", conversation_id: "411")
    quoted_2 = create_tweet("412", "journalist", "More details 2/2", conversation_id: "411", parent: quoted_root)
    quoted_2.update!(thread_position: 1, relationship_type: "thread_item")

    # Garry's quote tweet
    garry_quote = create_tweet(
      "421", "garrytan", "This is huge for SF",
      quoted_tweet: quoted_root,
      metadata_extras: { referenced_tweets: [{ "type" => "quoted", "id" => "411" }] }
    )

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: garry_quote,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_quote, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: quoted_root, role: :quoted, position: 1)
    bundle.content_bundle_items.create!(content_source: quoted_2, role: :thread_item, position: 2)

    # Should include: garry's quote (root), quoted tweet, and quoted thread item
    assert bundle.content_sources.include?(garry_quote), "Missing Garry's quote tweet"
    assert bundle.content_sources.include?(quoted_root), "Missing quoted tweet"
    assert bundle.content_sources.include?(quoted_2), "Missing quoted thread continuation"

    # Verify roles
    assert_equal "root", bundle.content_bundle_items.find_by(content_source: garry_quote).role
    assert_equal "quoted", bundle.content_bundle_items.find_by(content_source: quoted_root).role
  end

  test "bundle includes links from quoted tweets" do
    # Quoted tweet with a link
    quoted_tweet = create_tweet("511", "reporter", "Read our investigation https://t.co/xyz")
    article = create_article("https://news.com/investigation", "The Investigation", "Full investigation text...")
    TweetLink.create!(tweet: quoted_tweet, linked_content: article, x_account: @x_account)

    # Garry quotes it
    garry_quote = create_tweet(
      "521", "garrytan", "Everyone needs to read this",
      quoted_tweet: quoted_tweet,
      metadata_extras: { referenced_tweets: [{ "type" => "quoted", "id" => "511" }] }
    )

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: garry_quote,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_quote, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: quoted_tweet, role: :quoted, position: 1)
    bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 2)

    # Should include the article linked from the quoted tweet
    linked_items = bundle.content_bundle_items.where(role: :linked_article)
    assert_equal 1, linked_items.count
    assert_equal "https://news.com/investigation", linked_items.first.content_source.source_url
  end

  test "bundle includes media from quoted tweets" do
    # Quoted tweet with media
    quoted_tweet = create_tweet("611", "photographer", "Check out this photo")
    media = create_media(quoted_tweet, "https://pbs.twimg.com/media/quoted_photo.jpg")

    # Garry quotes it
    garry_quote = create_tweet(
      "621", "garrytan", "Beautiful shot",
      quoted_tweet: quoted_tweet,
      metadata_extras: { referenced_tweets: [{ "type" => "quoted", "id" => "611" }] }
    )

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: garry_quote,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_quote, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: quoted_tweet, role: :quoted, position: 1)

    formatter = ContentBundleFormatter.new(bundle)
    all_images = formatter.all_bundle_images

    # Should include the quoted tweet's image
    assert_equal 1, all_images.count
    assert_equal "https://pbs.twimg.com/media/quoted_photo.jpg", all_images.first.original_url
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ARTICLE COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════

  test "bundle includes og:images from linked articles" do
    tweet = create_tweet("711", "garrytan", "Great article https://t.co/abc")
    article = create_article(
      "https://news.com/story",
      "Big Story",
      "Full article text here...",
      og_image: "https://news.com/images/story-featured.jpg"
    )
    TweetLink.create!(tweet: tweet, linked_content: article, x_account: @x_account)

    # Create ContentMedia for the og:image
    create_media(article, "https://news.com/images/story-featured.jpg")

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 1)

    formatter = ContentBundleFormatter.new(bundle)
    all_images = formatter.all_bundle_images

    # Should include the article's og:image
    image_urls = all_images.map(&:original_url)
    assert_includes image_urls, "https://news.com/images/story-featured.jpg"
  end

  test "post generation service receives full article text" do
    tweet = create_tweet("811", "garrytan", "Important read")
    article = create_article(
      "https://news.com/article",
      "Detailed Article",
      "This is the full article text with lots of important details that should be passed to the AI for context."
    )
    TweetLink.create!(tweet: tweet, linked_content: article, x_account: @x_account)

    # Build bundle manually
    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 1)

    prompt_builder = PostPromptBuilder.new(bundle)
    linked_articles_text = prompt_builder.format_linked_articles

    # Should include article title and full text
    assert_includes linked_articles_text, "Detailed Article"
    assert_includes linked_articles_text, "full article text with lots of important details"
    assert_includes linked_articles_text, "https://news.com/article"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REPOST COMPLETENESS
  # ═══════════════════════════════════════════════════════════════════════════

  test "repost bundle includes original tweet thread not the RT" do
    # Original thread
    original = create_tweet("911", "incitafusio", "Important thread 1/2", conversation_id: "911")
    original_2 = create_tweet("912", "incitafusio", "Continued 2/2", conversation_id: "911", parent: original)
    original_2.update!(thread_position: 1, relationship_type: "thread_item")

    # Garry's pure RT
    garry_rt = create_tweet(
      "921", "garrytan", "RT @incitafusio: Important thread 1/2",
      metadata_extras: { referenced_tweets: [{ "type" => "retweeted", "id" => "911" }] }
    )
    garry_rt.update!(relationship_type: "repost")

    bundle = ContentBundle.create!(
      root_content_source: garry_rt,
      bundle_type: :repost,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_rt, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: original, role: :reposted, position: 1)
    bundle.content_bundle_items.create!(content_source: original_2, role: :thread_item, position: 2)

    prompt_builder = PostPromptBuilder.new(bundle)
    available_tweets = prompt_builder.format_available_tweets

    # Should NOT include the RT
    refute_includes available_tweets, "x.com/garrytan/status/921"

    # Should include original thread tweets
    assert_includes available_tweets, "x.com/incitafusio/status/911"
    assert_includes available_tweets, "x.com/incitafusio/status/912"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # COMPLEX SCENARIO
  # ═══════════════════════════════════════════════════════════════════════════

  test "complex scenario: repost of thread with links and media" do
    # Original 2-tweet thread with a link and image
    original = create_tweet("1011", "reporter", "Breaking: scandal 1/2 https://t.co/abc", conversation_id: "1011")
    original_2 = create_tweet("1012", "reporter", "Details here 2/2", conversation_id: "1011", parent: original)
    original_2.update!(thread_position: 1, relationship_type: "thread_item")

    # Article linked from first tweet
    article = create_article(
      "https://news.com/scandal",
      "The Scandal Exposed",
      "Full investigative article about the scandal...",
      og_image: "https://news.com/scandal-featured.jpg"
    )
    TweetLink.create!(tweet: original, linked_content: article, x_account: @x_account)
    article_image = create_media(article, "https://news.com/scandal-featured.jpg")

    # Image attached to second tweet
    tweet_image = create_media(original_2, "https://pbs.twimg.com/media/evidence.jpg")

    # Garry's RT
    garry_rt = create_tweet(
      "1021", "garrytan", "RT @reporter: Breaking: scandal 1/2 https://t.co/abc",
      metadata_extras: { referenced_tweets: [{ "type" => "retweeted", "id" => "1011" }] }
    )

    # Build bundle manually (simulating what builder would create)
    bundle = ContentBundle.create!(
      root_content_source: garry_rt,
      bundle_type: :repost_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_rt, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: original, role: :reposted, position: 1)
    bundle.content_bundle_items.create!(content_source: original_2, role: :thread_item, position: 2)
    bundle.content_bundle_items.create!(content_source: article, role: :linked_article, position: 3)

    # Verify bundle structure
    assert_equal 4, bundle.content_bundle_items.count

    # Verify formatter gets all images
    formatter = ContentBundleFormatter.new(bundle)
    all_images = formatter.all_bundle_images
    image_urls = all_images.map(&:original_url)

    assert_includes image_urls, "https://pbs.twimg.com/media/evidence.jpg", "Missing tweet image"
    assert_includes image_urls, "https://news.com/scandal-featured.jpg", "Missing article og:image"

    # Verify prompt builder gets article text
    prompt_builder = PostPromptBuilder.new(bundle)
    linked_text = prompt_builder.format_linked_articles
    assert_includes linked_text, "The Scandal Exposed"
    assert_includes linked_text, "Full investigative article"

    # Verify RT is filtered from available tweets
    available_tweets = prompt_builder.format_available_tweets
    refute_includes available_tweets, "garrytan/status/1021"
    assert_includes available_tweets, "reporter/status/1011"
    assert_includes available_tweets, "reporter/status/1012"
  end

  private

  def create_tweet(tweet_id, username, content, conversation_id: nil, parent: nil, quoted_tweet: nil, metadata_extras: {})
    metadata = {
      tweet_id: tweet_id,
      author_username: username,
      author_id: username.hash.abs.to_s,
      tweet_type: "original",
      public_metrics: { like_count: 0, retweet_count: 0, reply_count: 0 }
    }.merge(metadata_extras)

    # Determine relationship type
    relationship_type = if quoted_tweet
      "quote"
    elsif parent
      "thread_item"
    end

    ContentSource.create!(
      source_url: "https://x.com/#{username}/status/#{tweet_id}",
      source_type: :tweet,
      title: "Tweet by @#{username}",
      author: username,
      raw_content: content,
      published_at: Time.current,
      conversation_id: conversation_id || tweet_id,
      parent_content_source: quoted_tweet || parent,  # quoted_tweet takes precedence
      relationship_type: relationship_type,
      metadata: metadata
    )
  end

  def create_article(url, title, content, og_image: nil)
    metadata = { "og:image" => og_image }.compact
    ContentSource.create!(
      source_url: url,
      source_type: :blog_post,
      title: title,
      raw_content: content,
      published_at: Time.current,
      metadata: metadata
    )
  end

  def create_media(source, url)
    ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      original_url: url,
      position: source.content_media.count
    )
  end
end
