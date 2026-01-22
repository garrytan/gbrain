class ContentChunk < ApplicationRecord
  belongs_to :content_source
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  # Search for similar chunks using vector similarity
  def self.search(query, limit: 5)
    query_embedding = EmbeddingService.embed(query)
    return none if query_embedding.nil?

    nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .limit(limit)
      .includes(:content_source)
  end

  def to_s
    chunk_text.truncate(100)
  end
end
