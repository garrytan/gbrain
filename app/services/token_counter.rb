# Token counting utility for managing LLM context window budgets.
#
# Uses tiktoken (GPT tokenizer) with a safety multiplier for Claude compatibility.
# Claude tokenizes slightly differently than GPT, so we use a 1.15x buffer.
#
# Usage:
#   TokenCounter.count("some text")  # => 42 (with safety multiplier)
#   TokenCounter.over_limit?("text") # => false
#   TokenCounter.needs_summary?(content_source.raw_content) # => true/false
#
# Caching:
#   TokenCounter.count_cached(text)  # Memoized version for repeated calls
#   TokenCounter.clear_cache!        # Clear the cache (e.g., between requests)
#
class TokenCounter
  # Safety multiplier: tiktoken underestimates Claude tokens by ~10-15%
  SAFETY_MULTIPLIER = 1.15

  # Target prompt limit: 140k leaves room for:
  # - 16k max response tokens
  # - ~20k tool definitions (create_post schema is large)
  # - ~20k buffer for system prompts, tool_choice overhead
  # - Safety margin for tokenizer differences
  MAX_PROMPT_TOKENS = 140_000

  # Hard API limit - if we can't get under this, we MUST fail
  HARD_API_LIMIT = 190_000

  # Summarization threshold: ~1500 words, ~10-12 min read aloud
  SUMMARIZATION_THRESHOLD = 2_000

  # Maximum iterations for budget enforcement (prevents infinite loops)
  # Naturally bounded by article count and `break unless over_limit?`
  MAX_ENFORCE_ITERATIONS = 50

  class << self
    # Count tokens in text with safety multiplier for Claude
    # Returns 0 for blank text
    def count(text)
      return 0 if text.blank?
      encoding = Tiktoken.encoding_for_model("gpt-4")
      raw_count = encoding.encode(text.to_s).length
      (raw_count * SAFETY_MULTIPLIER).ceil
    end

    # Memoized version of count - use when counting the same text repeatedly
    # (e.g., in enforce_token_budget loops for collect_linked_articles_for_budget)
    # Cache is keyed by a hash of the text to avoid memory bloat
    def count_cached(text)
      return 0 if text.blank?
      cache_key = text.hash
      token_cache[cache_key] ||= count(text)
    end

    # Clear the token cache (call between requests or when done with budget enforcement)
    def clear_cache!
      @token_cache = {}
    end

    # Check if text exceeds the token limit
    def over_limit?(text, limit: max_prompt_tokens)
      count(text) > limit
    end

    # Check if text exceeds the hard API limit (will definitely fail at Anthropic)
    def over_hard_limit?(text)
      count(text) > HARD_API_LIMIT
    end

    # Get the hard API limit
    def hard_api_limit
      HARD_API_LIMIT
    end

    # Check if content is long enough to need summarization
    def needs_summary?(text)
      count(text) > summarization_threshold
    end

    # Get the configured max prompt tokens (or default)
    def max_prompt_tokens
      AppConstants.max_prompt_tokens || MAX_PROMPT_TOKENS
    end

    # Get the configured summarization threshold (or default)
    def summarization_threshold
      AppConstants.summarization_token_threshold || SUMMARIZATION_THRESHOLD
    end

    # Truncate text to approximately max_tokens
    # Uses rough estimate: 1 token ≈ 4 characters
    def truncate_to_tokens(text, max_tokens)
      return text if text.blank?
      max_chars = max_tokens * 4
      return text if text.length <= max_chars
      text.truncate(max_chars, omission: "... [truncated]")
    end

    private

    def token_cache
      @token_cache ||= {}
    end
  end
end
