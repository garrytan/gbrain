# frozen_string_literal: true

# Simplifies verbose Captain search queries using Groq Llama 70B.
#
# Captain (newspaper archive search) returns better results with broad topical
# queries than verbose statistical ones. This service uses an LLM to distill
# a verbose query into 2-6 words focused on the topic.
#
# Pipeline:
#   verbose query (e.g. "Menlo Ventures' 2025 State of Generative AI...")
#     │
#     ▼
#   Groq Llama 3.3 70B  (~300ms, ~10 output tokens)
#     │
#     ▼
#   sanitize response (first line, truncate, length check)
#     │
#     ▼
#   simplified query (e.g. "Anthropic enterprise AI spending")
#     or nil on any failure (caller falls back to deterministic result)
#
class GroqQuerySimplifier
  include GroqApiClient

  MODEL = "llama-3.3-70b-versatile"
  TIMEOUT = 3          # Tighter than cluster's 5s — only generating ~10 tokens
  MAX_TOKENS = 150
  MAX_RETRIES = 1

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a search query optimizer for newspaper archive databases (NYT, WaPo, SF Chronicle, etc.).

    Your job: convert verbose, specific, or statistical queries into the broad topical search terms that newspaper search engines return good results for.

    Rules:
    - Output ONLY the simplified search query, nothing else
    - Use 2-6 words maximum
    - Focus on the TOPIC, not specific statistics, percentages, or dollar amounts
    - Keep proper nouns (people, organizations, places) when they are the subject
    - Drop statistical claims, specific numbers, and percentages
    - Drop qualifiers and adjectives
    - If the query is already broad and topical (2-6 words), return it unchanged

    Examples:
    Input: "Menlo Ventures' 2025 State of Generative AI in the Enterprise report Anthropic earns 40% of enterprise LLM spend versus OpenAI at 27%"
    Output: Anthropic enterprise AI spending

    Input: "Won his last four races by margins of 35 points or more"
    Output: election victory margins

    Input: "SF Board of Supervisors voted 8-3 to approve the $1.2 billion affordable housing bond measure"
    Output: SF affordable housing bond

    Input: "Flock disabled national lookup for California agencies over a year ago"
    Output: Flock surveillance California

    Input: "housing crisis California"
    Output: housing crisis California
  PROMPT

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Simplify a verbose query for Captain search.
  # Returns a simplified String, or nil on any failure (caller should fall back).
  def simplify(query)
    return nil if query.blank?
    return nil unless groq_api_key.present?

    body = {
      model: MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: query.to_s }
      ],
      max_tokens: MAX_TOKENS,
      temperature: 0.0
    }

    response = groq_request_with_retry(body, timeout: TIMEOUT, max_retries: MAX_RETRIES)
    return nil unless response

    raw_text = response.dig("choices", 0, "message", "content")
    sanitize(raw_text, original_query: query)
  end

  private

  # Sanitize LLM output:
  #   1. Strip whitespace, take first line only (prevents multi-line preamble)
  #   2. Discard if simplified is longer than input (a "simplification" shouldn't be longer)
  #   3. Truncate to 100 chars max
  #   4. Return nil if result is blank
  def sanitize(text, original_query:)
    return nil if text.blank?

    cleaned = text.to_s.strip.split("\n").first.to_s.strip
    return nil if cleaned.blank?

    # Strip surrounding quotes the LLM sometimes adds
    cleaned = cleaned.gsub(/\A["']+|["']+\z/, "").strip
    return nil if cleaned.blank?

    # A "simplification" shouldn't be longer than the input
    return nil if cleaned.length > original_query.to_s.length

    cleaned.truncate(100)
  end
end
