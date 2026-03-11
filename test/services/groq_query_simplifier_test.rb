# frozen_string_literal: true

require "test_helper"

class GroqQuerySimplifierTest < ActiveSupport::TestCase
  setup do
    # Unstub the global stub so we can test the real service
    GroqQuerySimplifier.any_instance.unstub(:simplify)

    @service = GroqQuerySimplifier.new(verbose: false)
  end

  # ─────────────────────────────────────────────────────────
  # Happy path
  # ─────────────────────────────────────────────────────────
  test "simplify returns simplified query from valid Groq response" do
    stub_groq_text("Anthropic enterprise AI spending")

    result = @service.simplify("Menlo Ventures' 2025 State of Generative AI in the Enterprise report Anthropic earns 40% of enterprise LLM spend")

    assert_equal "Anthropic enterprise AI spending", result
  end

  test "simplify returns short query unchanged when LLM echoes it" do
    stub_groq_text("housing crisis California")

    result = @service.simplify("housing crisis California")

    assert_equal "housing crisis California", result
  end

  # ─────────────────────────────────────────────────────────
  # Response sanitization
  # ─────────────────────────────────────────────────────────
  test "simplify takes first line only from multi-line response" do
    stub_groq_text("SF affordable housing bond\n\nHere's why I simplified it this way...")

    result = @service.simplify("SF Board of Supervisors voted 8-3 to approve the $1.2 billion affordable housing bond measure")

    assert_equal "SF affordable housing bond", result
  end

  test "simplify strips surrounding quotes from response" do
    stub_groq_text('"Flock surveillance California"')

    result = @service.simplify("Flock disabled national lookup for California agencies over a year ago")

    assert_equal "Flock surveillance California", result
  end

  test "simplify discards result when longer than input" do
    stub_groq_text("This is a very long simplified query that is somehow longer than the original short input")

    result = @service.simplify("short query")

    assert_nil result
  end

  test "simplify truncates result to 100 chars" do
    long_but_shorter_than_input = "a" * 110
    input_query = "b" * 200  # Input is longer so length check passes

    stub_groq_text(long_but_shorter_than_input)

    result = @service.simplify(input_query)

    assert result.length <= 100
  end

  test "simplify returns nil for blank LLM response" do
    stub_groq_text("")

    result = @service.simplify("some verbose query about things")

    assert_nil result
  end

  test "simplify returns nil for whitespace-only LLM response" do
    stub_groq_text("   \n  \n  ")

    result = @service.simplify("some verbose query about things")

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # Retry behavior
  # ─────────────────────────────────────────────────────────
  test "simplify retries once on timeout then succeeds" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |_req|
      call_count += 1
      if call_count == 1
        raise Net::ReadTimeout
      else
        true
      end
    }.returns(stub(code: "200", body: groq_text_response("election margins").to_json))

    result = @service.simplify("Won his last four races by margins of 35 points or more")

    assert_equal "election margins", result
    assert_equal 2, call_count
  end

  test "simplify returns nil after all retry attempts fail" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout)

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
  end

  test "simplify returns nil on 4xx client error without retry" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |_req| call_count += 1; true }
      .returns(stub(code: "401", body: "Unauthorized"))

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
    assert_equal 1, call_count, "4xx client error should not trigger retry"
  end

  # ─────────────────────────────────────────────────────────
  # Rate limit
  # ─────────────────────────────────────────────────────────
  test "simplify returns nil on rate limit without retry" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |_req| call_count += 1; true }
      .returns(stub(code: "429", body: ""))

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
    assert_equal 1, call_count, "Rate limit should not trigger retry"
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────
  test "simplify returns nil for nil input" do
    result = @service.simplify(nil)
    assert_nil result
  end

  test "simplify returns nil for blank input" do
    result = @service.simplify("")
    assert_nil result
  end

  test "simplify returns nil when API key not configured" do
    Rails.application.credentials.stubs(:dig).with(:groq, :api_key).returns(nil)
    service = GroqQuerySimplifier.new(verbose: false)

    result = service.simplify("some verbose query about things and stuff")

    assert_nil result
  end

  test "simplify returns nil on malformed JSON response" do
    response = stub(code: "200", body: "not json at all")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
  end

  test "simplify returns nil when response has no choices" do
    response_body = { "choices" => [] }
    stub_groq_raw(response_body)

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
  end

  test "simplify returns nil when message content is missing" do
    response_body = { "choices" => [{ "message" => {} }] }
    stub_groq_raw(response_body)

    result = @service.simplify("some verbose query about things and stuff")

    assert_nil result
  end

  private

  def groq_text_response(text)
    {
      "choices" => [{
        "message" => { "role" => "assistant", "content" => text },
        "finish_reason" => "stop"
      }]
    }
  end

  def stub_groq_text(text)
    stub_groq_raw(groq_text_response(text))
  end

  def stub_groq_raw(response_body, status: 200)
    http_response = stub(code: status.to_s, body: response_body&.to_json || "")
    Net::HTTP.any_instance.stubs(:request).returns(http_response)
  end
end
