require "test_helper"

class CrustDataServiceTest < ActiveSupport::TestCase
  STUB_PROFILE = {
    "name" => "Test User",
    "headline" => "Software Engineer",
    "about" => "Stubbed LinkedIn profile"
  }.freeze

  setup do
    # Unstub global CrustData stubs to test the service directly
    CrustDataService.any_instance.unstub(:enrich_by_linkedin_url)
    CrustDataService.any_instance.unstub(:enrich_by_email)
    # Stub the API key check so CrustDataService.new doesn't raise
    Rails.application.credentials.stubs(:dig).with(:crustdata, :api_key).returns("test_key")
  end

  teardown do
    # Re-stub for other tests
    CrustDataService.any_instance.stubs(:enrich_by_linkedin_url).returns(STUB_PROFILE.dup)
    CrustDataService.any_instance.stubs(:enrich_by_email).returns(STUB_PROFILE.dup)
  end

  test "HTTP 200 with array response returns first profile" do
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns([{ "name" => "Jane Doe", "headline" => "CEO", "location" => "SF" }].to_json)

    mock_net_http(response)

    service = CrustDataService.new
    result = service.enrich_by_linkedin_url("https://www.linkedin.com/in/janedoe")

    assert_equal "Jane Doe", result["name"]
    assert_equal "CEO", result["headline"]
  end

  test "HTTP 200 with hash response returns profile directly" do
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns({ "name" => "Jane Doe", "headline" => "CEO" }.to_json)

    mock_net_http(response)

    service = CrustDataService.new
    result = service.enrich_by_linkedin_url("https://www.linkedin.com/in/janedoe")

    assert_equal "Jane Doe", result["name"]
    assert_equal "CEO", result["headline"]
  end

  test "HTTP 429 raises RateLimitError" do
    response = Net::HTTPTooManyRequests.new("1.1", "429", "Too Many Requests")
    response.stubs(:body).returns("Rate limited")

    mock_net_http(response)

    service = CrustDataService.new

    assert_raises CrustDataService::RateLimitError do
      service.enrich_by_linkedin_url("https://www.linkedin.com/in/janedoe")
    end
  end

  test "HTTP 500 raises Error with code and body" do
    response = Net::HTTPInternalServerError.new("1.1", "500", "Internal Server Error")
    response.stubs(:body).returns("Internal server error")

    mock_net_http(response)

    service = CrustDataService.new

    error = assert_raises CrustDataService::Error do
      service.enrich_by_linkedin_url("https://www.linkedin.com/in/janedoe")
    end
    assert_includes error.message, "500"
  end

  test "invalid JSON raises Error" do
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns("not json")

    mock_net_http(response)

    service = CrustDataService.new

    assert_raises CrustDataService::Error do
      service.enrich_by_linkedin_url("https://www.linkedin.com/in/janedoe")
    end
  end

  # ── enrich_by_email tests ──

  test "enrich_by_email success returns profile" do
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns([{ "name" => "Jane Doe", "headline" => "CEO" }].to_json)

    mock_net_http(response)

    service = CrustDataService.new
    result = service.enrich_by_email("jane@acme.com")

    assert_equal "Jane Doe", result["name"]
    assert_equal "CEO", result["headline"]
  end

  test "enrich_by_email with blank email returns nil" do
    # Empty array response means no match
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns([].to_json)

    mock_net_http(response)

    service = CrustDataService.new
    result = service.enrich_by_email("")

    assert_nil result
  end

  test "enrich_by_email HTTP 429 raises RateLimitError" do
    response = Net::HTTPTooManyRequests.new("1.1", "429", "Too Many Requests")
    response.stubs(:body).returns("Rate limited")

    mock_net_http(response)

    service = CrustDataService.new
    assert_raises CrustDataService::RateLimitError do
      service.enrich_by_email("jane@acme.com")
    end
  end

  test "enrich_by_email HTTP 500 raises Error" do
    response = Net::HTTPInternalServerError.new("1.1", "500", "Internal Server Error")
    response.stubs(:body).returns("Internal server error")

    mock_net_http(response)

    service = CrustDataService.new
    error = assert_raises CrustDataService::Error do
      service.enrich_by_email("jane@acme.com")
    end
    assert_includes error.message, "500"
  end

  test "HTTP 404 returns nil (no match found)" do
    response = Net::HTTPNotFound.new("1.1", "404", "Not Found")
    response.stubs(:body).returns([{ "error" => "No data found for the business_email: test@example.com." }].to_json)

    mock_net_http(response)

    service = CrustDataService.new
    result = service.enrich_by_email("test@example.com")

    assert_nil result
  end

  test "enrich_by_email sends business_email parameter" do
    response = Net::HTTPOK.new("1.1", "200", "OK")
    response.stubs(:body).returns([{ "name" => "Jane Doe" }].to_json)

    http = mock_net_http(response)

    # Verify the request URL contains business_email param
    http.stubs(:request).with { |req| req.uri.query.include?("business_email=") }.returns(response)

    service = CrustDataService.new
    result = service.enrich_by_email("jane@acme.com")
    assert_equal "Jane Doe", result["name"]
  end

  private

  def mock_net_http(response)
    http = stub
    http.stubs(:"use_ssl=")
    http.stubs(:"open_timeout=")
    http.stubs(:"read_timeout=")
    http.stubs(:request).returns(response)
    Net::HTTP.stubs(:new).returns(http)
    http
  end
end
