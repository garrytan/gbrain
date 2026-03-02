class ChunkRerankingService
  # Rerank chunks by LLM-judged relevance to query.
  # Returns chunks in new order (highest relevance first).
  # Falls back to original order on any failure.
  def self.rerank(query, chunks)
    new.rerank(query, chunks)
  end

  def rerank(query, chunks)
    return chunks if chunks.size <= 1

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      messages: [{ role: "user", content: build_prompt(query, chunks) }],
      tools: [ranking_tool],
      tool_choice: { type: "tool", name: "rank_chunks" },
      max_tokens: 500
    )

    tool_use = response[:tool_use]&.first
    return chunks unless tool_use

    input = tool_use[:input] || {}
    rankings = Array(input["rankings"] || input[:rankings])

    apply_rankings(chunks, rankings)
  rescue => e
    Rails.logger.warn("[ChunkRerankingService] Failed: #{e.message}, keeping original order")
    chunks
  end

  private

  def build_prompt(query, chunks)
    chunk_list = chunks.each_with_index.map do |chunk, i|
      text = chunk.chunk_text.truncate(400)
      source = chunk.content_source
      "[#{i}] (#{source.source_type}) #{source.title || 'Untitled'}\n#{text}"
    end.join("\n\n")

    <<~PROMPT
      Rate how relevant each passage is to the user's search query.
      Score 0 = completely irrelevant, 10 = directly answers the query.

      QUERY: "#{query}"

      PASSAGES:
      #{chunk_list}
    PROMPT
  end

  def ranking_tool
    {
      name: "rank_chunks",
      description: "Score each passage for relevance to the query",
      input_schema: {
        type: "object",
        properties: {
          rankings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                index: { type: "integer", description: "Passage index (0-based)" },
                score: { type: "number", description: "Relevance score 0-10" }
              },
              required: ["index", "score"]
            }
          }
        },
        required: ["rankings"]
      }
    }
  end

  def apply_rankings(chunks, rankings)
    score_map = {}
    rankings.each do |r|
      r = r.transform_keys(&:to_s) if r.is_a?(Hash) && r.keys.first.is_a?(Symbol)
      idx = r["index"].to_i
      score_map[idx] = r["score"].to_f if idx >= 0 && idx < chunks.size
    end

    # Sort by score descending, unscored chunks go to the end
    chunks.each_with_index.sort_by { |_, i| -(score_map[i] || -1) }.map(&:first)
  end
end
