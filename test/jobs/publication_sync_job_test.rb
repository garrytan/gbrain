require "test_helper"

class PublicationSyncJobTest < ActiveJob::TestCase
  setup do
    @publication = Publication.create!(
      name: "Test Publication",
      slug: "test-pub",
      root_url: "https://example.com/blog/",
      source_type: "blog_post",
      active: true
    )
  end

  test "skips inactive publications" do
    @publication.update!(active: false)

    assert_no_difference "CrawlRun.count" do
      PublicationSyncJob.perform_now(@publication.id)
    end
  end

  test "process_article updates existing content source instead of creating duplicate" do
    # Create existing content source with the same URL
    url = "https://example.com/blog/existing-article"
    existing_source = ContentSource.create!(
      source_url: url,
      source_type: "blog_post",
      title: "Old Title",
      raw_content: "Old content"
    )

    # Set up crawl run and article crawl
    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: url, status: :pending)

    # Stub external services
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    # Process article data with same URL but new content
    article_data = {
      url: url,
      title: "New Title",
      content: "New content from Firecrawl",
      author: "Test Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new
    job.send(:process_article, @publication, crawl_run, article_data)

    # Should NOT create a new record
    assert_equal 1, ContentSource.where(source_url: url).count

    # Should update existing record
    existing_source.reload
    assert_equal "New Title", existing_source.title
    assert_equal "New content from Firecrawl", existing_source.raw_content
    assert existing_source.clean_content.present?, "clean_content should be populated"
    assert existing_source.clean_content.length <= existing_source.raw_content.length
  end

  test "process_article handles race condition when another worker creates source" do
    url = "https://example.com/blog/race-condition-article"

    # Set up crawl run and article crawl
    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: url, status: :pending)

    # Stub external services
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: url,
      title: "Race Condition Article",
      content: "Some content",
      author: "Test Author",
      published_at: Time.current,
      metadata: {}
    }

    # First, create the record that "another worker" would have created
    # This simulates: worker A checks, finds nothing, worker B inserts, worker A tries to insert
    existing = ContentSource.create!(
      source_url: url,
      source_type: "blog_post",
      title: "Created by other worker",
      raw_content: "Content"
    )

    # Now process_article should find the existing record and update it
    # (not try to create a duplicate)
    job = PublicationSyncJob.new

    assert_no_difference "ContentSource.count" do
      job.send(:process_article, @publication, crawl_run, article_data)
    end

    # Should have updated the existing record
    existing.reload
    assert_equal "Race Condition Article", existing.title
  end

  # ─────────────────────────────────────────────────────────
  # Domain validation
  # ─────────────────────────────────────────────────────────

  test "process_article skips off-domain URLs" do
    off_domain_url = "https://rollingstone.com/politics/some-article"

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: off_domain_url, status: :pending)

    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: off_domain_url,
      title: "Off-Domain Article",
      content: "Some content",
      author: "External Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new

    assert_no_difference "ContentSource.count" do
      job.send(:process_article, @publication, crawl_run, article_data)
    end

    # Article crawl should be marked as failed
    article_crawl = crawl_run.article_crawls.find_by(url: off_domain_url)
    assert_equal "failed", article_crawl.status
    assert_match(/Off-domain/, article_crawl.error_message)
  end

  test "process_article does not reassign existing source to wrong publication" do
    off_domain_url = "https://foxnews.com/politics/some-article"

    # Create existing source with no publication (from tweet pipeline)
    existing_source = ContentSource.create!(
      source_url: off_domain_url,
      source_type: "article",
      title: "Fox News Article",
      raw_content: "Content from tweet ingestion"
    )
    assert_nil existing_source.publication_id

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: off_domain_url, status: :pending)

    article_data = {
      url: off_domain_url,
      title: "Fox News Article Updated",
      content: "New content",
      author: "Fox Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new
    job.send(:process_article, @publication, crawl_run, article_data)

    # Source publication should NOT have been changed
    existing_source.reload
    assert_nil existing_source.publication_id
    # Title should NOT have been updated either
    assert_equal "Fox News Article", existing_source.title
  end

  test "process_article allows on-domain URLs" do
    on_domain_url = "https://example.com/blog/valid-article"

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: on_domain_url, status: :pending)

    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: on_domain_url,
      title: "Valid Article",
      content: "Some content",
      author: "Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new

    assert_difference "ContentSource.count", 1 do
      job.send(:process_article, @publication, crawl_run, article_data)
    end

    source = ContentSource.find_by(source_url: on_domain_url)
    assert_equal @publication.id, source.publication_id
  end

  test "process_article allows www subdomain variants" do
    # Publication root_url is https://example.com/blog/
    www_url = "https://www.example.com/blog/article-with-www"

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: www_url, status: :pending)

    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: www_url,
      title: "WWW Article",
      content: "Some content",
      author: "Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new

    assert_difference "ContentSource.count", 1 do
      job.send(:process_article, @publication, crawl_run, article_data)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Bias analysis auto-enqueue
  # ─────────────────────────────────────────────────────────

  test "process_article enqueues ArticleBiasAnalysisJob for new articles" do
    url = "https://example.com/blog/analysis-test"

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: url, status: :pending)

    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: url,
      title: "Article Needing Analysis",
      content: "Some content here",
      author: "Test Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new

    assert_enqueued_with(job: ArticleBiasAnalysisJob) do
      job.send(:process_article, @publication, crawl_run, article_data)
    end
  end

  test "process_article skips analysis for articles with completed analysis" do
    url = "https://example.com/blog/already-analyzed"

    # Create source with completed analysis
    source = ContentSource.create!(
      source_url: url,
      source_type: "blog_post",
      title: "Already Analyzed",
      raw_content: "Content",
      publication: @publication
    )
    ArticleAnalysis.create!(
      content_source: source,
      publication: @publication,
      status: "completed",
      analysis_mode: "news",
      bias_score: 5,
      quality_score: 80
    )

    crawl_run = @publication.crawl_runs.create!(status: :crawling, started_at: Time.current)
    crawl_run.article_crawls.create!(url: url, status: :pending)

    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    article_data = {
      url: url,
      title: "Already Analyzed Updated",
      content: "Updated content",
      author: "Test Author",
      published_at: Time.current,
      metadata: {}
    }

    job = PublicationSyncJob.new

    assert_no_enqueued_jobs(only: ArticleBiasAnalysisJob) do
      job.send(:process_article, @publication, crawl_run, article_data)
    end
  end

  test "creates IngestLog records during sync" do
    # Stub discover to return 1 URL
    FirecrawlService.stubs(:discover_urls).returns(["https://example.com/blog/article-1"])
    FirecrawlService.stubs(:filter_new_urls).returns(["https://example.com/blog/article-1"])
    FirecrawlService.stubs(:scrape).returns({
      url: "https://example.com/blog/article-1",
      title: "Test Article",
      content: "Some content",
      author: "Author",
      published_at: Time.current,
      metadata: {}
    })
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    before_count = IngestLog.count
    PublicationSyncJob.perform_now(@publication.id)
    assert IngestLog.count > before_count, "Expected IngestLog records to be created"
  end

  test "IngestLog records include correct step progression" do
    FirecrawlService.stubs(:discover_urls).returns([])
    FirecrawlService.stubs(:filter_new_urls).returns([])

    PublicationSyncJob.perform_now(@publication.id)

    logs = IngestLog.order(:created_at)
    steps = logs.pluck(:step).compact
    assert_includes steps, "start"
    assert_includes steps, "discover"
    assert_includes steps, "complete"
  end

  test "ProcessingRun created and completed" do
    FirecrawlService.stubs(:discover_urls).returns([])
    FirecrawlService.stubs(:filter_new_urls).returns([])

    assert_difference "ProcessingRun.count", 1 do
      PublicationSyncJob.perform_now(@publication.id)
    end

    run = ProcessingRun.last
    assert_equal "complete", run.status
  end

  test "article_crawl lookups do not N+1 with multiple URLs" do
    urls = 5.times.map { |i| "https://example.com/blog/article-#{i}" }
    FirecrawlService.stubs(:discover_urls).returns(urls)
    FirecrawlService.stubs(:filter_new_urls).returns(urls)

    # Return matching article_data for each URL
    FirecrawlService.stubs(:scrape).with { |url| urls.include?(url) }.returns(nil)
    urls.each do |url|
      FirecrawlService.stubs(:scrape).with(url).returns({
        url: url,
        title: "Article #{url.split('-').last}",
        content: "Content for #{url}",
        author: "Author",
        published_at: Time.current,
        metadata: {}
      })
    end
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    # Count article_crawls table queries specifically
    article_crawl_queries = 0
    counter = ->(_name, _start, _finish, _id, payload) {
      next if payload[:name] == "SCHEMA" || payload[:cached]
      article_crawl_queries += 1 if payload[:sql]&.include?("article_crawls") && payload[:sql]&.match?(/SELECT/i)
    }

    ActiveSupport::Notifications.subscribed(counter, "sql.active_record") do
      PublicationSyncJob.perform_now(@publication.id)
    end

    # With index_by: 1 SELECT to build the hash (no per-URL SELECTs)
    # Without index_by: 5+ individual find_by SELECTs
    assert article_crawl_queries <= 3,
      "Expected at most 3 article_crawls SELECT queries, got #{article_crawl_queries}. Likely N+1!"
  end

  test "full sync: discover, filter, scrape, process, complete" do
    urls = ["https://example.com/blog/new-article"]
    FirecrawlService.stubs(:discover_urls).returns(urls)
    FirecrawlService.stubs(:filter_new_urls).returns(urls)
    FirecrawlService.stubs(:scrape).returns({
      url: urls.first,
      title: "Full Sync Article",
      content: "Article content here",
      author: "Test Author",
      published_at: Time.current,
      metadata: {}
    })
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)

    PublicationSyncJob.perform_now(@publication.id)

    # Verify crawl run completed
    crawl_run = @publication.crawl_runs.last
    assert_equal "completed", crawl_run.status

    # Verify article was created
    source = ContentSource.find_by(source_url: urls.first)
    assert_not_nil source
    assert_equal "Full Sync Article", source.title
    assert_equal @publication.id, source.publication_id

    # Verify IngestLog has full step progression
    steps = IngestLog.pluck(:step).compact.uniq
    assert_includes steps, "start"
    assert_includes steps, "discover"
    assert_includes steps, "filter"
    assert_includes steps, "complete"
  end

end
