class QueryExpansionService
  MAX_QUERIES = 3

  # Returns array of 2-3 query strings (including original).
  # Falls back to [query] on any failure.
  def self.expand(query)
    new.expand(query)
  end

  def expand(query)
    return [query] if query.blank? || query.split.size <= 2

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      messages: [{ role: "user", content: build_prompt(query) }],
      tools: [expansion_tool],
      tool_choice: { type: "tool", name: "expand_query" },
      max_tokens: 300
    )

    tool_use = response[:tool_use]&.first
    return [query] unless tool_use

    input = tool_use[:input] || {}
    alternatives = Array(input["alternative_queries"] || input[:alternative_queries]).first(MAX_QUERIES - 1)

    ([query] + alternatives).uniq.first(MAX_QUERIES)
  rescue => e
    Rails.logger.warn("[QueryExpansionService] Failed: #{e.message}, falling back to original query")
    [query]
  end

  private

  def build_prompt(query)
    <<~PROMPT
      Generate 2 alternative search queries for a civic/political knowledge base.
      The alternatives should use different terminology, perspectives, or phrasings
      to find relevant documents that the original query might miss.

      Original query: "#{query}"

      Rules:
      - Keep queries focused on the same topic
      - Use different vocabulary (synonyms, related terms)
      - One query can be broader, one more specific
      - Bay Area / San Francisco / California political context
    PROMPT
  end

  def expansion_tool
    {
      name: "expand_query",
      description: "Return alternative search queries",
      input_schema: {
        type: "object",
        properties: {
          alternative_queries: {
            type: "array",
            items: { type: "string" },
            description: "2 alternative phrasings of the search query"
          }
        },
        required: ["alternative_queries"]
      }
    }
  end
end
