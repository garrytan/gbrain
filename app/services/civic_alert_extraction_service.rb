# Extracts proactive civic alerts from all available meeting documents:
# agenda items, minutes, and transcript.
#
# Idempotent: when run multiple times (e.g., agenda first, transcript later),
# passes existing alerts to the LLM so it can update them with new info or
# add new ones without duplicating.
#
# Usage:
#   service = CivicAlertExtractionService.new(meeting, verbose: true)
#   alerts = service.extract!
#   # => [CivicAlert, CivicAlert, ...]  (mix of created + updated)
#
class CivicAlertExtractionService
  include VerboseLogging

  RAG_QUERIES_PER_MEETING = 5
  RAG_RESULTS_PER_QUERY = 3

  MAX_ALERTS_PER_EXTRACTION = 20

  def initialize(meeting, adapter: nil, verbose: false)
    @meeting = meeting
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    @agenda_items = meeting.meeting_agenda_items.includes(:channel).to_a
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def extract!
    meeting_content = gather_meeting_content
    if meeting_content.blank?
      log "[CivicAlerts] No content available for #{@meeting.title}"
      return []
    end

    log "═" * 60
    log "▶ CIVIC ALERT EXTRACTION: #{@meeting.title}"
    log "  Content sources: #{content_sources_summary}"
    log "═" * 60

    rag_context = fetch_rag_context
    log "  RAG context: #{rag_context.length} chars" if rag_context.present?

    existing_alerts = @meeting.civic_alerts.where(dismissed: false).to_a
    log "  Existing alerts: #{existing_alerts.length}" if existing_alerts.any?

    prompt = build_prompt(meeting_content, rag_context, existing_alerts)
    alerts_data = call_llm(prompt)

    unless alerts_data
      log "  ⚠ No alerts returned from LLM"
      return []
    end

    persist_alerts(alerts_data, existing_alerts)
  end

  private

  # Gather text from all available meeting documents into one structured block.
  def gather_meeting_content
    sections = []

    # Agenda items (structured, parsed)
    items = @agenda_items
    if items.any?
      items_text = items.map do |item|
        lines = ["[Item #{item.number}] #{item.title}"]
        lines << "  Description: #{item.description}" if item.description.present?
        lines << "  Summary: #{item.summary}" if item.summary.present?
        lines << "  Channel: #{item.channel&.display_name}" if item.channel
        lines << "  Status: #{item.status}"
        lines.join("\n")
      end.join("\n\n")
      sections << "## Agenda Items (#{items.count} items)\n\n#{items_text}"
    end

    # Minutes (raw content from ContentSource)
    if @meeting.minutes_content_source&.ai_readable_content.present?
      minutes = @meeting.minutes_content_source.ai_readable_content.truncate(30_000)
      sections << "## Official Minutes\n\n#{minutes}"
    end

    # Transcript (raw content from ContentSource — may be summarized already)
    if @meeting.transcript_content_source&.ai_readable_content.present?
      transcript = @meeting.transcript_content_source.ai_readable_content.truncate(30_000)
      sections << "## Meeting Transcript\n\n#{transcript}"
    end

    sections.join("\n\n---\n\n")
  end

  def content_sources_summary
    sources = []
    sources << "#{@agenda_items.length} agenda items" if @agenda_items.any?
    sources << "minutes" if @meeting.minutes_content_source.present?
    sources << "transcript" if @meeting.transcript_content_source.present?
    sources.any? ? sources.join(", ") : "none"
  end

  def build_prompt(meeting_content, rag_context, existing_alerts)
    existing_section = if existing_alerts.any?
      alerts_text = existing_alerts.map do |a|
        "[Alert ##{a.id}] #{a.headline} (score: #{a.score})\n  #{a.summary}"
      end.join("\n\n")

      <<~EXISTING
        ## Existing Alerts (already flagged from earlier analysis)

        These alerts were created from a previous pass (possibly from the agenda alone).
        For each item below, decide:
        - "update" if you have NEW information that changes or enriches the alert
        - "keep" if it's still accurate and complete
        - Do NOT create a new alert that covers the same topic as an existing one

        #{alerts_text}
      EXISTING
    else
      ""
    end

    <<~PROMPT
      You are a civic action strategist for Garry's List, a 501(c)(4) civic
      engagement platform. Your job is to identify items from government meetings
      that our members should ACT on — not just know about.

      Garry's List members care about: crime and public safety, drug policy,
      city budgets and spending, fraud and government waste, housing and zoning,
      public transit, taxes, and startup/tech innovation policy.

      ## Meeting: #{@meeting.title}
      ## Date: #{@meeting.starts_at&.strftime('%B %d, %Y') || 'TBD'}
      ## Body: #{@meeting.office&.title || @meeting.body_name}

      #{meeting_content}

      #{existing_section}

      #{rag_context.present? ? "## What We Already Know\n\nBackground from our archives on the people and topics in this meeting:\n\n#{rag_context}" : ""}

      ## What Makes a Good Civic Alert

      A civic alert is NOT a news summary. It's a CALL TO ACTION. Every alert must
      answer: "What should a Garry's List member DO about this?"

      Good alert:
        Headline: "Planning Commission Voting on 541-Unit Tower at Van Ness Thursday"
        Summary: "The 1 Oak project would add 541 homes at a key transit hub that's
        sat empty for years. One commissioner is expected to oppose. Show up to the
        hearing Thursday at noon at City Hall Room 400 to support housing production,
        or submit written comment to CPC@sfgov.org before Wednesday."

      Bad alert:
        Headline: "541-Unit Tower Approved 5-1"
        Summary: "The commission approved the project with one dissent."
        (This is news, not a call to action. Too late to act.)

      ## Scoring (only flag items relevant to GL's core issues)

      90-100: Direct vote on a core GL issue. Members can influence the outcome
              by showing up, submitting comment, or contacting officials.
      70-89:  Policy discussion on a core GL issue. Worth watching, worth knowing
              which officials are on which side.
      50-69:  Tangentially related to GL issues. Notable but no clear action.
      <50:    Not relevant to GL's core issues OR purely procedural. Skip these.

      ## For UPCOMING meetings (status: scheduled)

      Focus on: "This is happening soon. Here's what you can do BEFORE it happens."
      - Attend the hearing (include date, time, location if available)
      - Submit public comment (include email/deadline if known)
      - Contact specific commissioners/supervisors
      - Spread awareness to neighbors who'd be affected

      ## For PAST meetings (status: adjourned)

      Focus on: "This already happened. Here's what it means and what's next."
      - Follow-up votes at the full Board (if committee approved something)
      - Implementation timelines that members should track
      - Officials who took notable positions (for future accountability)

      ## Output Format

      For each alert, return:
      1. "action": "create" for new alerts, "update" for existing ones with new info
      2. "existing_alert_id": the ID from the existing alerts list (only for "update")
      3. "headline": action-oriented (e.g., "Show Up Thursday: Planning Commission
         Voting on 541-Unit Tower" not "Tower Project Discussed")
      4. "summary": what's at stake + what to do about it. Be specific: name the
         date, the room, the email address, the official to contact.
      5. "score": 0-100 per the scoring criteria above
      6. "agenda_item_number": related agenda item number if applicable

      ONLY flag items relevant to Garry's List core issues (crime, drugs, budgets,
      fraud, housing, transit, taxes, startup innovation). Skip everything else.

      Return a JSON array:
      [{"action": "create", "headline": "...", "summary": "...", "score": N, "agenda_item_number": "..."},
       {"action": "update", "existing_alert_id": 123, "headline": "...", "summary": "...", "score": N}]

      Return ONLY the JSON array, no other text.
    PROMPT
  end

  def call_llm(prompt)
    response = @adapter.chat(
      messages: [{ role: "user", content: prompt }],
      max_tokens: 4096
    )

    content = response[:content]
    # Match "[{" to find the start of a JSON array of objects — avoids capturing
    # explanatory brackets like "[3 items]" that appear before the actual JSON.
    json_match = content.match(/(\[\s*\{.*\])\s*\z/m) || content.match(/(\[\s*\{.*\])/m)
    return nil unless json_match

    parsed = JSON.parse(json_match[0])
    return nil unless parsed.is_a?(Array) && parsed.any?

    parsed = parsed.first(MAX_ALERTS_PER_EXTRACTION)
    log "  #{parsed.length} civic alerts returned (#{parsed.count { |d| d['action'] == 'create' }} new, #{parsed.count { |d| d['action'] == 'update' }} updates)"
    parsed
  rescue JSON::ParserError => e
    log "  ⚠ JSON parse error: #{e.message}"
    nil
  end

  def persist_alerts(alerts_data, existing_alerts)
    items_by_number = @meeting.meeting_agenda_items.index_by(&:number)
    existing_by_id = existing_alerts.index_by(&:id)

    alerts_data.filter_map do |data|
      data = data.with_indifferent_access
      headline = data[:headline].to_s.strip
      next if headline.blank?

      if data[:action] == "update" && data[:existing_alert_id].present?
        update_existing_alert(data, existing_by_id)
      else
        create_new_alert(data, items_by_number)
      end
    end
  end

  def update_existing_alert(data, existing_by_id)
    alert = existing_by_id[data[:existing_alert_id].to_i]
    unless alert
      log "    ⚠ Update requested for alert ##{data[:existing_alert_id]} but not found, creating new"
      return create_new_alert(data, @meeting.meeting_agenda_items.index_by(&:number))
    end

    score = data[:score].to_i.clamp(0, 100)
    alert.update!(
      headline: data[:headline].to_s.strip,
      summary: data[:summary].to_s.strip.presence,
      score: score,
      dismissed: score < 40
    )

    log "    #{score} ↻ #{alert.headline} (updated)"
    alert
  end

  def create_new_alert(data, items_by_number)
    agenda_item = items_by_number[data[:agenda_item_number].to_s]
    score = data[:score].to_i.clamp(0, 100)
    headline = data[:headline].to_s.strip

    # Dedup: if an alert with the same headline already exists for this meeting, update it
    existing = @meeting.civic_alerts.find_by(headline: headline)
    if existing
      existing.update!(summary: data[:summary].to_s.strip.presence, score: score, dismissed: score < 40)
      log "    #{score} ↻ #{headline} (dedup-updated)"
      return existing
    end

    alert = @meeting.civic_alerts.create!(
      headline: headline,
      summary: data[:summary].to_s.strip.presence,
      score: score,
      meeting_agenda_item: agenda_item,
      channel: agenda_item&.channel,
      dismissed: score < 40
    )

    log "    #{score} + #{alert.headline} (new)#{' [dismissed]' if alert.dismissed?}"
    alert
  end

  def fetch_rag_context
    queries = build_rag_queries
    return "" if queries.empty?

    results = queries.flat_map do |query|
      chunks = ContentChunk.search(query, limit: RAG_RESULTS_PER_QUERY)
      chunks.map do |chunk|
        source = chunk.content_source
        "[Source: #{source&.title || 'untitled'}]\n#{chunk.chunk_text}"
      end
    end.uniq

    return "" if results.empty?

    log "  RAG queries: #{queries.length}, results: #{results.length}"
    results.first(10).join("\n\n---\n\n")
  rescue => e
    log "  ⚠ RAG search failed: #{e.message} — proceeding without context"
    ""
  end

  def build_rag_queries
    queries = []

    # From agenda items
    queries += @agenda_items
      .select { |i| i.title.present? && i.channel.present? }
      .first(3)
      .map(&:title)

    # From transcript speaker names
    if @meeting.transcript_content_source&.raw_content.present?
      queries += TranscriptSpeakerExtractor.extract(@meeting.transcript_content_source.raw_content, limit: 5)
    end

    queries.compact.uniq.first(RAG_QUERIES_PER_MEETING)
  end
end
