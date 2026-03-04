# Selects the best featured/hero image from a set of candidates.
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
# Error handling: malformed JSON → fallback to first candidate.
#
# Flow:
#   post + [ContentMedia] → build_descriptions → Sonnet → {media_id:, rationale:, score:}
#
class HeroImageSelector
  include VerboseLogging

  class SelectionError < StandardError; end

  def initialize(post)
    @post = post
  end

  # @param candidates [Array<ContentMedia>] displayable media candidates
  # @return [Hash] { media_id:, rationale:, score: } or nil if no candidates
  def select(candidates)
    candidates = candidates.select(&:displayable_as_image?)
    return nil if candidates.empty?
    return { media_id: candidates.first.id, rationale: "Only candidate", score: 1.0 } if candidates.size == 1

    descriptions = candidates.map { |m| build_candidate_description(m) }

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: user_message(descriptions) }],
      max_tokens: 1000
    )

    parse_selection(response[:content], candidates)
  rescue => e
    log "[HeroImageSelector] Error: #{e.class} - #{e.message}"
    # Fallback to first candidate (typically the AI-generated image)
    { media_id: candidates.first.id, rationale: "Fallback after error: #{e.message}", score: 0.5 }
  end

  private

  def build_candidate_description(media)
    desc = { id: media.id, media_type: media.media_type }

    # AI-generated images use concept text as visual description proxy
    if media.content_source&.source_type == "ai_generated_image"
      desc[:source] = "ai_generated"
      desc[:concept] = media.content_source.metadata&.dig("concept")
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

      You will receive candidate descriptions with metadata. Pick the ONE that will
      make the best hero image.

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

      Return ONLY a JSON object:
      {"media_id": ID, "rationale": "one sentence why", "score": 0.0-1.0}
    SYS
  end

  def user_message(descriptions)
    post_context = "ARTICLE TITLE: #{@post.title}\n\n"
    candidates_text = descriptions.each_with_index.map do |d, i|
      "Candidate #{i + 1}: #{d.to_json}"
    end.join("\n\n")

    "#{post_context}CANDIDATES:\n#{candidates_text}"
  end

  def parse_selection(raw, candidates)
    return fallback_result(candidates, "Empty response") if raw.blank?

    json_match = raw.match(/\{[^}]+\}/)
    return fallback_result(candidates, "No JSON in response") unless json_match

    parsed = JSON.parse(json_match[0], symbolize_names: true)
    media_id = parsed[:media_id].to_i
    rationale = parsed[:rationale].to_s
    score = parsed[:score].to_f

    # Verify selected ID is actually a candidate
    unless candidates.any? { |c| c.id == media_id }
      log "[HeroImageSelector] Selected ID #{media_id} not in candidates, falling back"
      return fallback_result(candidates, "Selected ID not in candidates")
    end

    { media_id: media_id, rationale: rationale, score: score }
  rescue JSON::ParserError => e
    log "[HeroImageSelector] JSON parse error: #{e.message}"
    fallback_result(candidates, "JSON parse error")
  end

  def fallback_result(candidates, reason)
    { media_id: candidates.first.id, rationale: "Fallback: #{reason}", score: 0.5 }
  end
end
