module XThreadTools
  class SearchXPostsTool < BaseTool
    def self.name
      "search_x_posts"
    end

    def self.description
      "Search the cached database of 31K+ @garrytan tweets by keyword, channel, or engagement. " \
      "Returns tweet text, likes, retweets, date, and URL. Use this to find specific past tweets " \
      "or high-engagement content on a topic."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Keyword search in tweet text" },
          channel: { type: "string", description: "Filter by channel name (e.g., 'housing', 'tech')" },
          min_likes: { type: "integer", description: "Minimum like count filter" },
          limit: { type: "integer", description: "Max results (1-20, default 5)" }
        },
        required: ["query"]
      }
    end

    def call(input)
      query = input["query"] || input[:query]
      return "Please provide a search query." if query.blank?

      limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 20)
      min_likes = (input["min_likes"] || input[:min_likes])&.to_i
      channel_name = input["channel"] || input[:channel]

      garry = XAccount.find_by(username: "garrytan")
      return "Garry's X account not found in database." unless garry

      scope = XPost.where(x_account_id: garry.id)
        .where("text ILIKE ?", "%#{query}%")
        .order(Arel.sql("(metrics->>'like_count')::int DESC NULLS LAST"))

      if min_likes.present?
        scope = scope.where("(metrics->>'like_count')::int >= ?", min_likes)
      end

      if channel_name.present?
        channel = Channel.find_by("name ILIKE ?", channel_name)
        scope = scope.where(channel_id: channel.id) if channel
      end

      posts = scope.limit(limit)
      return "No tweets found matching: #{query}" if posts.empty?

      results = posts.map do |xp|
        likes = xp.metrics&.dig("like_count") || 0
        rts = xp.metrics&.dig("retweet_count") || 0
        date = xp.tweeted_at&.strftime("%Y-%m-%d")
        url = "https://x.com/garrytan/status/#{xp.tweet_id}"
        "---\n#{xp.text.truncate(300)}\n#{likes} likes, #{rts} RTs | #{date}\n#{url}"
      end

      "Found #{posts.length} tweet(s):\n\n#{results.join("\n\n")}"
    end
  end
end
