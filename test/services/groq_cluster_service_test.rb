# frozen_string_literal: true

require "test_helper"

class GroqClusterServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub the global stub so we can test the real service
    GroqClusterService.any_instance.unstub(:cluster!)

    @service = GroqClusterService.new(verbose: false)
    @articles = [
      { title: "SF Housing Reform", url: "https://example.com/1", snippet: "Zoning changes approved.", score: 0.9, date: "2026-02-20" },
      { title: "BART Extension", url: "https://example.com/2", snippet: "South Bay BART opens.", score: 0.8, date: "2026-02-19" },
      { title: "Mayor Lurie Speech", url: "https://example.com/3", snippet: "City budget details.", score: 0.7, date: "2026-02-18" }
    ]
  end

  # ─────────────────────────────────────────────────────────
  # Happy path
  # ─────────────────────────────────────────────────────────
  test "cluster! returns clusters from valid Groq response" do
    stub_groq_response(valid_groq_response)

    result = @service.cluster!(query: "SF housing", articles: @articles)

    assert result.is_a?(Array)
    assert result.size >= 1
    assert result.first["headline"].present?
    assert result.first["worthiness_score"].is_a?(Integer)
  end

  test "cluster! validates article_ids against input articles" do
    response = valid_groq_response(article_ids: [1, 2, 99])
    stub_groq_response(response)

    result = @service.cluster!(query: "test", articles: @articles)

    # article_id 99 should be filtered out (only 3 articles)
    cluster = result.first
    assert_not_includes cluster["article_ids"].map(&:to_i), 99
  end

  # ─────────────────────────────────────────────────────────
  # Retry behavior
  # ─────────────────────────────────────────────────────────
  test "cluster! retries once on timeout then succeeds" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |_req|
      call_count += 1
      if call_count == 1
        raise Net::ReadTimeout
      else
        true
      end
    }.returns(stub(code: "200", body: valid_groq_response.to_json))

    result = @service.cluster!(query: "test", articles: @articles)
    assert result.is_a?(Array)
    assert_equal 2, call_count
  end

  test "cluster! returns nil after both attempts fail" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout)

    result = @service.cluster!(query: "test", articles: @articles)
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # Rate limit
  # ─────────────────────────────────────────────────────────
  test "cluster! returns nil on rate limit without retry" do
    call_count = 0
    Net::HTTP.any_instance.stubs(:request).with { |_req| call_count += 1; true }
      .returns(stub(code: "429", body: ""))

    result = @service.cluster!(query: "test", articles: @articles)
    assert_nil result
    assert_equal 1, call_count, "Rate limit should not trigger retry"
  end

  # ─────────────────────────────────────────────────────────
  # Edge cases
  # ─────────────────────────────────────────────────────────
  test "cluster! returns nil for empty articles" do
    result = @service.cluster!(query: "test", articles: [])
    assert_nil result
  end

  test "cluster! returns nil when API key not configured" do
    Rails.application.credentials.stubs(:dig).with(:groq, :api_key).returns(nil)
    service = GroqClusterService.new(verbose: false)

    result = service.cluster!(query: "test", articles: @articles)
    assert_nil result
  end

  test "cluster! returns nil on malformed JSON response" do
    response = stub(code: "200", body: "not json at all")
    Net::HTTP.any_instance.stubs(:request).returns(response)

    result = @service.cluster!(query: "test", articles: @articles)
    assert_nil result
  end

  test "cluster! returns nil when response has no tool_calls" do
    response_body = {
      "choices" => [{ "message" => { "content" => "no tools" }, "finish_reason" => "stop" }]
    }
    stub_groq_response(response_body)

    result = @service.cluster!(query: "test", articles: @articles)
    assert_nil result
  end

  test "cluster! returns nil on content_filter finish_reason" do
    response_body = {
      "choices" => [{
        "message" => { "tool_calls" => [{ "function" => { "name" => "produce_briefing", "arguments" => '{"clusters":[]}' } }] },
        "finish_reason" => "content_filter"
      }]
    }
    stub_groq_response(response_body)

    result = @service.cluster!(query: "test", articles: @articles)
    assert_nil result
  end

  private

  def valid_groq_response(article_ids: [1, 2])
    clusters = [{
      "headline" => "Housing Reform in SF",
      "worthiness_score" => 85,
      "article_ids" => article_ids,
      "why_interesting" => "Major zoning overhaul",
      "editorial_brief" => "Cover the policy changes",
      "evidence_preview" => [{ "title" => "SF Housing Reform", "url" => "https://example.com/1" }]
    }]

    {
      "choices" => [{
        "message" => {
          "tool_calls" => [{
            "function" => {
              "name" => "produce_briefing",
              "arguments" => { "clusters" => clusters }.to_json
            }
          }]
        },
        "finish_reason" => "tool_calls"
      }]
    }
  end

  def stub_groq_response(response_body, status: 200)
    http_response = stub(code: status.to_s, body: response_body&.to_json || "")
    Net::HTTP.any_instance.stubs(:request).returns(http_response)
  end
end
