module FeedTools
  class GetRecentBlogPostsTool < BaseTool
    def self.name
      "get_recent_blog_posts"
    end

    def self.description
      "Get recent Garry's List blog posts. Use this to fill gaps when there isn't enough recent social content."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            description: "Max posts to return (default 5)"
          }
        }
      }
    end

    def call(input)
      limit = input["limit"] || 5

      Post.published.public_posts.by_published_at.limit(limit).map do |post|
        {
          type: "blog_post",
          post_id: post.id,
          title: post.title,
          excerpt: post.content.to_plain_text.truncate(200),
          url: "/posts/#{post.slug || post.id}",
          published_at: post.published_at&.iso8601
        }
      end
    end
  end
end
