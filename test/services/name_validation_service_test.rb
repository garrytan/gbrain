require "test_helper"

class NameValidationServiceTest < ActiveSupport::TestCase
  # ─── non_latin_name? class method ──────────────────────────

  test "non_latin_name? returns true for Chinese characters" do
    assert NameValidationService.non_latin_name?("张伟")
  end

  test "non_latin_name? returns true for Korean characters" do
    assert NameValidationService.non_latin_name?("이민호")
  end

  test "non_latin_name? returns true for Arabic characters" do
    assert NameValidationService.non_latin_name?("محمد أحمد")
  end

  test "non_latin_name? returns true for Cyrillic characters" do
    assert NameValidationService.non_latin_name?("Иван Иванов")
  end

  test "non_latin_name? returns false for Latin characters" do
    refute NameValidationService.non_latin_name?("Lakshmi Venkataraman")
  end

  test "non_latin_name? returns false for romanized name" do
    refute NameValidationService.non_latin_name?("Wei Zhang")
  end

  test "non_latin_name? returns false for Latin with diacritics" do
    refute NameValidationService.non_latin_name?("José García")
  end

  test "non_latin_name? returns false for empty string" do
    refute NameValidationService.non_latin_name?("")
  end

  test "non_latin_name? returns false for hyphenated apostrophe name" do
    refute NameValidationService.non_latin_name?("O'Brien-Smith")
  end

  test "non_latin_name? returns true for mostly CJK name" do
    assert NameValidationService.non_latin_name?("张伟明")
  end

  test "non_latin_name? returns true for CJK with minor Latin" do
    assert NameValidationService.non_latin_name?("田中太郎 A")
  end

  # ─── validate fast-paths ───────────────────────────────────

  test "validate returns too_short for nil" do
    result = NameValidationService.validate(nil)
    refute result[:valid]
    assert_equal "too_short", result[:reason]
  end

  test "validate returns too_short for empty string" do
    result = NameValidationService.validate("")
    refute result[:valid]
    assert_equal "too_short", result[:reason]
  end

  test "validate returns too_short for whitespace only" do
    result = NameValidationService.validate("   ")
    refute result[:valid]
    assert_equal "too_short", result[:reason]
  end

  test "validate returns too_short for single char" do
    result = NameValidationService.validate("A")
    refute result[:valid]
    assert_equal "too_short", result[:reason]
  end

  test "validate returns single_name for one-word name" do
    result = NameValidationService.validate("Bob")
    refute result[:valid]
    assert_equal "single_name", result[:reason]
  end

  test "validate returns single_name for Madonna" do
    result = NameValidationService.validate("Madonna")
    refute result[:valid]
    assert_equal "single_name", result[:reason]
  end

  test "validate does not flag hyphenated name as single" do
    stub_llm_valid
    result = NameValidationService.validate("Mary-Jane")
    assert result[:valid]
  end

  test "validate returns non_latin_name for Chinese characters" do
    result = NameValidationService.validate("张伟")
    refute result[:valid]
    assert_equal "non_latin_name", result[:reason]
    assert result[:message].include?("romanized")
  end

  test "validate returns non_latin_name for Korean characters" do
    result = NameValidationService.validate("이민호")
    refute result[:valid]
    assert_equal "non_latin_name", result[:reason]
  end

  test "validate returns non_latin_name for Arabic characters" do
    result = NameValidationService.validate("محمد أحمد")
    refute result[:valid]
    assert_equal "non_latin_name", result[:reason]
  end

  test "validate returns non_latin_name for Japanese characters" do
    result = NameValidationService.validate("田中太郎")
    refute result[:valid]
    assert_equal "non_latin_name", result[:reason]
  end

  test "validate returns non_latin_name for Hindi characters" do
    result = NameValidationService.validate("राजेश कुमार")
    refute result[:valid]
    assert_equal "non_latin_name", result[:reason]
  end

  # ─── validate LLM path (stubbed) ──────────────────────────

  test "validate returns valid for normal name" do
    stub_llm_valid
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
    assert_equal "valid", result[:reason]
  end

  test "validate returns suspicious_name from LLM" do
    stub_llm_response(valid: false, reason: "suspicious_name", message: "This looks like a test name.")
    result = NameValidationService.validate("Test User")
    refute result[:valid]
    assert_equal "suspicious_name", result[:reason]
  end

  test "validate returns famous_name from LLM" do
    stub_llm_response(valid: false, reason: "famous_name", message: "That's a well-known name!")
    result = NameValidationService.validate("Abraham Lincoln")
    refute result[:valid]
    assert_equal "famous_name", result[:reason]
  end

  test "validate returns valid when LLM passes unusual name" do
    stub_llm_valid
    result = NameValidationService.validate("Gaslight Walla")
    assert result[:valid]
  end

  # ─── fail-open behavior ───────────────────────────────────

  test "validate fails open on Anthropic rate limit error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(
      Anthropic::Errors::RateLimitError.for(
        url: nil, status: 429, headers: {}, body: nil, request: nil, response: nil
      )
    )
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  test "validate fails open on Faraday timeout" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(Faraday::TimeoutError.new("timeout"))
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  test "validate fails open on nil tool_use response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "response", tool_use: nil })
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  test "validate fails open on empty tool_use array" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ tool_use: [] })
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  test "validate fails open on tool_use with nil input" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{ name: "validate_name", input: nil }]
    })
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  test "validate fails open on unexpected error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("boom"))
    result = NameValidationService.validate("Jane Smith")
    assert result[:valid]
  end

  # ─── input sanitization ───────────────────────────────────

  test "validate strips newlines from name" do
    result = NameValidationService.validate("Bob\nSmith")
    # After stripping newlines, "Bob Smith" → goes to LLM (global stub returns valid)
    assert result[:valid]
  end

  test "validate strips tabs from name" do
    result = NameValidationService.validate("Bob\tSmith")
    assert result[:valid]
  end

  test "validate truncates name over 200 chars" do
    long_name = "A" * 100 + " " + "B" * 200
    # Should not crash; truncates to 200 chars
    result = NameValidationService.validate(long_name)
    # After truncation, still has space → not single_name → goes to LLM → valid (stub)
    assert result[:valid]
  end

  # ─── feature flag interaction ─────────────────────────────

  test "validate always runs regardless of feature flag" do
    # NameValidationService.validate does NOT check the feature flag.
    # The feature flag is checked by the User model callback and the controller.
    FeatureFlag.find_by(key: "real_name_gate").update!(enabled: false)
    result = NameValidationService.validate("Bob")
    refute result[:valid]
    assert_equal "single_name", result[:reason]
  end

  private

  def stub_llm_valid
    stub_llm_response(valid: true, reason: "valid", message: "")
  end

  def stub_llm_response(valid:, reason:, message:)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      tool_use: [{
        name: "validate_name",
        input: { valid: valid, reason: reason, message: message }
      }]
    })
  end
end
