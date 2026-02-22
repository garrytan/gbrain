module XThreadTools
  class GetStoryContextTool < BaseTool
    def self.name
      "get_story_context"
    end

    def self.description
      "Get related posts from the same story cluster as the current post. " \
      "Returns other articles in the same story (titles, TLDRs, URLs) and channel information. " \
      "Use this to understand the broader narrative and find related angles."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          post_id: { type: "integer", description: "The Post ID to find story context for" }
        },
        required: ["post_id"]
      }
    end

    def call(input)
      post_id = (input["post_id"] || input[:post_id]).to_i
      post = Post.find_by(id: post_id)
      return "Post ##{post_id} not found." unless post

      stories = post.stories.includes(:posts, :channels)
      return "No story cluster found for this post." if stories.empty?

      results = stories.map do |story|
        other_posts = story.posts.where.not(id: post_id).published
        channels = story.channels.pluck(:name).join(", ")

        post_summaries = other_posts.map do |p|
          tldr = p.tldr.to_s.truncate(200)
          url = "https://garryslist.org/posts/#{p.to_param}"
          "  - #{p.title}\n    TLDR: #{tldr}\n    #{url}"
        end

        "Story: #{story.title}\nChannels: #{channels}\nRelated posts:\n#{post_summaries.join("\n")}"
      end

      results.join("\n\n---\n\n")
    end
  end
end
