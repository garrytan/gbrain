class BlogPostRagService
  def self.sync_all
    results = { synced: 0, skipped: 0, failed: 0 }

    Post.published.find_each do |post|
      result = new(post).sync
      case result
      when :synced then results[:synced] += 1
      when :skipped then results[:skipped] += 1
      when :failed then results[:failed] += 1
      end
    end

    results
  end

  def self.sync_post(post)
    new(post).sync
  end

  def initialize(post, cached_slug: nil)
    @post = post
    @cached_slug = cached_slug
  end

  def sync(force_rebuild: false)
    return :skipped unless @post.published?

    # Find by post_id first (handles slug changes)
    source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)

    # If not found by post_id, look for any source with this URL
    # This handles:
    # 1. New posts (no existing source)
    # 2. Legacy sources missing metadata (created before post_id was stored)
    # 3. Orphaned sources (post was deleted and slug reused)
    unless source
      existing_by_url = ContentSource.find_by(source_url: post_url)
      if existing_by_url
        # Take ownership of existing source (update its metadata)
        source = existing_by_url
        Rails.logger.info("BlogPostRagService: Taking ownership of existing ContentSource##{source.id} for post #{@post.id}")
      else
        # Also check legacy URL format
        existing_by_legacy = ContentSource.find_by(source_url: legacy_post_url)
        source = existing_by_legacy || ContentSource.new(source_url: post_url)
      end
    end

    # Check if content has changed
    body_text = post_body_text
    return :skipped if body_text.blank?  # Skip posts with no body content

    content_text = extract_content

    content_hash = Digest::SHA256.hexdigest(content_text)

    if !force_rebuild && source.persisted? && source.content_hash == content_hash
      Rails.logger.info("BlogPostRagService: Skipping unchanged post #{@post.id}")
      return :skipped
    end

    # Update source with metadata (source_url updates handle slug changes)
    source.assign_attributes(
      source_url: post_url,
      source_type: :blog_post,
      publication_id: garryslist_publication_id,
      title: @post.title,
      author: @post.byline_text || @post.author&.name || @post.author&.email_address,
      raw_content: content_text,
      content_hash: content_hash,
      metadata: build_metadata,
      last_fetched_at: Time.current,
      garrylist_worthy: true  # Blog posts are always worthy for RAG
    )
    source.save!

    # Clear and recreate chunks
    source.content_chunks.destroy_all

    chunks = chunk_text(content_text)
    embeddings = EmbeddingService.embed_batch(chunks)

    chunks.each_with_index do |text, position|
      source.content_chunks.create!(
        chunk_text: text,
        chunk_position: position,
        embedding: embeddings[position],
        token_count: estimate_tokens(text),
        embedded_at: Time.current
      )
    end

    source.update!(last_embedded_at: Time.current)

    Rails.logger.info("BlogPostRagService: Synced post #{@post.id} - #{@post.title}")
    :synced
  rescue => e
    Rails.logger.error("BlogPostRagService error for post #{@post.id}: #{e.message}")
    :failed
  end

  # Remove a post from RAG (when unpublished or deleted)
  def remove
    # Check both old internal URL format and new real URL format
    source = ContentSource.find_by(source_url: post_url) ||
             ContentSource.find_by(source_url: legacy_post_url)
    if source
      # Destroy any bundles referencing this source (they're auto-generated for blog posts)
      ContentBundle.where(root_content_source_id: source.id).destroy_all
      source.destroy
      Rails.logger.info("BlogPostRagService: Removed post #{@post.id} from RAG")
      :removed
    else
      :not_found
    end
  end

  private

  def post_url
    # Use cached slug if available (for destruction callbacks), otherwise get current slug
    slug = @cached_slug || @post.slug
    # Use real public URL for blog posts
    "https://garryslist.org/posts/#{slug}"
  end

  def legacy_post_url
    # Old internal URL format for backward compatibility during migration
    "garryslist://posts/#{@post.id}"
  end

  def build_metadata
    {
      "subtitle" => @post.subtitle,
      "post_id" => @post.id,
      "slug" => @post.slug,
      "published_at" => @post.published_at&.iso8601
    }.compact
  end

  def extract_content
    "#{@post.title}\n\n#{post_body_text}"
  end

  def post_body_text
    @post.body.presence || @post.content&.to_plain_text
  end

  def chunk_text(text)
    words = text.split
    chunks = []
    start_idx = 0

    while start_idx < words.length
      end_idx = [start_idx + AppConstants.chunk_size, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (AppConstants.chunk_size - AppConstants.chunk_overlap)
    end

    # Ensure at least one chunk even for short posts
    chunks.empty? ? [text] : chunks
  end

  def estimate_tokens(text)
    (text.length / 4.0).ceil
  end

  def garryslist_publication_id
    @garryslist_publication_id ||= Publication.find_by(slug: "garryslist")&.id
  end
end
