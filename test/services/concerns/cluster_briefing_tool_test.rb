require "test_helper"

class ClusterBriefingToolTest < ActiveSupport::TestCase
  # Test helper class that includes the concern.
  # Must have @llm and include VerboseLogging (concern requirements).
  class TestClusterer
    include VerboseLogging
    include ClusterBriefingTool

    attr_reader :llm

    def initialize(llm:)
      @llm = llm
      self.verbose_logging = false
    end
  end

  setup do
    AnthropicAdapter.any_instance.unstub(:chat)

    @mock_llm = mock("llm_client")
    @clusterer = TestClusterer.new(llm: @mock_llm)
  end

  # ─────────────────────────────────────────────────────────
  # T1: BRIEFING_TOOL_SCHEMA structure
  # ─────────────────────────────────────────────────────────
  test "BRIEFING_TOOL_SCHEMA has required structure" do
    schema = ClusterBriefingTool::BRIEFING_TOOL_SCHEMA

    assert_equal "produce_briefing", schema[:name]
    assert schema[:description].present?
    assert_equal "object", schema[:input_schema][:type]
    assert schema[:input_schema][:properties][:clusters].present?
    assert_equal "array", schema[:input_schema][:properties][:clusters][:type]

    # Verify required fields on cluster items
    item_required = schema[:input_schema][:properties][:clusters][:items][:required]
    assert_includes item_required, "headline"
    assert_includes item_required, "worthiness_score"
    assert_includes item_required, "article_ids"
  end

  # ─────────────────────────────────────────────────────────
  # T2: parse_briefing_response — valid tool_use
  # ─────────────────────────────────────────────────────────
  test "parse_briefing_response extracts clusters from valid tool_use" do
    response = build_tool_response([
      { "headline" => "Test Cluster", "worthiness_score" => 80, "article_ids" => [1, 2] }
    ])

    clusters = @clusterer.parse_briefing_response(response)

    assert_equal 1, clusters.length
    assert_equal "Test Cluster", clusters.first["headline"]
    assert_equal 80, clusters.first["worthiness_score"]
  end

  # ─────────────────────────────────────────────────────────
  # T3: parse_briefing_response — no tool_use
  # ─────────────────────────────────────────────────────────
  test "parse_briefing_response returns nil when no tool_use" do
    response = { content: "I can't produce clusters.", tool_use: nil, stop_reason: "end_turn", metadata: {} }

    result = @clusterer.parse_briefing_response(response)

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # T4: parse_briefing_response — invalid format
  # ─────────────────────────────────────────────────────────
  test "parse_briefing_response returns nil when invalid format" do
    response = {
      content: "",
      tool_use: [{ id: "tool_1", name: "produce_briefing", input: { "clusters" => "not an array" } }],
      stop_reason: "tool_use",
      metadata: {}
    }

    result = @clusterer.parse_briefing_response(response)

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # T5: parse_briefing_response — string and symbol keys
  # ─────────────────────────────────────────────────────────
  test "parse_briefing_response handles both string and symbol keys" do
    # String keys (typical from API)
    response_string = build_tool_response([{ "headline" => "String Keys", "worthiness_score" => 70, "article_ids" => [1] }])
    clusters_string = @clusterer.parse_briefing_response(response_string)
    assert_equal 1, clusters_string.length

    # Symbol keys (possible from some parsing paths)
    response_symbol = {
      content: "",
      tool_use: [{ id: "tool_1", name: "produce_briefing", input: { clusters: [{ headline: "Symbol Keys" }] } }],
      stop_reason: "tool_use",
      metadata: {}
    }
    clusters_symbol = @clusterer.parse_briefing_response(response_symbol)
    assert_equal 1, clusters_symbol.length
  end

  # ─────────────────────────────────────────────────────────
  # T9: call_clustering_llm passes correct kwargs to LlmClient
  # ─────────────────────────────────────────────────────────
  test "call_clustering_llm passes correct kwargs to LlmClient" do
    expected_tool = ClusterBriefingTool::BRIEFING_TOOL_SCHEMA
    expected_tool_choice = { type: "tool", name: "produce_briefing" }

    @mock_llm.expects(:chat).with(
      has_entries(
        messages: [{ role: :user, content: "test prompt" }],
        tools: [expected_tool],
        tool_choice: expected_tool_choice,
        max_tokens: 16384
      )
    ).returns(build_tool_response([{ "headline" => "Test", "worthiness_score" => 80, "article_ids" => [1] }]))

    result = @clusterer.call_clustering_llm(prompt: "test prompt")

    assert_equal 1, result.length
  end

  # ─────────────────────────────────────────────────────────
  # T10: call_clustering_llm returns parsed clusters (roundtrip)
  # ─────────────────────────────────────────────────────────
  test "call_clustering_llm returns parsed clusters from full roundtrip" do
    clusters_data = [
      {
        "headline" => "Housing Reform Advances",
        "angle" => "policy impact",
        "why_interesting" => "Board voted to upzone west side",
        "worthiness_score" => 92,
        "article_ids" => [1, 2, 3],
        "evidence_preview" => [{ "title" => "SF Zoning Reform", "url" => "https://sfchronicle.com/zoning" }],
        "editorial_brief" => "Cover the upzoning vote."
      }
    ]

    @mock_llm.stubs(:chat).returns(build_tool_response(clusters_data))

    result = @clusterer.call_clustering_llm(prompt: "test prompt with articles")

    assert_equal 1, result.length
    cluster = result.first
    assert_equal "Housing Reform Advances", cluster["headline"]
    assert_equal 92, cluster["worthiness_score"]
    assert_equal [1, 2, 3], cluster["article_ids"]
    assert_equal 1, cluster["evidence_preview"].length
    assert_equal "Cover the upzoning vote.", cluster["editorial_brief"]
  end

  test "call_clustering_llm accepts custom max_tokens" do
    @mock_llm.expects(:chat).with(
      has_entries(max_tokens: 4096)
    ).returns(build_tool_response([{ "headline" => "Test", "worthiness_score" => 80, "article_ids" => [1] }]))

    result = @clusterer.call_clustering_llm(prompt: "test prompt", max_tokens: 4096)
    assert_equal 1, result.length
  end

  test "call_clustering_llm returns nil when LLM returns no tool response" do
    @mock_llm.stubs(:chat).returns({
      content: "I can't cluster these.",
      tool_use: nil,
      stop_reason: "end_turn",
      metadata: {}
    })

    result = @clusterer.call_clustering_llm(prompt: "test prompt")

    assert_nil result
  end

  test "call_clustering_llm returns nil on timeout" do
    @mock_llm.stubs(:chat).raises(Timeout::Error.new("LLM clustering call timed out after 120s"))

    result = @clusterer.call_clustering_llm(prompt: "test prompt")

    assert_nil result
  end

  test "call_clustering_llm returns nil for empty tool_use array" do
    @mock_llm.stubs(:chat).returns({
      content: "",
      tool_use: [],
      stop_reason: "tool_use",
      metadata: {}
    })

    result = @clusterer.call_clustering_llm(prompt: "test prompt")

    assert_nil result
  end

  private

  def build_tool_response(clusters)
    {
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: { "clusters" => clusters }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 }
    }
  end
end
