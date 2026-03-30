require "test_helper"

class Api::ToolsControllerTest < ActionDispatch::IntegrationTest
  TOOLS_KEY = "test-tools-api-key-12345"

  setup do
    @admin = users(:admin_user)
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
  end

  # ─────────────────────────────────────────────────────────
  # Auth
  # ─────────────────────────────────────────────────────────

  test "returns 401 without authorization header" do
    post api_tools_call_path, params: { tool: "admin_stats", input: { category: "overview" } }, as: :json
    assert_response :unauthorized
  end

  test "returns 401 with wrong API key" do
    call_tool("admin_stats", { category: "overview" }, api_key: "wrong-key")
    assert_response :unauthorized
  end

  test "returns 401 with random key (not the tools key)" do
    call_tool("admin_stats", { category: "overview" }, api_key: "some-other-random-key")
    assert_response :unauthorized
  end

  # ─────────────────────────────────────────────────────────
  # Tool index
  # ─────────────────────────────────────────────────────────

  test "GET /api/tools returns tool definitions with write field" do
    get api_tools_path, headers: auth_headers
    assert_response :ok

    body = JSON.parse(response.body)
    assert body.is_a?(Array)
    assert body.length > 0

    # Check that write field is present
    ingest = body.find { |t| t["name"] == "ingest_url" }
    assert ingest, "ingest_url tool should be in definitions"
    assert_equal true, ingest["write"]

    # A read tool should have write: false
    stats = body.find { |t| t["name"] == "admin_stats" }
    assert stats, "admin_stats tool should be in definitions"
    assert_equal false, stats["write"]
  end

  # ─────────────────────────────────────────────────────────
  # Tool execution — read tools
  # ─────────────────────────────────────────────────────────

  test "executes read tool and returns result" do
    call_tool("admin_stats", { category: "members" })
    assert_response :ok

    body = JSON.parse(response.body)
    assert_equal "ok", body["status"]
    assert_equal "admin_stats", body["tool"]
    assert body["result"].present?
    assert body["duration_ms"].is_a?(Integer)
  end

  # ─────────────────────────────────────────────────────────
  # Tool execution — write tools
  # ─────────────────────────────────────────────────────────

  test "blocks write tool without allow_writes" do
    call_tool("ingest_url", { url: "https://example.com/test" })
    assert_response :forbidden

    body = JSON.parse(response.body)
    assert_includes body["message"], "allow_writes"
  end

  test "blocks member-facing write tool even with allow_writes" do
    call_tool("set_address", { address: "123 Main St" }, allow_writes: true)
    assert_response :forbidden

    body = JSON.parse(response.body)
    assert_includes body["message"], "not available over the API"
    assert_includes body["message"], "member-facing"
  end

  test "allows ingest_url with allow_writes" do
    # Stub the tool to avoid actually fetching URLs
    mock_tool = mock("ingest_url_tool")
    mock_tool.expects(:call).returns("Content source created: id=123")
    ChatTools::IngestUrlTool.expects(:new).returns(mock_tool)

    call_tool("ingest_url", { url: "https://example.com/test-article" }, allow_writes: true)
    assert_response :ok

    body = JSON.parse(response.body)
    assert_equal "ok", body["status"]
    assert_includes body["result"], "Content source created"
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "returns 404 for unknown tool" do
    call_tool("nonexistent_tool", {})
    assert_response :not_found

    body = JSON.parse(response.body)
    assert_includes body["message"], "Unknown tool: nonexistent_tool"
  end

  test "returns 500 when runner raises unexpected exception" do
    # ToolRunner catches tool-level errors, but an unexpected error in the
    # controller's own code path (e.g. resolve_admin_user fails) triggers 500.
    Gl::ToolRunner.any_instance.stubs(:call).raises(RuntimeError, "Something broke")

    call_tool("admin_stats", { category: "members" })
    assert_response :internal_server_error

    body = JSON.parse(response.body)
    assert_equal "error", body["status"]
    assert_equal "Internal error", body["message"]
  end

  test "returns 422 when runner returns nil" do
    Gl::ToolRunner.any_instance.stubs(:call).returns(nil)

    call_tool("admin_stats", { category: "members" })
    assert_response :unprocessable_entity

    body = JSON.parse(response.body)
    assert_equal "error", body["status"]
  end

  test "returns error when tool returns Error: string" do
    call_tool("admin_stats", { category: "invalid_category" })
    assert_response :unprocessable_entity

    body = JSON.parse(response.body)
    assert_includes body["message"], "Error:"
  end

  # ─────────────────────────────────────────────────────────
  # Rate limiting
  # ─────────────────────────────────────────────────────────

  test "returns 429 when rate limit exceeded" do
    Rails.cache.stubs(:increment).returns(121)

    call_tool("admin_stats", { category: "overview" })
    assert_response :too_many_requests

    body = JSON.parse(response.body)
    assert_includes body["message"], "120"
  end

  private

  def auth_headers(api_key: TOOLS_KEY)
    { "Authorization" => "Bearer #{api_key}", "Content-Type" => "application/json" }
  end

  def call_tool(tool_name, input, api_key: TOOLS_KEY, allow_writes: false)
    params = { tool: tool_name, input: input }
    params[:allow_writes] = true if allow_writes

    post api_tools_call_path,
      params: params,
      headers: auth_headers(api_key: api_key),
      as: :json
  end
end
