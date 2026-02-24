require "test_helper"

class Admin::PostVersionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @post = Post.create!(
      author: @admin,
      title: "Versioned Post",
      subtitle: "Original subtitle",
      status: :draft,
      generation_status: :generated,
      visibility: :public,
      structured_content: {
        "tldr" => "Original TL;DR",
        "body" => "Original body"
      },
      generated_at: 1.hour.ago
    )
  end

  # ─────────────────────────────────────────────────────────
  # INDEX
  # ─────────────────────────────────────────────────────────

  test "index renders empty state when no versions exist" do
    get admin_post_post_versions_path(@post)

    assert_response :success
    assert_match "No versions yet", response.body
  end

  test "index with 1 version diffs against current post" do
    PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Updated Title")

    get admin_post_post_versions_path(@post)

    assert_response :success
    assert_match "Versioned Post", response.body  # original title in version
    assert_match "Current Post", response.body     # comparing against current
  end

  test "index with multiple versions defaults to latest vs current" do
    PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Second Gen")
    PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Third Gen")

    get admin_post_post_versions_path(@post)

    assert_response :success
    assert_match "Current Post", response.body
  end

  test "index with version_id param selects that version for diff" do
    v1 = PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "After v1")
    PostVersion.snapshot!(@post, trigger: "regeneration")

    get admin_post_post_versions_path(@post, version_id: v1.id)

    assert_response :success
    assert_match "v#{v1.version_number}", response.body
  end

  # ─────────────────────────────────────────────────────────
  # PREVIEW
  # ─────────────────────────────────────────────────────────

  test "preview renders version content" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Changed After Snapshot")

    get preview_admin_post_post_version_path(@post, version)

    assert_response :success
    # Preview should show the snapshotted title, not the changed title
    assert_match "Versioned Post", response.body
  end

  # ─────────────────────────────────────────────────────────
  # RESTORE
  # ─────────────────────────────────────────────────────────

  test "restore creates pre-restore snapshot and copies version back" do
    version = PostVersion.snapshot!(@post, trigger: "regeneration")
    @post.update!(title: "Changed After Snapshot", generation_status: :generated)

    assert_difference "PostVersion.count", 1 do
      post restore_admin_post_post_version_path(@post, version)
    end

    assert_response :redirect

    @post.reload
    assert_equal "Versioned Post", @post.title
    assert_equal "edited", @post.generation_status
  end
end
