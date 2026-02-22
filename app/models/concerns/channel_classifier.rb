# Shared infrastructure for classifying text into Channels via LLM.
# Extracted from XPostClassifierService so both XPost and ChatMessage
# classification can share channel loading, prompt formatting,
# fuzzy resolution, and JSON result parsing.
#
# Includers provide:
#   - system_prompt   → domain-specific LLM instructions
#   - classify_batch  → domain-specific message formatting
#
# This concern provides:
#   - load_channels!          → loads active channels + ignored channel
#   - channel_list_for_prompt → formats channels for LLM prompt
#   - resolve_channel(name)   → fuzzy match to Channel record
#   - parse_results(response, expected_count) → JSON array parsing
#   - CHANNEL_ALIASES         → common LLM mistakes → correct name
#
module ChannelClassifier
  extend ActiveSupport::Concern

  included do
    include LlmResponseParser
  end

  # Common LLM mistakes → correct channel name
  CHANNEL_ALIASES = {
    "ca_politicians" => "state_politicians",
    "california_politicians" => "state_politicians",
    "local_politicians" => "sf_politicians",
    "national_politicians" => "federal_politicians",
    "us_politicians" => "federal_politicians",
    "politics" => "ideas",
    "policy" => "ideas",
    "taxes" => "fiscal",
    "tax_policy" => "fiscal",
    "crime" => "public_safety",
    "safety" => "public_safety",
    "homeless" => "homelessness",
    "real_estate" => "housing",
    "zoning" => "housing",
    "tech" => "tech_regulation",
    "antitrust" => "tech_antitrust",
    "innovation" => "techno_optimism",
    "technology" => "techno_optimism",
    "tech_progress" => "techno_optimism",
    "progress" => "techno_optimism",
    "abundance" => "techno_optimism"
  }.freeze

  private

  def load_channels!
    @ignored_channel = Channel.find_or_create_ignored!
    @channels = Channel.active.where.not(name: "ignored").pluck(:name, :display_name, :id).map do |name, display, id|
      { name: name, display_name: display, id: id }
    end
  end

  def channel_list_for_prompt
    @channels.map { |c| "- #{c[:name]}: #{c[:display_name]}" }.join("\n")
  end

  # Resolve an LLM-returned channel name to a Channel record.
  # Returns nil for unclear (null from LLM), @ignored_channel for "ignored".
  def resolve_channel(channel_name)
    return nil if channel_name.nil?                     # unclear
    return @ignored_channel if channel_name == "ignored" # not political

    # Normalize the channel name
    normalized = channel_name.to_s.downcase.strip

    # Check aliases first
    if CHANNEL_ALIASES[normalized]
      normalized = CHANNEL_ALIASES[normalized]
      Rails.logger.info "[ChannelClassifier] Alias match: '#{channel_name}' -> '#{normalized}'"
    end

    # Find the real channel by name (exact match)
    ch = @channels.find { |c| c[:name] == normalized }
    return Channel.find(ch[:id]) if ch

    # Fuzzy fallback: try partial match
    ch = @channels.find { |c| c[:name].include?(normalized) || normalized.include?(c[:name]) }
    if ch
      Rails.logger.warn "[ChannelClassifier] Fuzzy channel match: '#{channel_name}' -> '#{ch[:name]}'"
      return Channel.find(ch[:id])
    end

    # Unknown channel name from LLM → treat as unclear
    Rails.logger.warn "[ChannelClassifier] Unknown channel name from LLM: '#{channel_name}' -> treating as unclear"
    nil
  end

  # Parse a JSON array response from the LLM, matching results by index.
  # Returns Array of size expected_count where each element is:
  #   { channel_name: String|nil, confidence: String, reasoning: String }
  # or nil for unmatched indices.
  def parse_results(response, expected_count)
    text = strip_markdown_code_block(response[:content] || "")
    json_match = text.match(/\[[\s\S]*\]/)
    return Array.new(expected_count) { nil } unless json_match

    parsed = JSON.parse(json_match[0])
    results = Array.new(expected_count)

    parsed.each do |item|
      idx = (item["index"] || 0) - 1
      next if idx < 0 || idx >= expected_count

      results[idx] = {
        channel_name: item["channel"],  # string, "ignored", or nil
        confidence: item["confidence"]&.to_s || "medium",
        reasoning: item["reasoning"]&.to_s || ""
      }
    end

    results
  rescue JSON::ParserError
    Array.new(expected_count) { nil }
  end
end
