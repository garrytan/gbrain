require "test_helper"

class LinkValidatorServiceTest < ActiveSupport::TestCase
  test "returns reachable true for 200 response" do
    stub_head_request("https://example.com/article", code: "200")

    results = LinkValidatorService.validate(["https://example.com/article"])

    assert results["https://example.com/article"][:reachable]
    assert_equal 200, results["https://example.com/article"][:status]
  end

  test "returns reachable true for 301 redirect" do
    stub_head_request("https://example.com/old", code: "301")

    results = LinkValidatorService.validate(["https://example.com/old"])

    assert results["https://example.com/old"][:reachable]
    assert_equal 301, results["https://example.com/old"][:status]
  end

  test "returns reachable false for 404" do
    stub_head_request("https://example.com/missing", code: "404")

    results = LinkValidatorService.validate(["https://example.com/missing"])

    refute results["https://example.com/missing"][:reachable]
    assert_equal 404, results["https://example.com/missing"][:status]
  end

  test "returns reachable false on network error" do
    Net::HTTP.any_instance.stubs(:request_head).raises(Errno::ECONNREFUSED)

    results = LinkValidatorService.validate(["https://down.example.com"])

    refute results["https://down.example.com"][:reachable]
    assert_equal "Errno::ECONNREFUSED", results["https://down.example.com"][:error]
  end

  test "validates multiple URLs" do
    stub_head_request("https://a.com", code: "200")
    stub_head_request("https://b.com", code: "404")

    results = LinkValidatorService.validate(["https://a.com", "https://b.com"])

    assert results["https://a.com"][:reachable]
    refute results["https://b.com"][:reachable]
  end

  test "returns empty hash for empty input" do
    results = LinkValidatorService.validate([])
    assert_equal({}, results)
  end

  test "deduplicates URLs" do
    stub_head_request("https://example.com", code: "200")

    results = LinkValidatorService.validate(["https://example.com", "https://example.com"])

    assert_equal 1, results.size
  end

  private

  def stub_head_request(url, code:)
    uri = URI.parse(url)
    response = stub(code: code)
    http = stub(use_ssl: nil, "use_ssl=": nil, "open_timeout=": nil, "read_timeout=": nil)
    http.stubs(:request_head).with(uri.request_uri).returns(response)
    Net::HTTP.stubs(:new).with(uri.host, uri.port).returns(http)
  end
end
