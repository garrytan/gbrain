class ContentBundleFormatter
  attr_reader :bundle

  def initialize(bundle)
    @bundle = bundle
  end

  # Format the bundle as structured markdown for AI consumption
  def format
    parts = []

    # Group items by role
    root_items = bundle.content_bundle_items.where(role: :root)
    quoted_items = bundle.content_bundle_items.where(role: :quoted)
    thread_items = bundle.content_bundle_items.where(role: [:thread_item, :thread_context])
    linked_items = bundle.content_bundle_items.where(role: :linked_article)

    # 1. Format root tweet
    root_items.each do |item|
      parts << format_root_tweet(item.content_source)
    end

    # 2. Format quoted content (may include threads)
    if quoted_items.any?
      parts << format_quoted_section(quoted_items, thread_items)
    end

    # 3. Format standalone thread items (not part of quoted content)
    standalone_thread = filter_standalone_thread(thread_items, quoted_items)
    if standalone_thread.any?
      parts << format_thread_section(standalone_thread)
    end

    # 4. Format linked articles
    if linked_items.any?
      parts << format_linked_articles(linked_items)
    end

    parts.compact.join("\n\n---\n\n")
  end

  # Get all images across all sources in bundle (for image selection)
  # Includes images from tweets, video thumbnails, AND linked articles
  def all_bundle_images
    images = []

    # Images from tweets in the bundle
    bundle.content_sources.each do |source|
      # Photos (excluding video thumbnails - they're added via videos below)
      # Use COALESCE to handle NULL metadata properly
      source.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |img|
        images << img
      end

      # Video thumbnails (use the thumbnail ContentMedia, not the video itself)
      source.content_media.videos.each do |video|
        images << video.thumbnail if video.thumbnail.present?
      end

      # Images from linked articles (og:images)
      source.linked_articles.each do |article|
        # Use COALESCE to handle NULL metadata properly
        article.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |img|
          images << img
        end

        # Video thumbnails from linked articles too
        article.content_media.videos.each do |video|
          images << video.thumbnail if video.thumbnail.present?
        end
      end
    end

    # Deduplicate by URL (same image can appear in multiple sources)
    images.uniq(&:original_url)
  end

  private

  def format_root_tweet(source)
    metrics = source.metadata&.dig("public_metrics") || {}
    author_info = extract_author_info(source)
    images = format_images(source)

    parts = [
      "## Tweet by @#{author_info[:username]}",
      author_info[:context],
      "",
      source.raw_content,
      "",
      "Posted: #{format_date(source.published_at)}",
      "Engagement: #{format_metrics(metrics)}"
    ]
    parts << "\nImages: #{images}" if images.present?
    parts.compact.join("\n")
  end

  def format_quoted_section(quoted_items, thread_items)
    parts = []

    # Group quoted tweets by conversation (thread)
    quoted_sources = quoted_items.map(&:content_source)
    quoted_by_conversation = quoted_sources.group_by(&:conversation_id)

    quoted_by_conversation.each do |conversation_id, quoted_in_conv|
      # Get the primary quoted tweet (usually first)
      primary = quoted_in_conv.first
      username = primary.metadata&.dig("author_username") || "unknown"

      # Find thread items for this conversation
      conv_thread_items = if conversation_id
        thread_items.select { |ti| ti.content_source.conversation_id == conversation_id }
      else
        []
      end

      all_in_thread = (quoted_in_conv + conv_thread_items.map(&:content_source))
        .uniq(&:id)
        .sort_by { |s| s.thread_position || s.published_at&.to_i || 0 }

      if all_in_thread.length > 1
        parts << format_thread(username, all_in_thread)
      else
        parts << format_single_quoted(primary)
      end
    end

    return nil if parts.empty?

    parts.join("\n\n---\n\n")
  end

  def format_thread(username, tweets)
    total = tweets.length
    first_tweet = tweets.first
    author_info = first_tweet ? extract_author_info(first_tweet) : { username: username, context: nil }

    header = "### Quoted: Thread by @#{author_info[:username]} (#{total} tweets)"

    tweet_parts = tweets.each_with_index.map do |tweet, index|
      position = "**#{index + 1}/#{total}**"
      text = tweet.raw_content&.lines&.first(10)&.join || ""
      links = format_tweet_links(tweet)

      parts = ["#{position} #{text.strip}"]
      parts << "   Links: #{links}" if links.present?
      parts.join("\n")
    end

    parts = [header]
    parts << author_info[:context] if author_info[:context].present?
    parts << ""
    parts << tweet_parts.join("\n\n")
    parts.join("\n")
  end

  def format_single_quoted(source)
    author_info = extract_author_info(source)
    metrics = source.metadata&.dig("public_metrics") || {}

    parts = [
      "### Quoted: Tweet by @#{author_info[:username]}",
      author_info[:context],
      "",
      source.raw_content,
      "",
      "Posted: #{format_date(source.published_at)} | #{format_metrics(metrics)}"
    ].compact

    parts.join("\n")
  end

  def format_thread_section(thread_items)
    return nil if thread_items.empty?

    sources = thread_items.map(&:content_source).sort_by { |s| s.thread_position || 0 }
    return nil if sources.empty?

    first_source = sources.first
    author_info = extract_author_info(first_source)
    total = sources.length

    header = "### Thread by @#{author_info[:username]} (#{total} tweets)"

    tweet_parts = sources.each_with_index.map do |tweet, index|
      position = "**#{index + 1}/#{total}**"
      text = tweet.raw_content&.lines&.first(10)&.join || ""
      links = format_tweet_links(tweet)

      parts = ["#{position} #{text.strip}"]
      parts << "   Links: #{links}" if links.present?
      parts.join("\n")
    end

    parts = [header]
    parts << author_info[:context] if author_info[:context].present?
    parts << ""
    parts << tweet_parts.join("\n\n")
    parts.join("\n")
  end

  def filter_standalone_thread(thread_items, quoted_items)
    quoted_conversation_ids = quoted_items.map { |qi| qi.content_source.conversation_id }.compact.uniq
    root_conversation_id = bundle.root_content_source.conversation_id

    thread_items.select do |ti|
      conv_id = ti.content_source.conversation_id
      # Keep if it's part of root's thread but not part of any quoted thread
      conv_id == root_conversation_id && !quoted_conversation_ids.include?(conv_id)
    end
  end

  def format_linked_articles(linked_items)
    return nil if linked_items.empty?

    header = "### Linked Content"

    article_parts = linked_items.each_with_index.map do |item, index|
      source = item.content_source
      title = source.title || source.source_url
      summary = extract_summary(source.raw_content, 200)

      "#{index + 1}. **#{title}**\n   #{summary}"
    end

    [header, article_parts.join("\n\n")].join("\n")
  end

  def format_tweet_links(tweet)
    links = tweet.tweet_links.includes(:linked_content)
    return nil if links.empty?

    links.map do |link|
      title = link.linked_content.title || "Link"
      url = link.linked_content.source_url
      "[#{title}](#{url})"
    end.join(", ")
  end

  def format_date(datetime)
    return "Unknown date" unless datetime
    datetime.strftime("%B %d, %Y at %l:%M %p")
  end

  def format_metrics(metrics)
    parts = []
    parts << "#{metrics['like_count'] || 0} likes" if metrics["like_count"]
    parts << "#{metrics['retweet_count'] || 0} retweets" if metrics["retweet_count"]
    parts << "#{metrics['reply_count'] || 0} replies" if metrics["reply_count"]
    parts.join(", ").presence || "No engagement data"
  end

  def extract_summary(content, max_length)
    return "" if content.blank?

    # Take first paragraph or first N characters
    first_para = content.split(/\n\n/).first || content
    if first_para.length > max_length
      first_para[0...max_length].sub(/\s+\S*$/, "") + "..."
    else
      first_para
    end
  end

  def format_images(source)
    images = source.content_media.photos
    return nil if images.empty?

    images.map.with_index do |img, idx|
      parts = ["[Image #{idx}]"]

      # Dimensions (safely check file)
      begin
        if img.file.attached? && img.file.analyzed?
          w = img.file.metadata[:width]
          h = img.file.metadata[:height]
          parts << "#{w}x#{h}" if w && h
        end
      rescue => e
        # S3 not configured, skip dimensions
      end

      # URL - prefer original_url
      parts << img.original_url if img.original_url.present?

      # OCR text
      if img.extracted_text.present?
        parts << "OCR: \"#{img.extracted_text.truncate(300)}\""
      end

      parts.join(" | ")
    end.join("\n")
  end

  # Extract author info from ContentSource metadata, with XPost fallback
  def extract_author_info(source)
    metadata = source.metadata || {}

    username = metadata["author_username"] || "unknown"
    name = metadata["author_name"]
    bio = metadata["author_bio"]
    followers = metadata["author_followers"]
    verified = metadata["author_verified"]

    # Fallback: if no author name in metadata, try to get from XPost
    if name.blank?
      tweet_id = metadata["tweet_id"]
      if tweet_id.present?
        x_post = XPost.find_by(tweet_id: tweet_id)
        if x_post&.raw_api_response
          author = x_post.raw_api_response["author"] || {}
          name ||= author["name"]
          bio ||= author["description"]
          followers ||= author.dig("public_metrics", "followers_count")
          verified ||= author["verified"]
        end
      end
    end

    # Build context line
    context = build_author_context(name, username, followers, verified, bio)

    {
      username: username,
      name: name,
      bio: bio,
      followers: followers,
      verified: verified,
      context: context
    }
  end

  def build_author_context(name, username, followers, verified, bio)
    return nil if name.blank? && followers.blank? && bio.blank?

    parts = []

    # Name line with follower count
    if name.present?
      name_part = "**#{name}**"
      if followers.present?
        name_part += " - #{format_follower_count(followers)} followers"
      end
      if verified
        name_part += ", verified"
      end
      parts << name_part
    elsif followers.present?
      parts << "#{format_follower_count(followers)} followers#{verified ? ', verified' : ''}"
    end

    # Bio (truncate if too long)
    if bio.present?
      parts << bio.truncate(200)
    end

    parts.join("\n")
  end

  def format_follower_count(count)
    return count.to_s if count < 1000
    return "#{(count / 1000.0).round(1)}K" if count < 1_000_000
    "#{(count / 1_000_000.0).round(1)}M"
  end
end
