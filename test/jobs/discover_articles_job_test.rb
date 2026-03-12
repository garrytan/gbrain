# frozen_string_literal: true

require "test_helper"

class DiscoverArticlesJobTest < ActiveSupport::TestCase
  setup do
    @voice = writing_voices(:garry_voice)
    @voice.update_columns(writer_name: "Garry Tan", writer_aliases: ["GT"])
  end

  test "sets discovery_status to searching then complete for exa" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Article", url: "https://example.com", author: "Garry Tan", text: "text" }
    ])

    DiscoverArticlesJob.perform_now(@voice.id, "exa")
    @voice.reload

    assert_equal "complete", @voice.discovery_status
    assert_equal 1, @voice.discovery_results.length
    assert_equal "exa", @voice.discovery_results.first["source"]
  end

  test "sets discovery_status to failed on error" do
    ExaService.any_instance.stubs(:search).raises(StandardError.new("boom"))

    DiscoverArticlesJob.perform_now(@voice.id, "exa")
    @voice.reload

    assert_equal "failed", @voice.discovery_status
    assert_includes @voice.discovery_results["error"], "boom"
  end

  test "searches perplexity with enrichment when source is perplexity" do
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found articles", citations: ["https://example.com/article-by-garry"], usage: {}
    })
    FirecrawlService.stubs(:scrape).returns({
      title: "Enriched Title", author: "Garry Tan", content: "Content", published_at: nil
    })

    DiscoverArticlesJob.perform_now(@voice.id, "perplexity")
    @voice.reload

    assert_equal "complete", @voice.discovery_status
    assert_equal 1, @voice.discovery_results.length
    assert_equal "perplexity", @voice.discovery_results.first["source"]
    assert_equal "Enriched Title", @voice.discovery_results.first["title"]
  end

  test "searches all providers when source is all" do
    ExaService.any_instance.stubs(:search).returns([
      { title: "Exa Article", url: "https://garrytan.com/exa-article", author: "Garry Tan", text: "text" }
    ])
    PerplexityService.stubs(:available?).returns(true)
    PerplexityService.stubs(:search_for_writer_articles).returns({
      answer: "Found", citations: ["https://example.com/pplx-article"], usage: {}
    })
    FirecrawlService.stubs(:scrape).returns({
      title: "Enriched", author: nil, content: "Content", published_at: nil
    })

    DiscoverArticlesJob.perform_now(@voice.id, "all")
    @voice.reload

    assert_equal "complete", @voice.discovery_status
    assert @voice.discovery_results.length >= 2, "Expected results from both Exa and Perplexity"
    sources = @voice.discovery_results.map { |r| r["source"] }
    assert_includes sources, "exa"
    assert_includes sources, "perplexity"
  end
end
