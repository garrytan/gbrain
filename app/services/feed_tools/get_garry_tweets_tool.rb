module FeedTools
  class GetGarryTweetsTool < BaseTool
    def self.name
      "get_garry_tweets"
    end

    def self.description
      "Get recent political tweets from @garrytan. Always call this first to ensure Garry's content is included in the feed."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          since_days: {
            type: "integer",
            description: "Days to look back (default 30)"
          },
          limit: {
            type: "integer",
            description: "Max tweets to return (default 20)"
          }
        }
      }
    end

    def call(input)
      since = (input["since_days"] || 30).days.ago
      limit = input["limit"] || 20

      garry = XAccount.find_by(username: "garrytan")
      return [] unless garry

      # Use the table alias 'root_content_source' consistently
      bundles = ContentBundle.joins("INNER JOIN content_sources ON content_sources.id = content_bundles.root_content_source_id")
        .where(content_sources: { source_type: :tweet })
        .where("content_sources.metadata->>'author_username' = ?", "garrytan")
        .where("content_sources.published_at > ?", since)
        .order("content_sources.published_at DESC")
        .limit(limit)
        .includes(:root_content_source)

      bundles.map { |b| bundle_to_hash(b) }
    end
  end
end
