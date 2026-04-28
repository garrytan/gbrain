# Ingests a meeting agenda from its agenda_url, parsing it into structured
# agenda items with summaries and channel classifications.
#
# Usage:
#   AgendaIngestionService.new(meeting, adapter: AnthropicAdapter.new(model: "claude-sonnet-4-6")).ingest!
#
class AgendaIngestionService
  include ChannelClassifier
  include LlmResponseParser

  def initialize(meeting, adapter: nil, force: false)
    @meeting = meeting
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    @force = force
  end

  def ingest!
    raise ArgumentError, "Meeting has no agenda_url" if @meeting.agenda_url.blank?

    if @force
      @meeting.meeting_agenda_items.destroy_all
      @meeting.update!(content_source: nil)
    elsif @meeting.meeting_agenda_items.any?
      Rails.logger.info "[AgendaIngestion] Meeting ##{@meeting.id} already has agenda items, skipping (use force: true to re-ingest)"
      return @meeting.meeting_agenda_items
    end

    source = fetch_content
    raw_items = parse_agenda(source)
    items_with_summaries = summarize_items(raw_items)
    classified_items = classify_items(items_with_summaries)
    persist_items(classified_items, source)
  end

  private

  def fetch_content
    # Use existing content source if already set (e.g., by MeetingDocumentIngestionService
    # which may have followed a PDF link from a thin HTML page).
    if @meeting.content_source.present? && @meeting.content_source.ai_readable_content.present?
      return @meeting.content_source
    end

    # Government meeting agendas are Bay Area civic content — GL territory.
    source = UrlContentFetcher.fetch(@meeting.agenda_url, verbose: true, newsroom: Newsroom.default)
    @meeting.update!(content_source: source)
    source
  end

  def parse_agenda(source)
    content = source.ai_readable_content
    raise "No readable content extracted from agenda" if content.blank?

    # Large agendas (>20k chars) overwhelm the LLM and produce truncated JSON.
    # Truncate to first 20k chars — still captures all substantive agenda items.
    # The tail is usually procedural (petitions, communications, committee lists).
    truncated = content.truncate(20_000, omission: "\n\n[...remainder truncated]")

    response = @adapter.chat(
      system: parse_system_prompt,
      messages: [{ role: "user", content: "Parse the following government meeting agenda into structured items:\n\n#{truncated}" }],
      max_tokens: 4096
    )

    parsed = parse_llm_json(response[:content], default: [], symbolize_keys: true)

    unless parsed.is_a?(Array) && parsed.any?
      Rails.logger.warn("[AgendaIngestion] Empty parse result for Meeting##{@meeting.id}. " \
        "Content length: #{content.length}, truncated to: #{truncated.length}. " \
        "LLM response (first 500): #{response[:content].to_s.truncate(500)}")
      raise "Failed to parse agenda items from LLM response"
    end

    parsed
  end

  def summarize_items(raw_items)
    items_text = raw_items.each_with_index.map { |item, i|
      "#{i + 1}. #{item[:title]}: #{item[:description]}"
    }.join("\n")

    response = @adapter.chat(
      system: summarize_system_prompt,
      messages: [{ role: "user", content: "Generate plain-English summaries for each agenda item:\n\n#{items_text}" }],
      max_tokens: 4096
    )

    summaries = parse_llm_json(response[:content], default: [], symbolize_keys: true)

    raw_items.each_with_index do |item, i|
      summary_entry = summaries.is_a?(Array) ? summaries[i] : nil
      item[:summary] = summary_entry&.dig(:summary) || summary_entry&.dig(:text) || ""
    end

    raw_items
  end

  def classify_items(items)
    load_channels!

    items_text = items.each_with_index.map { |item, i|
      "#{i + 1}. #{item[:title]}: #{item[:description]}"
    }.join("\n")

    response = @adapter.chat(
      system: classify_system_prompt,
      messages: [{ role: "user", content: "Classify each agenda item into the most relevant channel:\n\n#{items_text}" }],
      max_tokens: 2048
    )

    results = parse_results(response, items.size)

    items.each_with_index do |item, i|
      result = results[i]
      item[:channel] = result ? resolve_channel(result[:channel_name]) : nil
    end

    items
  end

  def persist_items(items, source)
    items.map.with_index(1) do |item, position|
      @meeting.meeting_agenda_items.create!(
        number: item[:number] || position.to_s,
        title: item[:title],
        description: item[:description],
        summary: item[:summary],
        channel: item[:channel],
        status: "scheduled",
        featured: item[:is_consent_calendar] == false,
        metadata: {
          is_consent_calendar: item[:is_consent_calendar],
          raw_parse: item.except(:channel, :summary)
        }
      )
    end
  end

  def parse_system_prompt
    <<~PROMPT
      You are an expert at parsing government meeting agendas. Given the text of a meeting agenda,
      extract each actionable item into a structured JSON array.

      Government agendas are messy: they have inconsistent numbering, consent calendars (batched
      routine items), nested sub-items, and procedural items (roll call, adjournment).

      Rules:
      - Flatten nested items into a single list
      - Include procedural items but mark them
      - For consent calendar items, mark is_consent_calendar: true
      - Preserve the original item number if present
      - Extract the most meaningful title and description

      Return a JSON array where each element has:
      {
        "number": "1" or "3A" (original agenda number),
        "title": "Short descriptive title",
        "description": "Longer description of what this item covers",
        "is_consent_calendar": false
      }

      Return ONLY the JSON array, no other text.
    PROMPT
  end

  def summarize_system_prompt
    <<~PROMPT
      You are a civic journalist writing for an engaged but non-expert audience.
      For each numbered agenda item below, write a 1-2 sentence plain-English summary
      explaining why this item matters to residents.

      Focus on real-world impact: who is affected, what changes, and why someone
      should care. Avoid jargon and legalese.

      Return a JSON array where each element has:
      {
        "index": 1,
        "summary": "Plain English summary of why this matters"
      }

      Return ONLY the JSON array, no other text.
    PROMPT
  end

  def classify_system_prompt
    <<~PROMPT
      You are a political content classifier. Classify each numbered agenda item into
      the single most relevant channel from the list below.

      Available channels:
      #{channel_list_for_prompt}
      - ignored: Not relevant to any political topic

      Return a JSON array where each element has:
      {
        "index": 1,
        "channel": "channel_name",
        "confidence": "high/medium/low",
        "reasoning": "Brief explanation"
      }

      Return ONLY the JSON array, no other text.
    PROMPT
  end
end
