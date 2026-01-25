require "test_helper"

class PoliticsFilterServiceTest < ActiveSupport::TestCase
  setup do
    @service = PoliticsFilterService.new(verbose: false)
  end

  # Response parsing tests (don't require API calls)
  test "parse_response extracts is_political true" do
    response = '{"is_political": true, "category": "housing", "reason": "About zoning"}'
    result = @service.send(:parse_response, response)

    assert_equal true, result[:is_political]
    assert_equal "housing", result[:category]
    assert_equal "About zoning", result[:reason]
  end

  test "parse_response extracts is_political false" do
    response = '{"is_political": false, "category": "personal", "reason": "Dinner plans"}'
    result = @service.send(:parse_response, response)

    assert_equal false, result[:is_political]
    assert_equal "personal", result[:category]
  end

  test "parse_response handles markdown code blocks" do
    response = "```json\n{\"is_political\": true, \"category\": \"safety\", \"reason\": \"Crime\"}\n```"
    result = @service.send(:parse_response, response)

    assert_equal true, result[:is_political]
    assert_equal "safety", result[:category]
  end

  test "parse_response defaults to political on parse error" do
    result = @service.send(:parse_response, "not valid json")

    assert_equal true, result[:is_political]
    assert_equal "parse_error", result[:category]
  end

  test "parse_response handles missing fields" do
    response = '{"is_political": true}'
    result = @service.send(:parse_response, response)

    assert_equal true, result[:is_political]
    assert_equal "", result[:category]
    assert_equal "", result[:reason]
  end

  test "includes LlmResponseParser concern" do
    assert @service.respond_to?(:parse_llm_json)
  end

  test "initializes with stats tracking" do
    service = PoliticsFilterService.new(verbose: false)
    stats = service.instance_variable_get(:@stats)

    assert_equal 0, stats[:political]
    assert_equal 0, stats[:non_political]
    assert_equal 0, stats[:errors]
  end

  test "filter_tweets returns empty array for empty input" do
    result = @service.filter_tweets([])
    assert_equal [], result
  end
end
