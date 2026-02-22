require "test_helper"

class ExaServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub for these tests — we'll mock Faraday instead
    ExaService.any_instance.unstub(:search)

    @service = ExaService.new(verbose: false)

    # Stub api_key to avoid needing real credentials
    @service.stubs(:api_key).returns("test-api-key")
  end

  test "raises ApiKeyMissingError when no API key" do
    service = ExaService.new
    service.stubs(:api_key).returns(nil)
    assert_raises(ExaService::ApiKeyMissingError) do
      service.search(query: "test")
    end
  end

  test "search returns normalized results" do
    raw_response = {
      "results" => [
        {
          "title" => "SF Housing Reform",
          "url" => "https://sfchronicle.com/housing",
          "publishedDate" => "2026-02-20T10:00:00Z",
          "author" => "Jane Doe",
          "image" => "https://sfchronicle.com/image.jpg",
          "summary" => "The Board voted to upzone the west side.",
          "text" => "Full article text here..."
        },
        {
          "title" => "Oakland ADU Update",
          "url" => "https://oaklandside.org/adu",
          "publishedDate" => nil,
          "author" => nil,
          "image" => nil,
          "summary" => "Oakland's ADU permit backlog grows.",
          "text" => "More text here..."
        }
      ]
    }

    stub_faraday_response(200, raw_response)

    results = @service.search(query: "housing California")

    assert_equal 2, results.length

    first = results.first
    assert_equal "SF Housing Reform", first[:title]
    assert_equal "https://sfchronicle.com/housing", first[:url]
    assert_equal "Jane Doe", first[:author]
    assert_equal "The Board voted to upzone the west side.", first[:summary]
    assert_equal "Full article text here...", first[:text]
    assert_instance_of Time, first[:published_date]

    second = results.last
    assert_nil second[:published_date]
    assert_nil second[:author]
  end

  test "search with category and start_date" do
    stub_faraday_response(200, { "results" => [] })

    results = @service.search(
      query: "test",
      num_results: 5,
      category: "news",
      start_date: 1.day.ago
    )

    assert_equal [], results
  end

  test "search raises RateLimitError on 429 after retries" do
    # Stub to avoid sleeping in tests
    @service.stubs(:sleep)

    stub_faraday_response(429, "Rate limited")

    assert_raises(ExaService::RateLimitError) do
      @service.search(query: "test")
    end
  end

  test "search raises ApiKeyMissingError on 401" do
    stub_faraday_response(401, "Unauthorized")

    assert_raises(ExaService::ApiKeyMissingError) do
      @service.search(query: "test")
    end
  end

  test "search raises Error on unexpected status" do
    stub_faraday_response(500, "Internal Server Error")

    assert_raises(ExaService::Error) do
      @service.search(query: "test")
    end
  end

  test "search handles empty results array" do
    stub_faraday_response(200, { "results" => [] })

    results = @service.search(query: "test")
    assert_equal [], results
  end

  test "search handles missing results key" do
    stub_faraday_response(200, { "requestId" => "abc" })

    results = @service.search(query: "test")
    assert_equal [], results
  end

  test "search handles invalid published_date gracefully" do
    raw_response = {
      "results" => [{
        "title" => "Test",
        "url" => "https://example.com",
        "publishedDate" => "not-a-date",
        "text" => "text"
      }]
    }

    stub_faraday_response(200, raw_response)

    results = @service.search(query: "test")
    assert_equal 1, results.length
    assert_nil results.first[:published_date]
  end

  private

  def stub_faraday_response(status, body)
    response = mock("response")
    response.stubs(:status).returns(status)
    response.stubs(:body).returns(body)

    connection = mock("connection")
    connection.stubs(:post).returns(response)

    @service.stubs(:connection).returns(connection)
  end
end
