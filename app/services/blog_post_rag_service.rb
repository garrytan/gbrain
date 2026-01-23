class BlogPostRagService
  CHUNK_SIZE = 300      # words
  CHUNK_OVERLAP = 50    # words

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

  def initialize(post)
    @post = post
  end

  def sync
    return :skipped unless @post.published?

    # Find or create content source for this post
    source = ContentSource.find_or_initialize_by(
      source_url: post_url
    )

    # Check if content has changed
    content_text = extract_content
    content_hash = Digest::SHA256.hexdigest(content_text)

    if source.persisted? && source.content_hash == content_hash
      Rails.logger.info("BlogPostRagService: Skipping unchanged post #{@post.id}")
      return :skipped
    end

    # Update source
    source.assign_attributes(
      source_type: :blog_post,
      title: @post.title,
      author: @post.author&.name || @post.author&.email_address,
      raw_content: content_text,
      content_hash: content_hash,
      last_fetched_at: Time.current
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
    source = ContentSource.find_by(source_url: post_url)
    if source
      source.destroy
      Rails.logger.info("BlogPostRagService: Removed post #{@post.id} from RAG")
      :removed
    else
      :not_found
    end
  end

  private

  def post_url
    # Use a consistent internal URL format for blog posts
    "garryslist://posts/#{@post.id}"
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
      end_idx = [start_idx + CHUNK_SIZE, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (CHUNK_SIZE - CHUNK_OVERLAP)
    end

    # Ensure at least one chunk even for short posts
    chunks.empty? ? [text] : chunks
  end

  def estimate_tokens(text)
    (text.length / 4.0).ceil
  end
end
