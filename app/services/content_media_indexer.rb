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
    return if media.content_chunks.any?  # Skip if already indexed

    # Clear existing chunks for this media (safety for re-index path)
    media.content_chunks.delete_all

    # Chunk text
    chunks = ContentChunk.chunk_text(media.extracted_text)
    chunks.reject! { |text| (text.length / 4.0).ceil < ContentChunk::MIN_CHUNK_TOKENS }
    return if chunks.empty?

    # Embed with contextual header from parent source
    header = media.content_source&.chunk_header
    texts_for_embedding = chunks.map { |text| header.present? ? "#{header}\n\n#{text}" : text }
    embeddings = EmbeddingService.embed_batch(texts_for_embedding)

    # Create chunks (store original text, not header-prepended)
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

  def log(message)
    puts message
  end
end
