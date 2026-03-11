# Optimizes queries for Captain API searches by extracting keywords.
#
# Captain's search engine works best with short keyword queries (3-8 words).
# Many callers send full sentences, tweet text, or site:-prefixed queries
# that return zero results. This optimizer strips noise and extracts the
# most salient keywords without using an LLM.
#
# Two-phase pipeline:
#
#   raw query (verbose sentence, tweet text, etc.)
#     │
#     ▼
#   Phase 1: optimize(query)           ← deterministic (always runs)
#     │  strip URLs, stop words,
#     │  boost nouns/numbers, 8 max
#     ▼
#   Gate: needs_llm_simplification?    ← heuristic (>5 words OR stat markers)
#     │ no → return Phase 1 result
#     │ yes ↓
#     ▼
#   Phase 2: GroqQuerySimplifier       ← LLM (~300ms, Llama 70B)
#     │  returns String or nil
#     │  nil → fallback to Phase 1
#     ▼
#   optimized query (2-6 words, topical)
#
# Usage:
#   CaptainQueryOptimizer.optimize("site:washingtonpost.com Departing billionaires took $1.1 trillion in wealth")
#   # => "Departing billionaires $1.1 trillion wealth"
#
#   CaptainQueryOptimizer.optimize_with_llm("Menlo Ventures' 2025 State of Generative AI report Anthropic earns 40% of LLM spend")
#   # => "Anthropic enterprise AI spending"  (via Groq LLM)
#
class CaptainQueryOptimizer
  STOP_WORDS = Set.new(%w[
    a an the and or but in on at to for of is it its was were be been being
    has have had do does did will would shall should may might can could
    this that these those with from by as not no so if then than when where
    which who whom what how about into through during before after above below
    between out off over under again further once here there all each every
    both few more most other some such only own same also just because very
    too any much many some their our your his her he she they we you i me my
    are am been being does having get got gets getting said says say took take
  ]).freeze

  MAX_KEYWORDS = 8
  MIN_KEYWORDS = 3

  def self.optimize(query)
    return query if query.blank?

    cleaned = query.to_s.dup

    # 1. Strip site:domain.com prefixes
    cleaned.gsub!(/site:\S+/i, "")

    # 2. Strip URLs
    cleaned.gsub!(%r{https?://\S+}i, "")

    # 3. Remove quotes
    cleaned.gsub!(/[""]/, "")

    # 4. Normalize whitespace
    cleaned = cleaned.strip.squeeze(" ")

    # 5. Tokenize
    tokens = cleaned.split(/\s+/)

    # 6. Remove stop words, keep meaningful tokens
    keywords = tokens.reject { |t| STOP_WORDS.include?(t.downcase.gsub(/[^a-z]/, "")) }

    # 7. Boost: proper nouns (capitalized) and numbers/dollar amounts first
    boosted = keywords.sort_by do |t|
      if t.match?(/\A[A-Z]/) || t.match?(/\$?\d/)
        0 # proper nouns and numbers first
      else
        1
      end
    end

    # 8. Take top keywords
    result = boosted.first(MAX_KEYWORDS).join(" ")

    # 9. Fall back to truncated original if too few keywords remain
    if result.split(/\s+/).length < MIN_KEYWORDS && cleaned.length > 0
      result = cleaned.split(/\s+/).first(MAX_KEYWORDS).join(" ")
    end

    result.presence || query.to_s.truncate(100)
  end

  # Two-phase optimization: deterministic cleanup + optional LLM simplification.
  # Falls back to deterministic result if Groq is unavailable or returns nil.
  def self.optimize_with_llm(query, verbose: false)
    cleaned = optimize(query)
    if needs_llm_simplification?(cleaned)
      simplified = GroqQuerySimplifier.new(verbose: verbose).simplify(cleaned)
      return simplified if simplified.present?
    end
    cleaned
  end

  # Heuristic gate: skip Groq for queries that are already short and simple.
  # Triggers LLM when:
  #   - Query has >5 words (still verbose after deterministic cleanup)
  #   - Query contains statistical markers (percentages, dollar amounts, large numbers)
  def self.needs_llm_simplification?(query)
    return false if query.blank?

    words = query.to_s.split(/\s+/)
    words.length > 5 || query.to_s.match?(/\d+%|\$\d|#\d|\d+\s*(point|percent|billion|million|trillion)/i)
  end
end
