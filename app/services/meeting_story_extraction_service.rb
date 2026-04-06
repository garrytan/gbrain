# Extracts newsworthy story leads from a meeting transcript or summary.
#
# Takes text (typically output of TranscriptSummarizer), queries RAG for
# background on speakers and organizations, then uses ClusterBriefingTool
# to identify specific, named story angles.
#
# Pipeline position:
#   GranicusTranscriptService → TranscriptSummarizer → [this service] → NewsScanCluster
#
# Usage:
#   summary = TranscriptSummarizer.new(transcript, meeting_title: "BOS Mar 24").summarize!
#   service = MeetingStoryExtractionService.new(text: summary, meeting_title: "BOS Mar 24", verbose: true)
#   clusters = service.extract!
#   # => [{headline: "...", worthiness_score: 85, ...}, ...]
#
class MeetingStoryExtractionService
  include VerboseLogging
  include ClusterBriefingTool

  RAG_QUERIES_PER_MEETING = 10
  RAG_RESULTS_PER_QUERY = 3

  def initialize(text:, meeting_title:, llm: nil, verbose: false)
    @text = text
    @meeting_title = meeting_title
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

    results = queries.flat_map do |query|
      chunks = ContentChunk.search(query, limit: RAG_RESULTS_PER_QUERY)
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
