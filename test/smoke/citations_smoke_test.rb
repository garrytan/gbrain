require "test_helper"

# Smoke test for Anthropic Citations API with document blocks in tool_result messages.
#
# Verifies that sending document blocks with citations: {enabled: true} inside
# tool_result content produces structured citation objects in the response.
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/citations_smoke_test.rb
#
class CitationsSmokeTest < ActiveSupport::TestCase
  setup do
    skip "Skipping smoke test (set API_SMOKE=1 to run)" unless ENV["API_SMOKE"]
  end

  test "document block in tool_result returns citations with cited_text" do
    adapter = AnthropicAdapter.new

    document_block = {
      type: "document",
      source: {
        type: "text",
        media_type: "text/plain",
        data: "The grass is green. It grows in fields and lawns. The sky is blue on clear days."
      },
      title: "Nature Facts",
      context: "source_id:1|type:article",
      citations: { enabled: true }
    }

    tools = [
      {
        name: "search_knowledge",
        description: "Search knowledge base",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"]
        }
      }
    ]

    messages = [
      { role: "user", content: "Based on the search results, what color is grass?" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_test_1", name: "search_knowledge", input: { query: "grass color" } }
        ]
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_test_1", content: [document_block] }
        ]
      }
    ]

    system_prompt = "You are a helpful assistant. Answer questions using the provided search results. Cite your sources."

    start_time = Time.current
    response = adapter.chat(
      messages: messages,
      system: system_prompt,
      tools: tools,
      stream: false
    )
    elapsed = Time.current - start_time

    # Response should have content
    assert response[:content].present?, "Expected non-empty response content"
    puts "  [OK] Response: #{response[:content].truncate(120)}"

    # Citations must be present
    assert response[:citations].present?, "Expected citations in response, got nil"
    assert response[:citations].is_a?(Array), "Expected citations to be an Array"
    assert response[:citations].length > 0, "Expected at least one citation"

    # Each citation must have cited_text and document_title
    response[:citations].each_with_index do |citation, i|
      assert citation.key?("cited_text") || citation.key?(:cited_text),
        "Citation #{i} missing 'cited_text': #{citation.keys.inspect}"
      assert citation.key?("document_title") || citation.key?(:document_title),
        "Citation #{i} missing 'document_title': #{citation.keys.inspect}"

      cited_text = citation["cited_text"] || citation[:cited_text]
      doc_title = citation["document_title"] || citation[:document_title]
      puts "  [OK] Citation #{i}: \"#{cited_text}\" (title: #{doc_title})"
    end

    puts "  [PASS] #{response[:citations].length} citation(s) returned in #{elapsed.round(2)}s"
    puts "    Model: #{response[:metadata][:model]}"
    puts "    Tokens: #{response[:metadata][:input_tokens]} in / #{response[:metadata][:output_tokens]} out"
  end
end
