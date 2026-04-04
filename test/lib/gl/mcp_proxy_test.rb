# frozen_string_literal: true

require "test_helper"
require "gl/mcp_proxy"

class Gl::McpProxyTest < ActiveSupport::TestCase
  test "proxy strips annotations:null from JSON responses" do
    proxy = Gl::McpProxy.new

    # Simulate what the mcp-rb gem produces with nil annotations
    raw = '{"jsonrpc":"2.0","id":2,"result":{"content":[{"text":"hello","annotations":null}],"isError":false}}'
    cleaned = proxy.send(:strip_null_annotations, raw)

    parsed = JSON.parse(cleaned)
    content = parsed.dig("result", "content", 0)
    assert_equal "hello", content["text"]
    refute content.key?("annotations"),
      "annotations:null should be stripped by proxy"
  end

  test "proxy preserves non-null annotations" do
    proxy = Gl::McpProxy.new

    raw = '{"result":{"content":[{"text":"hello","annotations":{"audience":["user"]}}]}}'
    cleaned = proxy.send(:strip_null_annotations, raw)

    parsed = JSON.parse(cleaned)
    content = parsed.dig("result", "content", 0)
    assert_equal({ "audience" => ["user"] }, content["annotations"])
  end

  test "proxy handles responses without annotations field" do
    proxy = Gl::McpProxy.new

    raw = '{"result":{"content":[{"text":"hello"}]}}'
    cleaned = proxy.send(:strip_null_annotations, raw)

    assert_equal raw, cleaned, "Response without annotations should pass through unchanged"
  end
end
