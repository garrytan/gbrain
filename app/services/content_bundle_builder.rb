class ContentBundleBuilder
  FEEDABLE_SOURCE_TYPES = %w[tweet blog_post news substack growsf cayimby].freeze

  attr_reader :root_source

  def initialize(root_source)
    @root_source = root_source
  end

  # Build a ContentBundle for any feedable content, gathering all related context
  def build
    return nil unless feedable_source?

    # For tweets in a thread, always use the thread root (first tweet) as bundle root
    # This ensures consistent bundles regardless of which tweet is processed first
    if root_source.tweet? && root_source.conversation_id.present?
      thread_root = ContentSource.where(conversation_id: root_source.conversation_id)
                                 .where(source_type: :tweet)
                                 .order(thread_position: :asc)
                                 .first

      # If we found a thread root and it's not this source, build from that instead
      if thread_root && thread_root.id != root_source.id && thread_root.thread_position == 1
        Rails.logger.info "[ContentBundleBuilder] Redirecting to thread root #{thread_root.id} instead of #{root_source.id}"
        return ContentBundleBuilder.new(thread_root).build
      end
    end

    # Check if bundle already exists with this source as root
    existing = ContentBundle.joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: root_source.id, role: :root })
      .first
    return existing if existing

    # Don't create new bundle if this source is already in another bundle
    # (e.g., as a thread_item, quoted, or reposted tweet)
    # This prevents duplicate bundles for thread replies
    if ContentBundleItem.exists?(content_source_id: root_source.id)
      Rails.logger.info "[ContentBundleBuilder] Skipping bundle for source #{root_source.id}: already in another bundle"
      return nil
    end

    # Determine bundle type and gather sources
    bundle_type = determine_bundle_type
    sources_with_roles = gather_related_sources

    # Create the bundle (always create, even for singles - needed for feed)
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: bundle_type,
      metadata: build_metadata(sources_with_roles),
      feed_eligible: true,
      display_headline: root_source.title,
      primary_author: extract_primary_author,
      published_at: root_source.published_at
    )

    # Add items with positions
    sources_with_roles.each_with_index do |(source, role), index|
      ContentBundleItem.create!(
        content_bundle: bundle,
        content_source: source,
        position: index,
        role: role
      )
    end

    # Generate the formatted context for tweets with context
    bundle.formatted_context_for_ai if root_source.tweet? && bundle.has_context?

    bundle
  end

  private

  def feedable_source?
    root_source.source_type.in?(FEEDABLE_SOURCE_TYPES)
  end

  def extract_primary_author
    if root_source.tweet?
      root_source.metadata&.dig("author_username")
    else
      root_source.author || root_source.metadata&.dig("author")
    end
  end

  def determine_bundle_type
    # Non-tweets are always single bundles
    return :single unless root_source.tweet?

    has_thread = root_source.conversation_id.present? &&
                 ContentSource.in_conversation(root_source.conversation_id).count > 1
    has_quoted = root_source.child_content_sources.where(relationship_type: "quoted").exists? ||
                 root_source.parent_content_source&.relationship_type == "quoted"
    has_reposted = root_source.child_content_sources.where(relationship_type: "reposted").exists? ||
                   root_source.relationship_type == "reposted"

    if has_quoted && has_thread
      :quote_thread
    elsif has_reposted && has_thread
      :repost_thread
    elsif has_thread
      :thread
    elsif has_quoted
      :quote_thread
    elsif has_reposted
      :repost
    else
      :single
    end
  end

  def gather_related_sources
    # For non-tweets, just return the root source
    return [[root_source, :root]] unless root_source.tweet?

    sources = []

    # 1. Add root tweet
    sources << [root_source, :root]

    # 2. Add quoted content (what the root is quoting)
    if root_source.relationship_type == "quote" && root_source.parent_content_source
      add_quoted_chain(root_source.parent_content_source, sources)
    end

    # 2b. Add reposted content (what the root is reposting)
    if root_source.relationship_type == "reposted" && root_source.parent_content_source
      sources << [root_source.parent_content_source, :reposted]
      # Also add the reposted tweet's thread if it has one
      reposted = root_source.parent_content_source
      if reposted.conversation_id.present?
        thread_items = ContentSource.in_conversation(reposted.conversation_id)
          .thread_ordered
          .where.not(id: reposted.id)
        thread_items.each { |item| sources << [item, :thread_item] }
      end
    end

    # 3. Add content that quotes the root
    root_source.child_content_sources.where(relationship_type: "quoted").each do |quoted|
      sources << [quoted, :quoted]
    end

    # 3b. Add content that reposts the root (and its thread)
    root_source.child_content_sources.where(relationship_type: "reposted").each do |reposted|
      sources << [reposted, :reposted]

      # Also add the reposted tweet's thread if it has one
      if reposted.conversation_id.present?
        thread_items = ContentSource.in_conversation(reposted.conversation_id)
          .thread_ordered
          .where.not(id: reposted.id)
        thread_items.each { |item| sources << [item, :thread_item] }
      end
    end

    # 4. Add thread items (same conversation)
    if root_source.conversation_id.present?
      thread_items = ContentSource.in_conversation(root_source.conversation_id)
        .thread_ordered
        .where.not(id: root_source.id)

      thread_items.each do |item|
        sources << [item, :thread_item]
      end
    end

    # 5. Add linked articles (from all tweets in the bundle)
    tweet_ids = sources.select { |s, r| s.tweet? }.map { |s, _| s.id }
    linked_articles = ContentSource.joins(:tweet_links)
      .where(tweet_links: { tweet_id: tweet_ids })
      .where.not(source_type: :tweet)
      .distinct

    linked_articles.each do |article|
      sources << [article, :linked_article]
    end

    # Remove duplicates while preserving order
    seen_ids = Set.new
    sources.select do |(source, _)|
      if seen_ids.include?(source.id)
        false
      else
        seen_ids.add(source.id)
        true
      end
    end
  end

  def add_quoted_chain(source, sources, depth = 0)
    return if depth >= 3 || source.nil?

    sources << [source, :quoted]

    # If this quoted tweet also quotes something, follow the chain
    if source.parent_content_source && source.relationship_type == "quote"
      add_quoted_chain(source.parent_content_source, sources, depth + 1)
    end

    # Add thread for the quoted tweet
    if source.conversation_id.present?
      thread_items = ContentSource.in_conversation(source.conversation_id)
        .thread_ordered
        .where.not(id: source.id)

      thread_items.each do |item|
        sources << [item, :thread_item]
      end
    end
  end

  def build_metadata(sources_with_roles)
    tweet_count = sources_with_roles.count { |_, role| role != :linked_article }
    article_count = sources_with_roles.count { |_, role| role == :linked_article }
    thread_count = sources_with_roles.count { |_, role| role == :thread_item }

    {
      total_sources: sources_with_roles.length,
      tweet_count: tweet_count,
      article_count: article_count,
      thread_count: thread_count,
      authors: sources_with_roles.filter_map { |s, _| s.metadata&.dig("author_username") }.uniq
    }
  end
end
