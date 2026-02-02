class ContentMediaIndexer
  include GracefulShutdown
  include VerboseLogging

  def kill_file_name
    "media_indexer"
  end

  def initialize(verbose: false)
    @verbose = verbose
  end

  def index_all
    results = { processed: 0, errors: 0, by_type: Hash.new(0) }

    total = media_with_text.count
    log "[ContentMediaIndexer].index_all - #{total} media items to index" if @verbose

    media_with_text.find_each.with_index do |media, idx|
      return results if should_stop?

      begin
        log "[ContentMediaIndexer].index_all - [#{idx + 1}/#{total}] #{media.media_type} #{media.id}" if @verbose
        index_one(media)
        results[:processed] += 1
        results[:by_type][media.media_type] += 1
      rescue => e
        results[:errors] += 1
        log "[ContentMediaIndexer] ERROR on #{media.id}: #{e.message}"
      end
    end

    results
  end

  def index_one(media)
    return if media.extracted_text.blank?
    return if media.content_source_id.nil?

    # Clear existing chunks for this media
    media.content_chunks.delete_all

    # Chunk text
    chunks = chunk_text(media.extracted_text)
    return if chunks.empty?

    # Batch embed
    embeddings = EmbeddingService.embed_batch(chunks)

    # Create chunks
    chunks.each_with_index do |text, i|
      media.content_chunks.create!(
        content_source_id: media.content_source_id,
        chunk_text: text,
        chunk_position: i,
        embedding: embeddings[i],
        token_count: (text.length / 4.0).ceil,
        embedded_at: Time.current
      )
    end
  end

  private

  def media_with_text
    # Only index media from worthy sources (political content)
    ContentMedia.joins(:content_source)
                .where(content_sources: { garrylist_worthy: true })
                .where.not(extracted_text: [nil, ""])
                .where.not(content_source_id: nil)
  end

  def chunk_text(text)
    words = text.split
    chunks = []
    start_idx = 0
    chunk_size = AppConstants.chunk_size
    chunk_overlap = AppConstants.chunk_overlap

    while start_idx < words.length
      end_idx = [start_idx + chunk_size, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (chunk_size - chunk_overlap)
    end

    chunks
  end

  def log(message)
    puts message
  end
end
