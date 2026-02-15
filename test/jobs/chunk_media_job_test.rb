require "test_helper"

class ChunkMediaJobTest < ActiveSupport::TestCase
  test "indexes media with extracted text" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/media-job-#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Tweet content",
      garrylist_worthy: true
    )

    media = ContentMedia.create!(
      content_source: source,
      media_type: :photo,
      position: 0,
      original_url: "https://example.com/media-job-#{SecureRandom.hex(4)}.jpg",
      extracted_text: "OCR text from image " * 50,
      processing_status: :complete
    )

    ChunkMediaJob.perform_now(media.id)

    assert media.content_chunks.any?, "Should have chunks after job"
  end

  test "skips missing media without error" do
    # Should not raise when media doesn't exist
    assert_nothing_raised do
      ChunkMediaJob.perform_now(-1)
    end
  end
end
