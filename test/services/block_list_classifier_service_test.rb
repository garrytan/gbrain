require "test_helper"

class BlockListClassifierServiceTest < ActiveSupport::TestCase
  setup do
    @account = blocked_accounts(:hydrated_account)
    # Mark all other accounts as already classified so only @account is pending
    BlockedAccount.where.not(id: @account.id).update_all(classified_at: Time.current)
    # Reset our target with proper AR type casting
    @account.update!(classified_at: nil, tags: [], tag_source: nil)
  end

  test "classifies pending accounts" do
    stub_classifier_response([
      { "index" => 1, "tag" => "troll", "reasoning" => "Engages in bad-faith arguments" }
    ])

    service = BlockListClassifierService.new
    result = service.classify_pending

    assert_equal 1, result[:classified]

    @account.reload
    assert_equal ["troll"], @account.tags
    assert_equal "llm", @account.tag_source
    assert_equal "Engages in bad-faith arguments", @account.classification_reasoning
    assert_not_nil @account.classified_at
  end

  test "skips admin-overridden accounts" do
    @account.update!(tag_source: "admin", tags: ["political_opposition"], classified_at: nil)

    service = BlockListClassifierService.new
    result = service.classify_pending

    assert_equal 0, result[:total]
    @account.reload
    assert_equal ["political_opposition"], @account.tags
    assert_equal "admin", @account.tag_source
  end

  test "handles malformed LLM response" do
    stub_classifier_response([])

    service = BlockListClassifierService.new
    result = service.classify_pending

    assert_equal 0, result[:classified]
  end

  test "rejects invalid tags from LLM" do
    stub_classifier_response([
      { "index" => 1, "tag" => "not_a_real_tag", "reasoning" => "Test" }
    ])

    service = BlockListClassifierService.new
    result = service.classify_pending

    @account.reload
    assert_equal [], @account.tags
    assert_nil @account.classified_at
  end

  test "uses diarized_summary when available" do
    @account.update!(diarized_summary: "Political activist opposing tech industry")

    stub_classifier_response([
      { "index" => 1, "tag" => "political_opposition", "reasoning" => "Based on summary" }
    ])

    service = BlockListClassifierService.new
    service.classify_pending

    @account.reload
    assert_equal ["political_opposition"], @account.tags
  end

  private

  def stub_classifier_response(classifications)
    AnthropicAdapter.any_instance.unstub(:chat)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ "name" => "classify_accounts", "input" => { "classifications" => classifications } }],
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 100, output_tokens: 50 }
    })
  end
end
