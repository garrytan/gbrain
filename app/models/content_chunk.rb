class ContentChunk < ApplicationRecord
  belongs_to :content_source
  belongs_to :content_media, optional: true
  has_neighbors :embedding

  validates :chunk_text, presence: true

  scope :embedded, -> { where.not(embedding: nil) }
  scope :ordered, -> { order(:chunk_position) }

  # Search for similar chunks using vector similarity
  # Filters out chunks from non-published posts (draft, archived, rejected, hidden)
  def self.search(query, limit: 5, weight_by_affinity: false)
    query_embedding = EmbeddingService.embed(query)
    return none if query_embedding.nil?

    # Fetch extra to account for filtering out non-published posts
    fetch_limit = (weight_by_affinity ? limit * 2 : limit) * 2

    chunks = nearest_neighbors(:embedding, query_embedding, distance: "cosine")
      .includes(content_source: [:organization, { publication: :organization }])
      .limit(fetch_limit)

    # Filter to only include chunks from published posts
    # ContentSource with source_type "blog_post" stores post_id in metadata
    filtered_chunks = chunks.to_a.select do |chunk|
      source = chunk.content_source
      if source.source_type == "blog_post"
        post_id = source.metadata&.dig("post_id")
        if post_id
          post = Post.find_by(id: post_id)
          post&.published?
        else
          false
        end
      else
        # Non-blog content (tweets, articles) are always included
        true
      end
    end

    return filtered_chunks.first(limit) unless weight_by_affinity

    # Re-rank by affinity_score when requested
    filtered_chunks.sort_by do |chunk|
      score = chunk.content_source.affinity_score || 0
      [-score, chunk.neighbor_distance]  # Higher affinity first, then by similarity
    end.first(limit)
  end

  def to_s
    chunk_text.truncate(100)
  end
end
