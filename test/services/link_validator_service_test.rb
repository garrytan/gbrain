require "test_helper"

class LinkValidatorServiceTest < ActiveSupport::TestCase
  setup do
    # Stub DNS resolution for test domains to return public IPs
    # (SSRF protection resolves DNS and checks against blocked ranges)
    Resolv.stubs(:getaddress).with("example.com").returns("93.184.216.34")
    Resolv.stubs(:getaddress).with("a.com").returns("1.2.3.4")
    Resolv.stubs(:getaddress).with("b.com").returns("5.6.7.8")
    Resolv.stubs(:getaddress).with("down.example.com").returns("93.184.216.35")
  end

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

  # ─────────────────────────────────────────────────────────
  # SSRF Protection
  # ─────────────────────────────────────────────────────────

  test "blocks private IP (loopback)" do
    Resolv.stubs(:getaddress).with("evil.com").returns("127.0.0.1")

    results = LinkValidatorService.validate(["https://evil.com"])

    refute results["https://evil.com"][:reachable]
    assert_equal "blocked_address", results["https://evil.com"][:error]
  end

  test "blocks private IP (10.x)" do
    Resolv.stubs(:getaddress).with("internal.com").returns("10.0.0.1")

    results = LinkValidatorService.validate(["https://internal.com"])

    refute results["https://internal.com"][:reachable]
    assert_equal "blocked_address", results["https://internal.com"][:error]
  end

  test "blocks link-local / cloud metadata (169.254.x)" do
    Resolv.stubs(:getaddress).with("metadata.com").returns("169.254.169.254")

    results = LinkValidatorService.validate(["https://metadata.com"])

    refute results["https://metadata.com"][:reachable]
    assert_equal "blocked_address", results["https://metadata.com"][:error]
  end

  test "blocks localhost by name" do
    results = LinkValidatorService.validate(["http://localhost:3000/admin"])

    refute results["http://localhost:3000/admin"][:reachable]
    assert_equal "blocked_address", results["http://localhost:3000/admin"][:error]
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
