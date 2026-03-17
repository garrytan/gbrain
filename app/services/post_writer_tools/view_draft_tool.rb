module PostWriterTools
  class ViewDraftTool < BaseTool
    def self.name = "view_draft"

    def self.description
      "View the current post draft — title, subtitle, TLDR, and full body text. " \
      "Use this to read the actual content the admin is looking at."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      sc = post.structured_content || {}
      body = sc["body"] || ""
      word_count = body.split.length

      <<~RESULT
        ## #{post.title}
        **Subtitle:** #{post.subtitle}
        **TLDR:** #{sc["tldr"]}
        **Word count:** #{word_count}
        **Channels:** #{post.channels.map(&:name).join(", ")}
        **Generated:** #{post.generated_at&.strftime("%b %d, %Y %I:%M %p")}
        **Tier:** #{post.compute_generation_tier}

        ---

        #{body}
      RESULT
    end
  end
end
