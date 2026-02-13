# Uses Claude Vision to analyze an image and suggest which words to highlight.
#
# Given OCR word data, an intent, and optional context, returns 2-3 highlight
# options with different editorial angles (e.g. "Key Statistics", "Most Provocative").
#
# Usage:
#   service = HighlightAnalysisService.new(verbose: true)
#   result = service.analyze(
#     image_data: base64_string,
#     media_type: "image/png",
#     intent: "highlight the most newsworthy claims",
#     words: ocr_words,
#     post_context: "Title: SF Housing Crisis...",
#     instructions: "focus on the numbers"
#   )
#   # => { options: [{ name: "Key Stats", description: "...", word_indices: [3, 4, 5] }, ...] }
#
class HighlightAnalysisService
  include VerboseLogging

  class AnalysisError < StandardError; end

  PROPOSE_HIGHLIGHTS_TOOL = {
    name: "propose_highlights",
    description: "Propose scroll-stopping highlight strategies that would make readers click",
    input_schema: {
      type: "object",
      properties: {
        options: {
          type: "array",
          description: "2-4 distinct highlight options, each hunting for a different type of hook. More options for longer/richer documents.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short punchy name (e.g. 'Damning Quote', 'Scary Downside', 'Big Result')" },
              description: { type: "string", description: "Why this selection would make someone stop scrolling (e.g. 'contrarian claim that challenges conventional wisdom')" },
              word_indices: {
                type: "array",
                items: { type: "integer" },
                description: "Array of word indices (from the OCR word list) to highlight"
              }
            },
            required: %w[name description word_indices]
          }
        }
      },
      required: %w[options]
    }
  }.freeze

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  # Analyze an image and propose highlight options.
  #
  # @param image_data [String] base64-encoded image
  # @param media_type [String] MIME type (e.g. "image/png")
  # @param intent [String] what the user wants highlighted
  # @param words [Array<Hash>] OCR word data from GoogleVisionService
  # @param lanes [Array<Hash>] text lane groupings from GoogleVisionService
  # @param post_context [String, nil] title + body of the post being written
  # @param instructions [String, nil] special guidance for the AI
  # @return [Hash] { options: [{ name:, description:, word_indices: [] }, ...] }
  def analyze(image_data:, media_type:, intent:, words:, lanes: [], post_context: nil, instructions: nil)
    log "[HighlightAnalysisService].analyze - intent: #{intent.truncate(60)}, #{words.size} words"

    @words = words
    @lanes = lanes
    word_list = format_word_list(words, lanes)
    prompt = build_prompt(intent: intent, word_list: word_list, post_context: post_context, instructions: instructions)

    messages = [{
      role: :user,
      content: [
        { type: "image", source: { type: "base64", media_type: media_type, data: image_data } },
        { type: "text", text: prompt }
      ]
    }]

    response = @llm.chat(
      messages: messages,
      tools: [PROPOSE_HIGHLIGHTS_TOOL],
      tool_choice: { type: "tool", name: "propose_highlights" },
      max_tokens: 2000
    )

    tool_use = response[:tool_use]&.first
    raise AnalysisError, "No analysis response from LLM" unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys

    options = (input[:options] || []).map do |opt|
      opt = opt.is_a?(Hash) ? opt.symbolize_keys : opt.to_h.symbolize_keys
      indices = (opt[:word_indices] || []).map(&:to_i)
      indices = strip_cross_column_indices(indices) if @lanes.present?
      {
        name: opt[:name],
        description: opt[:description],
        word_indices: indices
      }
    end

    indent do
      log "[HighlightAnalysisService].analyze - #{options.size} options returned"
      options.each { |o| log "  #{o[:name]}: #{o[:word_indices].size} words" }
    end

    { options: options }
  end

  private

  # Format words grouped by lane with column separators (||) at large gaps.
  # This gives the AI visibility into table/column structure so it doesn't
  # select across column boundaries.
  def format_word_list(words, lanes)
    return words.each_with_index.map { |w, i| "[#{i}] #{w[:text]}" }.join(" ") if lanes.blank?

    lines = []
    lanes.each do |lane|
      lane = lane.is_a?(Hash) ? lane.symbolize_keys : lane.to_h.symbolize_keys
      indices = lane[:word_indices] || []
      next if indices.empty?

      # Sort by x position within the lane
      sorted_indices = indices.sort_by { |i| word_x(words, i) }

      # Detect column gaps within this lane
      gap_threshold = column_gap_threshold(sorted_indices, words)

      parts = []
      sorted_indices.each_with_index do |idx, pos|
        if pos > 0
          prev_idx = sorted_indices[pos - 1]
          gap = word_x(words, idx) - word_right(words, prev_idx)
          parts << " || " if gap >= gap_threshold
        end
        w = words[idx]
        next unless w
        text = w.is_a?(Hash) ? (w[:text] || w["text"]) : w[:text]
        parts << "[#{idx}] #{text} "
      end

      lines << parts.join.strip
    end

    lines.join("\n")
  end

  def word_x(words, idx)
    w = words[idx]
    return 0.0 unless w
    bbox = w.is_a?(Hash) ? (w[:bbox] || w["bbox"]) : w[:bbox]
    return 0.0 unless bbox
    (bbox.is_a?(Hash) ? (bbox[:x] || bbox["x"]) : bbox[:x]).to_f
  end

  def word_right(words, idx)
    w = words[idx]
    return 0.0 unless w
    bbox = w.is_a?(Hash) ? (w[:bbox] || w["bbox"]) : w[:bbox]
    return 0.0 unless bbox
    x = (bbox.is_a?(Hash) ? (bbox[:x] || bbox["x"]) : bbox[:x]).to_f
    width = (bbox.is_a?(Hash) ? (bbox[:w] || bbox["w"]) : bbox[:w]).to_f
    x + width
  end

  # Compute gap threshold for detecting column boundaries within a lane.
  # Uses 4x the median inter-word gap, minimum 3% of image width.
  def column_gap_threshold(sorted_indices, words)
    return 0.03 if sorted_indices.size < 2

    gaps = []
    sorted_indices.each_cons(2) do |a, b|
      gap = word_x(words, b) - word_right(words, a)
      gaps << gap if gap > 0
    end
    return 0.03 if gaps.empty?

    gaps.sort!
    median = gaps[gaps.size / 2]
    [median * 4, 0.03].max
  end

  # Remove word indices that are across a column boundary from the main content.
  # For each contiguous run of indices in a lane, if there's a large gap,
  # keep only the longest segment (the main content, not the metadata).
  def strip_cross_column_indices(indices)
    return indices if @words.blank? || @lanes.blank? || indices.size < 2

    # Group indices by lane
    by_lane = Hash.new { |h, k| h[k] = [] }
    indices.each do |idx|
      lane_idx = @lanes.index do |l|
        l = l.is_a?(Hash) ? l.symbolize_keys : l.to_h.symbolize_keys
        wi = l[:word_indices] || l["word_indices"] || []
        wi.include?(idx)
      end
      by_lane[lane_idx || -1] << idx
    end

    kept = []
    by_lane.each do |lane_idx, lane_indices|
      if lane_idx == -1
        kept.concat(lane_indices)
        next
      end

      lane = @lanes[lane_idx]
      lane = lane.is_a?(Hash) ? lane.symbolize_keys : lane.to_h.symbolize_keys
      sorted = lane_indices.sort_by { |i| word_x(@words, i) }

      # Split into segments at large gaps
      gap_thresh = column_gap_threshold(
        (lane[:word_indices] || lane["word_indices"] || []).sort_by { |i| word_x(@words, i) },
        @words
      )

      segments = [[sorted.first]]
      sorted[1..].each do |idx|
        prev = segments.last.last
        gap = word_x(@words, idx) - word_right(@words, prev)
        if gap >= gap_thresh
          segments << [idx]
        else
          segments.last << idx
        end
      end

      # Keep the longest segment (main content), drop short ones (metadata like dates)
      kept.concat(segments.max_by(&:size))
    end

    kept.sort
  end

  def build_prompt(intent:, word_list:, post_context: nil, instructions: nil)
    parts = []
    parts << "You are a viral content highlighter for a civic news publication. You are NOT"
    parts << "summarizing. You are hunting for hooks: lines that create a curiosity gap, show"
    parts << "conflict or tension, contain specific surprising details, evoke strong emotion,"
    parts << "or promise a big payoff for reading more."
    parts << ""
    parts << "Think like a world-class social media editor whose only job is to make people"
    parts << "stop scrolling and click. Optimize for: 'Would this line make someone want to"
    parts << "read the full article?' NOT for completeness, fairness, or context."
    parts << ""
    parts << "INTENT: #{intent}"

    if instructions.present?
      parts << ""
      parts << "SPECIAL INSTRUCTIONS: #{instructions}"
    end

    if post_context.present?
      parts << ""
      parts << "POST CONTEXT (what the user is writing about):"
      parts << post_context.truncate(2000)
    end

    parts << ""
    parts << "OCR WORD LIST (each word has an index number, lines separated by newlines,"
    parts << "columns separated by ||):"
    parts << word_list
    parts << ""
    parts << "SCORING RUBRIC — for each candidate snippet, mentally score 1-5 on:"
    parts << "- Curiosity gap: Does this raise a clear question in the reader's mind?"
    parts << "- Tension/conflict: Is there a surprising contrast, conflict, or risk?"
    parts << "- Specificity: Are there concrete details, numbers, or vivid specifics?"
    parts << "- Emotional charge: Does it make someone feel shocked, excited, angry, or inspired?"
    parts << "- Payoff promise: Does it imply the reader will learn something non-obvious if they click?"
    parts << "Only select snippets that score at least 4 on TWO OR MORE of these dimensions."
    parts << ""
    parts << "Prefer bold, concrete, emotionally charged lines over generic or explanatory sentences."
    parts << "It is okay if a snippet is slightly provocative or incomplete, as long as it accurately"
    parts << "reflects the original text."
    parts << ""
    parts << "Propose 2-4 distinct highlighting strategies, each taking a different editorial angle."
    parts << "More options for longer/richer documents with many hookable ideas, fewer for short or thin content."
    parts << "Reference words by their index numbers."
    parts << ""
    parts << "CRITICAL RULES for selecting word indices:"
    parts << "- Highlight COMPLETE ideas — full sentences or complete clauses. NEVER cut off mid-phrase."
    parts << "- Selected indices MUST be contiguous runs (e.g. 3,4,5,6,7,8 for a full sentence)."
    parts << "- NEVER highlight across || column separators. Words on opposite sides of || are in"
    parts << "  different table columns or layout regions and MUST NOT be in the same highlight."
    parts << "- Do NOT include dates, row labels, or metadata columns adjacent to the main text."
    parts << "- Prefer fewer, powerful highlights over many small fragments."
    parts << ""
    parts << "Give each option a short punchy name and a one-sentence 'reason' explaining why"
    parts << "this selection would make someone stop scrolling (e.g. 'contrarian claim',"
    parts << "'scary downside', 'big result', 'damning quote')."

    parts.join("\n")
  end
end
