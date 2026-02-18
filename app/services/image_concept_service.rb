# Generates 2-3 visceral, concrete image concepts from a blog post's content.
#
# Uses gpt-5.2 (thinking model) with JSON mode to produce concepts suitable for
# GPT Image 1.5 generation — emphasizing physical, tangible, emotionally charged scenes.
#
# Flow:
#   post text (+ optional section_text) → gpt-5.2 (JSON mode) → ["concept1", "concept2", "concept3"]
#
class ImageConceptService
  include OpenaiClientHelper
  include VerboseLogging

  class ConceptGenerationError < StandardError; end

  # Meta-commentary patterns that GPT-5.2 thinking model sometimes outputs as concept entries
  GARBAGE_PATTERNS = /\b(incorrect|error|reconsider|I need to|let me|sorry|apologize|cannot|can't|I should|I must|let's try|my previous|try again)\b/i

  MINIMUM_CONCEPT_LENGTH = 20

  def initialize(post, section_text: nil)
    @post = post
    @section_text = section_text
  end

  # Returns an array of concept strings (0-3).
  # Filters out garbage/meta-commentary. Returns whatever valid concepts exist.
  # Raises ConceptGenerationError if generation itself fails (empty response, bad JSON).
  def generate
    text = @post.body.presence || @post.content&.to_plain_text
    raise ConceptGenerationError, "Post has no content" if text.blank?

    truncated = text.truncate(12_000)
    log "[ImageConceptService].generate - post #{@post.id}, #{truncated.length} chars"

    response = with_openai_retry("generate_concepts") do
      openai_client.chat(parameters: {
        model: "gpt-5.2",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system_prompt },
          { role: "user", content: user_message(truncated) }
        ]
      })
    end

    raw = response.dig("choices", 0, "message", "content")
    log "[ImageConceptService].generate - raw response: #{raw&.truncate(200)}"
    parse_concepts(raw)
  end

  private

  def system_prompt
    <<~SYS
      You are a visual concept artist who creates VISCERAL, PHYSICALLY SPECIFIC image descriptions.

      Given an article, generate 3 image concepts. Each concept is a PURE VISUAL DESCRIPTION — you are directing a photographer or illustrator, not writing an art critique.

      RULES:
      - SPECIFIC, PHYSICAL, TANGIBLE: Name real locations, objects, textures, lighting, postures, materials
      - EMOTIONAL TENSION through VISUAL CONTRAST: wealth vs poverty, order vs chaos, individual vs system, safety vs danger
      - 2-4 sentences of PURE VISUAL DESCRIPTION — what the camera sees, not what it means
      - Each concept takes a DIFFERENT visual angle on the article's themes
      - Include enough detail that an image model can render it: composition, lighting, color palette, foreground/background

      AVOID:
      - Abstract metaphors ("a bridge connecting two worlds", "hands sculpting the future")
      - Corporate imagery ("diverse team around a conference table", "handshake over a cityscape")
      - Overly complex compositions with too many symbolic elements
      - Art-school critiques or explaining what the image "represents"
      - Generic scenes that could apply to any article

      EXAMPLES OF GOOD CONCEPTS:
      1. "Golden California shaped like a cracked piggy bank, splitting open over the Pacific as glowing coins and dollar bills stream out, transforming into private jets and moving trucks escaping toward a distant low-tax skyline."
      2. "A vast public school hallway splitting in two: on one side, dim flickering lights, overcrowded desks, and a broken ladder labeled 'Working Class' cut off halfway up; on the other side, a glowing glass bridge leading to a distant, pristine school tower with a '$75,000' gate."
      3. "A fenced-off, half-built apartment building on a California city street, with a construction sign that used to say 'Future Affordable Housing' but has 'CANCELLED — FEES TOO HIGH' slapped over it, while a young family and workers in hard hats stand on the sidewalk looking frustrated at the idle crane."
      4. "A vertical city sliced cleanly down the middle: on the left, a bright, orderly street where kids walk alone and strangers greet each other with no visible security; on the right, the same layout scarred by high walls, cameras, gates, and armed guards."
      5. "A cramped Chinatown single-room apartment transformed into a DIY classroom: bunk beds pushed together as makeshift desks, worksheets spread across thin mattresses, two young girls studying by harsh overhead light while their parents glance at a locked school visible through the barred window."

      Return a JSON object: {"concepts": ["...", "...", "..."]}
    SYS
  end

  def user_message(truncated_text)
    if @section_text.present?
      <<~MSG
        FULL ARTICLE (for context):
        #{truncated_text}

        SECTION TO ILLUSTRATE (generate concepts focused on this section):
        #{@section_text.truncate(3000)}
      MSG
    else
      truncated_text
    end
  end

  def parse_concepts(raw)
    raise ConceptGenerationError, "Empty response from model" if raw.blank?

    parsed = begin
      JSON.parse(raw)
    rescue JSON::ParserError => e
      raise ConceptGenerationError, "Invalid JSON from model: #{e.message}"
    end

    concepts = parsed["concepts"]
    unless concepts.is_a?(Array)
      raise ConceptGenerationError, "Expected 'concepts' array, got: #{parsed.keys.join(', ')}"
    end

    concepts = concepts.map(&:to_s).map(&:strip).reject(&:blank?).first(3)
    concepts = concepts.select { |c| valid_concept?(c) }

    log "[ImageConceptService].generate - #{concepts.size} valid concepts after filtering"
    concepts
  end

  # Filters out meta-commentary and garbage from GPT-5.2 thinking model
  def valid_concept?(concept)
    return false if concept.length < MINIMUM_CONCEPT_LENGTH
    return false if concept.match?(GARBAGE_PATTERNS)
    true
  end
end
