class ContentIngestionService
  def initialize(source)
    @source = source
  end

  # Ingest content for RAG search: chunk text and create embeddings.
  #
  # Flow:
  #   ingest()
  #     ├─ return false if raw_content blank
  #     ├─ return false if NOT garrylist_worthy (worthiness guard)
  #     ├─ compute new_hash = SHA256(raw_content)
  #     ├─ if content_hash matches AND chunks exist → return true (skip)
  #     ├─ destroy old chunks
  #     ├─ chunk text → embed batch → create chunks
  #     └─ update content_hash + last_embedded_at
  #
  def ingest
    # 1. Fetch content if not present
    fetch_content if @source.raw_content.blank?

    if @source.raw_content.blank?
      rag_debug "raw_content blank after fetch attempt, skipping"
      return false
    end

    # 2. Worthiness guard — only chunk content that's politically relevant
    if @source.respond_to?(:garrylist_worthy?) && !@source.garrylist_worthy?
      rag_debug "not worthy (garrylist_worthy=#{@source.garrylist_worthy?}), skipping"
      return false
    end

    # 3. Content-hash change detection — skip if unchanged
    new_hash = Digest::SHA256.hexdigest(@source.raw_content)
    if @source.content_hash == new_hash && @source.content_chunks.any?
      rag_debug "unchanged (hash=#{new_hash[0..7]}..., chunks=#{@source.content_chunks.count}), skipping"
      return true
    end

    rag_debug "content changed or no chunks (old_hash=#{@source.content_hash&.slice(0, 8)}, new_hash=#{new_hash[0..7]}, chunks=#{@source.content_chunks.count})"

    # 4. Archive screenshot
    archive_screenshot

    # 5. Clear existing chunks (only after confirming content changed)
    old_count = @source.content_chunks.count
    @source.content_chunks.destroy_all
    rag_debug "destroyed #{old_count} old chunks" if old_count > 0

    # 6. Chunk and embed
    chunks = ContentChunk.chunk_text(@source.raw_content)
    rag_debug "chunked into #{chunks.size} pieces (raw_content=#{@source.raw_content.length} chars)"

    # 7. Batch embed for efficiency
    embeddings = EmbeddingService.embed_batch(chunks)
    rag_debug "embed_batch returned #{embeddings.size} embeddings"

    if embeddings.empty? && chunks.any?
      Rails.logger.error("[ContentIngestionService] #{source_tag} embed_batch returned EMPTY for #{chunks.size} chunks — source will have no searchable content")
    end

    # 8. Create chunks with embeddings
    created = 0
    chunks.each_with_index do |text, position|
      @source.content_chunks.create!(
        chunk_text: text,
        chunk_position: position,
        embedding: embeddings[position],
        token_count: estimate_tokens(text),
        embedded_at: Time.current
      )
      created += 1
    end

    @source.update!(content_hash: new_hash, last_embedded_at: Time.current)
    rag_debug "success: #{created} chunks created, content_hash=#{new_hash[0..7]}..."
    true
  rescue => e
    Rails.logger.error("[ContentIngestionService] #{source_tag}: #{e.class}: #{e.message}")
    Rails.logger.error(e.backtrace.first(5).join("\n")) if e.backtrace
    raise # Let caller (ChunkContentJob) handle retry
  end

  # Class method to ingest multiple sources
  def self.ingest_all(sources)
    results = { success: 0, failed: 0 }
    sources.each do |source|
      if new(source).ingest
        results[:success] += 1
      else
        results[:failed] += 1
      end
    rescue => e
      Rails.logger.error("[ContentIngestionService] ingest_all failed for #{source.class}##{source.id}: #{e.class}: #{e.message}")
      results[:failed] += 1
    end
    results
  end

  # Create source from URL and ingest
  def self.ingest_url(url, source_type:, title: nil, author: nil)
    source = ContentSource.find_or_initialize_by(source_url: url)
    source.source_type = source_type
    source.title = title if title
    source.author = author if author
    source.save!

    new(source).ingest
    source
  end

  private

  def fetch_content
    response = HTTP.follow.get(@source.source_url)

    if response.status.success?
      # Parse HTML and extract text
      html = Nokogiri::HTML(response.body.to_s)

      # Remove script and style elements
      html.css("script, style, nav, footer, header").remove

      # Try to find main content
      main_content = html.at_css("article, main, .content, .post-content, .entry-content")
      text_element = main_content || html.at_css("body")

      raw_text = text_element&.text&.gsub(/\s+/, " ")&.strip
      content_hash = Digest::SHA256.hexdigest(raw_text.to_s)

      @source.update!(
        raw_content: raw_text,
        content_hash: content_hash,
        last_fetched_at: Time.current,
        title: @source.title || html.at_css("title")&.text&.strip
      )
    end
  rescue => e
    Rails.logger.error("Failed to fetch #{@source.source_url}: #{e.message}")
  end

  def archive_screenshot
    return unless screenshot_api_configured?

    screenshot_url = build_screenshot_url(@source.source_url)
    response = HTTP.get(screenshot_url)

    if response.status.success?
      @source.archived_screenshot.attach(
        io: StringIO.new(response.body.to_s),
        filename: "#{@source.id}_archive.webp",
        content_type: "image/webp"
      )
    end
  rescue => e
    Rails.logger.warn("Screenshot archival failed for #{@source.source_url}: #{e.message}")
  end

  def screenshot_api_configured?
    Rails.application.credentials.dig(:screenshotone, :api_key).present?
  end

  def build_screenshot_url(url)
    params = {
      url: url,
      format: "webp",
      full_page: true,
      access_key: Rails.application.credentials.dig(:screenshotone, :api_key)
    }
    "https://api.screenshotone.com/take?#{params.to_query}"
  end

  def estimate_tokens(text)
    (text.length / 4.0).ceil
  end

  def source_tag
    "#{@source.class.name}##{@source.id}"
  end

  def rag_debug(msg)
    return unless ENV["RAG_DEBUG"]
    Rails.logger.info("[ContentIngestionService] #{source_tag} #{msg}")
  end
end
