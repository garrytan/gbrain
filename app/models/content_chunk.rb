class ContentChunk < ApplicationRecord
  belongs_to :content_source
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  # Search for similar chunks using vector similarity
  def self.search(query, limit: 5, weight_by_affinity: false)
    query_embedding = EmbeddingService.embed(query)
    return none if query_embedding.nil?

    chunks = nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .includes(:content_source)
      .limit(weight_by_affinity ? limit * 2 : limit)

    return chunks unless weight_by_affinity

    # Re-rank by affinity_score when requested
    chunks.to_a.sort_by do |chunk|
      score = chunk.content_source.affinity_score || 0
      [-score, chunk.neighbor_distance]  # Higher affinity first, then by similarity
    end.first(limit)
  end

  def to_s
    chunk_text.truncate(100)
  end
end
