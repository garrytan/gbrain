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

  # --- Author matching ---

  test "author_matches? positive match" do
    assert @tool.send(:author_matches?, "Jill Tucker", "Jill Tucker")
    assert @tool.send(:author_matches?, "By Jill Tucker, Chronicle Staff", "Jill Tucker")
    assert @tool.send(:author_matches?, "JILL TUCKER", "Jill Tucker")
  end

  test "author_matches? negative match" do
    refute @tool.send(:author_matches?, "AP Wire", "Jill Tucker")
    refute @tool.send(:author_matches?, "John Smith", "Jill Tucker")
    refute @tool.send(:author_matches?, "Tucker Carlson", "Jill Tucker")
  end

  # --- Author classification from search results (no fetch needed) ---

  test "classifies captain results by author from search results" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(false)

    CaptainService.stubs(:search).returns({
      results: [
        { title: "Article 1", url: "https://sfchronicle.com/article-1", date: "2024-01-01", author: "Jill Tucker" },
        { title: "Article 2", url: "https://sfchronicle.com/article-2", date: "2024-01-02", author: nil },
        { title: "Article 3", url: "https://sfchronicle.com/article-3", date: "2024-01-03", author: "AP Wire" }
      ]
    })

    # No fetch_article calls should be made
    CaptainService.expects(:fetch_article).never

    result = @tool.call({ "writer_name" => "Jill Tucker", "datasets" => "sfchronicle", "include_exa" => false })

    # Captain's author filter already screened all results, so non-matching
    # author formats (like "AP Wire") go to unverified, not rejected
    assert_includes result, "1 verified"
    assert_includes result, "2 unverified"
  end

  test "abbreviated author names from Captain go to unverified not rejected" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(false)

    CaptainService.stubs(:search).returns({
      results: [
        { title: "Article 1", url: "https://sfchronicle.com/article-1", date: "2024-01-01", author: "Jill Tucker" },
        { title: "Article 2", url: "https://sfchronicle.com/article-2", date: "2024-01-02", author: "J. Tucker" }
      ]
    })

    result = @tool.call({ "writer_name" => "Jill Tucker", "datasets" => "sfchronicle", "include_exa" => false })

    # "Jill Tucker" matches -> verified. "J. Tucker" doesn't match author_matches?
    # but Captain already confirmed authorship, so it goes to unverified not rejected.
    assert_includes result, "1 verified"
    assert_includes result, "1 unverified"
    refute_includes result, "rejected"
  end

  test "passes author param to CaptainService.search" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(false)

    CaptainService.expects(:search)
      .with("sfchronicle", "Jill Tucker", limit: 20, author: "Jill Tucker",
            caller_name: "corpus_search", caller_context: "investigation")
      .returns({ results: [] })

    @tool.call({ "writer_name" => "Jill Tucker", "datasets" => "sfchronicle", "include_exa" => false })
  end

  test "deduplicates captain results by URL before classifying" do
    CaptainService.stubs(:available?).returns(true)
    WebSearchService.stubs(:available?).returns(false)

    CaptainService.stubs(:search).returns({
      results: [
        { title: "Same Article", url: "https://sfchronicle.com/same", date: "2024-01-01", author: "Jill Tucker" },
        { title: "Same Article", url: "https://sfchronicle.com/same", date: "2024-01-01", author: "Jill Tucker" }
      ]
    })

    result = @tool.call({ "writer_name" => "Jill Tucker", "datasets" => "sfchronicle", "include_exa" => false })

    # Should deduplicate: 1 verified, not 2
    assert_includes result, "1 verified"
  end
end
