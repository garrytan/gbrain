# Surgical text replacement tool for the executing agent.
# Finds exact text in the post body and replaces it with new text.
#
# Matching strategy: tries exact match first, then whitespace-normalized fallback.
# Returns clear errors if text not found or not unique.
#
module PostWriterExecutionTools
  class ReplaceTextTool < BaseTool
    def self.name = "replace_text"

    def self.description
      "Find exact text in the post body and replace it with new text. " \
      "The 'find' text must uniquely match one location in the body. " \
      "Call read_draft first to see the current content."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          find: {
            type: "string",
            description: "The exact text to find in the body. Must uniquely match one location."
          },
          replace: {
            type: "string",
            description: "The new text to replace it with. Use an empty string to delete the matched text."
          }
        },
        required: ["find", "replace"]
      }
    end

    def call(input)
      find = input["find"]
      replace = input["replace"]

      return "Error: 'find' text is required." if find.blank?
      return "Error: 'replace' parameter is required (use empty string to delete)." if replace.nil?

      post.reload # Ensure fresh structured_content if another tool wrote earlier in this turn
      body = post.structured_content&.dig("body") || ""

      # Try exact match first
      exact_count = body.scan(find).length

      if exact_count == 1
        new_body = body.sub(find) { replace }
        error = persist_body!(new_body)
        return error if error
        return "Replaced #{find.length} chars with #{replace.length} chars (delta: #{replace.length - find.length}). Body is now #{new_body.split.length} words."
      end

      if exact_count > 1
        return "Error: Text found #{exact_count} times. Provide a longer, more unique snippet to match exactly one location."
      end

      # Exact match failed — try whitespace-normalized fallback
      normalized_body = normalize_whitespace(body)
      normalized_find = normalize_whitespace(find)
      normalized_count = normalized_body.scan(normalized_find).length

      if normalized_count == 1
        # Find the position in normalized space, map back to original
        norm_start = normalized_body.index(normalized_find)
        original_range = map_normalized_position_to_original(body, normalized_body, norm_start, normalized_find.length)

        if original_range
          mapped_text = body[original_range]
          if normalize_whitespace(mapped_text) != normalized_find
            return "Error: Internal whitespace mapping verification failed. " \
                   "Expected '#{normalized_find.truncate(80)}' but mapped to " \
                   "'#{normalize_whitespace(mapped_text).truncate(80)}'. Use read_draft to see current content."
          end
          new_body = body[0...original_range.begin] + replace + body[original_range.end..]
          error = persist_body!(new_body)
          return error if error
          return "Replaced text (whitespace-normalized match). Body is now #{new_body.split.length} words. Note: original text had minor whitespace differences from your 'find' text."
        end
      end

      if normalized_count > 1
        return "Error: Text found #{normalized_count} times (after whitespace normalization). Provide a longer, more unique snippet."
      end

      body_preview = body.truncate(500)
      "Error: Text not found in body (tried exact and whitespace-normalized matching). " \
      "Current body starts with:\n#{body_preview}\n\nUse read_draft to see full content."
    end

    private

    def persist_body!(new_body)
      sc = (post.structured_content || {}).dup
      sc["body"] = new_body
      optimistic_update!(structured_content: sc)
    end

    def normalize_whitespace(text)
      text.gsub(/[[:space:]]+/, " ").strip
    end

    # Map a position in normalized text back to the original text
    def map_normalized_position_to_original(original, _normalized, norm_start, norm_length)
      # Walk through original text, tracking normalized position
      norm_pos = 0
      orig_start = nil
      orig_end = nil
      i = 0

      # Skip leading whitespace in the original (mirrors .strip in normalize_whitespace)
      i += 1 while i < original.length && original[i].match?(/[[:space:]]/)

      # Walk to the normalized start position
      while i < original.length && norm_pos < norm_start
        if original[i].match?(/[[:space:]]/)
          # Consume all whitespace, counts as one space in normalized
          j = i + 1
          j += 1 while j < original.length && original[j].match?(/[[:space:]]/)
          norm_pos += 1 # whitespace run = one space in normalized
          i = j
        else
          norm_pos += 1
          i += 1
        end
      end

      orig_start = i

      # Now find the end
      norm_matched = 0
      while i < original.length && norm_matched < norm_length
        if original[i].match?(/[[:space:]]/)
          j = i + 1
          j += 1 while j < original.length && original[j].match?(/[[:space:]]/)
          norm_matched += 1
          i = j
        else
          norm_matched += 1
          i += 1
        end
      end

      orig_end = i

      orig_start && orig_end ? (orig_start...orig_end) : nil
    end
  end
end
