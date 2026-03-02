# Shared concern for parsing LLM JSON responses
# Handles markdown code block stripping and JSON parsing
#
# Usage:
#   class MyService
#     include LlmResponseParser
#
#     def process_response(content)
#       result = parse_llm_json(content)
#       # result is parsed hash or default value on failure
#     end
#
#     # Or use as class method:
#     def self.class_method_example(content)
#       LlmResponseParser.parse_json(content)
#     end
#   end
module LlmResponseParser
  extend ActiveSupport::Concern

  # Module-level method for use outside of instances
  def self.parse_json(content, default: {}, symbolize_keys: true)
    return default if content.blank?

    json_str = content
      .gsub(/\A```json\s*/i, "")
      .gsub(/\A```\s*/i, "")
      .gsub(/\s*```\z/i, "")
      .strip

    JSON.parse(json_str, symbolize_names: symbolize_keys)
  rescue JSON::ParserError => e
    Rails.logger.error("[LlmResponseParser] JSON parse failed: #{e.message}") if defined?(Rails)
    default
  end

  # Parse JSON from LLM response, handling markdown code blocks
  # @param content [String] raw LLM response content
  # @param default [Object] value to return on parse failure (default: {})
  # @param symbolize_keys [Boolean] whether to symbolize hash keys (default: true)
  # @return [Hash, Array, Object] parsed JSON or default value
  def parse_llm_json(content, default: {}, symbolize_keys: true)
    return default if content.blank?

    # Strip markdown code block wrappers
    json_str = strip_markdown_code_block(content)

    JSON.parse(json_str, symbolize_names: symbolize_keys)
  rescue JSON::ParserError => e
    log_parse_error(content, e) if respond_to?(:log_parse_error, true)
    Rails.logger.error("[LlmResponseParser] JSON parse failed: #{e.message}") if defined?(Rails)
    default
  end

  # Extract a JSON object or array from LLM response that may contain
  # surrounding text, markdown fences, or trailing delimiters.
  #
  # Extraction strategy:
  #   1. Strip markdown fences, try direct parse (fast path)
  #   2. Find first '{' or '[', try parsing from there to end-of-string
  #   3. Progressively trim trailing delimiters (LLMs leak extra }, ]])
  #
  # @param content [String] raw LLM response content
  # @param default [Object] value to return on parse failure (default: {})
  # @return [Hash, Array, Object] parsed JSON or default value
  def extract_json_object(content, default: {})
    return default if content.blank?

    stripped = strip_markdown_code_block(content)

    # Fast path: content is already valid JSON
    begin
      return JSON.parse(stripped)
    rescue JSON::ParserError
      # continue to extraction
    end

    # Find the first JSON delimiter
    obj_idx = stripped.index("{")
    arr_idx = stripped.index("[")
    return default if obj_idx.nil? && arr_idx.nil?

    # Determine which delimiter comes first
    if arr_idx && (obj_idx.nil? || arr_idx < obj_idx)
      try_extract(stripped, "[", "]") || default
    else
      try_extract(stripped, "{", "}") || default
    end
  end

  # Parse JSON and extract specific fields with type coercion
  # @param content [String] raw LLM response content
  # @param fields [Hash] field definitions { name: { type: :integer, default: 0 } }
  # @return [Hash] extracted and coerced fields
  def parse_llm_json_fields(content, fields)
    parsed = parse_llm_json(content, default: nil)
    return fields.transform_values { |f| f[:default] } if parsed.nil?

    result = {}
    fields.each do |name, config|
      raw_value = parsed[name] || parsed[name.to_s]
      result[name] = coerce_field_value(raw_value, config[:type], config[:default])
    end
    result
  end

  private

  # Strip markdown code block wrappers from content
  # Handles ```json, ```, and leading/trailing whitespace
  def strip_markdown_code_block(content)
    content
      .gsub(/\A```json\s*/i, "")  # Opening ```json
      .gsub(/\A```\s*/i, "")       # Opening ``` (no language)
      .gsub(/\s*```\z/i, "")       # Closing ```
      .strip
  end

  # Try extracting JSON from first occurrence of open_delim.
  # Attempt 1: from delimiter to end of string.
  # Attempt 2: progressively trim trailing close delimiters (LLMs leak extra }, ]]).
  def try_extract(str, open_delim, close_delim)
    start_idx = str.index(open_delim)
    return nil unless start_idx

    # Try 1: from first delimiter to end of string
    candidate = str[start_idx..]
    begin
      JSON.parse(candidate)
    rescue JSON::ParserError
      # Try 2: progressively trim trailing close delimiters
      trimmed = candidate.rstrip
      3.times do
        break unless trimmed.end_with?(close_delim)
        trimmed = trimmed[0..-2].rstrip
        begin
          return JSON.parse(trimmed)
        rescue JSON::ParserError
          next
        end
      end
      nil
    end
  end

  # Coerce value to expected type
  def coerce_field_value(value, type, default)
    return default if value.nil?

    case type
    when :integer
      value.to_i
    when :float
      value.to_f
    when :string
      value.to_s
    when :boolean
      value == true || value == "true"
    when :array
      Array(value)
    else
      value
    end
  rescue StandardError
    default
  end
end
