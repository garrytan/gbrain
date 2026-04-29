# Extracts newsworthy story leads from a meeting transcript, summary, or minutes.
#
# Takes text and queries RAG for background on speakers and organizations,
# then uses ClusterBriefingTool to identify specific, named story angles.
#
# Two source types:
#   :transcript — dialogue from TranscriptSummarizer (debate, testimony, quotes)
#   :minutes    — structured records (motions, votes, decisions) — skip summarization
#
# Pipeline position:
#   TranscriptSummarizer / Minutes → [this service] → NewsScanCluster
#
# Usage:
#   # From transcript:
#   service = MeetingStoryExtractionService.new(text: summary, meeting_title: "BOS Mar 24")
#   # From minutes:
#   service = MeetingStoryExtractionService.new(text: minutes_text, meeting_title: "BOS Mar 24", source_type: :minutes)
#   clusters = service.extract!
#
class MeetingStoryExtractionService
  include VerboseLogging
  include ClusterBriefingTool

  RAG_QUERIES_PER_MEETING = 10
  RAG_RESULTS_PER_QUERY = 3

  def initialize(text:, meeting_title:, source_type: :transcript, llm: nil, verbose: false)
    @text = text
    @meeting_title = meeting_title
    @source_type = source_type
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Returns array of cluster hashes (not persisted).
  # Each hash: {headline:, angle:, why_interesting:, worthiness_score:, editorial_brief:, evidence_preview:}
  def extract!
    log "═" * 60
    log "▶ STORY EXTRACTION: #{@meeting_title}"
    log "═" * 60

    rag_context = fetch_rag_context
    log "  RAG context: #{rag_context.length} chars" if rag_context.present?

    prompt = build_prompt(rag_context)
    clusters_data = call_clustering_llm(prompt: prompt)

    unless clusters_data
      log "  ⚠ No clusters returned from LLM"
      return []
    end

    log "  #{clusters_data.length} story leads extracted"
    clusters_data.each do |c|
      c = c.with_indifferent_access
      score = c[:worthiness_score].to_i
      dismissed = score < 40 ? " [dismissed]" : ""
      log "    #{score} — #{c[:headline]}#{dismissed}"
    end

    clusters_data
  end

  private

  def build_prompt(rag_context)
    @source_type == :minutes ? build_minutes_prompt(rag_context) : build_transcript_prompt(rag_context)
  end

  def build_transcript_prompt(rag_context)
    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform in San Francisco. You are analyzing a government
      meeting to extract newsworthy story leads.

      Your goal is NOT to summarize the meeting. Your goal is to find the
      STORIES hiding inside the meeting — the specific, named, concrete
      angles that a journalist would pursue.

      Bad: "BOS discusses housing policy"
      Good: "Supervisor Mandelman blocks 200-unit Mission project citing parking, contradicting his own housing platform"

      Bad: "Budget committee reviews city finances"
      Good: "SF controller reveals $47M deficit hidden by one-time federal funds, warns of layoffs by September"

      ## Meeting: #{@meeting_title}

      ## Content

      Note: Speaker names may have transcription errors (e.g., "MANDEL MEN" = "Mandelman").
      The ">>" marker typically indicates a new speaker.

      #{@text}

      #{rag_context_section(rag_context)}

      ## Worthiness Criteria

      INCLUDE (high score):
      - Politics at any level (local, state, national)
      - Policy with real impact (housing, public safety, budget, zoning)
      - Contradictions between what officials say and do
      - Money flows, especially to questionable recipients
      - Contested votes with notable dissents
      - Surprises — things that went differently than expected

      EXCLUDE (low score):
      - Routine consent calendar items
      - Procedural motions (adjournment, roll call, minutes approval)
      - Commendations/recognitions unless they reveal something
      - Standard committee reports with no news value

      ## Instructions

      Extract discrete story leads. For each:
      1. Write a sharp, specific headline (name names, cite specifics)
      2. Write an "angle" — the editorial framing (e.g., "follow the money", "say vs do")
      3. Write "why_interesting" — 1-2 sentences for the admin card
      4. Score worthiness 0-100 (80+ = must cover, <40 = routine)
      5. Write "editorial_brief" — the full story angle:
         - What happened (factual core from the meeting)
         - What we already know (from the background context)
         - The connection that makes this a story
         - Who the key players are
         - What to dig deeper on
      6. Include evidence_preview with key items (direct quotes when available)
      7. article_ids should be empty []

      A typical meeting yields 2-4 real stories and a lot of routine business.
      Score ruthlessly. Below 40 = auto-dismissed.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  def build_minutes_prompt(rag_context)
    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform in San Francisco. You are analyzing official
      meeting MINUTES to extract newsworthy story leads.

      Minutes are structured records of what happened — motions, votes,
      decisions, items tabled. They don't have debate or testimony, but
      they have the OUTCOMES. Your job is to find the stories in the outcomes.

      Bad: "Board approved consent calendar"
      Good: "Board votes 7-4 to approve $2.1B budget with $47M in cuts to homeless services despite mayor's objection"

      Bad: "Committee discussed zoning changes"
      Good: "Planning Commission tables 200-unit Mission project for third time — developer threatens to sue"

      ## Meeting: #{@meeting_title}

      ## Minutes Content

      #{@text}

      #{rag_context_section(rag_context)}

      ## What to Look For in Minutes

      HIGH SCORE (newsworthy):
      - Contested votes (not unanimous) — who voted no and why?
      - Large dollar amounts ($1M+) — where is money going?
      - Items tabled or continued — why was a decision deferred?
      - Notable absences on important votes
      - Motions that failed — what was proposed and rejected?
      - Emergency items added to the agenda
      - Public comment sections with high participation counts

      LOW SCORE (routine):
      - Unanimous consent calendar approvals
      - Minutes approval from previous meeting
      - Standard reports received and filed
      - Adjournment motions

      ## Instructions

      Extract discrete story leads. For each:
      1. Write a sharp, specific headline (name names, cite dollar amounts, vote counts)
      2. Write an "angle" — the editorial framing (e.g., "follow the money", "contested vote")
      3. Write "why_interesting" — 1-2 sentences for the admin card
      4. Score worthiness 0-100 (80+ = must cover, <40 = routine)
      5. Write "editorial_brief" — the full story angle:
         - What was decided (the vote, the motion, the dollar amount)
         - What we already know (from the background context)
         - Why this decision matters for San Francisco residents
         - Who the key players are (who proposed, who voted no)
         - What to dig deeper on
      6. Include evidence_preview with key items (exact vote counts, dollar figures, motion text)
      7. article_ids should be empty []

      Minutes typically yield 1-3 stories. Most items are routine. Score ruthlessly.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  def rag_context_section(rag_context)
    return "" if rag_context.blank?

    <<~SECTION
      ## CRITICAL: What We Already Know About These People and Organizations

      The following is from our archives — past articles, Garry Tan's tweets, and prior
      coverage. This is your most important input for finding STORY ANGLES. Look for
      contradictions between what someone said in this meeting and what we know about them.
      Look for patterns. Look for connections the meeting content alone wouldn't reveal.

      READ THIS CAREFULLY BEFORE SCORING — a routine agenda item becomes a must-cover
      story when we already have context about the people involved.

      #{rag_context}
    SECTION
  end

  def fetch_rag_context
    queries = build_rag_queries
    return "" if queries.empty?

    # Meeting story extraction is GL-only by domain (San Francisco meetings).
    # Pin RAG context to the default newsroom so an RA tweet about an unrelated
    # topic can't surface as background context for a GL meeting summary.
    results = queries.flat_map do |query|
      chunks = ContentChunk.search(query, limit: RAG_RESULTS_PER_QUERY, newsroom: Newsroom.default)
      chunks.map do |chunk|
        source = chunk.content_source
        "[Source: #{source&.title || 'untitled'} (#{source&.source_type})]\n#{chunk.chunk_text}"
      end
    end.uniq

    return "" if results.empty?

    log "  RAG queries: #{queries.length}, results: #{results.length}"
    results.first(20).join("\n\n---\n\n")
  rescue => e
    log "  ⚠ RAG search failed: #{e.message} — proceeding without background context"
    ""
  end

  # Extract speaker names from the text for RAG queries.
  # Looks for patterns like "SUPERVISOR CHAN", "COMMISSIONER MOORE", etc.
  def build_rag_queries
    names = TranscriptSpeakerExtractor.extract(@text, limit: 15)
    log "  Speaker names found: #{names.join(', ')}" if names.any?
    names.first(RAG_QUERIES_PER_MEETING)
  end
end
