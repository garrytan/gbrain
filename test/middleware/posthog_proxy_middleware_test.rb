require "test_helper"

class PosthogProxyMiddlewareTest < ActiveSupport::TestCase
  setup do
    @inner_app = ->(env) { [200, { "Content-Type" => "text/html" }, ["OK"]] }
    @middleware = PosthogProxyMiddleware.new(@inner_app)
  end

  test "non-matching paths pass through to the app" do
    env = rack_env("GET", "/about")
    status, _headers, body = @middleware.call(env)

    assert_equal 200, status
    assert_equal ["OK"], body
  end

  test "proxies /s/static/array.js to asset host" do
    stub_upstream_request("us-assets.i.posthog.com", "/static/array.js",
      response_body: "posthog.js content",
      response_headers: { "Content-Type" => "application/javascript", "Cache-Control" => "public, max-age=86400" })

    env = rack_env("GET", "/s/static/array.js")
    status, headers, body = @middleware.call(env)

    assert_equal 200, status
    assert_equal "application/javascript", headers["Content-Type"]
    assert_equal "public, max-age=86400", headers["Cache-Control"]
    assert_equal ["posthog.js content"], body
  end

  test "proxies /s/e POST to ingest host with body forwarded" do
    event_body = '{"event":"$pageview","properties":{}}'

    stub_upstream_request("us.i.posthog.com", "/e",
      method: :post,
      expected_body: event_body,
      response_body: '{"status":1}')

    env = rack_env("POST", "/s/e", body: event_body, content_type: "application/json")
    status, _headers, body = @middleware.call(env)

    assert_equal 200, status
    assert_equal ['{"status":1}'], body
  end

  test "preserves query strings" do
    stub_upstream_request("us.i.posthog.com", "/decide?v=3&ip=true",
      response_body: '{"featureFlags":{}}')

    env = rack_env("GET", "/s/decide", query_string: "v=3&ip=true")
    status, _headers, body = @middleware.call(env)

    assert_equal 200, status
    assert_equal ['{"featureFlags":{}}'], body
  end

  test "forwards client IP as X-Forwarded-For from Fly-Client-IP" do
    forwarded_ip = nil

    stub_upstream_request("us.i.posthog.com", "/e",
      method: :post,
      capture_request: ->(req) { forwarded_ip = req["X-Forwarded-For"] },
      response_body: '{"status":1}')

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    env["HTTP_FLY_CLIENT_IP"] = "203.0.113.42"
    @middleware.call(env)

    assert_equal "203.0.113.42", forwarded_ip
  end

  test "does NOT forward cookies" do
    forwarded_cookie = "PRESENT"

    stub_upstream_request("us.i.posthog.com", "/e",
      method: :post,
      capture_request: ->(req) { forwarded_cookie = req["Cookie"] },
      response_body: '{"status":1}')

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    env["HTTP_COOKIE"] = "session=secret123"
    @middleware.call(env)

    assert_nil forwarded_cookie
  end

  test "does NOT forward Authorization header" do
    forwarded_auth = "PRESENT"

    stub_upstream_request("us.i.posthog.com", "/e",
      method: :post,
      capture_request: ->(req) { forwarded_auth = req["Authorization"] },
      response_body: '{"status":1}')

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    env["HTTP_AUTHORIZATION"] = "Bearer secret"
    @middleware.call(env)

    assert_nil forwarded_auth
  end

  test "returns 502 on upstream timeout" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout.new("read timeout"))

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    status, _headers, body = @middleware.call(env)

    assert_equal 502, status
    assert_equal ["Bad Gateway"], body
  end

  test "passes through upstream non-2xx status code as-is" do
    mock_response = stub(code: "503", body: "Service Unavailable", :[] => nil)
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    status, _headers, body = @middleware.call(env)

    # Middleware passes through upstream status code as-is
    assert_equal 503, status
    assert_equal ["Service Unavailable"], body
  end

  test "returns 502 on connection refused" do
    Net::HTTP.any_instance.stubs(:request).raises(Errno::ECONNREFUSED.new("Connection refused"))

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    status, _headers, body = @middleware.call(env)

    assert_equal 502, status
    assert_equal ["Bad Gateway"], body
  end

  test "preserves GET method for asset requests" do
    request_method = nil

    stub_upstream_request("us-assets.i.posthog.com", "/static/array.js",
      capture_request: ->(req) { request_method = req.method },
      response_body: "js content")

    env = rack_env("GET", "/s/static/array.js")
    @middleware.call(env)

    assert_equal "GET", request_method
  end

  test "handles bare /s path without trailing slash" do
    stub_upstream_request("us.i.posthog.com", "/",
      response_body: '{"status":"ok"}')

    env = rack_env("GET", "/s")
    status, _headers, body = @middleware.call(env)

    assert_equal 200, status
    assert_equal ['{"status":"ok"}'], body
  end

  test "logs warning on upstream errors" do
    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout.new("timed out"))

    Rails.logger.expects(:warn).with(regexp_matches(/\[PosthogProxy\] Upstream error.*Net::ReadTimeout/))

    env = rack_env("POST", "/s/e", body: "{}", content_type: "application/json")
    @middleware.call(env)
  end

  private

  def rack_env(method, path, body: nil, content_type: nil, query_string: nil)
    env = {
      "REQUEST_METHOD" => method,
      "PATH_INFO" => path,
      "QUERY_STRING" => query_string || "",
      "REMOTE_ADDR" => "127.0.0.1",
      "rack.input" => StringIO.new(body || "")
    }
    env["CONTENT_TYPE"] = content_type if content_type
    env
  end

  def stub_upstream_request(host, path, method: :get, expected_body: nil, capture_request: nil, response_body: "", response_headers: {})
    mock_response = stub(code: "200", body: response_body)
    response_headers.each do |key, value|
      mock_response.stubs(:[]).with(key).returns(value)
    end
    # Return nil for headers not explicitly stubbed
    mock_response.stubs(:[]).with(anything).returns(nil) unless response_headers.any?
    if response_headers.any?
      # Ensure non-listed headers return nil
      all_checked_headers = %w[Content-Type Cache-Control Content-Encoding Access-Control-Allow-Origin]
      (all_checked_headers - response_headers.keys).each do |key|
        mock_response.stubs(:[]).with(key).returns(nil)
      end
    end

    Net::HTTP.any_instance.stubs(:request).with do |req|
      if capture_request
        capture_request.call(req)
      end
      if expected_body
        assert_equal expected_body, req.body
      end
      true
    end.returns(mock_response)
  end
end
