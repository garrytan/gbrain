module ChatTools
  # Terminal tool for email response generation. When the LLM calls this,
  # the tool-calling loop captures the body and reasoning, and the result
  # is used to create the UserEmail response.
  #
  # This tool is NOT used in chat — only in ResponseGenerationService.
  class WriteReplyTool < BaseTool
    def self.name
      "write_reply"
    end

    def self.description
      "Submit your final reply to the member's email. Call this AFTER you've finished researching with other tools."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          body: {
            type: "string",
            description: "The reply body. Keep it short and natural. End with {{signoff}} on its own line."
          },
          reasoning: {
            type: "string",
            description: "Brief explanation of your response strategy (not shown to user)."
          },
          suggested_cc: {
            type: "array",
            items: { type: "string" },
            description: "Optional email addresses to CC. Use sparingly — only when redirecting to Forrest (forrest@garryslist.org) for truly eminent or strategic contacts."
          }
        },
        required: ["body", "reasoning"]
      }
    end

    def call(input)
      # The tool itself is a no-op — ResponseGenerationService extracts
      # the input (body + reasoning) from the tool_call_log after the loop.
      "Reply submitted."
    end
  end
end
