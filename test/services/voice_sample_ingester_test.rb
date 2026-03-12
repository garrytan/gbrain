# frozen_string_literal: true

require "test_helper"

class VoiceSampleIngesterTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @voice = writing_voices(:draft_voice)
  end

  test "text-only input creates one ContentSource with synthetic URL" do
    text = "This is my writing style. I write like this.\nAnother line of writing."
    sources = VoiceSampleIngester.new(@voice, text).ingest!

    assert_equal 1, sources.length
    source = sources.first
    assert_equal "writing_sample", source.source_type
    assert source.source_url.start_with?("garrylist://writing-sample/")
    assert_equal "crawl_complete", source.crawl_status
    assert_includes source.raw_content, "This is my writing style"
  end

  test "URL-only input creates URL ContentSource and enqueues job" do
    url = "https://example.com/my-blog-post"

    assert_enqueued_with(job: AnalyzeWritingSampleJob) do
      sources = VoiceSampleIngester.new(@voice, url).ingest!
      assert_equal 1, sources.length
      assert_equal "writing_sample", sources.first.source_type
      assert_equal "crawl_pending", sources.first.crawl_status
    end
  end

  test "mixed input creates correct source types" do
    input = "Here's my writing sample text.\nhttps://example.com/article-1\nMore text here.\nhttps://example.com/article-2"

    sources = VoiceSampleIngester.new(@voice, input).ingest!

    text_sources = sources.select { |s| s.source_url.start_with?("garrylist://") }
    url_sources = sources.select { |s| s.source_url.start_with?("https://") }

    assert_equal 1, text_sources.length
    assert_equal 2, url_sources.length
    assert_includes text_sources.first.raw_content, "Here's my writing sample text"
    assert_includes text_sources.first.raw_content, "More text here"
  end

  test "duplicate URL handled gracefully via find_or_create_by" do
    url = "https://example.com/unique-article-for-dedup"
    VoiceSampleIngester.new(@voice, url).ingest!

    # Second voice ingesting same URL should not create a new source
    voice2 = writing_voices(:garry_voice)
    voice2.update!(extraction_bundle: nil)
    initial_count = ContentSource.where(source_url: ContentSource.canonicalize_url(url)).count

    VoiceSampleIngester.new(voice2, url).ingest!
    assert_equal initial_count, ContentSource.where(source_url: ContentSource.canonicalize_url(url)).count
  end

  test "MAX_SOURCES_PER_VOICE enforced" do
    # Use the extracting voice which already has 2 sources in its bundle
    voice = writing_voices(:extracting_voice)
    # Try to add more than MAX
    urls = (1..VoiceSampleIngester::MAX_SOURCES_PER_VOICE).map { |i| "https://example.com/article-#{i}" }.join("\n")

    assert_raises(VoiceSampleIngester::IngestError) do
      VoiceSampleIngester.new(voice, urls).ingest!
    end
  end

  test "blank input rejected" do
    assert_raises(VoiceSampleIngester::IngestError) do
      VoiceSampleIngester.new(@voice, "").ingest!
    end

    assert_raises(VoiceSampleIngester::IngestError) do
      VoiceSampleIngester.new(@voice, nil).ingest!
    end
  end

  test "multiple URLs on separate lines each become separate sources" do
    input = "https://example.com/post-a\nhttps://example.com/post-b\nhttps://example.com/post-c"

    sources = VoiceSampleIngester.new(@voice, input).ingest!
    assert_equal 3, sources.length
    assert(sources.all? { |s| s.source_url.start_with?("https://") })
  end

  test "creates ContentBundle if voice doesn't have one" do
    assert_nil @voice.extraction_bundle

    VoiceSampleIngester.new(@voice, "Some writing sample").ingest!
    @voice.reload

    assert_not_nil @voice.extraction_bundle
    assert_equal "voice_extraction", @voice.extraction_bundle.bundle_type
  end

  test "reuses existing ContentBundle" do
    voice = writing_voices(:extracting_voice)
    original_bundle = voice.extraction_bundle

    VoiceSampleIngester.new(voice, "New writing sample").ingest!
    voice.reload

    assert_equal original_bundle.id, voice.extraction_bundle.id
  end

  test "ingest_zip! enforces MAX_SOURCES_PER_VOICE cap" do
    require "zip"
    require "tempfile"

    # Create a zip with 25 text files (exceeds MAX_SOURCES_PER_VOICE = 20)
    zipfile = Tempfile.new(["test", ".zip"])
    Zip::File.open(zipfile.path, create: true) do |zip|
      25.times do |i|
        zip.get_output_stream("essay_#{i}.txt") { |f| f.write("A" * 100) }
      end
    end
    zipfile.rewind

    sources = VoiceSampleIngester.new(@voice).ingest_zip!(zipfile)
    assert_operator sources.size, :<=, VoiceSampleIngester::MAX_SOURCES_PER_VOICE
  ensure
    zipfile&.close
    zipfile&.unlink
  end

  test "updates voice status to extracting for draft voices" do
    assert_equal "draft", @voice.status

    VoiceSampleIngester.new(@voice, "Some writing sample").ingest!
    @voice.reload

    assert_equal "extracting", @voice.status
  end
end
