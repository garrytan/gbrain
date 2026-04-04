require "test_helper"

class PostWriterTools::LinkValidateToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::LinkValidateTool.new(
      user: @admin, post: @post, conversation: @conversation
    )
  end

  test "returns error when no URLs provided" do
    result = @tool.call({ "urls" => [] })
    assert_equal "No URLs provided.", result
  end

  test "returns error when urls key is missing" do
    result = @tool.call({})
    assert_equal "No URLs provided.", result
  end

  test "validates reachable URLs" do
    LinkValidatorService.stubs(:validate).returns(
      "https://example.com/article" => { reachable: true, status: 200 }
    )
    result = @tool.call({ "urls" => ["https://example.com/article"] })
    assert_includes result, "LIVE (200)"
    assert_includes result, "Live: 1"
  end

  test "identifies 403 as blocked/paywall" do
    LinkValidatorService.stubs(:validate).returns(
      "https://x.com/user/status/123" => { reachable: false, status: 403 }
    )
    result = @tool.call({ "urls" => ["https://x.com/user/status/123"] })
    assert_includes result, "BLOCKED (403"
    assert_includes result, "Blocked/Paywall: 1"
  end

  test "identifies timeout errors" do
    LinkValidatorService.stubs(:validate).returns(
      "https://slow-site.com" => { reachable: false, status: nil, error: "timeout" }
    )
    result = @tool.call({ "urls" => ["https://slow-site.com"] })
    assert_includes result, "TIMEOUT"
  end

  test "identifies dead URLs" do
    LinkValidatorService.stubs(:validate).returns(
      "https://gone.com/article" => { reachable: false, status: 404 }
    )
    result = @tool.call({ "urls" => ["https://gone.com/article"] })
    assert_includes result, "DEAD (404)"
    assert_includes result, "Unreachable: 1"
  end

  test "handles mixed results" do
    LinkValidatorService.stubs(:validate).returns(
      "https://live.com" => { reachable: true, status: 200 },
      "https://paywalled.com" => { reachable: false, status: 403 },
      "https://dead.com" => { reachable: false, status: 404 }
    )
    result = @tool.call({
      "urls" => ["https://live.com", "https://paywalled.com", "https://dead.com"]
    })
    assert_includes result, "Live: 1"
    assert_includes result, "Blocked/Paywall: 1"
    assert_includes result, "Unreachable: 1"
  end

  test "caps at 20 URLs" do
    urls = (1..25).map { |i| "https://example.com/#{i}" }
    stub_results = urls.first(20).to_h { |u| [u, { reachable: true, status: 200 }] }
    LinkValidatorService.stubs(:validate).returns(stub_results)
    result = @tool.call({ "urls" => urls })
    assert_includes result, "20 URLs"
  end

  test "handles connection errors" do
    LinkValidatorService.stubs(:validate).returns(
      "https://unreachable.com" => { reachable: false, status: nil, error: "Errno::ECONNREFUSED" }
    )
    result = @tool.call({ "urls" => ["https://unreachable.com"] })
    assert_includes result, "UNREACHABLE (Errno::ECONNREFUSED)"
  end
end
