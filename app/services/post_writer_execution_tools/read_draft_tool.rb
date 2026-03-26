# Returns the current post draft content for the executing agent.
# Read-only — used by the agent to see what it's editing before making changes.
#
module PostWriterExecutionTools
  class ReadDraftTool < BaseTool
    def self.name = "read_draft"

    def self.description
      "Read the current post draft — title, subtitle, TLDR, and full body text. " \
      "Call this first to see the content before making changes."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      sc = post.structured_content || {}
      body = sc["body"] || ""

      <<~RESULT
        **Title:** #{post.title}
        **Subtitle:** #{post.subtitle}
        **TLDR:** #{sc["tldr"]}
        **Word count:** #{body.split.length}

        ---

        #{body}
      RESULT
    end
  end
end
