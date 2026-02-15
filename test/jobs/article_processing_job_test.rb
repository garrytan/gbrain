require "test_helper"

class ArticleProcessingJobTest < ActiveSupport::TestCase
  setup do
    @org = Organization.create!(name: "Test Org #{SecureRandom.hex(4)}", gl_affinity_score: -10)
    @source = ContentSource.create!(
      source_url: "https://example.com/processing-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "San Francisco housing policy article content for testing.",
      organization: @org
    )
  end

  test "calls ContentIngestionService to chunk and embed" do
    ContentIngestionService.any_instance.expects(:ingest).once

    ArticleProcessingJob.perform_now(@source.id)
  end

  test "calls AffinityScoreAgent when organization present" do
    ContentIngestionService.any_instance.stubs(:ingest)
    AffinityScoreAgent.any_instance.expects(:score!).once

    ArticleProcessingJob.perform_now(@source.id)
  end

  test "skips scoring when no organization" do
    @source.update!(organization: nil)
    ContentIngestionService.any_instance.stubs(:ingest)
    AffinityScoreAgent.any_instance.expects(:score!).never

    ArticleProcessingJob.perform_now(@source.id)
  end

  test "skips ingestion when chunks already exist" do
    @source.content_chunks.create!(
      chunk_text: "Existing chunk",
      chunk_position: 0,
      embedding: Array.new(1536, 0.0),
      token_count: 5,
      embedded_at: Time.current
    )

    ContentIngestionService.any_instance.expects(:ingest).never

    ArticleProcessingJob.perform_now(@source.id)
  end

  test "skips silently when source not found" do
    ContentIngestionService.any_instance.expects(:ingest).never

    # Should not raise
    ArticleProcessingJob.perform_now(999999999)
  end

  test "ingestion failure does not prevent job from raising" do
    ContentIngestionService.any_instance.stubs(:ingest).raises(StandardError, "embed failed")

    assert_raises(StandardError) do
      ArticleProcessingJob.perform_now(@source.id)
    end
  end
end
