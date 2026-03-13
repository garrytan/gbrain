# frozen_string_literal: true

# Robust JSON extraction from LLM output.
#
# Handles common LLM response patterns:
#   1. Markdown code fences: ```json { ... } ```
#   2. Raw JSON objects with surrounding text
#   3. Multiple JSON objects (extracts first complete one)
#
# Uses balanced brace matching instead of greedy regex to avoid
# matching from first { to last } across multiple objects.
#
module JsonExtractor
  def extract_json(content)
    return nil unless content.present?

    # Try 1: markdown code fence ```json ... ```
    if (fence_match = content.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/m))
      result = safe_parse(fence_match[1])
      return result if result
    end

    # Try 2: balanced brace matching (first complete JSON object)
    if (obj = extract_first_json_object(content))
      return safe_parse(obj)
    end

    nil
  end

  private

  def extract_first_json_object(text)
    start_idx = text.index("{")
    return nil unless start_idx

    depth = 0
    in_string = false
    escape_next = false

    (start_idx...text.length).each do |i|
      char = text[i]

      if escape_next
        escape_next = false
        next
      end

      if char == "\\" && in_string
        escape_next = true
        next
      end

      if char == '"'
        in_string = !in_string
        next
      end

      next if in_string

      depth += 1 if char == "{"
      depth -= 1 if char == "}"

      return text[start_idx..i] if depth == 0
    end

    nil
  end

  def safe_parse(json_str)
    parsed = JSON.parse(json_str)
    parsed.is_a?(Hash) ? parsed : nil
  rescue JSON::ParserError
    nil
  end
end
