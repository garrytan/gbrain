require "test_helper"

class LlmOutputValidatorTest < ActiveSupport::TestCase
  # Test harness: include the concern in a test class with a controllable retry
  class TestValidator
    include LlmOutputValidator

    attr_accessor :retry_result

    def perform_truncation_retry(missing_fields, context)
      @retry_result
    end
  end

  setup do
    @validator = TestValidator.new
  end

  # ─────────────────────────────────────────────────────────
  # validate_tool_output
  # ─────────────────────────────────────────────────────────

  test "returns valid true when all required fields present" do
    output = { title: "Hello", body: "World", tldr: "Summary" }
    result = @validator.validate_tool_output(output, required_fields: %w[title body tldr])

    assert result[:valid]
    assert_empty result[:missing_fields]
  end

  test "returns missing fields when output omits required keys" do
    output = { title: "Hello", body: "World" }
    result = @validator.validate_tool_output(output, required_fields: %w[title body tldr outline])

    refute result[:valid]
    assert_equal [:tldr, :outline], result[:missing_fields]
  end

  test "returns all fields as missing when output is nil" do
    result = @validator.validate_tool_output(nil, required_fields: %w[title body])

    refute result[:valid]
    assert_equal [:title, :body], result[:missing_fields]
  end

  test "returns valid true for empty required list" do
    output = { anything: "here" }
    result = @validator.validate_tool_output(output, required_fields: [])

    assert result[:valid]
    assert_empty result[:missing_fields]
  end

  # ─────────────────────────────────────────────────────────
  # retry_for_missing_fields
  # ─────────────────────────────────────────────────────────

  test "retries and merges missing fields on max_tokens truncation" do
    original = { prior_takes: ["take1"], outline: nil }
    @validator.retry_result = { prior_takes: ["rewritten"], outline: { sections: [{ header: "Test" }] } }

    result = @validator.retry_for_missing_fields(
      original, [:outline],
      stop_reason: "max_tokens",
      context: { bundle_id: 1 }
    )

    # Outline was recovered
    assert_equal({ sections: [{ header: "Test" }] }, result[:outline])
    # prior_takes was NOT overwritten (selective merge only fills missing)
    assert_equal ["take1"], result[:prior_takes]
  end

  test "accepts partial and alerts Sentry when retry still incomplete" do
    original = { prior_takes: ["take1"], outline: nil }
    @validator.retry_result = { outline: nil }  # Retry also fails to include outline

    Sentry.expects(:capture_message).once if defined?(Sentry)

    result = @validator.retry_for_missing_fields(
      original, [:outline],
      stop_reason: "max_tokens",
      context: { bundle_id: 1 }
    )

    # Outline still nil — accepted gracefully
    assert_nil result[:outline]
    assert_equal ["take1"], result[:prior_takes]
  end

  test "skips retry when stop_reason is not max_tokens" do
    original = { title: "Hello", outline: nil }
    @validator.retry_result = { outline: { sections: [] } }

    Sentry.expects(:capture_message).once if defined?(Sentry)

    result = @validator.retry_for_missing_fields(
      original, [:outline],
      stop_reason: "end_turn",
      context: { bundle_id: 1 }
    )

    # Should NOT have retried — outline stays nil
    assert_nil result[:outline]
  end

  test "only merges missing fields, preserves existing values" do
    original = {
      prior_takes: ["original_take"],
      evidence_inventory: ["original_evidence"],
      outline: nil,
      weakest_point: nil
    }
    @validator.retry_result = {
      prior_takes: ["rewritten_take"],       # Should NOT overwrite
      evidence_inventory: ["rewritten_ev"],  # Should NOT overwrite
      outline: { sections: [] },             # Should fill in (was nil)
      weakest_point: "some weakness"         # Should fill in (was nil)
    }

    result = @validator.retry_for_missing_fields(
      original, [:outline, :weakest_point],
      stop_reason: "max_tokens",
      context: {}
    )

    # Missing fields were filled
    assert_equal({ sections: [] }, result[:outline])
    assert_equal "some weakness", result[:weakest_point]

    # Existing fields were preserved (not overwritten by retry)
    assert_equal ["original_take"], result[:prior_takes]
    assert_equal ["original_evidence"], result[:evidence_inventory]
  end
end
