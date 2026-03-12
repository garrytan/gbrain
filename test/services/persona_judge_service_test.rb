# frozen_string_literal: true

require "test_helper"

class PersonaJudgeServiceTest < ActiveSupport::TestCase
  test "pg_prompt includes title and body" do
    prompt = PersonaJudgeService.pg_prompt(title: "Test Title", body: "Test Body")
    assert_includes prompt, "Test Title"
    assert_includes prompt, "Test Body"
    assert_includes prompt, "Paul Graham"
    assert_includes prompt, "pg_approval"
  end

  test "pg_prompt includes community defense note when article type set" do
    prompt = PersonaJudgeService.pg_prompt(title: "T", body: "B", article_type: "community_defense")
    assert_includes prompt, "community_defense"
    assert_includes prompt, "manifesto register"
  end

  test "berkeley_reader_prompt includes title and body" do
    prompt = PersonaJudgeService.berkeley_reader_prompt(title: "Test", body: "Body text")
    assert_includes prompt, "Test"
    assert_includes prompt, "Body text"
    assert_includes prompt, "Berkeley"
    assert_includes prompt, "berkeley_reader"
  end

  test "berkeley_reader_prompt includes article type note for policy" do
    prompt = PersonaJudgeService.berkeley_reader_prompt(title: "T", body: "B", article_type: "policy_argument")
    assert_includes prompt, "evidence-driven"
  end

  test "evaluate calls AnthropicAdapter and extracts score" do
    mock_response = { content: "Good writing, clear thinking.\n{\"pg_approval\": 0.75}" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = PersonaJudgeService.evaluate(:pg_approval, title: "Title", body: "Body")
    assert_equal 0.75, result[:score]
    assert_includes result[:critique], "Good writing"
  end

  test "evaluate returns error on timeout" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(Faraday::TimeoutError, "timed out")

    result = PersonaJudgeService.evaluate(:pg_approval, title: "T", body: "B")
    assert_nil result[:score]
    assert_includes result[:error], "TimeoutError"
  end

  test "evaluate handles malformed JSON gracefully" do
    mock_response = { content: "Great piece. {not valid json}" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = PersonaJudgeService.evaluate(:pg_approval, title: "T", body: "B")
    assert_nil result[:score]
    assert result[:critique].present?
  end

  test "evaluate raises on unknown judge name" do
    # ArgumentError is raised BEFORE the rescue block for StandardError
    assert_raises(ArgumentError) do
      PersonaJudgeService.evaluate(:unknown_judge, title: "T", body: "B")
    end
  end

  test "JUDGES constant defines both persona judges" do
    assert_includes PersonaJudgeService::JUDGES.keys, :pg_approval
    assert_includes PersonaJudgeService::JUDGES.keys, :berkeley_reader
  end
end
