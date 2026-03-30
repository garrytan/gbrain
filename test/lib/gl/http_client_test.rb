require "test_helper"
require_relative "../../../lib/gl/http_client"

class Gl::HttpClientTest < ActiveSupport::TestCase
  API_KEY = "test-api-key-123"

  setup do
    @client = Gl::HttpClient.new(api_key: API_KEY, allow_writes: false, session_id: "test-session")
  end

  # ─────────────────────────────────────────────────────────
  # call — success
  # ─────────────────────────────────────────────────────────

  test "call returns result string on success" do
    mock_response = stub(body: { status: "ok", tool: "admin_stats", result: "Stats: 42 users", duration_ms: 150 }.to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("admin_stats", { category: "overview" })
    assert_equal "Stats: 42 users", result
  end

  # ─────────────────────────────────────────────────────────
  # call — error responses
  # ─────────────────────────────────────────────────────────

  test "call returns nil on API error response" do
    mock_response = stub(body: { status: "error", message: "Unknown tool: foo" }.to_json, code: "404")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("foo", {})
    assert_nil result
  end

  test "call returns nil on network timeout" do
    mock_http = stub
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    mock_http.stubs(:request).raises(Net::ReadTimeout)
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("admin_stats", {})
    assert_nil result
  end

  test "call returns nil on connection refused" do
    mock_http = stub
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    mock_http.stubs(:request).raises(Errno::ECONNREFUSED)
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("admin_stats", {})
    assert_nil result
  end

  test "call returns nil on non-JSON response" do
    mock_response = stub(body: "<html>502 Bad Gateway</html>", code: "502")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("admin_stats", {})
    assert_nil result
  end

  test "call returns nil on SSL error" do
    mock_http = stub
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    mock_http.stubs(:request).raises(OpenSSL::SSL::SSLError.new("certificate verify failed"))
    Net::HTTP.stubs(:new).returns(mock_http)

    result = @client.call("admin_stats", {})
    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # tool_definitions
  # ─────────────────────────────────────────────────────────

  test "tool_definitions fetches and parses JSON" do
    mock_response = stub(body: [
      { name: "admin_stats", description: "Show stats", write: false },
      { name: "ingest_url", description: "Ingest a URL", write: true }
    ].to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    defns = @client.tool_definitions
    assert_equal 2, defns.length
    assert_equal "admin_stats", defns[0]["name"]
  end

  # ─────────────────────────────────────────────────────────
  # tool_classes
  # ─────────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────────
  # validate_key
  # ─────────────────────────────────────────────────────────

  test "validate_key returns true with tool count on success" do
    mock_response = stub(body: [
      { name: "admin_stats", description: "Show stats" },
      { name: "ingest_url", description: "Ingest" }
    ].to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    valid, detail = @client.validate_key
    assert valid
    assert_equal 2, detail
  end

  test "validate_key returns false on 401" do
    mock_response = stub(body: { status: "error", message: "Unauthorized" }.to_json, code: "401")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    valid, detail = @client.validate_key
    assert_not valid
    assert_equal "Invalid API key", detail
  end

  test "validate_key returns false on connection refused" do
    mock_http = stub
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    mock_http.stubs(:request).raises(Errno::ECONNREFUSED)
    Net::HTTP.stubs(:new).returns(mock_http)

    valid, detail = @client.validate_key
    assert_not valid
    assert_includes detail, "Connection refused"
  end

  # ─────────────────────────────────────────────────────────
  # tool_classes
  # ─────────────────────────────────────────────────────────

  # ─────────────────────────────────────────────────────────
  # target URL resolution
  # ─────────────────────────────────────────────────────────

  test "dev target uses CONDUCTOR_PORT when set" do
    original_conductor = ENV["CONDUCTOR_PORT"]
    original_port = ENV["PORT"]
    ENV["CONDUCTOR_PORT"] = "3007"
    ENV.delete("PORT")
    url = Gl::HttpClient::TARGETS["dev"].call
    assert_equal "http://localhost:3007", url
  ensure
    ENV["CONDUCTOR_PORT"] = original_conductor
    ENV["PORT"] = original_port
  end

  test "dev target falls back to PORT then 3000" do
    original_conductor = ENV["CONDUCTOR_PORT"]
    original_port = ENV["PORT"]
    ENV.delete("CONDUCTOR_PORT")
    ENV["PORT"] = "4000"
    url = Gl::HttpClient::TARGETS["dev"].call
    assert_equal "http://localhost:4000", url

    ENV.delete("PORT")
    url = Gl::HttpClient::TARGETS["dev"].call
    assert_equal "http://localhost:3000", url
  ensure
    ENV["CONDUCTOR_PORT"] = original_conductor
    ENV["PORT"] = original_port
  end

  test "staging target defaults to public staging URL" do
    url = Gl::HttpClient::TARGETS["staging"].call
    assert_equal "https://garryslist-staging.fly.dev", url
  end

  test "prod target defaults to public prod URL" do
    url = Gl::HttpClient::TARGETS["prod"].call
    assert_equal "https://garryslist.org", url
  end

  test "base_url parameter overrides target default" do
    client = Gl::HttpClient.new(api_key: "key", base_url: "http://custom:9999")
    # Verify it uses the custom URL by checking that requests go to the right host
    mock_response = stub(body: [].to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.expects(:new).with("custom", 9999).returns(mock_http)

    client.tool_definitions
  end

  test "GL_API_URL env var overrides base_url parameter" do
    original = ENV["GL_API_URL"]
    ENV["GL_API_URL"] = "http://env-override:8888"
    client = Gl::HttpClient.new(api_key: "key", base_url: "http://ignored:9999")

    mock_response = stub(body: [].to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.expects(:new).with("env-override", 8888).returns(mock_http)

    client.tool_definitions
  ensure
    ENV["GL_API_URL"] = original
  end

  # ─────────────────────────────────────────────────────────
  # tool_classes
  # ─────────────────────────────────────────────────────────

  test "tool_classes returns ToolStub objects with write? field" do
    mock_response = stub(body: [
      { name: "admin_stats", description: "Show stats", write: false },
      { name: "ingest_url", description: "Ingest a URL", write: true }
    ].to_json, code: "200")
    mock_http = stub(request: mock_response)
    mock_http.stubs(:use_ssl=)
    mock_http.stubs(:open_timeout=)
    mock_http.stubs(:read_timeout=)
    Net::HTTP.stubs(:new).returns(mock_http)

    stubs = @client.tool_classes
    assert_equal 2, stubs.length

    stats = stubs.find { |s| s.name == "admin_stats" }
    assert_not stats.write?

    ingest = stubs.find { |s| s.name == "ingest_url" }
    assert ingest.write?
  end
end
