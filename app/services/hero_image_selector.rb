# Ranks all candidate images for a post's featured/hero image slot.
#
# Uses Claude Sonnet to score candidates based on existing metadata
# (visual_description, extracted_text, dimensions, media_type).
#
# Scoring hierarchy:
#   BEST:    Evocative photos of people/places, clean composition, high-res
#   GOOD:    AI conceptual art (reliable aesthetic baseline)
#   BAD:     Charts, graphs, screenshots with text, small/low-res, logos
#
# Single candidate → returns it directly (skips LLM call).
# Error handling: malformed JSON → fallback to first candidate with uniform scores.
#
# Flow:
#   post + [ContentMedia] → build_descriptions → Sonnet →
#     {winner: {media_id:, rationale:, score:}, rankings: [{media_id:, score:}, ...]}
#
class HeroImageSelector
  include VerboseLogging
  include LlmResponseParser

  class SelectionError < StandardError; end

  # Hero score hierarchy (0.0-1.0):
  SCORE_UNSCORED    = 0.0  # Media never evaluated by selector
  SCORE_LLM_MISSING = 0.4  # LLM didn't rank this candidate (below AI baseline)
  SCORE_FALLBACK    = 0.5  # Error fallback / AI-generated default baseline
  SCORE_PERFECT     = 1.0  # Single candidate or perfect score

  def initialize(post)
    @post = post
  end

  # @param candidates [Array<ContentMedia>] displayable media candidates
  # @return [Hash, nil] { winner: {media_id:, rationale:, score:}, rankings: [{media_id:, score:}, ...] }
  #   or nil if no candidates
  def select(candidates)
    candidates = candidates.select(&:displayable_as_image?)
    return nil if candidates.empty?

    if candidates.size == 1
      return {
        winner: { media_id: candidates.first.id, rationale: "Only candidate", score: SCORE_PERFECT },
        rankings: [{ media_id: candidates.first.id, score: SCORE_PERFECT }]
      }
    end

    descriptions = candidates.map { |m| build_candidate_description(m) }

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: user_message(descriptions) }],
      max_tokens: 2000
    )

    parse_rankings(response[:content], candidates)
  rescue => e
    log "[HeroImageSelector] Error: #{e.class} - #{e.message}"
    fallback_rankings(candidates, "Error: #{e.message}")
  end

  private

  def build_candidate_description(media)
    desc = { id: media.id, media_type: media.media_type }

    if media.ai_generated?
      desc[:source] = "ai_generated"
      desc[:concept] = media.content_source&.metadata&.dig("concept")
    else
      desc[:source] = media.content_source&.source_type || "unknown"
      desc[:visual_description] = media.visual_description if media.visual_description.present?
    end

    desc[:has_text] = media.extracted_text.present?
    desc[:text_length] = media.extracted_text&.length || 0

    if media.metadata.present?
      desc[:width] = media.metadata["width"] if media.metadata["width"]
      desc[:height] = media.metadata["height"] if media.metadata["height"]
    end

    desc
  end

  def system_prompt
    <<~SYS
      You are selecting the best FEATURED HERO IMAGE for a blog post. The hero image
      appears at the top of the article and as the card image on the homepage.

      You will receive candidate descriptions with metadata. RANK ALL candidates by
      which would make someone stop scrolling and click.

      RANKING CRITERIA (most to least important):
      1. EVOCATIVE PHOTOS of people, places, or events — genuine photojournalism,
         striking compositions, emotional resonance. These ALWAYS win if available.
      2. AI CONCEPTUAL ART — reliable aesthetic baseline, clean composition,
         conceptual depth. Good default when no great photo exists.
      3. SCREENSHOTS, CHARTS, GRAPHS — only good if the article IS about the data.
         Otherwise, these make terrible hero images (text-heavy, visually cluttered).

      RED FLAGS (score low):
      - has_text: true with text_length > 200 → likely a screenshot or chart
      - Small dimensions (width < 600) → will look pixelated at hero size
      - pdf_chart or pdf_page media_type → data visualization, not hero material
      - No visual_description and no concept → we can't evaluate it

      GREEN FLAGS (score high):
      - visual_description mentioning people, landscapes, architecture, emotion
      - Large dimensions (width > 1000)
      - Photo media_type from a news or social source

      Return ONLY a JSON object with ALL candidates ranked:
      {"rankings": [{"id": CANDIDATE_ID, "score": 0.0-1.0}, ...], "rationale": "one sentence explaining your top pick"}

      Rankings MUST include every candidate ID. Score 0.0 = terrible hero image, 1.0 = perfect hero image.
    SYS
  end

  def user_message(descriptions)
    post_context = "ARTICLE TITLE: #{@post.title}\n\n"
    candidates_text = descriptions.each_with_index.map do |d, i|
      "Candidate #{i + 1}: #{d.to_json}"
    end.join("\n\n")

    "#{post_context}CANDIDATES:\n#{candidates_text}"
  end

  def parse_rankings(raw, candidates)
    return fallback_rankings(candidates, "Empty response") if raw.blank?

    parsed = extract_json_object(raw, default: nil)
    return fallback_rankings(candidates, "No valid JSON") unless parsed

    rankings_data = parsed["rankings"]
    return fallback_rankings(candidates, "No rankings array") unless rankings_data.is_a?(Array)

    rationale = parsed["rationale"].to_s

    # Build rankings with clamping and dedup
    ranked_ids = Set.new
    rankings = rankings_data.filter_map do |r|
      id = r["id"].to_i
      next unless candidates.any? { |c| c.id == id }
      next if ranked_ids.include?(id)
      ranked_ids << id
      score = [[r["score"].to_f, 0.0].max, 1.0].min
      { media_id: id, score: score }
    end

    # Fill missing candidates with 0.4
    candidates.each do |c|
      next if ranked_ids.include?(c.id)
      rankings << { media_id: c.id, score: SCORE_LLM_MISSING }
    end

    # Winner = highest score
    winner_ranking = rankings.max_by { |r| r[:score] }
    {
      winner: { media_id: winner_ranking[:media_id], rationale: rationale, score: winner_ranking[:score] },
      rankings: rankings
    }
  end

  def fallback_rankings(candidates, reason)
    rankings = candidates.map { |c| { media_id: c.id, score: SCORE_FALLBACK } }
    {
      winner: { media_id: candidates.first.id, rationale: "Fallback: #{reason}", score: SCORE_FALLBACK },
      rankings: rankings
    }
  end
end
