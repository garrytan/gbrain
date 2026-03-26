# Updates a specific post field (title, subtitle, or tldr).
# Hardcoded field allowlist for security — LLM input cannot write arbitrary columns.
#
module PostWriterExecutionTools
  class WriteFieldTool < BaseTool
    ALLOWED_FIELDS = %w[title subtitle tldr].freeze
    FIELD_LIMITS = { "title" => 255, "subtitle" => 500, "tldr" => 1000 }.freeze

    def self.name = "write_field"

    def self.description
      "Update a post metadata field. Allowed fields: title (max 255 chars), subtitle (max 500 chars), tldr (max 1000 chars)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          field: {
            type: "string",
            enum: ALLOWED_FIELDS,
            description: "The field to update (title max 255, subtitle max 500, tldr max 1000)"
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

      max_length = FIELD_LIMITS[field]
      if max_length && value.length > max_length
        return "Error: #{field} is too long (#{value.length} chars, max #{max_length}). Please shorten it."
      end

      post.reload # Ensure fresh structured_content if another tool wrote earlier in this turn
      if field == "tldr"
        sc = (post.structured_content || {}).dup
        sc["tldr"] = value
        error = optimistic_update!(structured_content: sc)
        return error if error
      else
        error = optimistic_update!(field.to_sym => value)
        return error if error
      end

      "Updated #{field} to: #{value.truncate(100)}"
    end
  end
end
