require "test_helper"

class UrlContentFetcherEdgeCasesTest < ActiveSupport::TestCase
  # These tests verify Captain/Firecrawl ROUTING logic only.
  # We test at the routing decision layer — did it call Captain? Did it fall back?
  # The full fetch pipeline is tested in url_content_fetcher_routing_test.rb
  # and url_content_fetcher_errors_test.rb.

  test "A1: routes Captain-supported URL to Captain" do
    CaptainService.expects(:available?).returns(true)
    CaptainService.expects(:supported_url?).returns(true)
    CaptainService.expects(:fetch_article).once.returns({
      title: "WaPo", content: "Content.", chars: 500,
      url: "https://www.washingtonpost.com/test", dataset: "washpost"
    })
    FirecrawlService.expects(:scrape).never

    fetcher = UrlContentFetcher.new("https://www.washingtonpost.com/test", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    fetcher.stubs(:update_source_with_article_data).returns(true)
    source = ContentSource.new(metadata: { "fetched_via" => "captain" })
    source.stubs(:summarize_if_needed!)
    source.stubs(:mark_crawling!)
    fetcher.instance_variable_set(:@source, source)

    fetcher.fetch
  end

  test "A2: falls back to Firecrawl when Captain fails" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).raises(CaptainService::ServerError.new("503", status_code: 503))
    FirecrawlService.expects(:scrape).once.returns({
      title: "Fallback", content: "Content.", markdown: "Content."
    })

    fetcher = UrlContentFetcher.new("https://www.nytimes.com/test", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    fetcher.stubs(:update_source_with_article_data).returns(true)
    source = ContentSource.new
    source.stubs(:summarize_if_needed!)
    source.stubs(:mark_crawling!)
    source.stubs(:needs_summary?).returns(false)
    fetcher.instance_variable_set(:@source, source)

    fetcher.fetch
  end

  test "A3: Captain fails then Firecrawl 403 yields paywall handling" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).raises(CaptainService::ServerError.new("timeout", status_code: 0))
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("403 Forbidden"))

    fetcher = UrlContentFetcher.new("https://www.washingtonpost.com/double-fail", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    source = ContentSource.new(metadata: {})
    source.stubs(:mark_crawling!)
    source.stubs(:mark_crawl_error!)
    source.stubs(:update!)
    fetcher.instance_variable_set(:@source, source)
    fetcher.stubs(:handle_paywalled_article).returns(true)

    fetcher.fetch
  end

  test "A4: non-Captain URL goes straight to Firecrawl" do
    CaptainService.expects(:available?).returns(true)
    CaptainService.expects(:supported_url?).returns(false)
    CaptainService.expects(:fetch_article).never
    FirecrawlService.expects(:scrape).once.returns({
      title: "Bloomberg", content: "Content.", markdown: "Content."
    })

    fetcher = UrlContentFetcher.new("https://www.bloomberg.com/test", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    fetcher.stubs(:update_source_with_article_data).returns(true)
    source = ContentSource.new
    source.stubs(:summarize_if_needed!)
    source.stubs(:mark_crawling!)
    source.stubs(:needs_summary?).returns(false)
    fetcher.instance_variable_set(:@source, source)

    fetcher.fetch
  end

  test "A5: Captain unavailable skips directly to Firecrawl" do
    CaptainService.expects(:available?).returns(false)
    CaptainService.expects(:fetch_article).never
    FirecrawlService.expects(:scrape).once.returns({
      title: "No Captain", content: "Content.", markdown: "Content."
    })

    fetcher = UrlContentFetcher.new("https://www.washingtonpost.com/test", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    fetcher.stubs(:update_source_with_article_data).returns(true)
    source = ContentSource.new
    source.stubs(:summarize_if_needed!)
    source.stubs(:mark_crawling!)
    source.stubs(:needs_summary?).returns(false)
    fetcher.instance_variable_set(:@source, source)

    fetcher.fetch
  end

  test "Captain empty content raises error and falls back to Firecrawl" do
    CaptainService.stubs(:available?).returns(true)
    CaptainService.stubs(:supported_url?).returns(true)
    CaptainService.stubs(:fetch_article).returns({
      title: "Empty", content: "", chars: 0,
      url: "https://www.washingtonpost.com/empty", dataset: "washpost"
    })
    FirecrawlService.expects(:scrape).once.returns({
      title: "Firecrawl Saves", content: "Content.", markdown: "Content."
    })

    fetcher = UrlContentFetcher.new("https://www.washingtonpost.com/empty", verbose: false)
    fetcher.stubs(:ensure_source!).returns(true)
    fetcher.stubs(:update_source_with_article_data).returns(true)
    source = ContentSource.new
    source.stubs(:summarize_if_needed!)
    source.stubs(:mark_crawling!)
    source.stubs(:needs_summary?).returns(false)
    fetcher.instance_variable_set(:@source, source)

    fetcher.fetch
  end
end
