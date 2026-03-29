require "test_helper"

class ChatTools::IngestUrlToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::IngestUrlTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::IngestUrlTool.new(user: member)
    result = tool.call({})
    assert_includes result, "only available to admin"
  end

  test "requires url" do
    result = @tool.call({ "url" => "" })
    assert_includes result, "provide a URL"
  end

  test "has correct tool name" do
    assert_equal "ingest_url", ChatTools::IngestUrlTool.name
  end

  test "input schema requires url" do
    schema = ChatTools::IngestUrlTool.input_schema
    assert_includes schema[:required], "url"
  end

  test "returns existing record for duplicate URL" do
    existing = content_sources(:growsf_article)
    result = @tool.call({ "url" => existing.source_url })
    assert_includes result, "Already Ingested"
    assert_includes result, existing.title
  end

  test "handles both string and symbol keys" do
    existing = content_sources(:growsf_article)
    result1 = @tool.call({ "url" => existing.source_url })
    result2 = @tool.call({ url: existing.source_url })
    assert_includes result1, "Already Ingested"
    assert_includes result2, "Already Ingested"
  end

  test "handles fetch failure gracefully" do
    UrlContentFetcher.stubs(:fetch).returns(nil)
    result = @tool.call({ "url" => "https://nonexistent-site-xyz.com/article" })
    assert_includes result, "Error"
  end
end
