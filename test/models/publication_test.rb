require "test_helper"

class PublicationTest < ActiveSupport::TestCase
  test "ready_to_crawl? requires root_url and active" do
    pub = Publication.new(
      name: "Test",
      slug: "test",
      source_type: "blog_post"
    )

    # Missing root_url
    pub.root_url = nil
    pub.active = true
    assert_not pub.ready_to_crawl?

    # Has root_url but inactive
    pub.root_url = "https://example.com"
    pub.active = false
    assert_not pub.ready_to_crawl?

    # Has root_url and active
    pub.active = true
    assert pub.ready_to_crawl?
  end

  test "url_filter_pattern reads from crawl_notes" do
    pub = Publication.new(
      name: "Test",
      slug: "test",
      root_url: "https://example.com",
      source_type: "blog_post",
      crawl_notes: { "url_filter" => "/blog/" }
    )

    assert_equal "/blog/", pub.url_filter_pattern
  end

  test "url_filter_pattern falls back to article_link_selector" do
    pub = Publication.new(
      name: "Test",
      slug: "test",
      root_url: "https://example.com",
      source_type: "blog_post",
      article_link_selector: "/news/"
    )

    assert_equal "/news/", pub.url_filter_pattern
  end

  test "generates slug from name" do
    pub = Publication.create!(
      name: "My Cool Publication",
      root_url: "https://example.com",
      source_type: "blog_post"
    )

    assert_equal "my-cool-publication", pub.slug
  end

  test "validates uniqueness of slug" do
    Publication.create!(
      name: "First",
      slug: "unique-slug",
      root_url: "https://first.com",
      source_type: "blog_post"
    )

    pub = Publication.new(
      name: "Second",
      slug: "unique-slug",
      root_url: "https://second.com",
      source_type: "blog_post"
    )

    assert_not pub.valid?
    assert_includes pub.errors[:slug], "has already been taken"
  end

  test "current_crawl returns running crawl" do
    pub = Publication.create!(
      name: "Test",
      slug: "test",
      root_url: "https://example.com",
      source_type: "blog_post"
    )

    # No crawl runs
    assert_nil pub.current_crawl

    # Completed crawl
    completed = pub.crawl_runs.create!(status: :completed)
    assert_nil pub.current_crawl

    # Running crawl
    running = pub.crawl_runs.create!(status: :crawling)
    assert_equal running, pub.current_crawl
  end
end
