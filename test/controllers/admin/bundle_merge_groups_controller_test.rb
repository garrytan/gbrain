require "test_helper"

class Admin::BundleMergeGroupsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Create anchor post with bundle
    @article_source = ContentSource.create!(
      source_url: "https://example.com/shared",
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
    PostNote.create!(post: @anchor_post, author: @admin, body: "Keep")

    # Candidate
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
    @candidate_post = Post.create!(
      title: "Candidate Post",
      status: "draft",
      generation_status: "generated",
      content_bundle: @candidate_bundle,
      author: @admin
    )

    @group = BundleMergeGroup.create!(
      anchor_post: @anchor_post,
      status: "pending",
      similarity_score: 0.75
    )
    @candidate = BundleMergeCandidate.create!(
      bundle_merge_group: @group,
      content_bundle: @candidate_bundle,
      similarity_score: 0.75,
      status: "pending"
    )
  end

  test "index lists pending groups" do
    get admin_bundle_merge_groups_path
    assert_response :success
    assert_match "Anchor Post", response.body
  end

  test "show displays group detail" do
    get admin_bundle_merge_group_path(@group)
    assert_response :success
    assert_match "Anchor Post", response.body
    assert_match "Candidate Post", response.body
  end

  test "merge executes and redirects" do
    assert_enqueued_with(job: PostReingestJob) do
      post merge_admin_bundle_merge_group_path(@group)
    end

    assert_redirected_to admin_bundle_merge_groups_path
    @group.reload
    assert @group.merged?
  end

  test "dismiss marks group as dismissed" do
    post dismiss_admin_bundle_merge_group_path(@group)

    assert_redirected_to admin_bundle_merge_groups_path
    @group.reload
    assert @group.dismissed?
  end

  test "dismiss_candidate removes single candidate" do
    delete dismiss_candidate_admin_bundle_merge_group_path(@group, candidate_id: @candidate.id)

    @candidate.reload
    assert @candidate.dismissed?
  end

  test "search_candidates returns JSON" do
    get search_candidates_admin_bundle_merge_group_path(@group, q: "Candidate", format: :json)
    assert_response :success

    results = JSON.parse(response.body)
    assert results.any? { |r| r["title"] == "Candidate Post" }
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
