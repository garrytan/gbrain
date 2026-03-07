class ContentBundleFormatter
  attr_reader :bundle

  def initialize(bundle)
    @bundle = bundle
  end

  # Format the bundle as structured JSON for AI consumption
  # NOTE: Linked articles are NOT included here - they're handled separately
  # by PostPromptBuilder.format_linked_articles_json with better metadata
  # (author, publication_type, verbatim tags, etc.)
  def format
    # Group items by role
    root_items = bundle.content_bundle_items.where(role: :root)
    quoted_items = bundle.content_bundle_items.where(role: :quoted)
    thread_items = bundle.content_bundle_items.where(role: [:thread_item, :thread_context])

    rag_items = bundle.content_bundle_items.where(role: :rag_discovered)

    result = {
      root_tweets: [],
      quoted_content: [],
      thread_items: []
    }

    # 1. Format root tweet(s)
    root_items.each do |item|
      result[:root_tweets] << format_tweet_json(item.content_source)
    end

    # 2. Format quoted content (may include threads)
    if quoted_items.any?
      result[:quoted_content] = format_quoted_json(quoted_items, thread_items)
    end

    # 3. Format standalone thread items (not part of quoted content)
    standalone_thread = filter_standalone_thread(thread_items, quoted_items)
    if standalone_thread.any?
      result[:thread_items] = standalone_thread.map { |item| format_tweet_json(item.content_source) }
    end

    # NOTE: linked_articles excluded - PostPromptBuilder handles them with richer metadata

    # 4. Format rag_discovered tweets only (articles handled by PostPromptBuilder
    #    with better metadata, summaries, and budget enforcement)
    if rag_items.any?
      rag_tweets = rag_items.select { |item| item.content_source.source_type == "tweet" }

      if rag_tweets.any?
        rag_data = rag_tweets.map { |item| format_tweet_json(item.content_source) }
        result[:rag_discovered] = rag_data
      end
    end

    JSON.pretty_generate(result)
  end

  # Get ALL media (photos + videos + youtube) for admin selection
  # This is the unified method for the new featured_content_media system
  # Pass include_taken_down: true in admin editor so admins can see/undo takedowns
  def all_bundle_media(include_taken_down: false)
    media = []
    youtube_sources = []  # Track YouTube sources to create virtual media entries

    # When admin needs to see taken-down media, unscope the takedown filter
    source_scope = include_taken_down ? :include_taken_down : nil

    bundle.content_sources.includes(:content_media, linked_articles: :content_media).each do |source|
      # Track YouTube sources specially (they don't have youtube-type ContentMedia)
      if source.source_type == "youtube_video"
        youtube_sources << source
        next  # Don't add the thumbnail photo separately
      end

      # Apply include_taken_down scope if needed
      cm = source_scope ? source.content_media.send(source_scope) : source.content_media

      # All photos (excluding video thumbnails)
      cm.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |m|
        media << m
      end

      # All videos (native, not YouTube - YouTube handled via source_type)
      cm.where(media_type: [:video, :animated_gif]).each do |m|
        media << m
      end

      # PDF charts
      cm.pdf_charts.each do |m|
        media << m
      end

      # Media from linked articles
      source.linked_articles.each do |article|
        # Track YouTube linked articles
        if article.source_type == "youtube_video"
          youtube_sources << article unless youtube_sources.include?(article)
          next
        end

        acm = source_scope ? article.content_media.send(source_scope) : article.content_media
        acm.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |m|
          media << m
        end
        acm.where(media_type: [:video, :animated_gif]).each { |m| media << m }
        acm.pdf_charts.each { |m| media << m }
      end
    end

    # Add YouTube sources - use their thumbnail photo but mark as youtube
    # Create a youtube-type ContentMedia if one doesn't exist, or find existing
    youtube_sources.uniq(&:id).each do |yt_source|
      yt_cm = source_scope ? yt_source.content_media.send(source_scope) : yt_source.content_media
      # Look for existing youtube-type media
      yt_media = yt_cm.find_by(media_type: :youtube)
      if yt_media
        media << yt_media
      else
        # Use the photo thumbnail but we'll detect youtube via content_source.source_type
        thumb = yt_cm.photos.first
        media << thumb if thumb
      end
    end

    # Uploaded images
    bundle.content_bundle_items.where(role: :uploaded_image).each do |item|
      ucm = source_scope ? item.content_source.content_media.send(source_scope) : item.content_source.content_media
      ucm.each { |m| media << m unless media.include?(m) }
    end

    result = media.compact.uniq(&:id)

    # Eager load highlight_set + composited_file to avoid N+1 in display_image_url
    ActiveRecord::Associations::Preloader.new(
      records: result,
      associations: { highlight_set: { composited_file_attachment: :blob } }
    ).call

    # Sort by hero_score (from HeroImageSelector rankings) so best candidates appear first.
    # AI-generated images default to 0.5 (reliable baseline), unscored media defaults to 0.0.
    result = result.sort_by do |m|
      score = m.metadata&.dig("hero_score")
      score ||= (m.ai_generated? ? 0.5 : 0.0)
      -score
    end

    result
  end

  # Get all images across all sources in bundle (for image selection)
  # Includes images from tweets, video thumbnails, linked articles, PDF charts, AND uploaded images
  def all_bundle_images
    images = []

    # rag_discovered sources: 1 best photo per source (must be a banger)
    rag_source_ids = bundle.content_bundle_items
      .where(role: :rag_discovered).pluck(:content_source_id).to_set

    # Images from tweets in the bundle
    bundle.content_sources.each do |source|
      is_rag = rag_source_ids.include?(source.id)

      # Photos (excluding video thumbnails - they're added via videos below)
      # Use COALESCE to handle NULL metadata properly
      source_photos = source.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail")
      if is_rag
        # 1 best photo per discovered source — pick largest
        best = source_photos.order(Arel.sql("COALESCE((metadata->>'width')::int, 0) DESC")).first
        images << best if best
      else
        source_photos.each { |img| images << img }
      end

      # Video thumbnails (skip for rag_discovered — only 1 photo allowed)
      unless is_rag
        source.content_media.videos.each do |video|
          images << video.thumbnail if video.thumbnail.present?
        end
      end

      # PDF charts/graphs (skip for rag_discovered)
      unless is_rag
        source.content_media.pdf_charts.each do |chart|
          images << chart
        end
      end

      # Images from linked articles (skip for rag_discovered)
      next if is_rag
      source.linked_articles.each do |article|
        # Use COALESCE to handle NULL metadata properly
        article.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |img|
          images << img
        end

        # Video thumbnails from linked articles too
        article.content_media.videos.each do |video|
          images << video.thumbnail if video.thumbnail.present?
        end

        # PDF charts from linked PDFs
        article.content_media.pdf_charts.each do |chart|
          images << chart
        end
      end
    end

    # Add uploaded images (from uploaded_image role bundle items)
    bundle.content_bundle_items.where(role: :uploaded_image).each do |item|
      item.content_source.content_media.photos.each do |media|
        images << media unless images.any? { |i| i.id == media.id }
      end
    end

    # Deduplicate by URL or ID (pdf_charts don't have original_url)
    images.uniq { |img| img.original_url || img.id }
  end

  private

  # JSON formatting methods

  def format_tweet_json(source)
    metrics = source.metadata&.dig("public_metrics") || {}
    author_info = extract_author_info(source)

    tweet = {
      username: author_info[:username],
      content: source.raw_content,
      posted_at: format_date(source.published_at),
      engagement: {
        likes: metrics["like_count"] || 0,
        retweets: metrics["retweet_count"] || 0,
        replies: metrics["reply_count"] || 0
      }
    }

    # Add author context if available
    if author_info[:name].present?
      tweet[:author] = {
        name: author_info[:name],
        bio: author_info[:bio],
        followers: author_info[:followers],
        verified: author_info[:verified]
      }.compact
    end

    # Add affinity context
    affinity = source.affinity_score || source.inherited_affinity_score
    tweet[:source_affinity] = affinity
    tweet[:source_affinity_label] = ContentSource.affinity_label(affinity)

    # Add images if present
    images = source.content_media.photos
    if images.any?
      tweet[:images] = images.map do |img|
        image_data = { url: img.original_url }
        image_data[:ocr_text] = img.displayable_ocr_text if img.extracted_text.present?
        image_data
      end
    end

    tweet
  end

  def format_quoted_json(quoted_items, thread_items)
    result = []

    # Group quoted tweets by conversation (thread)
    quoted_sources = quoted_items.map(&:content_source)
    quoted_by_conversation = quoted_sources.group_by(&:conversation_id)

    quoted_by_conversation.each do |conversation_id, quoted_in_conv|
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
        # It's a thread
        first_tweet = all_in_thread.first
        author_info = extract_author_info(first_tweet)
        result << {
          type: "thread",
          username: author_info[:username],
          author: author_info[:name].present? ? {
            name: author_info[:name],
            bio: author_info[:bio],
            followers: author_info[:followers],
            verified: author_info[:verified]
          }.compact : nil,
          tweet_count: all_in_thread.length,
          tweets: all_in_thread.map { |t| format_tweet_json(t) }
        }.compact
      else
        # Single quoted tweet
        result << format_tweet_json(quoted_in_conv.first).merge(type: "quoted_tweet")
      end
    end

    result
  end

  def format_articles_json(linked_items)
    linked_items.map do |item|
      source = item.content_source
      {
        title: source.title || source.source_url,
        url: source.source_url,
        content: source.clean_content.presence || source.raw_content
      }
    end
  end

  # Legacy markdown methods (kept for backward compatibility if needed)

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

    parts.join("\n\n")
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

    header = "### Linked Articles"

    article_parts = linked_items.each_with_index.map do |item, index|
      source = item.content_source
      title = source.title || source.source_url
      url = source.source_url

      # Use clean_content if available (LLM-cleaned version), otherwise raw_content
      # Include FULL article content so AI can reference specific quotes and facts
      content = source.clean_content.presence || source.raw_content

      parts = ["#{index + 1}. **#{title}**"]
      parts << "   URL: #{url}" if url.present?
      parts << ""
      parts << content.to_s
      parts.join("\n")
    end

    [header, article_parts.join("\n\n---\n\n")].join("\n")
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

      # OCR text (token-capped)
      if img.extracted_text.present?
        parts << "OCR: \"#{img.displayable_ocr_text}\""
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
