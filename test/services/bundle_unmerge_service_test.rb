require "test_helper"

class BundleUnmergeServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)

    # Target bundle with 2 sources
    @shared_source = ContentSource.create!(source_url: "https://example.com/shared", source_type: "article", crawl_status: "complete")
    @target_only_source = ContentSource.create!(source_url: "https://example.com/target-only", source_type: "article", crawl_status: "complete")

    @target_bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_tweet),
      bundle_type: "single",
      completeness_status: "complete",
      post_worthy: true,
      published_at: 3.hours.ago
    )
    ContentBundleItem.create!(content_bundle: @target_bundle, content_source: @shared_source, role: "linked_article", position: 1)
    ContentBundleItem.create!(content_bundle: @target_bundle, content_source: @target_only_source, role: "linked_article", position: 2)
    @target_post = Post.create!(title: "Target Post", status: "draft", generation_status: "generated", content_bundle: @target_bundle, author: @admin)

    # Source bundle with shared + unique sources
    @source_unique = ContentSource.create!(source_url: "https://example.com/source-unique", source_type: "article", crawl_status: "complete")

    @source_bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_housing_thread),
      bundle_type: "single",
      completeness_status: "complete",
      post_worthy: true,
      published_at: 1.hour.ago
    )
    ContentBundleItem.create!(content_bundle: @source_bundle, content_source: @shared_source, role: "linked_article", position: 1)
    ContentBundleItem.create!(content_bundle: @source_bundle, content_source: @source_unique, role: "linked_article", position: 2)
    @source_post = Post.create!(title: "Source Post", status: "draft", generation_status: "generated", content_bundle: @source_bundle, author: @admin)

    # Simulate a merge: copy unique items, mark as merged
    @target_bundle.copy_items_from!(@source_bundle)
    @source_bundle.update!(merged_into: @target_bundle, merged_at: Time.current)
    @source_post.update!(status: "archived")

    # Create audit log (primary undo path)
    DedupMergeLog.create!(
      source_bundle: @source_bundle,
      target_bundle: @target_bundle,
      action: "merged",
      reason: "test merge",
      copied_source_ids: [@source_unique.id]
    )
  end

  test "removes copied items from target and restores source" do
    assert_equal 3, @target_bundle.content_bundle_items.count  # shared + target_only + source_unique

    BundleUnmergeService.new(@source_bundle).unmerge!

    @target_bundle.reload
    @source_bundle.reload
    @source_post.reload

    # Target should lose the copied item
    assert_equal 2, @target_bundle.content_bundle_items.count
    refute @target_bundle.content_bundle_items.exists?(content_source: @source_unique)
    assert @target_bundle.content_bundle_items.exists?(content_source: @shared_source)

    # Source bundle restored
    refute @source_bundle.merged?
    assert_nil @source_bundle.merged_into_id
    assert_nil @source_bundle.merged_at

    # Source post restored to draft
    assert_equal "draft", @source_post.status
  end

  test "queues PostReingestJob for target post" do
    assert_enqueued_with(job: PostReingestJob, args: [@target_post.id]) do
      BundleUnmergeService.new(@source_bundle).unmerge!
    end
  end

  test "raises when target post is published" do
    @target_post.update!(status: "published")

    error = assert_raises(RuntimeError) do
      BundleUnmergeService.new(@source_bundle).unmerge!
    end
    assert_match(/published/, error.message)
  end

  test "raises when bundle is not merged" do
    @source_bundle.update!(merged_into: nil, merged_at: nil)

    assert_raises(RuntimeError) do
      BundleUnmergeService.new(@source_bundle).unmerge!
    end
  end

  test "uses fallback reconstruction when no audit log" do
    DedupMergeLog.where(source_bundle: @source_bundle).destroy_all

    BundleUnmergeService.new(@source_bundle).unmerge!

    @target_bundle.reload
    @source_bundle.reload

    # Fallback uses intersection — removes shared + source_unique from target
    # This is the imprecise fallback (may over-remove shared items)
    refute @source_bundle.merged?
  end
end
