class ContentIngestionService
  CHUNK_SIZE = 300      # words
  CHUNK_OVERLAP = 50    # words

  def initialize(source)
    @source = source
  end

  def ingest
    # 1. Fetch content if not present
    fetch_content if @source.raw_content.blank?

    return false if @source.raw_content.blank?

    # 2. Archive screenshot
    archive_screenshot

    # 3. Clear existing chunks
    @source.content_chunks.destroy_all

    # 4. Chunk and embed
    chunks = chunk_text(@source.raw_content)

    # 5. Batch embed for efficiency
    embeddings = EmbeddingService.embed_batch(chunks)

    # 6. Create chunks with embeddings
    chunks.each_with_index do |text, position|
      @source.content_chunks.create!(
        chunk_text: text,
        chunk_position: position,
        embedding: embeddings[position],
        token_count: estimate_tokens(text),
        embedded_at: Time.current
      )
    end

    @source.update!(last_embedded_at: Time.current)
    true
  rescue => e
    Rails.logger.error("ContentIngestionService error for #{@source.source_url}: #{e.message}")
    false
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

  def chunk_text(text)
    words = text.split
    chunks = []
    start_idx = 0

    while start_idx < words.length
      end_idx = [start_idx + CHUNK_SIZE, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (CHUNK_SIZE - CHUNK_OVERLAP)
    end

    chunks
  end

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
end
