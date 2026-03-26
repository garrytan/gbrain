# Full body replacement escape hatch for the executing agent.
# Use this for broad rewrites where replace_text is awkward (multi-section edits).
# Higher cost (Opus outputs entire body) but eliminates ambiguity.
#
module PostWriterExecutionTools
  class WriteBodyTool < BaseTool
    def self.name = "write_body"

    def self.description
      "Replace the entire post body with new content. Use this for broad rewrites " \
      "that span multiple sections. Prefer replace_text for surgical edits — " \
      "write_body should be used only when replace_text would be awkward."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          body: {
            type: "string",
            description: "The complete new body text"
          }
        },
        required: ["body"]
      }
    end

    def call(input)
      new_body = input["body"]

      return "Error: body text is required." if new_body.blank?

      post.reload # Ensure fresh structured_content if another tool wrote earlier in this turn
      old_body = post.structured_content&.dig("body") || ""
      sc = (post.structured_content || {}).dup
      sc["body"] = new_body
      error = optimistic_update!(structured_content: sc)
      return error if error

      delta = new_body.split.length - old_body.split.length
      "Replaced entire body. #{old_body.split.length} → #{new_body.split.length} words (#{delta >= 0 ? "+" : ""}#{delta})."
    end
  end
end
