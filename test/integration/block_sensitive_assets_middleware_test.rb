# frozen_string_literal: true

require "test_helper"

class BlockSensitiveAssetsMiddlewareTest < ActionDispatch::IntegrationTest
  # ─── Blocked paths ──────────────────────────────────────────

  test "GET /assets/.manifest.json returns 404" do
    get "/assets/.manifest.json"
    assert_response :not_found
  end

  test "GET nested .manifest.json under /assets/ returns 404" do
    get "/assets/some/dir/.manifest.json"
    assert_response :not_found
  end

  test "POST /assets/.manifest.json returns 404 (all HTTP methods blocked)" do
    post "/assets/.manifest.json"
    assert_response :not_found
  end

  test "PUT /assets/.manifest.json returns 404" do
    put "/assets/.manifest.json"
    assert_response :not_found
  end

  test "DELETE /assets/.manifest.json returns 404" do
    delete "/assets/.manifest.json"
    assert_response :not_found
  end

  test "HEAD /assets/.manifest.json returns 404" do
    head "/assets/.manifest.json"
    assert_response :not_found
  end

  test "GET /assets/foo-abc123.js.map returns 404" do
    get "/assets/foo-abc123.js.map"
    assert_response :not_found
  end

  test "GET /assets/nested/path/foo.map returns 404" do
    get "/assets/nested/path/foo.map"
    assert_response :not_found
  end

  test "GET /assets/foo.tsx returns 404" do
    get "/assets/foo.tsx"
    assert_response :not_found
  end

  test "GET /assets/react/test/ChatApp.test-abc.tsx returns 404" do
    get "/assets/react/test/ChatApp.test-abc.tsx"
    assert_response :not_found
  end

  test "GET /assets/foo.ts returns 404" do
    get "/assets/foo.ts"
    assert_response :not_found
  end

  test "GET /assets/.manifest.json with query string returns 404" do
    get "/assets/.manifest.json?bust=1"
    assert_response :not_found
  end

  # NOTE: passthrough behavior (real .js requests reaching the inner app)
  # is covered by the middleware unit tests below — those use a mock inner app
  # and can deterministically verify whether the middleware short-circuited.
  # Integration tests can't reliably distinguish a Propshaft 404 from the
  # middleware's stealth 404 since both produce 404 with empty body in test env.

  # ─── Direct middleware unit tests ──────────────────────────

  test "middleware unit: blocked path returns bare 404 with no body" do
    middleware = BlockSensitiveAssetsMiddleware.new(->(_env) { [200, {}, ["app"]] })
    status, headers, body = middleware.call({ "PATH_INFO" => "/assets/.manifest.json", "REQUEST_METHOD" => "GET" })
    assert_equal 404, status
    assert_equal "text/plain", headers["content-type"]
    assert_equal "0", headers["content-length"], "Rack 3 requires content-length on empty-body responses"
    assert_equal "no-store", headers["cache-control"], "404 must not be cached — if regex loosens, cached 404s would outlive the deploy"
    assert_equal [], body
  end

  test "middleware unit: percent-encoded paths are decoded before matching (Codex-found bypass)" do
    # Rails/Rack::Files decodes the path before disk lookup. Without decoding
    # locally, /assets/ChatApp%2Etsx slips past the .tsx alternation, the
    # request falls through, and Rails serves the decoded file. Verify each
    # encoded variant of the sensitive extensions/prefixes 404s.
    middleware = BlockSensitiveAssetsMiddleware.new(->(_env) { [200, {}, ["app"]] })
    %w[
      /assets/ChatApp%2Etsx
      /assets/ChatApp%2etsx
      /assets/foo%2Ets
      /assets/foo%2Ejs%2Emap
      /assets/%2Emanifest.json
      /assets/foo.manifest%2Ejson
      /assets/test_mocks%2Factioncable.js
      /assets/test_mocks%2fanything-deadbeef.js
      /assets/sub/foo%2Etsx
    ].each do |path|
      status, _, _ = middleware.call({ "PATH_INFO" => path, "REQUEST_METHOD" => "GET" })
      assert_equal 404, status, "Expected 404 for percent-encoded #{path.inspect}"
    end
  end

  test "middleware unit: invalid percent-encoding falls back gracefully" do
    middleware = BlockSensitiveAssetsMiddleware.new(->(_env) { [200, {}, ["app"]] })
    # Malformed encoding shouldn't raise — decode_path rescues ArgumentError.
    %w[
      /assets/foo%2.tsx
      /assets/foo%GG.tsx
      /assets/foo%.js
    ].each do |path|
      result = middleware.call({ "PATH_INFO" => path, "REQUEST_METHOD" => "GET" })
      # Doesn't raise; either matches the raw path (which still ends in .tsx etc.)
      # and returns 404, or passes through. Either is acceptable; what matters is
      # no exception.
      assert_kind_of Integer, result[0], "Expected a status code, not exception for #{path.inspect}"
    end
  end

  test "middleware unit: PATH_INFO with embedded newline does NOT bypass the regex" do
    # Ruby's `.` excludes \n by default; we set the `m` flag on BLOCKED_PATTERN
    # so `.*` matches across newlines too. Without the flag, /assets/foo\nbar.tsx
    # would slip past .tsx alternation.
    middleware = BlockSensitiveAssetsMiddleware.new(->(_env) { [200, {}, ["app"]] })
    %W[
      /assets/foo\nbar.tsx
      /assets/foo\nbar.ts
      /assets/foo\nbar.map
      /assets/foo\nbar.manifest.json
      /assets/test_mocks/foo\nbar.js
    ].each do |path|
      status, _, _ = middleware.call({ "PATH_INFO" => path, "REQUEST_METHOD" => "GET" })
      assert_equal 404, status, "Expected 404 for #{path.inspect} (newline bypass attempt)"
    end
  end

  test "middleware unit: passthrough path calls inner app" do
    inner_called = false
    inner_app = lambda do |_env|
      inner_called = true
      [200, {}, ["app"]]
    end
    middleware = BlockSensitiveAssetsMiddleware.new(inner_app)
    middleware.call({ "PATH_INFO" => "/assets/application-abc.js", "REQUEST_METHOD" => "GET" })
    assert inner_called, "Inner app should be called for non-blocked paths"
  end

  test "middleware unit: blocked extensions enumeration" do
    inner_app = ->(_env) { [200, {}, ["app"]] }
    middleware = BlockSensitiveAssetsMiddleware.new(inner_app)

    %w[
      /assets/.manifest.json
      /assets/sub/.manifest.json
      /assets/app-abc.js.map
      /assets/sub/app-abc.js.map
      /assets/foo-abc.css.map
      /assets/foo.tsx
      /assets/react/test/Foo.test-abc.tsx
      /assets/foo.ts
      /assets/sub/foo.ts
      /assets/test_mocks/actioncable.js
      /assets/test_mocks/something-abc.js
    ].each do |path|
      status, _, _ = middleware.call({ "PATH_INFO" => path, "REQUEST_METHOD" => "GET" })
      assert_equal 404, status, "Expected 404 for #{path}"
    end

    %w[
      /assets/application-abc.js
      /assets/controllers/foo-abc.js
      /assets/admin-abc.js
      /assets/foo.css
      /assets/foo.png
      /assets/foo.svg
      /foo.tsx
      /foo.map
      /some/path/.manifest.json
      /test_mocks/foo.js
    ].each do |path|
      status, _, _ = middleware.call({ "PATH_INFO" => path, "REQUEST_METHOD" => "GET" })
      assert_not_equal 404, status, "Expected passthrough (not 404) for #{path}"
    end
  end

  test "middleware unit: every HTTP method blocked on sensitive path" do
    inner_app = ->(_env) { [200, {}, ["app"]] }
    middleware = BlockSensitiveAssetsMiddleware.new(inner_app)

    %w[GET HEAD POST PUT PATCH DELETE OPTIONS].each do |method|
      status, _, _ = middleware.call({ "PATH_INFO" => "/assets/.manifest.json", "REQUEST_METHOD" => method })
      assert_equal 404, status, "Expected 404 for #{method} /assets/.manifest.json"
    end
  end
end
