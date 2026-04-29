# ContentBundleBuilder - Creates bundles for feedable content
#
# For tweets: Bundles are now built during ThreadIngestionService recursion.
# This class handles:
#   1. Non-tweet content (articles, blog posts) - simple single bundles
#   2. Legacy compatibility - finding existing bundles
#   3. Rebuilding bundles if needed (updates metadata)
#
class ContentBundleBuilder
  # Content that can be a bundle root: tweets + all article types
  FEEDABLE_SOURCE_TYPES = (%w[tweet] + ContentSource::ARTICLE_TYPES).freeze

  attr_reader :root_source, :newsroom

  # newsroom: defaults to the root source's newsroom. Per-newsroom independent
  # pipelines: every bundle belongs to exactly one newsroom, and the bundle's
  # newsroom must match its root's newsroom (consistency invariant enforced
  # by the BackfillContentBundlesNewsroom migration).
  def initialize(root_source, newsroom: nil)
    @root_source = root_source
    @newsroom = newsroom || root_source&.newsroom
  end

  # Build or find a ContentBundle for any feedable content
  def build
    return nil unless feedable_source?

    # Check if bundle already exists with this source as root
    existing = find_existing_bundle
    return existing if existing

    # For tweets: bundles should be created by ThreadIngestionService
    # Only create simple bundles for non-tweet content here
    if root_source.tweet?
      # Check if this source is already part of another bundle
      if ContentBundleItem.exists?(content_source_id: root_source.id)
        Rails.logger.info "[ContentBundleBuilder] Source #{root_source.id} already in another bundle"
        return nil
      end

      # For thread tweets, redirect to thread root
      if root_source.conversation_id.present?
        thread_root = find_thread_root
        if thread_root && thread_root.id != root_source.id
          Rails.logger.info "[ContentBundleBuilder] Redirecting to thread root #{thread_root.id}"
          return ContentBundleBuilder.new(thread_root).build
        end
      end

      # Create single bundle for standalone tweet
      create_bundle(:single)
    else
      # Non-tweet content: simple single bundle
      create_bundle(:single)
    end
  end

  # Rebuild an existing bundle's metadata (for when content changes)
  def self.rebuild_metadata(bundle)
    sources_with_roles = bundle.content_bundle_items.map { |i| [i.content_source, i.role.to_sym] }

    bundle.update!(
      metadata: build_metadata(sources_with_roles),
      display_headline: bundle.root_content_source.title,
      primary_author: extract_author(bundle.root_content_source)
    )

    # Regenerate formatted context
    bundle.formatted_context_for_ai if bundle.root_content_source.tweet? && bundle.has_context?

    bundle
  end

  private

  def feedable_source?
    root_source.source_type.in?(FEEDABLE_SOURCE_TYPES)
  end

  def find_existing_bundle
    ContentBundle.joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: root_source.id, role: :root })
      .first
  end

  def find_thread_root
    return nil unless root_source.conversation_id.present?

    ContentSource.where(conversation_id: root_source.conversation_id)
                 .where(source_type: :tweet)
                 .order(thread_position: :asc)
                 .first
  end

  def create_bundle(bundle_type)
    bundle = ContentBundle.create!(
      newsroom: @newsroom,
      root_content_source: root_source,
      bundle_type: bundle_type,
      metadata: self.class.build_metadata([[root_source, :root]]),
      feed_eligible: true,
      display_headline: root_source.title,
      primary_author: self.class.extract_author(root_source),
      published_at: root_source.published_at
    )

    # Add root as the only item
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: root_source,
      position: 0,
      role: :root
    )

    bundle
  end

  def self.extract_author(source)
    if source.tweet?
      source.metadata&.dig("author_username")
    else
      source.author || source.metadata&.dig("author")
    end
  end

  def self.build_metadata(sources_with_roles)
    tweet_count = sources_with_roles.count { |_, role| role != :linked_article }
    article_count = sources_with_roles.count { |_, role| role == :linked_article }
    thread_count = sources_with_roles.count { |_, role| role.to_s.include?("thread") }

    {
      total_sources: sources_with_roles.length,
      tweet_count: tweet_count,
      article_count: article_count,
      thread_count: thread_count,
      authors: sources_with_roles.filter_map { |s, _| s.metadata&.dig("author_username") }.uniq
    }
  end
end
