require "test_helper"

class MediaIngestJobTest < ActiveSupport::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :youtube_video,
      source_url: "https://www.youtube.com/watch?v=test_job",
      title: "Test Video",
      crawl_status: :crawl_pending
    )
    @media = @source.content_media.create!(
      media_type: :youtube,
      processing_status: :pending,
      metadata: { "source" => "admin_ingest" }
    )

    # MediaAnalysisService will be created in Task #4 — stub at class level
    unless defined?(MediaAnalysisService)
      stub_const = Class.new do
        def self.analyze!(media, **opts)
          media.update!(analysis_completed_at: Time.current)
        end
      end
      Object.const_set(:MediaAnalysisService, stub_const)
      @defined_stub = true
    end
  end

  teardown do
    Object.send(:remove_const, :MediaAnalysisService) if @defined_stub
  end

  test "perform calls UrlContentFetcher and ContentMediaProcessor" do
    UrlContentFetcher.stubs(:fetch).returns(@source)
    ContentMediaProcessor.stubs(:process).returns(nil)

    # After processing, the media should have text for analysis
    @media.update!(extracted_text: "City council discussed the budget allocation for parks.")

    job = MediaIngestJob.new
    job.job_id = "test-#{SecureRandom.hex(4)}"
    job.perform(@source.id, @media.id)

    run = ProcessingRun.find_by(job_id: job.job_id)
    assert_not_nil run
    assert_equal "complete", run.status
    assert_equal @source, run.content_source
  end

  test "perform handles timeout" do
    UrlContentFetcher.stubs(:fetch).raises(Timeout::Error.new("timed out"))

    job = MediaIngestJob.new
    job.job_id = "test-#{SecureRandom.hex(4)}"

    job.perform(@source.id, @media.id)

    run = ProcessingRun.find_by(job_id: job.job_id)
    assert_equal "timeout", run.status
  end

  test "perform copies YouTube transcript from source to media" do
    @source.update!(raw_content: "Full transcript of the YouTube video.")

    UrlContentFetcher.stubs(:fetch).returns(@source)
    ContentMediaProcessor.stubs(:process).returns(nil)

    job = MediaIngestJob.new
    job.job_id = "test-#{SecureRandom.hex(4)}"
    job.perform(@source.id, @media.id)

    assert_equal "Full transcript of the YouTube video.", @media.reload.extracted_text
  end
end
