require "test_helper"

# Race condition tests for concurrent ingestion.
# These test actual DB-level unique indexes and RecordNotUnique rescue paths.
#
# RISK 1: Two jobs create the same ContentSource (unique source_url)
# RISK 2: Duplicate ContentBundleItems (unique bundle_id + source_id)
# RISK 3: Duplicate ContentMedia records (unique source_id + original_url WHERE deleted_at IS NULL)
# RISK 4: Duplicate Posts for same bundle (unique content_bundle_id)
# RISK 5: Incomplete bundles trigger post generation (stability delay)
# RISK 6: ThreadIngestionService handles ContentSource RecordNotUnique
# RISK 7: ThreadIngestionService handles bundle item RecordNotUnique
#
class ThreadIngestionRaceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper
  self.use_transactional_tests = false
  fixtures []

  setup do
    @garry = XAccount.create!(username: "race_#{SecureRandom.hex(4)}")
    @admin = User.create!(email_address: "race_test_#{SecureRandom.hex(4)}@example.com", password: "password123", admin: true)
    @newsroom = Newsroom.first || Newsroom.create!(name: "Test", slug: "test", outlet_module: "GarrysList")
    @test_urls = []
  end

  teardown do
    cleanup_test_data
    @garry&.destroy
    @admin&.destroy
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 1: Two threads create the same ContentSource
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 1: concurrent ContentSource creation for same URL yields exactly one record" do
    url = "https://x.com/test/status/race_risk1_#{SecureRandom.hex(4)}"
    @test_urls << url
    # New threads don't inherit Current.newsroom — pass explicitly so the
    # race exercises the DB unique index, not the model presence validation.
    newsroom = @newsroom
    results = []
    errors = []

    threads = 2.times.map do
      Thread.new do
        begin
          source = ContentSource.create!(
            newsroom: newsroom,
            source_url: url,
            source_type: :tweet,
            title: "Race test tweet",
            raw_content: "Test content"
          )
          results << source
        rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
          # Expected race-loss path (unique index or validation)
          existing = ContentSource.find_by(source_url: url, newsroom_id: newsroom.id)
          results << existing
        rescue => e
          errors << e
        end
      end
    end
    threads.each(&:join)

    assert_empty errors, "Unexpected errors: #{errors.map { |e| "#{e.class}: #{e.message}" }.join(', ')}"
    assert_equal 1, ContentSource.where(source_url: url).count, "Should have exactly 1 ContentSource"
    assert_equal 2, results.compact.count, "Both threads should get a valid reference"
    assert_equal results[0].id, results[1].id, "Both threads should reference the same record"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 2: Duplicate ContentBundleItems
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 2: DB unique index prevents duplicate ContentBundleItems" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk2_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Bundle item test", raw_content: "Content"
    )
    @test_urls << source.source_url
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: source)

    item1 = ContentBundleItem.new(content_bundle: bundle, content_source: source, role: "root", position: 0)
    item1.save(validate: false)

    item2 = ContentBundleItem.new(content_bundle: bundle, content_source: source, role: "root", position: 1)
    assert_raises(ActiveRecord::RecordNotUnique) { item2.save(validate: false) }

    assert_equal 1, ContentBundleItem.where(content_bundle: bundle, content_source: source).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 3: Duplicate ContentMedia
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 3: DB unique index prevents duplicate ContentMedia" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk3_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Media test", raw_content: "Content"
    )
    @test_urls << source.source_url
    media_url = "https://pbs.twimg.com/media/race_test_#{SecureRandom.hex(4)}.jpg"

    cm1 = ContentMedia.new(content_source: source, original_url: media_url, media_type: "photo")
    cm1.save(validate: false)

    cm2 = ContentMedia.new(content_source: source, original_url: media_url, media_type: "photo")
    assert_raises(ActiveRecord::RecordNotUnique) { cm2.save(validate: false) }

    assert_equal 1, ContentMedia.where(content_source: source, original_url: media_url, deleted_at: nil).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 3b: Soft-deleted media does NOT block new insert
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 3b: soft-deleted ContentMedia does not block new insert" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk3b_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Soft delete test", raw_content: "Content"
    )
    @test_urls << source.source_url
    media_url = "https://pbs.twimg.com/media/softdelete_#{SecureRandom.hex(4)}.jpg"

    old_media = ContentMedia.new(content_source: source, original_url: media_url, media_type: "photo")
    old_media.save(validate: false)
    old_media.update_columns(deleted_at: Time.current)

    new_media = ContentMedia.new(content_source: source, original_url: media_url, media_type: "photo")
    new_media.save(validate: false)

    assert new_media.persisted?, "New media should be insertable after soft-delete"
    assert_equal 1, ContentMedia.where(content_source: source, original_url: media_url, deleted_at: nil).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 3c: ContentMediaProcessor handles RecordNotUnique gracefully
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 3c: ContentMediaProcessor returns existing media on duplicate" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk3c_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Processor race test", raw_content: "Content"
    )
    @test_urls << source.source_url
    media_url = "https://pbs.twimg.com/media/processor_race_#{SecureRandom.hex(4)}.jpg"

    # Pre-create the media record (simulates another job winning the race)
    existing = ContentMedia.create!(
      content_source: source,
      original_url: media_url,
      media_type: "photo",
      processing_status: :downloading
    )

    # ContentMediaProcessor tries to create the same record — should not raise
    processor = ContentMediaProcessor.new(source, verbose: false)
    result = processor.send(:download_and_attach_media,
      url: media_url, position: 0, media_type: "photo", metadata: {}
    )

    # Should return the existing record, not nil or raise
    assert_not_nil result, "Should return existing media, not nil"
    assert_equal existing.id, result.id
    assert_equal 1, ContentMedia.unscoped.where(content_source: source, original_url: media_url).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 4: Duplicate Posts for same bundle
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 4: DB unique index prevents duplicate Posts per bundle" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk4_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Post race test", raw_content: "Content"
    )
    @test_urls << source.source_url
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: source, post_worthy: true)

    post1 = Post.new(title: "Post 1", author: @admin, content_bundle: bundle, newsroom: @newsroom)
    post1.save(validate: false)

    post2 = Post.new(title: "Post 2", author: @admin, content_bundle: bundle, newsroom: @newsroom)
    assert_raises(ActiveRecord::RecordNotUnique) { post2.save(validate: false) }

    assert_equal 1, Post.where(content_bundle: bundle).count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 5: Stability delay prevents generating from incomplete bundles
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 5: stability delay requeues if bundle was recently modified" do
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk5_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Stability test", raw_content: "Content"
    )
    @test_urls << source.source_url
    bundle = ContentBundle.create!(
      bundle_type: "thread", root_content_source: source,
      post_worthy: true, worthiness_evaluated_at: 1.hour.ago
    )
    bundle.update_columns(updated_at: 30.seconds.ago)

    assert_enqueued_with(job: GeneratePostFromBundleJob) do
      GeneratePostFromBundleJob.perform_now(bundle.id)
    end

    assert_nil Post.find_by(content_bundle: bundle), "No post should be generated yet"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # RISK 7: ThreadIngestionService handles bundle item RecordNotUnique
  # ═══════════════════════════════════════════════════════════════════════════
  test "RISK 7: ThreadIngestionService add_to_bundle handles RecordNotUnique" do
    service = ThreadIngestionService.new(@garry, verbose: false, newsroom: Newsroom.default)

    source = ContentSource.create!(
      source_url: "https://x.com/test/status/risk7_#{SecureRandom.hex(4)}",
      source_type: :tweet, title: "Bundle item race", raw_content: "Content"
    )
    @test_urls << source.source_url
    bundle = ContentBundle.create!(bundle_type: "thread", root_content_source: source)

    # Pre-create the bundle item (simulating race winner)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: "root", position: 0)

    # Calling add_to_bundle should not raise (RecordNotUnique is rescued)
    assert_nothing_raised do
      service.send(:add_to_bundle, bundle, source, "root")
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # DB index enforcement verification
  # ═══════════════════════════════════════════════════════════════════════════
  test "DB unique index on content_bundle_items (bundle_id, source_id) exists" do
    indexes = ActiveRecord::Base.connection.indexes(:content_bundle_items)
    idx = indexes.find { |i| i.name == "idx_bundle_items_unique_source" }
    assert idx, "Expected unique index idx_bundle_items_unique_source to exist"
    assert idx.unique, "Index should be unique"
  end

  test "DB unique index on posts.content_bundle_id exists" do
    indexes = ActiveRecord::Base.connection.indexes(:posts)
    idx = indexes.find { |i| i.name == "idx_posts_unique_bundle" }
    assert idx, "Expected unique index idx_posts_unique_bundle to exist"
    assert idx.unique, "Index should be unique"
  end

  test "DB unique index on content_media (source_id, original_url) exists" do
    indexes = ActiveRecord::Base.connection.indexes(:content_media)
    idx = indexes.find { |i| i.name == "idx_content_media_unique_source_url" }
    assert idx, "Expected unique index idx_content_media_unique_source_url to exist"
    assert idx.unique, "Index should be unique"
  end

  private

  def cleanup_test_data
    @test_urls.each do |url|
      source = ContentSource.find_by(source_url: url)
      next unless source

      # Delete dependents in correct FK order (unscoped to catch soft-deleted records)
      ContentMedia.unscoped.where(content_source_id: source.id).delete_all
      ContentBundleItem.where(content_source: source).delete_all

      bundles = ContentBundle.where(root_content_source: source)
      bundles.each do |b|
        posts = Post.where(content_bundle: b)
        posts.each do |p|
          Permaslug.where(post: p).delete_all
          PostClassification.where(post: p).delete_all
          Comment.where(post: p).delete_all
        end
        posts.delete_all
        ContentBundleItem.where(content_bundle: b).delete_all
      end
      bundles.delete_all

      source.delete
    end
  end
end
