class ContentChunk < ApplicationRecord
  belongs_to :content_source
  belongs_to :content_media, optional: true
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  # Split text into overlapping chunks for RAG embedding.
  # Shared by ContentIngestionService, ContentMediaIndexer, and BlogPostRagService.
  def self.chunk_text(text)
    words = text.split
    chunks = []
    start_idx = 0
    while start_idx < words.length
      end_idx = [start_idx + AppConstants.chunk_size, words.length].min
      chunks << words[start_idx...end_idx].join(" ")
      start_idx += (AppConstants.chunk_size - AppConstants.chunk_overlap)
    end
    chunks
  end

  # Search for similar chunks using vector similarity.
  #
  #   search(query, embedding:, source_scope:)
  #     │
  #     ├─ embed query (or use pre-computed embedding:)
  #     ├─ optional: constrain to source_scope (ActiveRecord relation)
  #     ├─ nearest_neighbors (fetch extra for filtering headroom)
  #     │
  #     ├─ FILTER: distance <= threshold (1.0 cosine, permissive)
  #     ├─ FILTER: non-published blog posts
  #     ├─ DEDUP:  group by content_source_id, keep closest
  #     ├─ LOG:    distances for tuning telemetry
  #     │
  #     ├─ optional: re-rank by affinity_score
  #     └─ return first(limit)
  #
  def self.search(query = nil, embedding: nil, limit: 5, weight_by_affinity: false, source_scope: nil, exclude_source_ids: nil)
    query_embedding = embedding || EmbeddingService.embed(query)
    return none if query_embedding.nil?

    threshold = AppConstants.rag_distance_threshold

    # Fetch extra to account for filtering, dedup, and threshold
    fetch_limit = (weight_by_affinity ? limit * 3 : limit) * 3

    base = if source_scope
      where(content_source_id: source_scope.select(:id))
    else
      all
    end

    chunks = base.nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .includes(content_source: [:organization, { publication: :organization }])
      .limit(fetch_limit)

    results = chunks.to_a

    # Log distances for threshold tuning
    if results.any?
      distances = results.map(&:neighbor_distance)
      Rails.logger.info(
        "[RAG Search] query=#{query&.truncate(60) || '(embedding)'} " \
        "results=#{results.size} " \
        "scoped=#{source_scope ? 'yes' : 'no'} " \
        "distances=[#{distances.first(5).map { |d| d.round(4) }.join(', ')}] " \
        "min=#{distances.min&.round(4)} max=#{distances.max&.round(4)}"
      )
    end

    # Filter by distance threshold
    results.select! { |chunk| chunk.neighbor_distance <= threshold }

    # Exclude specific sources (e.g., bundle sources + self during research)
    if exclude_source_ids.present?
      exclude_set = Set.new(Array(exclude_source_ids))
      results.reject! { |chunk| exclude_set.include?(chunk.content_source_id) }
    end

    # Filter out non-published blog posts
    results.select! do |chunk|
      source = chunk.content_source
      if source.source_type == "blog_post"
        post_id = source.metadata&.dig("post_id")
        post_id && Post.find_by(id: post_id)&.published?
      else
        true
      end
    end

    # Deduplicate by content_source_id — keep closest chunk per source
    results = results
      .group_by(&:content_source_id)
      .values
      .map { |group| group.min_by(&:neighbor_distance) }
      .sort_by(&:neighbor_distance)

    return results.first(limit) unless weight_by_affinity

    # Re-rank by affinity_score when requested
    results.sort_by do |chunk|
      score = chunk.content_source.affinity_score || 0
      [-score, chunk.neighbor_distance]
    end.first(limit)
  end

  def to_s
    chunk_text.truncate(100)
  end
end
