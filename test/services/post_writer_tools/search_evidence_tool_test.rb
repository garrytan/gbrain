require "test_helper"

class PostWriterTools::SearchEvidenceToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @post.update_column(:structured_content, {
      "body" => "The measure passed with 62% of the vote in January 2026.",
      "sources" => [{ "url" => "https://example.com/source" }]
    })
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::SearchEvidenceTool.new(
      user: @admin, post: @post, conversation: @conversation
    )
  end

  test "returns error when no claims provided" do
    result = @tool.call({ "claims" => [] })
    assert_includes result, "No claims provided"
  end

  test "returns error when claims key is missing" do
    result = @tool.call({})
    assert_includes result, "No claims provided"
  end

  test "returns error when post has no body and no body param" do
    @post.update_column(:structured_content, {})
    result = @tool.call({
      "claims" => [{ "text" => "test", "category" => "statistic", "context_sentence" => "test context" }]
    })
    assert_includes result, "No body content"
  end

  test "calls FactCheckService.search_evidence and formats results" do
    evidence_result = {
      "claim_1" => {
        supporting: "The ballot measure received 62.1% yes votes.",
        contradicting: "",
        best_source_url: "https://sfelections.org/results",
        best_source_title: "SF Elections Results",
        best_source_type: "exa",
        raw_sources: [
          { title: "SF Elections", url: "https://sfelections.org/results",
            content: "62.1% voted yes", score: 0.95, source: "exa" }
        ]
      }
    }

    FactCheckService.any_instance.stubs(:search_evidence).returns(evidence_result)

    result = @tool.call({
      "claims" => [{
        "text" => "62% of the vote",
        "category" => "statistic",
        "context_sentence" => "The measure passed with 62% of the vote."
      }]
    })

    assert_includes result, "Evidence Search Results"
    assert_includes result, "62% of the vote"
    assert_includes result, "Supporting evidence"
    assert_includes result, "sfelections.org"
    assert_includes result, "[exa]"
  end

  test "handles FactCheckService failure gracefully" do
    FactCheckService.any_instance.stubs(:search_evidence)
      .raises(StandardError.new("Exa API timeout"))

    result = @tool.call({
      "claims" => [{ "text" => "test", "category" => "other", "context_sentence" => "test" }]
    })

    assert_includes result, "Evidence search failed"
    assert_includes result, "Exa API timeout"
  end

  test "handles claims with no evidence found" do
    evidence_result = {
      "claim_1" => {
        supporting: "", contradicting: "",
        best_source_url: "", best_source_title: "",
        best_source_type: "unknown",
        raw_sources: []
      }
    }

    FactCheckService.any_instance.stubs(:search_evidence).returns(evidence_result)

    result = @tool.call({
      "claims" => [{
        "text" => "an obscure claim",
        "category" => "other",
        "context_sentence" => "Some obscure claim that nobody wrote about."
      }]
    })

    assert_includes result, "No evidence found"
  end

  test "nil conversation does not crash" do
    tool = PostWriterTools::SearchEvidenceTool.new(
      user: @admin, post: @post, conversation: nil
    )

    FactCheckService.any_instance.stubs(:search_evidence).returns({})

    result = tool.call({
      "claims" => [{ "text" => "test", "category" => "other", "context_sentence" => "test" }]
    })

    assert_includes result, "Evidence Search Results"
  end

  test "body parameter overrides post structured_content body" do
    custom_body = "The council approved a $5 million budget for parks."

    FactCheckService.any_instance.stubs(:search_evidence).returns({
      "claim_1" => {
        supporting: "Budget was $5M", contradicting: "",
        best_source_url: "", best_source_title: "",
        best_source_type: "unknown", raw_sources: []
      }
    })

    # Verify the service is initialized with the custom body, not the post body
    FactCheckService.expects(:new).with(
      has_entries(body: custom_body)
    ).returns(stub(search_evidence: {
      "claim_1" => {
        supporting: "Budget was $5M", contradicting: "",
        best_source_url: "", best_source_title: "",
        best_source_type: "unknown", raw_sources: []
      }
    }))

    result = @tool.call({
      "body" => custom_body,
      "claims" => [{ "text" => "$5 million budget", "category" => "statistic", "context_sentence" => "The council approved a $5 million budget." }]
    })

    assert_includes result, "Evidence Search Results"
  end
end
