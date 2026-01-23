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

end
