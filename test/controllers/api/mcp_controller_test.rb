# frozen_string_literal: true

require "test_helper"

class Api::McpControllerTest < ActionDispatch::IntegrationTest
  TOOLS_KEY = "test-tools-api-key-12345"

  setup do
    @admin = users(:admin_user)

    # Mock shared API key for fallback auth
    original_credentials = Rails.application.credentials
    mock_credentials = Object.new
    mock_credentials.define_singleton_method(:dig) do |*args|
      if args == [:api, :tools_key]
        TOOLS_KEY
      else
        original_credentials.dig(*args)
      end
    end
    Rails.application.stubs(:credentials).returns(mock_credentials)

    # Reset cached MCP server instance
    Gl::McpServerFactory.reset!
  end

  teardown do
    Gl::McpServerFactory.reset!
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "returns 401 without authorization header" do
    mcp_request("initialize")
    assert_response :unauthorized
  end

  test "returns 401 with invalid token" do
    mcp_request("initialize", token: "bad-token")
    assert_response :unauthorized
  end

  test "authenticates with shared API key (fallback)" do
    mcp_request("initialize", token: TOOLS_KEY)
    # Should not be 401
    assert_not_equal 401, response.status
  end

  test "authenticates with Doorkeeper OAuth token" do
    app = Doorkeeper::Application.find_by(uid: "claude-code")
    token = Doorkeeper::AccessToken.create!(
      application: app,
      resource_owner_id: @admin.id,
      scopes: "read",
      expires_in: 30.days
    )

    mcp_request("initialize", token: token.plaintext_token)
    assert_not_equal 401, response.status
  end

  test "rejects revoked OAuth token" do
    app = Doorkeeper::Application.find_by(uid: "claude-code")
    token = Doorkeeper::AccessToken.create!(
      application: app,
      resource_owner_id: @admin.id,
      scopes: "read",
      expires_in: 30.days,
      revoked_at: 1.hour.ago
    )

    mcp_request("initialize", token: token.plaintext_token)
    assert_response :unauthorized
  end

  # ─────────────────────────────────────────────────────────
  # Rate limiting
  # ─────────────────────────────────────────────────────────

  test "returns 429 when rate limit exceeded" do
    Rails.cache.stubs(:increment).returns(121)

    mcp_request("initialize", token: TOOLS_KEY)
    assert_response :too_many_requests
  end

  # ─────────────────────────────────────────────────────────
  # tools/list
  # ─────────────────────────────────────────────────────────

  test "tools/list returns tool definitions" do
    result = mcp_call("tools/list", token: TOOLS_KEY)
    assert result.key?("tools"), "Response should have tools key"
    tools = result["tools"]
    assert tools.is_a?(Array)
    assert tools.length > 30, "Should have 30+ tools, got #{tools.length}"

    # Verify find_post is present
    find_post = tools.find { |t| t["name"] == "find_post" }
    assert find_post, "find_post tool should be registered"
    assert find_post["description"].present?
  end

  test "tools/list includes search_evidence with post_id" do
    result = mcp_call("tools/list", token: TOOLS_KEY)
    tools = result["tools"]
    se = tools.find { |t| t["name"] == "search_evidence" }
    assert se, "search_evidence tool should be registered"
    assert_includes se["description"], "evidence"
    assert se.dig("inputSchema", "properties", "post_id"), "should have post_id injected by adapter"
    assert se.dig("inputSchema", "properties", "claims"), "should have claims property"
    assert se.dig("inputSchema", "properties", "body"), "should have optional body property"
  end

  # ─────────────────────────────────────────────────────────
  # tools/call
  # ─────────────────────────────────────────────────────────

  test "tools/call executes a chat tool" do
    result = mcp_call("tools/call", token: TOOLS_KEY, params: {
      name: "admin_stats",
      arguments: { category: "overview" }
    })

    assert result.key?("content"), "Response should have content"
    content = result["content"]
    assert content.is_a?(Array)
    assert content.first["text"].present?
  end

  test "tools/call find_post by title" do
    post = Post.create!(
      title: "MCP Test Post",
      status: "draft",
      author: @admin,
      structured_content: { "body" => "Test body for MCP." }
    )

    result = mcp_call("tools/call", token: TOOLS_KEY, params: {
      name: "find_post",
      arguments: { query: "MCP Test" }
    })

    content_text = result.dig("content", 0, "text")
    assert_includes content_text, "MCP Test Post"
    assert_includes content_text, post.id.to_s
  end

  test "tools/call find_post with no results" do
    result = mcp_call("tools/call", token: TOOLS_KEY, params: {
      name: "find_post",
      arguments: { query: "nonexistent-post-xyz-999" }
    })

    content_text = result.dig("content", 0, "text")
    assert_includes content_text, "No posts found"
  end

  # Production repro: under Puma + HTTP/2 + Fly's edge, request body_stream
  # doesn't always respond to :rewind. When Ahoy (or anything else) reads
  # request.params, Rails' raw_post drains rack.input but reset_stream
  # falls through the no-rewind branch, leaving env["rack.input"] at EOF.
  # The mcp gem then reads "" and returns {"error":"Invalid JSON"}.
  # The controller must be resilient: rebuild rack.input from raw_post.
  test "MCP transport still gets the body when rack.input is drained without rewind" do
    Api::McpController.prepend_before_action(only: :handle) do
      request.env["rack.input"].read # drain without rewinding (simulates prod)
    end
    inserted_cb = Api::McpController._process_action_callbacks.send(:chain).first

    result = mcp_call("tools/list", token: TOOLS_KEY)

    assert result.key?("tools"), response.body
  ensure
    Api::McpController._process_action_callbacks.delete(inserted_cb) if inserted_cb
  end

  # ─────────────────────────────────────────────────────────
  # Content serialization (annotations:null bug)
  # ─────────────────────────────────────────────────────────

  test "tool call response body never contains annotations:null" do
    mcp_request("initialize", token: TOOLS_KEY)
    session_id = response.headers["Mcp-Session"]

    post "/api/mcp",
      params: { jsonrpc: "2.0", method: "tools/call", id: 2,
                params: { name: "admin_stats", arguments: { category: "members" } } }.to_json,
      headers: {
        "Content-Type" => "application/json",
        "Accept" => "application/json, text/event-stream",
        "Authorization" => "Bearer #{TOOLS_KEY}",
        "Mcp-Session" => session_id
      }.compact

    assert_response :success
    refute_includes response.body, '"annotations":null',
      "MCP content must not include annotations:null — breaks Claude Code Zod validation"
  end

  test "MCP::Content::Text serializes without null annotations" do
    text = MCP::Content::Text.new("hello")
    json = text.to_json
    parsed = JSON.parse(json)

    assert_equal "hello", parsed["text"]
    assert_equal "text", parsed["type"]
    refute parsed.key?("annotations"),
      "annotations key should be omitted when nil, not serialized as null"
  end

  # ─────────────────────────────────────────────────────────
  # Blocked admin
  # ─────────────────────────────────────────────────────────

  test "rejects blocked admin with valid OAuth token" do
    app = Doorkeeper::Application.find_by(uid: "claude-code")
    token = Doorkeeper::AccessToken.create!(
      application: app,
      resource_owner_id: @admin.id,
      scopes: "read",
      expires_in: 30.days
    )

    @admin.update_column(:blocked_at, 1.hour.ago)

    mcp_request("initialize", token: token.plaintext_token)
    assert_response :unauthorized
  ensure
    @admin.update_column(:blocked_at, nil)
  end

  test "rejects blocked admin with shared API key when first admin is blocked" do
    # Shared key resolves to User.where(admin: true).first — block that user
    first_admin = User.where(admin: true).order(:id).first
    first_admin.update_column(:blocked_at, 1.hour.ago)

    mcp_request("initialize", token: TOOLS_KEY)
    assert_response :unauthorized
  ensure
    first_admin&.update_column(:blocked_at, nil)
  end

  # ─────────────────────────────────────────────────────────
  # Per-user API keys
  # ─────────────────────────────────────────────────────────

  test "authenticates with per-user API key" do
    key = ApiKey.create_for_user!(@admin, name: "test-key", scopes: "read write")

    mcp_request("initialize", token: key.raw_token)
    assert_not_equal 401, response.status
  end

  test "rejects revoked per-user API key" do
    key = ApiKey.create_for_user!(@admin, name: "test-key", scopes: "read write")
    key.revoke!

    mcp_request("initialize", token: key.raw_token)
    assert_response :unauthorized
  end

  # ─────────────────────────────────────────────────────────
  # Per-request server isolation
  # ─────────────────────────────────────────────────────────

  test "sequential requests with different tokens get correct users" do
    admin2 = User.create!(
      email_address: "admin2-mcp-test@example.com",
      admin: true,
      password: "testpassword123"
    )

    app = Doorkeeper::Application.find_by(uid: "claude-code")
    token1 = Doorkeeper::AccessToken.create!(
      application: app,
      resource_owner_id: @admin.id,
      scopes: "read",
      expires_in: 30.days
    )
    token2 = Doorkeeper::AccessToken.create!(
      application: app,
      resource_owner_id: admin2.id,
      scopes: "read",
      expires_in: 30.days
    )

    # First request with admin 1
    result1 = mcp_call("tools/call", token: token1.plaintext_token, params: {
      name: "admin_stats",
      arguments: { category: "overview" }
    })
    assert result1.key?("content"), "First request should succeed"

    # Second request with admin 2
    result2 = mcp_call("tools/call", token: token2.plaintext_token, params: {
      name: "admin_stats",
      arguments: { category: "overview" }
    })
    assert result2.key?("content"), "Second request should succeed"

    # Both should have succeeded independently (no shared state)
  ensure
    # Clean up OAuth tokens before user to avoid FK violation
    Doorkeeper::AccessToken.where(resource_owner_id: admin2&.id).delete_all
    admin2&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # prompts/list
  # ─────────────────────────────────────────────────────────

  test "prompts/list returns workflow templates" do
    result = mcp_call("prompts/list", token: TOOLS_KEY)
    assert result.key?("prompts"), "Response should have prompts key"
    prompts = result["prompts"]
    assert prompts.is_a?(Array)

    names = prompts.map { |p| p["name"] }
    assert_includes names, "writer-chat"
    assert_includes names, "journo-audit"
    assert_includes names, "journo-extract"
    assert_includes names, "data-investigation"
  end

  private

  def mcp_request(method, token: nil, params: nil, id: 1)
    body = { jsonrpc: "2.0", method: method, id: id }
    body[:params] = params if params

    headers = {
      "Content-Type" => "application/json",
      "Accept" => "application/json, text/event-stream"
    }
    headers["Authorization"] = "Bearer #{token}" if token

    post "/api/mcp", params: body.to_json, headers: headers
  end

  def mcp_call(method, token:, params: nil, id: 1)
    mcp_request(method, token: token, params: params, id: id)

    if response.status == 200
      body = JSON.parse(response.body)
      body["result"] || body
    else
      { "error" => response.body, "status" => response.status }
    end
  end
end
