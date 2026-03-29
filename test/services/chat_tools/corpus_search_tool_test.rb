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

  # --- Author verification ---

  test "verify_authorship categorizes results correctly" do
    results = [
      { url: "https://sfchronicle.com/article-1", title: "Article 1", dataset: "sfchronicle" },
      { url: "https://sfchronicle.com/article-2", title: "Article 2", dataset: "sfchronicle" },
      { url: "https://mercurynews.com/article-3", title: "Article 3", dataset: "sjmercury" }
    ]

    CaptainService.stubs(:fetch_article)
      .with("https://sfchronicle.com/article-1", caller_name: "corpus_search", caller_context: "author_verify")
      .returns({ author: "Jill Tucker", title: "Article 1" })
    CaptainService.stubs(:fetch_article)
      .with("https://sfchronicle.com/article-2", caller_name: "corpus_search", caller_context: "author_verify")
      .returns({ author: nil, title: "Article 2" })
    CaptainService.stubs(:fetch_article)
      .with("https://mercurynews.com/article-3", caller_name: "corpus_search", caller_context: "author_verify")
      .returns({ author: "AP Wire", title: "Article 3" })

    authorship = @tool.send(:verify_authorship, results, "Jill Tucker")

    assert_equal 1, authorship[:verified].size
    assert_equal "Article 1", authorship[:verified].first[:title]
    assert_equal 1, authorship[:unverified].size
    assert_equal "Article 2", authorship[:unverified].first[:title]
    assert_equal 1, authorship[:rejected]
  end

  test "verify_authorship deduplicates URLs before fetching" do
    results = [
      { url: "https://sfchronicle.com/same-article", title: "Same", dataset: "sfchronicle" },
      { url: "https://sfchronicle.com/same-article", title: "Same", dataset: "sfchronicle" }
    ]

    CaptainService.expects(:fetch_article)
      .with("https://sfchronicle.com/same-article", caller_name: "corpus_search", caller_context: "author_verify")
      .once
      .returns({ author: "Jill Tucker", title: "Same" })

    authorship = @tool.send(:verify_authorship, results, "Jill Tucker")
    assert_equal 1, authorship[:verified].size
  end

  test "verify_authorship handles CaptainService errors gracefully" do
    results = [
      { url: "https://sfchronicle.com/broken", title: "Broken", dataset: "sfchronicle" }
    ]

    CaptainService.stubs(:fetch_article).raises(CaptainService::Error.new("timeout"))

    authorship = @tool.send(:verify_authorship, results, "Jill Tucker")
    assert_equal 0, authorship[:verified].size
    assert_equal 1, authorship[:unverified].size
    assert_equal 0, authorship[:rejected]
  end
end
