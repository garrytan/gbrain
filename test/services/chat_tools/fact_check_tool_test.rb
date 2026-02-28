require "test_helper"

class ChatTools::FactCheckToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @member = users(:verified_user)
    @admin_tool = ChatTools::FactCheckTool.new(user: @admin)
    @member_tool = ChatTools::FactCheckTool.new(user: @member)
    Rails.cache.clear
  end

  # ─────────────────────────────────────────────────────────
  # Admin Gate
  # ─────────────────────────────────────────────────────────

  test "non-admin user gets rejected" do
    result = @member_tool.call({ "url" => "https://example.com/article" })
    assert_includes result, "only available to admin"
  end

  test "admin user can use the tool" do
    stub_firecrawl_and_fact_check

    result = @admin_tool.call({ "url" => "https://example.com/article" })
    refute_includes result, "only available to admin"
  end

  # ─────────────────────────────────────────────────────────
  # Input Validation
  # ─────────────────────────────────────────────────────────

  test "blank URL returns error" do
    result = @admin_tool.call({ "url" => "" })
    assert_includes result, "Please provide an article URL"
  end

  test "nil URL returns error" do
    result = @admin_tool.call({})
    assert_includes result, "Please provide an article URL"
  end

  # ─────────────────────────────────────────────────────────
  # Successful Fact-Check
  # ─────────────────────────────────────────────────────────

  test "returns formatted report with actionable items" do
    stub_firecrawl_and_fact_check(items: [
      { "id" => "fc_1", "type" => "actionable", "severity" => "red", "category" => "factual_error",
        "commentary" => "Market cap loss was $17B not $20B",
        "current_text" => "lost $20 billion", "proposed_text" => "lost approximately $17 billion",
        "source_url" => "https://finance.yahoo.com/article", "source_title" => "Yahoo Finance",
        "context_sentence" => "CrowdStrike lost $20 billion in 48 hours" },
      { "id" => "fc_2", "type" => "advisory", "severity" => "yellow", "category" => "unsourced",
        "commentary" => "GDP claim needs citation", "current_text" => nil, "proposed_text" => nil,
        "source_url" => nil, "source_title" => nil,
        "context_sentence" => "That's roughly 80% of GDP" },
      { "id" => "fc_3", "type" => "verified", "severity" => "green", "category" => "factual_error",
        "commentary" => "Confirmed by Yahoo Finance", "current_text" => nil, "proposed_text" => nil,
        "source_url" => "https://finance.yahoo.com/ibm", "source_title" => "Yahoo Finance",
        "context_sentence" => "IBM had its worst day since 2000" }
    ])

    result = @admin_tool.call({ "url" => "https://example.com/article" })

    # Actionable section
    assert_includes result, "Corrections Needed"
    assert_includes result, "RED"
    assert_includes result, "Market cap loss was $17B not $20B"
    assert_includes result, "lost $20 billion"
    assert_includes result, "lost approximately $17 billion"
    assert_includes result, "{{card:https://finance.yahoo.com/article|Yahoo Finance}}"

    # Advisory section
    assert_includes result, "Advisory"
    assert_includes result, "GDP claim needs citation"

    # Verified section
    assert_includes result, "Verified"
    assert_includes result, "IBM had its worst day since 2000"
  end

  test "returns empty result message for no claims" do
    stub_firecrawl_and_fact_check(items: [], skipped: "no_claims")

    result = @admin_tool.call({ "url" => "https://example.com/article" })
    assert_includes result, "No verifiable claims found"
  end

  test "returns too short message" do
    stub_firecrawl_and_fact_check(items: [], skipped: "body_too_short")

    result = @admin_tool.call({ "url" => "https://example.com/article" })
    assert_includes result, "too short"
  end

  # ─────────────────────────────────────────────────────────
  # Article Fetching
  # ─────────────────────────────────────────────────────────

  test "returns error when article cannot be fetched" do
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("404 Not Found"))
    CaptainService.stubs(:available?).returns(false)

    result = @admin_tool.call({ "url" => "https://example.com/gone" })
    assert_includes result, "Could not fetch article content"
  end

  test "falls back to Captain when Firecrawl fails for supported URL" do
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("403"))
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).returns({ content: "Article body with enough words " * 50 })
    stub_fact_check_service

    result = @admin_tool.call({ "url" => "https://washingtonpost.com/article" })
    refute_includes result, "Could not fetch"
  end

  # ─────────────────────────────────────────────────────────
  # Rate Limiting
  # ─────────────────────────────────────────────────────────

  test "rate limit reached returns message" do
    with_caching do
      max = AppConstants.fact_check[:chat_rate_limit_per_hour] || 5
      rate_limit_key = "fact_check_rate/user/#{@admin.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, max, expires_in: 1.hour)

      result = @admin_tool.call({ "url" => "https://example.com/article" })
      assert_includes result, "rate limit reached"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Error Handling
  # ─────────────────────────────────────────────────────────

  test "FactCheckService error returns graceful message" do
    FirecrawlService.stubs(:scrape).returns({ markdown: "Article body with enough words " * 50 })
    FactCheckService.any_instance.stubs(:check).raises(StandardError.new("Opus API timeout"))

    result = @admin_tool.call({ "url" => "https://example.com/article" })
    assert_includes result, "temporarily unavailable"
  end

  # ─────────────────────────────────────────────────────────
  # Tool Definition
  # ─────────────────────────────────────────────────────────

  test "tool definition has correct name and schema" do
    defn = ChatTools::FactCheckTool.to_tool_definition
    assert_equal "fact_check_article", defn[:name]
    assert_includes defn[:description], "ADMIN ONLY"
    assert_equal ["url"], defn[:input_schema][:required]
  end

  test "tool registered when fact_check enabled" do
    tools = [
      (ChatTools::FactCheckTool if AppConstants.fact_check&.dig(:enabled)),
    ].compact

    assert_includes tools, ChatTools::FactCheckTool
  end

  private

  def stub_firecrawl_and_fact_check(items: nil, skipped: nil)
    FirecrawlService.stubs(:scrape).returns({ markdown: "Article body with enough words " * 50 })
    stub_fact_check_service(items: items, skipped: skipped)
  end

  def stub_fact_check_service(items: nil, skipped: nil)
    fc_result = if items.nil? && skipped.nil?
      {
        "items" => [
          { "id" => "fc_1", "type" => "verified", "severity" => "green", "category" => "factual_error",
            "commentary" => "Confirmed", "context_sentence" => "A verified claim" }
        ],
        "summary" => { "total" => 1, "verified" => 1, "actionable" => 0, "advisory" => 0, "red" => 0, "yellow" => 0, "green" => 1 },
        "ran_at" => Time.current.iso8601,
        "duration_seconds" => 12.5
      }
    else
      result = {
        "items" => items || [],
        "summary" => build_summary(items || []),
        "ran_at" => Time.current.iso8601,
        "duration_seconds" => 12.5
      }
      result["skipped"] = skipped if skipped
      result
    end
    FactCheckService.any_instance.stubs(:check).returns(fc_result)
  end

  def build_summary(items)
    {
      "total" => items.size,
      "verified" => items.count { |i| i["type"] == "verified" },
      "actionable" => items.count { |i| i["type"] == "actionable" },
      "advisory" => items.count { |i| i["type"] == "advisory" },
      "red" => items.count { |i| i["severity"] == "red" },
      "yellow" => items.count { |i| i["severity"] == "yellow" },
      "green" => items.count { |i| i["severity"] == "green" }
    }
  end
end
