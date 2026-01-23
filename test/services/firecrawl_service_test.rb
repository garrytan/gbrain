require "test_helper"

class FirecrawlServiceTest < ActiveSupport::TestCase
  test "filter_new_urls excludes existing ContentSources" do
    # Create an existing content source
    existing_url = "https://example.com/existing-article"
    ContentSource.create!(
      source_url: existing_url,
      source_type: "blog_post",
      title: "Existing Article"
    )

    urls = [
      existing_url,
      "https://example.com/new-article-1",
      "https://example.com/new-article-2"
    ]

    filtered = FirecrawlService.filter_new_urls(urls)

    assert_equal 2, filtered.count
    assert_not_includes filtered, existing_url
    assert_includes filtered, "https://example.com/new-article-1"
    assert_includes filtered, "https://example.com/new-article-2"
  end

  test "filter_new_urls returns empty array for empty input" do
    filtered = FirecrawlService.filter_new_urls([])
    assert_equal [], filtered
  end

  test "filter_new_urls returns all URLs when none exist" do
    urls = [
      "https://example.com/article-1",
      "https://example.com/article-2"
    ]

    filtered = FirecrawlService.filter_new_urls(urls)

    assert_equal urls, filtered
  end
end
