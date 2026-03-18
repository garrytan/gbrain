require "test_helper"

class ResearchBriefingReviserServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update_columns(
      research_briefing: {
        "topic_summary" => "Original summary about SF housing.",
        "sections" => [{
          "title" => "Housing Supply",
          "summary" => "SF builds too few homes.",
          "items" => [{ "type" => "statistic", "content" => "Only 500 units built", "source_label" => "SF Planning" }],
          "media" => [],
          "sources" => []
        }],
        "key_figures" => [{ "name" => "Jane Kim", "role" => "Former Supervisor", "key_facts" => ["Opposed housing"], "key_quotes" => [], "source_urls" => [] }],
        "open_questions" => [{ "question" => "Will AB 2011 change things?", "context" => "New state law." }],
        "narrative_threads" => [{ "angle" => "YIMBY momentum", "supporting_evidence" => ["3 ballot wins"], "potential_strength" => "strong" }]
      },
      outline: {
        "article_type" => "policy_argument",
        "sections" => [{ "header" => "Housing Crisis", "theme" => "Supply shortage" }]
      }
    )

    @briefing = @post.research_briefing.deep_symbolize_keys
    @feedback = "Add more data about construction permits"
    @outline = @post.outline.deep_symbolize_keys

    # Mock LLM response with complete_research_briefing tool call
    @mock_tool_response = {
      topic_summary: "Updated summary with permit data.",
      sections: [{
        title: "Housing Supply & Permits",
        summary: "Permit data shows improvement.",
        items: [
          { type: "statistic", content: "2,100 permits issued in 2025", source_label: "SF DBI", source_url: "https://sfdbi.org/permits" },
          { type: "statistic", content: "Only 500 units built", source_label: "SF Planning" }
        ]
      }],
      key_figures: [{ name: "Jane Kim", role: "Former Supervisor", key_facts: ["Opposed housing"], source_urls: [] }],
      open_questions: [],
      narrative_threads: [{ angle: "YIMBY momentum", supporting_evidence: ["3 ballot wins", "permit surge"], potential_strength: "strong" }]
    }
  end

  # ─── Happy path: terminal tool called ─────────────────────

  test "revise! returns revised briefing when terminal tool is called" do
    mock_result = {
      content: "I've updated the briefing.",
      tool_call_log: [
        { name: "complete_research_briefing", input: @mock_tool_response }
      ]
    }

    ResearchBriefingReviserService.any_instance.stubs(:run_tool_loop).returns(mock_result)

    service = ResearchBriefingReviserService.new(@post)
    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: @outline)

    assert result.key?(:revised_briefing)
    assert result.key?(:research_additions)
    assert result.key?(:prompt)
    assert result.key?(:response)

    briefing = result[:revised_briefing]
    assert_equal "Updated summary with permit data.", briefing["topic_summary"]
    assert_equal 1, briefing["sections"].length
    assert_equal "Housing Supply & Permits", briefing["sections"].first["title"]
    assert_equal 2, briefing["sections"].first["items"].length
  end

  test "revise! normalizes output with string keys" do
    mock_result = {
      content: "Done",
      tool_call_log: [
        { name: "complete_research_briefing", input: @mock_tool_response }
      ]
    }

    ResearchBriefingReviserService.any_instance.stubs(:run_tool_loop).returns(mock_result)

    service = ResearchBriefingReviserService.new(@post)
    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: @outline)

    briefing = result[:revised_briefing]
    assert briefing.key?("topic_summary"), "Keys should be strings"
    assert briefing.key?("sections"), "Keys should be strings"
    assert briefing.key?("key_figures"), "Keys should be strings"
    assert briefing.key?("open_questions"), "Keys should be strings"
    assert briefing.key?("narrative_threads"), "Keys should be strings"
  end

  test "revise! excludes terminal tool from research_additions" do
    mock_result = {
      content: "Done",
      tool_call_log: [
        { name: "search_knowledge", input: { query: "housing permits" } },
        { name: "complete_research_briefing", input: @mock_tool_response }
      ]
    }

    ResearchBriefingReviserService.any_instance.stubs(:run_tool_loop).returns(mock_result)

    service = ResearchBriefingReviserService.new(@post)
    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: @outline)

    assert_equal 1, result[:research_additions].length
    assert_equal "search_knowledge", result[:research_additions].first[:name]
  end

  # ─── Retry path: terminal tool not called ──────────────────

  test "revise! retries with forced tool_choice when terminal tool not called" do
    # First call: no terminal tool
    mock_result = {
      content: "I need to search first.",
      tool_call_log: [
        { name: "search_knowledge", input: { query: "test" } }
      ]
    }

    # Retry call: returns tool_use
    mock_retry_response = {
      tool_use: [
        { name: "complete_research_briefing", input: @mock_tool_response }
      ]
    }

    service = ResearchBriefingReviserService.new(@post)
    service.stubs(:run_tool_loop).returns(mock_result)

    llm_mock = mock("llm")
    llm_mock.expects(:chat).with(has_entries(tool_choice: { type: "tool", name: "complete_research_briefing" })).returns(mock_retry_response)
    service.instance_variable_set(:@llm, llm_mock)

    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: @outline)

    assert_equal "Updated summary with permit data.", result[:revised_briefing]["topic_summary"]
  end

  test "revise! returns original briefing when retry also fails" do
    # First call: no terminal tool
    mock_result = {
      content: "Stuck.",
      tool_call_log: []
    }

    # Retry call: also no tool_use
    mock_retry_response = { tool_use: [] }

    service = ResearchBriefingReviserService.new(@post)
    service.stubs(:run_tool_loop).returns(mock_result)

    llm_mock = mock("llm")
    llm_mock.stubs(:chat).returns(mock_retry_response)
    service.instance_variable_set(:@llm, llm_mock)

    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: @outline)

    # Should return original briefing, normalized
    assert_equal "Original summary about SF housing.", result[:revised_briefing]["topic_summary"]
  end

  # ─── Outline parameter ─────────────────────────────────────

  test "revise! works with empty outline" do
    mock_result = {
      content: "Done",
      tool_call_log: [
        { name: "complete_research_briefing", input: @mock_tool_response }
      ]
    }

    ResearchBriefingReviserService.any_instance.stubs(:run_tool_loop).returns(mock_result)

    service = ResearchBriefingReviserService.new(@post)
    result = service.revise!(briefing: @briefing, feedback: @feedback, outline: {})

    assert result[:revised_briefing].present?
  end

  # ─── Tool classes ──────────────────────────────────────────

  test "tool_classes returns 3 tools" do
    service = ResearchBriefingReviserService.new(@post)
    assert_equal 3, service.tool_classes.length
  end

  test "CompleteResearchBriefingTool returns success message" do
    tool = ResearchBriefingReviserService::CompleteResearchBriefingTool.new
    result = tool.call({})
    assert_equal "Research briefing revision complete.", result
  end

  test "CompleteResearchBriefingTool has required schema fields" do
    schema = ResearchBriefingReviserService::CompleteResearchBriefingTool.input_schema
    required = schema[:required]
    assert_includes required, "topic_summary"
    assert_includes required, "sections"
  end

  test "SearchKnowledgeTool handles errors gracefully" do
    ContentChunk.stubs(:hybrid_search).raises(Faraday::TimeoutError.new("timeout"))

    tool = ResearchBriefingReviserService::SearchKnowledgeTool.new
    result = tool.call({ "query" => "test" })
    assert_includes result, "Search error"
  end

  test "SearchKnowledgeTool returns empty message for no results" do
    ContentChunk.stubs(:hybrid_search).returns([])

    tool = ResearchBriefingReviserService::SearchKnowledgeTool.new
    result = tool.call({ "query" => "nonexistent" })
    assert_includes result, "No results found"
  end

  test "SearchWebTool handles errors gracefully" do
    ::WebSearchService.stubs(:search).raises(Faraday::TimeoutError.new("timeout"))

    tool = ResearchBriefingReviserService::SearchWebTool.new
    result = tool.call({ "query" => "test" })
    assert_includes result, "Web search error"
  end

  test "SearchWebTool returns empty message for no results" do
    ::WebSearchService.stubs(:search).returns(nil)

    tool = ResearchBriefingReviserService::SearchWebTool.new
    result = tool.call({ "query" => "nonexistent" })
    assert_includes result, "No web results"
  end
end
