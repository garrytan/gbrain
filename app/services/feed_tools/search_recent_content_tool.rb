module FeedTools
  class SearchRecentContentTool < BaseTool
    def self.name
      "search_recent_content"
    end

    def self.description
      "Search recent tweets and articles by topic using semantic search. Use this to find content matching specific interests or topics."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query describing the topic to find"
          },
          since_days: {
            type: "integer",
            description: "Days to look back (default 180 - political content stays relevant longer)"
          },
          limit: {
            type: "integer",
            description: "Max results to return (default 15)"
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"]
      since = (input["since_days"] || 180).days.ago
      limit = input["limit"] || 15

      # Search for matching chunks
      chunks = ContentChunk.search(query, limit: limit * 2, weight_by_affinity: true)

      # Filter by recency and get unique content sources
      recent_source_ids = chunks
        .map(&:content_source)
        .select { |s| s.published_at.present? && s.published_at > since }
        .map(&:id)
        .uniq
        .first(limit)

      # Get bundles for these sources
      bundles = ContentBundle.where(root_content_source_id: recent_source_ids)
        .includes(:root_content_source)

      bundles.map { |b| bundle_to_hash(b) }
    end
  end
end
