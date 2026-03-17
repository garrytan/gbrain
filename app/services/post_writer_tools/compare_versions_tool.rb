module PostWriterTools
  class CompareVersionsTool < BaseTool
    def self.name = "compare_versions"

    def self.description
      "View the post's version history — shows previous drafts and what changed between them. " \
      "Use this when the admin asks about prior versions or what changed."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            description: "Max versions to show (default 5)"
          }
        },
        required: []
      }
    end

    def call(input)
      limit = (input["limit"] || 5).to_i.clamp(1, 10)
      versions = post.post_versions.order(created_at: :desc).limit(limit)

      return "No version history for this post." if versions.empty?

      versions.map do |v|
        body = v.structured_content&.dig("body") || ""
        word_count = body.split.length
        <<~VER
          **Version #{v.id}** — #{v.trigger || "unknown"} — #{v.created_at.strftime("%b %d, %Y %I:%M %p")}
          Title: #{v.structured_content&.dig("title") || "(none)"}
          Words: #{word_count}
        VER
      end.join("\n---\n\n")
    end
  end
end
