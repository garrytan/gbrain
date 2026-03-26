# Updates a specific post field (title, subtitle, or tldr).
# Hardcoded field allowlist for security — LLM input cannot write arbitrary columns.
#
module PostWriterExecutionTools
  class WriteFieldTool < BaseTool
    ALLOWED_FIELDS = %w[title subtitle tldr].freeze

    def self.name = "write_field"

    def self.description
      "Update a post metadata field. Allowed fields: title, subtitle, tldr."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          field: {
            type: "string",
            enum: ALLOWED_FIELDS,
            description: "The field to update (title, subtitle, or tldr)"
          },
          value: {
            type: "string",
            description: "The new value for the field"
          }
        },
        required: ["field", "value"]
      }
    end

    def call(input)
      field = input["field"]
      value = input["value"]

      unless ALLOWED_FIELDS.include?(field)
        return "Error: Field '#{field}' is not allowed. Allowed fields: #{ALLOWED_FIELDS.join(", ")}"
      end

      post.reload # Ensure fresh structured_content if another tool wrote earlier in this turn
      if field == "tldr"
        sc = (post.structured_content || {}).dup
        sc["tldr"] = value
        post.update_column(:structured_content, sc)
      else
        post.update_column(field.to_sym, value)
      end

      post.reload
      "Updated #{field} to: #{value.truncate(100)}"
    end
  end
end
