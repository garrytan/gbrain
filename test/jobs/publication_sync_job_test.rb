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

end
