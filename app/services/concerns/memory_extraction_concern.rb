module MemoryExtractionConcern
  extend ActiveSupport::Concern

  private

  # Parse LLM response text containing a JSON array.
  # Handles: markdown code fences, embedded arrays, malformed JSON, missing arrays.
  # Returns: parsed Array or empty Array.
  def parse_memory_json(response_text)
    text = response_text.to_s
    text = text.gsub(/```(?:json)?\s*\n?/i, "")
    match = text.match(/\[.*\]/m)
    return [] unless match
    JSON.parse(match[0])
  rescue JSON::ParserError
    []
  end

  # Create UserMemory records from extracted JSON data.
  # Handles: blank content, invalid categories, confidence clamping.
  # Returns: array of created UserMemory records.
  def create_memories_for(user, extracted_data, source_context:, default_confidence: 60)
    extracted_data.filter_map do |data|
      content = data["content"]
      next if content.blank?

      category = data["category"]
      category = "personal" unless UserMemory::CATEGORIES.include?(category)

      user.memories.create!(
        memory_type: "fact",
        category: category,
        content: content,
        confidence: (data["confidence"] || default_confidence).to_i.clamp(0, 100),
        source_context: source_context
      )
    rescue ActiveRecord::RecordInvalid => e
      Rails.logger.warn "[MemoryExtractionConcern] Invalid memory: #{e.message}"
      nil
    end
  end
end
