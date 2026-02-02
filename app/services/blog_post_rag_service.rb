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

    # Find by post_id first (handles slug changes), then by URL
    source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)
    source ||= ContentSource.find_or_initialize_by(source_url: post_url)

    # Check if content has changed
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
      title: @post.title,
      author: @post.author&.name || @post.author&.email_address,
      raw_content: content_text,
      content_hash: content_hash,
      metadata: build_metadata,
      last_fetched_at: Time.current,
      garrylist_worthy: true  # Blog posts are always worthy for RAG
    )
    source.save!

    # Attach featured_image as ContentMedia (for og:image cards in chat)
    attach_featured_image(source)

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

  def attach_featured_image(source)
    return unless @post.featured_image.attached?

    # Skip if we already have a featured image for this source
    return if source.content_media.exists?(metadata: { "featured_image" => true })

    # Create ContentMedia from the Post's featured_image blob
    blob = @post.featured_image.blob
    content_media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: rails_blob_url(blob),
      metadata: { "featured_image" => true, "source" => "blog_post_sync" }
    )

    # Attach the same blob to ContentMedia
    content_media.file.attach(blob)
    content_media.update!(s3_key: content_media.generate_s3_key)

    Rails.logger.info("BlogPostRagService: Attached featured image for post #{@post.id}")
  rescue => e
    Rails.logger.error("BlogPostRagService: Failed to attach featured image for post #{@post.id}: #{e.message}")
  end

  def rails_blob_url(blob)
    Rails.application.routes.url_helpers.rails_blob_url(blob, host: "garryslist.org")
  rescue
    "https://garryslist.org/posts/#{@post.slug}"
  end

  def extract_content
    # Get plain text from ActionText content
    text = @post.content.to_plain_text

    # Prepend title for better context
    "#{@post.title}\n\n#{text}"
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
end
