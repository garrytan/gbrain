require "test_helper"

class BundleMergeServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)

    # Anchor bundle + post (bookmarked)
    @article_source = ContentSource.create!(
      source_url: "https://example.com/shared-article",
      source_type: "article",
      title: "Shared Article",
      crawl_status: "complete"
    )
    @anchor_bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_tweet),
      bundle_type: "single",
      completeness_status: "complete",
      post_worthy: true,
      published_at: 3.hours.ago
    )
    ContentBundleItem.create!(
      content_bundle: @anchor_bundle,
      content_source: @article_source,
      role: "linked_article",
      position: 1
    )
    @anchor_post = Post.create!(
      title: "Anchor Post",
      status: "draft",
      generation_status: "generated",
      content_bundle: @anchor_bundle,
      author: @admin
    )
    PostNote.create!(post: @anchor_post, author: @admin, body: "Keep this one")

    # Candidate bundle + post
    @extra_source = ContentSource.create!(
      source_url: "https://example.com/extra-article",
      source_type: "article",
      title: "Extra Article",
      crawl_status: "complete"
    )
    @candidate_bundle = ContentBundle.create!(
      root_content_source: content_sources(:garry_housing_thread),
      bundle_type: "single",
      completeness_status: "complete",
      post_worthy: true,
      published_at: 1.hour.ago
    )
    ContentBundleItem.create!(
      content_bundle: @candidate_bundle,
      content_source: @article_source,
      role: "linked_article",
      position: 1
    )
    ContentBundleItem.create!(
      content_bundle: @candidate_bundle,
      content_source: @extra_source,
      role: "linked_article",
      position: 2
    )
    @candidate_post = Post.create!(
      title: "Candidate Post",
      status: "draft",
      generation_status: "generated",
      content_bundle: @candidate_bundle,
      author: @admin
    )

    # Create the merge group
    @group = BundleMergeGroup.create!(
      anchor_post: @anchor_post,
      status: "pending",
      similarity_score: 0.75
    )
    @merge_candidate = BundleMergeCandidate.create!(
      bundle_merge_group: @group,
      content_bundle: @candidate_bundle,
      similarity_score: 0.75,
      status: "pending"
    )
  end

  test "copies unique items from candidate to anchor bundle" do
    anchor_items_before = @anchor_bundle.content_bundle_items.count

    BundleMergeService.new(@group, merged_by: @admin).merge!

    @anchor_bundle.reload
    # Should have gained @extra_source (but not duplicate @article_source)
    assert_equal anchor_items_before + 1, @anchor_bundle.content_bundle_items.count
    assert @anchor_bundle.content_bundle_items.exists?(content_source: @extra_source)
  end

  test "archives candidate post" do
    BundleMergeService.new(@group, merged_by: @admin).merge!

    @candidate_post.reload
    assert_equal "archived", @candidate_post.status
  end

  test "marks candidate bundle as merged into anchor" do
    BundleMergeService.new(@group, merged_by: @admin).merge!

    @candidate_bundle.reload
    assert @candidate_bundle.merged?
    assert_equal @anchor_bundle.id, @candidate_bundle.merged_into_id
  end

  test "marks group and candidate as merged" do
    BundleMergeService.new(@group, merged_by: @admin).merge!

    @group.reload
    assert @group.merged?
    assert_equal @admin.id, @group.merged_by_id
    assert_not_nil @group.merged_at

    @merge_candidate.reload
    assert @merge_candidate.merged?
  end

  test "queues PostReingestJob for anchor post" do
    assert_enqueued_with(job: PostReingestJob, args: [@anchor_post.id]) do
      BundleMergeService.new(@group, merged_by: @admin).merge!
    end
  end

  test "raises if group is not pending" do
    @group.update!(status: :dismissed, dismissed_at: Time.current, dismissed_by: @admin)

    assert_raises(RuntimeError, "Group is not pending") do
      BundleMergeService.new(@group, merged_by: @admin).merge!
    end
  end

  test "skips already dismissed candidates" do
    @merge_candidate.update!(status: :dismissed)

    # Should not raise, just skip
    BundleMergeService.new(@group, merged_by: @admin).merge!

    @candidate_post.reload
    assert_equal "draft", @candidate_post.status  # Not rejected
  end
end
