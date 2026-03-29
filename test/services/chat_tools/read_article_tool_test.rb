require "test_helper"

class ChatTools::ReadArticleToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::ReadArticleTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::ReadArticleTool.new(user: member)
    result = tool.call({})
    assert_includes result, "only available to admin"
  end

  test "requires url or content_source_id" do
    result = @tool.call({})
    assert_includes result, "provide a URL or content_source_id"
  end

  test "has correct tool name" do
    assert_equal "read_article", ChatTools::ReadArticleTool.name
  end

  test "reads article by URL" do
    source = content_sources(:growsf_article)
    result = @tool.call({ "url" => source.source_url })
    assert_includes result, source.title
  end

  test "reads article by content_source_id" do
    source = content_sources(:growsf_article)
    result = @tool.call({ "content_source_id" => source.id })
    assert_includes result, source.title
  end

  test "returns not found for missing article" do
    result = @tool.call({ "url" => "https://nonexistent-article.com/not-here" })
    assert_includes result, "not found"
  end

  test "includes analysis data when available" do
    source = content_sources(:growsf_article)
    # Ensure analysis exists
    analysis = article_analyses(:growsf_housing_analysis)
    assert_equal source.id, analysis.content_source_id

    result = @tool.call({ "content_source_id" => source.id })
    assert_includes result, "Bias Analysis"
    assert_includes result, analysis.bias_score.to_s
  end

  test "handles both string and symbol keys" do
    source = content_sources(:growsf_article)
    result1 = @tool.call({ "content_source_id" => source.id })
    result2 = @tool.call({ content_source_id: source.id })
    assert_includes result1, source.title
    assert_includes result2, source.title
  end

  test "respects include_full_text parameter" do
    source = content_sources(:growsf_article)
    result = @tool.call({ "content_source_id" => source.id, "include_full_text" => false })
    assert_includes result, source.title
    refute_includes result, "Full Text"
  end
end
