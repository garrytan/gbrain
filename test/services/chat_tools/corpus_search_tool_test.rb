require "test_helper"

class ChatTools::CorpusSearchToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @tool = ChatTools::CorpusSearchTool.new(user: @admin)
  end

  test "rejects non-admin users" do
    member = users(:regular_user)
    tool = ChatTools::CorpusSearchTool.new(user: member)
    result = tool.call({})
    assert_includes result, "only available to admin"
  end

  test "requires writer name" do
    result = @tool.call({ "writer_name" => "" })
    assert_includes result, "provide a writer name"
  end

  test "has correct tool name" do
    assert_equal "corpus_search", ChatTools::CorpusSearchTool.name
  end

  test "input schema requires writer_name" do
    schema = ChatTools::CorpusSearchTool.input_schema
    assert_includes schema[:required], "writer_name"
  end

  test "handles Captain unavailable gracefully" do
    CaptainService.stubs(:available?).returns(false)
    WebSearchService.stubs(:available?).returns(false)

    result = @tool.call({ "writer_name" => "Test Writer" })
    assert_includes result, "Corpus Search: Test Writer"
    assert_includes result, "Captain API not configured"
  end

  test "handles both string and symbol keys" do
    CaptainService.stubs(:available?).returns(false)
    WebSearchService.stubs(:available?).returns(false)

    result1 = @tool.call({ "writer_name" => "Test Writer" })
    result2 = @tool.call({ writer_name: "Test Writer" })
    assert result1.present?
    assert result2.present?
  end

  test "resolves dataset groups" do
    tool = ChatTools::CorpusSearchTool.new(user: @admin)
    datasets = tool.send(:resolve_datasets, "bay_area")
    assert_equal CaptainService::DATASET_GROUPS[:bay_area], datasets
  end

  test "resolves all datasets when blank" do
    tool = ChatTools::CorpusSearchTool.new(user: @admin)
    datasets = tool.send(:resolve_datasets, nil)
    assert_equal CaptainService::DATASETS.values.uniq, datasets
  end
end
