# frozen_string_literal: true

require "matrix"

# Semantic text chunker that splits text at natural topic boundaries.
#
# Detects topic shifts by embedding each sentence and finding drops in
# adjacent-pair cosine similarity. Uses Savitzky-Golay smoothing + derivative
# analysis to identify local minima (topic boundaries) in the similarity curve.
#
# Algorithm:
#   1. Split text into sentences (reuses TextChunker's delimiter logic)
#   2. Embed each sentence via EmbeddingService
#   3. Compute adjacent-pair cosine similarity
#   4. Apply Savitzky-Golay filter → 1st and 2nd derivatives
#   5. Find local minima (1st deriv ≈ 0 AND 2nd deriv > 0)
#   6. Filter by severity (keep boundaries with lowest similarity)
#   7. Group sentences between boundaries → chunks
#   8. Oversized groups → split further via TextChunker
#
# Falls back to TextChunker when:
#   - Text has ≤1 sentence
#   - Embedding fails
#   - No split points found
#   - Any group exceeds chunk_size (split that group with TextChunker)
#
# Ported from Chonkie's SemanticChunker (Python).
#
class SemanticTextChunker
  SENTENCE_DELIMITERS = [". ", "! ", "? ", ".\n", "!\n", "?\n"].freeze

  # Savitzky-Golay parameters
  SG_WINDOW = 5
  SG_POLY_ORDER = 3
  SG_TOLERANCE = 0.2

  # Boundary filtering
  THRESHOLD_PERCENTILE = 0.8
  MIN_DISTANCE = 2

  class << self
    def chunk(text, chunk_size: nil, chunk_overlap: nil)
      chunk_size ||= AppConstants.chunk_size
      chunk_overlap ||= AppConstants.chunk_overlap

      return [] if text.nil? || text.strip.empty?

      sentences = split_into_sentences(text)

      # Too few sentences for semantic analysis
      return TextChunker.chunk(text, chunk_size: chunk_size, chunk_overlap: chunk_overlap) if sentences.length <= 1

      # Step 1: Embed sentences
      embeddings = embed_sentences(sentences)
      unless embeddings.is_a?(Array) && embeddings.length == sentences.length
        Rails.logger.warn("[SemanticTextChunker] Embedding mismatch (got #{embeddings&.length || 'nil'} for #{sentences.length} sentences), falling back to TextChunker")
        return TextChunker.chunk(text, chunk_size: chunk_size, chunk_overlap: chunk_overlap)
      end

      # Step 2: Adjacent-pair cosine similarity
      similarities = compute_adjacent_similarities(embeddings)

      # Step 3: Find topic boundaries
      boundaries = find_boundaries(similarities)
      if boundaries.empty?
        return TextChunker.chunk(text, chunk_size: chunk_size, chunk_overlap: chunk_overlap)
      end

      # Step 4: Group sentences between boundaries
      groups = group_sentences(sentences, boundaries)

      # Step 5: Split oversized groups via TextChunker
      merge_target = chunk_overlap > 0 ? [chunk_size - chunk_overlap, 1].max : chunk_size
      pieces = groups.flat_map do |group|
        if word_count(group) <= merge_target
          [group]
        else
          TextChunker.chunk(group, chunk_size: chunk_size, chunk_overlap: 0)
        end
      end

      # Step 6: Apply overlap if requested
      return pieces if chunk_overlap == 0 || pieces.length <= 1
      TextChunker.send(:apply_overlap, pieces, chunk_overlap)
    end

    private

    # Split into sentences, keeping delimiters attached for lossless reconstruction.
    def split_into_sentences(text)
      TextChunker.send(:split_at_delimiters, text, SENTENCE_DELIMITERS)
    end

    def embed_sentences(sentences)
      sentence_texts = sentences.map { |s| s.strip.presence || "empty" }
      EmbeddingService.embed_batch(sentence_texts)
    rescue => e
      Rails.logger.error("[SemanticTextChunker] Embedding failed: #{e.class}: #{e.message}")
      nil
    end

    def compute_adjacent_similarities(embeddings)
      (0...(embeddings.length - 1)).map do |i|
        cosine_similarity(embeddings[i], embeddings[i + 1])
      end
    end

    # Dispatch to SG (if enough data) or percentile fallback.
    def find_boundaries(similarities)
      if similarities.length >= SG_WINDOW
        find_boundaries_savgol(similarities)
      else
        find_boundaries_percentile(similarities)
      end
    end

    # Savitzky-Golay based boundary detection.
    # Finds local minima in the similarity curve via derivative analysis.
    def find_boundaries_savgol(similarities)
      first_deriv = savitzky_golay(similarities, deriv: 1)
      second_deriv = savitzky_golay(similarities, deriv: 2)

      # Fallback if SG filter fails
      return find_boundaries_percentile(similarities) if first_deriv.nil? || second_deriv.nil?

      # Local minima: 1st derivative ≈ 0 AND 2nd derivative > 0
      candidates = (0...first_deriv.length).select do |i|
        first_deriv[i].abs < SG_TOLERANCE && second_deriv[i] > 0
      end

      return find_boundaries_percentile(similarities) if candidates.empty?

      # Filter by severity: keep boundaries with similarity below threshold
      candidate_sims = candidates.map { |i| similarities[i] }
      threshold = percentile(candidate_sims, THRESHOLD_PERCENTILE)
      filtered = candidates.select { |i| similarities[i] <= threshold }

      enforce_min_distance(filtered)
    end

    # Simple percentile fallback for short texts.
    def find_boundaries_percentile(similarities)
      threshold = percentile(similarities.sort, 1.0 - THRESHOLD_PERCENTILE)
      candidates = (0...similarities.length).select { |i| similarities[i] <= threshold }
      enforce_min_distance(candidates)
    end

    def enforce_min_distance(indices)
      return indices if indices.length <= 1

      filtered = [indices.first]
      indices[1..].each do |idx|
        filtered << idx if idx - filtered.last >= MIN_DISTANCE
      end
      filtered
    end

    # Group sentences between boundary indices into chunk strings.
    # Boundary at index i (in similarities array) = split after sentence i.
    def group_sentences(sentences, boundaries)
      split_indices = [0] + boundaries.map { |b| b + 1 } + [sentences.length]
      split_indices.uniq!
      split_indices.sort!

      split_indices.each_cons(2).map do |start_idx, end_idx|
        sentences[start_idx...end_idx].join("")
      end.reject(&:empty?)
    end

    # ── Savitzky-Golay filter ──────────────────────────────────────────────

    # Compute the d-th derivative of data using polynomial fitting in a sliding window.
    # Returns nil on failure (singular matrix, bad params).
    def savitzky_golay(data, deriv:, window: SG_WINDOW, poly_order: SG_POLY_ORDER)
      half = window / 2

      # Build Vandermonde matrix: V[i,j] = (i - half)^j
      j_mat = Matrix.build(window, poly_order + 1) { |row, col| (row - half)**col }

      # Pseudoinverse: C = (V^T · V)^{-1} · V^T
      jt = j_mat.transpose
      coeffs = (jt * j_mat).inverse * jt

      # Convolution kernel for desired derivative, scaled by factorial
      kernel = coeffs.row(deriv).to_a.map { |c| c.to_f * factorial(deriv) }

      # Convolve with reflected-padded data
      padded = reflect_pad(data, half)

      (0...data.length).map do |i|
        window_slice = padded[i...(i + window)]
        kernel.zip(window_slice).sum { |k, v| k * v }
      end
    rescue ExceptionForMatrix::ErrNotRegular, Matrix::ErrDimensionMismatch => e
      Rails.logger.warn("[SemanticTextChunker] SG filter failed: #{e.message}")
      nil
    end

    def reflect_pad(data, n)
      return data if n == 0
      left = n <= data.length - 1 ? data[1..n].reverse : data[1..].reverse
      right = n <= data.length - 1 ? data[-(n + 1)..-2].reverse : data[0..-2].reverse
      (left || []) + data + (right || [])
    end

    def factorial(n)
      return 1 if n <= 0
      (1..n).reduce(1, :*)
    end

    def percentile(sorted_values, p)
      return sorted_values.first if sorted_values.length <= 1
      sorted = sorted_values.sort
      rank = p * (sorted.length - 1)
      lower = rank.floor
      upper = rank.ceil
      return sorted[lower] if lower == upper
      sorted[lower] + (rank - lower) * (sorted[upper] - sorted[lower])
    end

    def cosine_similarity(a, b)
      return 0.0 if a.nil? || b.nil? || a.length != b.length

      dot = 0.0
      norm_a = 0.0
      norm_b = 0.0

      a.length.times do |i|
        dot += a[i] * b[i]
        norm_a += a[i] * a[i]
        norm_b += b[i] * b[i]
      end

      denom = Math.sqrt(norm_a) * Math.sqrt(norm_b)
      denom.zero? ? 0.0 : dot / denom
    end

    def word_count(text)
      text.split(/\s+/).length
    end
  end
end
