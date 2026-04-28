# Extracts forward-looking civic alerts from government meeting content.
#
# Sources: agenda items, minutes, transcript, AND Exa-discovered upcoming hearings.
# Rule: every alert MUST have a future deadline and concrete action.
# Backward-looking items ("Board approved X") are filtered out.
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
  EXA_RESULTS_PER_OFFICE = 5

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

    upcoming_hearings = fetch_upcoming_hearings
    log "  Upcoming hearings (Exa): #{upcoming_hearings.length} chars" if upcoming_hearings.present?

    existing_alerts = @meeting.civic_alerts.where(dismissed: false).to_a
    log "  Existing alerts: #{existing_alerts.length}" if existing_alerts.any?

    prompt = build_prompt(meeting_content, rag_context, existing_alerts, upcoming_hearings)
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

  def build_prompt(meeting_content, rag_context, existing_alerts, upcoming_hearings = "")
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
      engagement platform in San Francisco. Your ONLY job is to find things
      that haven't happened yet that our members can influence.

      ## CRITICAL RULE: Forward-looking ONLY

      TODAY'S DATE IS #{Date.current.strftime('%B %d, %Y')}. Only return alerts with
      deadlines AFTER today. Any date on or before today is in the past — skip it.

      Every alert you return MUST have:
      1. A FUTURE deadline (a date AFTER #{Date.current.strftime('%B %d, %Y')})
      2. A concrete action members can take (attend, email, call, submit comment)
      3. A reason why this matters for civic engagement

      Do NOT return alerts about things that already happened. "Board approved X" is
      news, not a civic alert. "Board will vote on X next Tuesday" IS a civic alert.
      The meeting you are analyzing may itself be in the past — that's fine, but only
      flag FUTURE events mentioned in it.

      If a past meeting discusses an UPCOMING event (e.g., "public comment period
      opens next month" or "next meeting on April 28"), that upcoming event IS a
      valid civic alert. Extract the future date and action.

      If there is NOTHING forward-looking in the content, return an empty array: []

      ## Garry's List core issues

      Only flag items related to: crime and public safety, drug policy, city budgets
      and spending, fraud and government waste, housing and zoning, public transit,
      taxes, and startup/tech innovation policy.

      ## Meeting: #{@meeting.title}
      ## Date: #{@meeting.starts_at&.strftime('%B %d, %Y') || 'TBD'}
      ## Body: #{@meeting.office&.title || @meeting.body_name}

      #{meeting_content}

      #{existing_section}

      #{rag_context.present? ? "## What We Already Know\n\nBackground from our archives on the people and topics in this meeting:\n\n#{rag_context}" : ""}

      #{upcoming_hearings.present? ? "## Upcoming Events for This Body (from web search)\n\nThese are upcoming meetings and hearings we found for this government body. If any are relevant to GL's core issues, flag them as civic alerts.\n\n#{upcoming_hearings}" : ""}

      ## Examples

      GOOD civic alert (forward-looking, has deadline, has action):
      {
        "headline": "Show Up April 22: SFMTA Board Taking Public Comment on FY27 Budget",
        "summary": "The SFMTA Board is holding a public hearing on the FY2027 operating budget.",
        "cta_text": "Attend the hearing at 1 South Van Ness, 7th Floor at 1pm on April 22. Or submit written comment to MTABoard@sfmta.com by April 21.",
        "issue_framing": "Fare enforcement directly reduces Muni's operating deficit and improves rider safety.",
        "action_deadline": "2026-04-22",
        "score": 90
      }

      BAD (backward-looking, no future action):
      {
        "headline": "Board Approved GPS Trackers for SFPD 9-1",
        "summary": "The policy was approved with one dissent."
      }
      This is NEWS, not a civic alert. Do NOT return this.

      ## Output Format

      Return a JSON array. Each alert MUST have ALL of these fields:
      - "action": "create" for new alerts, "update" for existing ones with new info
      - "existing_alert_id": the ID from the existing alerts list (only for "update")
      - "headline": action-oriented, names the date and topic
      - "summary": what's at stake (2-3 sentences)
      - "cta_text": exactly what to do — attend where, email whom, call whom, by when
      - "issue_framing": why this matters for the specific GL issue area (1-2 sentences)
      - "action_deadline": ISO date of the deadline (YYYY-MM-DD format)
      - "score": 0-100 (90+ = members can directly influence, 70-89 = worth tracking, <70 = skip)
      - "agenda_item_number": related agenda item number if applicable (optional)

      Only return alerts scoring 70+. Return ONLY the JSON array, no other text.
      If nothing qualifies, return: []
    PROMPT
  end

  def call_llm(prompt)
    response = @adapter.chat(
      messages: [{ role: "user", content: prompt }],
      max_tokens: 4096
    )

    content = response[:content]
    # Handle empty array response
    return [] if content.strip == "[]"

    # Match "[{" to find the start of a JSON array of objects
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
    deadline = parse_deadline(data[:action_deadline])

    # If the updated deadline is now past, dismiss the alert
    if deadline.nil? && alert.action_deadline.present? && alert.action_deadline <= Time.current
      alert.update!(dismissed: true)
      log "    #{score} ✗ #{alert.headline} (dismissed — deadline passed)"
      return alert
    end

    alert.update!(
      headline: data[:headline].to_s.strip,
      summary: data[:summary].to_s.strip.presence,
      score: score,
      cta_text: data[:cta_text].to_s.strip.presence,
      issue_framing: data[:issue_framing].to_s.strip.presence,
      action_deadline: deadline || alert.action_deadline,
      dismissed: score < 40
    )

    log "    #{score} ↻ #{alert.headline} (updated)"
    alert
  end

  def create_new_alert(data, items_by_number)
    agenda_item = items_by_number[data[:agenda_item_number].to_s]
    score = data[:score].to_i.clamp(0, 100)
    headline = data[:headline].to_s.strip
    deadline = parse_deadline(data[:action_deadline])

    # Reject alerts with no future deadline — if the LLM returned a past date,
    # parse_deadline returns nil. An alert with no actionable deadline is useless.
    if deadline.nil?
      log "    #{score} ✗ #{headline} (skipped — no future deadline)"
      return nil
    end

    # Dedup: check ALL non-dismissed alerts globally, not just this meeting/office.
    # Different bodies often reference the same upcoming event (e.g., BOS committee
    # and full board both mention the same vote; multiple meetings reference the same hearing).
    all_active = CivicAlert.where(dismissed: false)

    # Exact headline match (any office)
    existing = all_active.find_by(headline: headline)

    # Same-deadline fuzzy match: alerts with identical deadline and overlapping topic words
    if existing.nil? && deadline.present?
      deadline_date = deadline.to_date
      same_deadline = all_active.where("action_deadline::date = ?", deadline_date)
      # Extract key topic words (skip common prefixes like "Attend", "Act Before", dates)
      topic_words = headline.gsub(/\b(attend|act before|weigh in|track|full board|votes?|hearing|comment|april|may|june|july|before|on|sf|san francisco)\b/i, "")
        .split(/\W+/).select { |w| w.length > 3 }.first(4)
      if topic_words.any?
        same_deadline.each do |candidate|
          match_count = topic_words.count { |w| candidate.headline.downcase.include?(w.downcase) }
          if match_count >= 2
            existing = candidate
            break
          end
        end
      end
    end

    if existing
      # Keep the higher score and update with any new info
      existing.update!(
        summary: data[:summary].to_s.strip.presence || existing.summary,
        score: [score, existing.score.to_i].max,
        cta_text: data[:cta_text].to_s.strip.presence || existing.cta_text,
        issue_framing: data[:issue_framing].to_s.strip.presence || existing.issue_framing,
        action_deadline: deadline,
        dismissed: [score, existing.score.to_i].max < 40
      )
      log "    #{score} ↻ #{headline} (dedup-updated, kept on meeting ##{existing.meeting_id})"
      return existing
    end

    alert = @meeting.civic_alerts.create!(
      headline: headline,
      summary: data[:summary].to_s.strip.presence,
      score: score,
      cta_text: data[:cta_text].to_s.strip.presence,
      issue_framing: data[:issue_framing].to_s.strip.presence,
      action_deadline: deadline,
      meeting_agenda_item: agenda_item,
      channel: agenda_item&.channel,
      dismissed: score < 40
    )

    log "    #{score} + #{alert.headline} (new)#{' [dismissed]' if alert.dismissed?}"
    alert
  end

  def parse_deadline(value)
    return nil if value.blank?
    parsed = Time.zone.parse(value.to_s)
    # Reject past deadlines — civic alerts must be forward-looking
    parsed > Time.current ? parsed : nil
  rescue ArgumentError, TypeError
    nil
  end

  # Search Exa for upcoming public hearings/meetings for this office.
  # Catches events not mentioned in the meeting transcript itself.
  # Runs 2 searches: one generic for the office, one topic-specific based on meeting content.
  def fetch_upcoming_hearings
    office = @meeting.office
    return "" unless office&.title.present?

    exa = ExaService.new
    all_results = []

    # Search 1: generic upcoming meetings for this office
    generic_query = "#{office.title} upcoming meeting #{Date.current.year}"
    log "  Exa search 1: #{generic_query}"
    all_results += exa.search(query: generic_query, num_results: 3, category: "government")

    # Search 2: topic-specific based on what was discussed
    # Extract key topics from agenda items or first 500 chars of transcript
    topics = extract_meeting_topics
    if topics.present?
      topic_query = "#{office.title} #{topics} upcoming public hearing #{Date.current.year}"
      log "  Exa search 2: #{topic_query}"
      all_results += exa.search(query: topic_query, num_results: 3, category: "government")
    end

    # Dedup by URL
    all_results.uniq! { |r| r[:url] }
    return "" if all_results.empty?

    text = all_results.first(EXA_RESULTS_PER_OFFICE).map do |r|
      title = r[:title].to_s.strip
      url = r[:url].to_s.strip
      summary = r[:summary].to_s.strip
      content = r[:text].to_s.strip.truncate(500)
      lines = ["[#{title}](#{url})"]
      lines << summary if summary.present?
      lines << content if content.present? && content != summary
      lines.join("\n")
    end.join("\n\n")

    log "  Exa results: #{all_results.length} upcoming hearings found"
    text
  rescue => e
    log "  ⚠ Exa search failed: #{e.message} — proceeding without upcoming hearings"
    ""
  end

  # Extract key topic words from the meeting for targeted Exa search.
  # Scans transcript and agenda for GL-relevant keywords.
  def extract_meeting_topics
    text = ""

    # Collect text from agenda items + transcript for keyword detection.
    # Scan full transcript — budget/housing discussions often start 15+ min in,
    # well past the first 10K chars of procedural items and roll call.
    text += @agenda_items.map { |i| "#{i.title} #{i.description} #{i.summary}" }.join(" ")
    if @meeting.transcript_content_source&.ai_readable_content.present?
      text += " " + @meeting.transcript_content_source.ai_readable_content
    end

    return nil if text.blank?

    text = text.downcase
    keywords = []
    keywords << "budget" if text.include?("budget")
    keywords << "fare" if text.include?("fare")
    keywords << "transit" if text.include?("transit") || text.include?("muni")
    keywords << "housing" if text.include?("housing") || text.include?("zoning")
    keywords << "safety" if text.include?("safety") || text.include?("crime") || text.include?("vision zero")
    keywords << "tax" if text.include?("tax")

    keywords.any? ? keywords.first(3).join(" ") : nil
  end

  def fetch_rag_context
    queries = build_rag_queries
    return "" if queries.empty?

    # Civic alert extraction is GL-only by domain (San Francisco civic alerts).
    # Pin RAG context to the default newsroom for the same reason as meeting
    # extraction: keep cross-newsroom content out of GL-only briefings.
    results = queries.flat_map do |query|
      chunks = ContentChunk.search(query, limit: RAG_RESULTS_PER_QUERY, newsroom: Newsroom.default)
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
