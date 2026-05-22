require "test_helper"

# The change-set propose agent's read-only page fetch. The agent uses it to
# turn "add Blueprint S.F. https://…" into a create op with a logo.
class ChatTools::FetchUrlToolTest < ActiveSupport::TestCase
  setup do
    @tool = ChatTools::FetchUrlTool.new(user: users(:admin_user))
  end

  def stub_scrape(result)
    FirecrawlService.stubs(:scrape).returns(result)
  end

  test "a blank url is rejected without calling Firecrawl" do
    FirecrawlService.expects(:scrape).never
    assert_equal "Error: url is required.", @tool.call({ "url" => "  " })
  end

  test "a non-http url is rejected" do
    FirecrawlService.expects(:scrape).never
    assert_match(/must be http/, @tool.call({ "url" => "ftp://x" }))
  end

  test "returns title, description, image candidates, and a content excerpt" do
    stub_scrape({
      url: "https://www.sfblueprint.org/",
      title: "Blueprint SF",
      content: "Blueprint SF is a civic group focused on housing and transit.",
      metadata: {
        "description" => "A San Francisco civic organization.",
        "og:image" => "https://www.sfblueprint.org/logo.png",
        "favicon" => "https://www.sfblueprint.org/favicon.ico"
      }
    })
    out = @tool.call({ "url" => "https://www.sfblueprint.org/" })

    assert_match(/Blueprint SF/, out)
    assert_match(/A San Francisco civic organization/, out)
    assert_match(%r{https://www\.sfblueprint\.org/logo\.png}, out)
    assert_match(/civic group focused on housing/, out)
  end

  test "image candidates dedupe and survive an array-valued og:image" do
    stub_scrape({
      url: "https://x.org", title: "X", content: "c",
      metadata: { "og:image" => ["https://x.org/a.png", "https://x.org/a.png"] }
    })
    out = @tool.call({ "url" => "https://x.org" })
    assert_equal 1, out.scan("https://x.org/a.png").size
  end

  test "reports a Firecrawl failure as an error string, not a raise" do
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::ClientError.new("404 not found", status_code: 404))
    out = @tool.call({ "url" => "https://dead.example/x" })
    assert_match(/Error fetching/, out)
    assert_match(/404/, out)
  end

  test "is excluded from the MCP/CLI tool registry (agent-internal only)" do
    assert_includes Gl::ToolRunner::EXCLUDED_TOOLS, "fetch_url"
  end
end
