# frozen_string_literal: true

# LLM-powered text chunker that uses Haiku to identify topic boundaries.
#
# Ported from Chonkie's SlumberChunker. Most accurate chunking but most
# expensive. Used only for high-value content (RAG-discovered sources in
# post-generation pipeline).
#
# Algorithm:
#   1. Pre-split into ~128-word candidates via TextChunker
#   2. Slide a window through candidates
#   3. Ask Haiku: "Where does the first topic shift occur?"
#   4. Record split point, advance window past it
#   5. Merge candidates between split points → final chunks
#
# Retry: 3 attempts per window on unparseable responses.
# Fallback: if all retries fail, no split for that window.
# Loop guard: split_at is clamped to > current_pos.
#
class LlmTextChunker
  CANDIDATE_SIZE = 128  # Words per pre-split candidate
  MAX_RETRIES = 3       # Retries per window on unparseable response

  class << self
    # Split text into chunks using LLM-guided topic detection.
    def chunk(text, chunk_size: nil, chunk_overlap: nil)
      chunk_size ||= AppConstants.chunk_size
      chunk_overlap ||= AppConstants.chunk_overlap

      return [] if text.nil? || text.strip.empty?

      # Pre-split into small candidates using TextChunker
      candidates = TextChunker.chunk(text, chunk_size: CANDIDATE_SIZE, chunk_overlap: 0)
      return candidates if candidates.length <= 1

      window_size = [(chunk_size.to_f / CANDIDATE_SIZE).ceil, 3].max

      # Slide window through candidates, find split points
      split_points = find_split_points(candidates, window_size)

      # Merge candidates between split points
      pieces = merge_at_splits(candidates, split_points)

      # Apply overlap if requested
      return pieces if chunk_overlap == 0 || pieces.length <= 1
      TextChunker.send(:apply_overlap, pieces, chunk_overlap)
    end

    # Destroy existing chunks and re-chunk with LLM-guided boundaries.
    # External API calls (Haiku + embedding) run OUTSIDE the transaction
    # so PgBouncer backends aren't pinned during long HTTP round-trips.
    # The transaction only covers the fast DB swap (destroy old + create new).
    def rechunk!(source)
      return if source.raw_content.blank?

      # External calls outside transaction — no PgBouncer backend pinned
      chunks = chunk(source.raw_content)
      embeddings = EmbeddingService.embed_batch(chunks)

      # Fast DB-only transaction: swap old chunks for new
      ActiveRecord::Base.transaction do
        source.content_chunks.destroy_all

        chunks.each_with_index do |chunk_text, i|
          source.content_chunks.create!(
            chunk_text: chunk_text,
            chunk_position: i,
            embedding: embeddings&.at(i),
            token_count: (chunk_text.length / 4.0).ceil,
            embedded_at: embeddings&.at(i) ? Time.current : nil
          )
        end
      end
    end

    private

    def find_split_points(candidates, window_size)
      split_points = []
      pos = 0

      while pos < candidates.length - 1
        window_end = [pos + window_size, candidates.length].min
        window = candidates[pos...window_end]

        split_at = ask_for_split(window, offset: pos)

        if split_at
          # Clamp: must be strictly > pos to prevent infinite loop
          split_at = [split_at, pos + 1].max
          split_points << split_at
          pos = split_at
        else
          pos += 1
        end
      end

      split_points.uniq.sort
    end

    def ask_for_split(window, offset:)
      return nil if window.length <= 1

      numbered = window.each_with_index.map do |candidate, i|
        "[#{offset + i}] #{candidate.strip}"
      end.join("\n\n")

      prompt = <<~PROMPT
        You are chunking text for a retrieval-augmented generation (RAG) system.
        Below are numbered text passages. Identify the passage number where the
        FIRST significant topic shift occurs. A topic shift means the text begins
        discussing a substantially different subject.

        If all passages discuss the same topic, respond with: NONE

        Otherwise, respond with ONLY the passage number (a single integer).

        #{numbered}
      PROMPT

      MAX_RETRIES.times do
        response = call_haiku(prompt)
        parsed = parse_split_response(response, offset, offset + window.length - 1)
        return parsed unless parsed.nil?
      end

      nil # All retries exhausted → no split for this window
    end

    def parse_split_response(response, min_id, max_id)
      return nil if response.blank?
      return nil if response.strip.upcase.include?("NONE")

      # Extract first integer from response
      match = response.match(/\d+/)
      return nil unless match

      id = match[0].to_i
      return nil if id < min_id || id > max_id

      id
    end

    def call_haiku(prompt)
      adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
      llm = LlmClient.new(adapter: adapter)

      response = llm.chat(
        messages: [{ role: :user, content: prompt }],
        max_tokens: 50
      )

      response[:content]
    rescue => e
      Rails.logger.error("[LlmTextChunker] Haiku call failed: #{e.class}: #{e.message}")
      nil
    end

    def merge_at_splits(candidates, split_points)
      return [candidates.join("")] if split_points.empty?

      boundaries = [0] + split_points + [candidates.length]
      boundaries.uniq!
      boundaries.sort!

      boundaries.each_cons(2).map do |start_idx, end_idx|
        candidates[start_idx...end_idx].join("")
      end.reject(&:empty?)
    end
  end
end
