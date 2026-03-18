# frozen_string_literal: true

require "test_helper"

# Security tests for newsroom isolation in admin controllers.
#
# These tests verify that:
# 1. Records are scoped to the current newsroom (cross-newsroom access denied)
# 2. Newsroom reassignment via params is blocked
# 3. Action-level authorization gates are enforced
#
# Pattern for Phase 4: each new controller conversion should add a section here
# following the same structure.
class AdminNewsroomSecurityTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)

    # GL post — belongs to the default newsroom
    @gl_post = Post.create!(
      title: "GL Security Test Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      newsroom: @gl
    )

    # RA post — belongs to the other newsroom
    @ra_post = Post.create!(
      title: "RA Security Test Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      newsroom: @ra
    )

    sign_in_as @admin
  end

  # ── Bug 1: set_post bypasses newsroom scoping ──────────────────────────
  #
  # set_post uses Post.find_by_slug_or_permaslug (global), so an admin
  # switched to GL can access an RA post by ID/slug. This is a cross-newsroom
  # data leak.

  test "cannot view a post from another newsroom by ID" do
    switch_to_newsroom(@gl)

    get edit_admin_post_path(@ra_post)
    assert_response :not_found
  end

  test "cannot update a post from another newsroom by ID" do
    switch_to_newsroom(@gl)

    patch admin_post_path(@ra_post), params: {
      post: { title: "Hacked Title" }
    }
    assert_response :not_found

    @ra_post.reload
    assert_equal "RA Security Test Post", @ra_post.title
  end

  test "cannot destroy a post from another newsroom" do
    switch_to_newsroom(@gl)

    assert_no_difference "Post.count" do
      delete admin_post_path(@ra_post)
    end
    assert_response :not_found
  end

  test "cannot approve a post from another newsroom" do
    @ra_post.update!(generation_status: "generated")
    switch_to_newsroom(@gl)

    post approve_admin_post_path(@ra_post), as: :json
    assert_response :not_found

    @ra_post.reload
    assert_not_equal "published", @ra_post.status
  end

  # ── Bug 2: newsroom_id in post_params allows reassignment ─────────────
  #
  # post_params permits :newsroom_id, so an update request can move a post
  # from one newsroom to another.

  test "cannot reassign a post to another newsroom via update" do
    switch_to_newsroom(@gl)

    patch admin_post_path(@gl_post), params: {
      post: { title: "Updated Title", newsroom_id: @ra.id }
    }

    @gl_post.reload
    assert_equal @gl, @gl_post.newsroom, "Post should remain in GL newsroom"
  end

  test "cannot set newsroom_id on create to another newsroom" do
    switch_to_newsroom(@gl)

    post admin_posts_path, params: {
      post: { title: "Sneaky Post", status: "draft", newsroom_id: @ra.id }
    }, as: :json

    new_post = Post.order(created_at: :desc).first
    assert_equal @gl, new_post.newsroom, "New post should be in GL regardless of params"
  end

  # ── Bug 3: No action-level authorization gates ─────────────────────────
  #
  # posts_scope only calls authorize(PostsAuthorization) without an action
  # argument, so role-based gates (create?, update?, destroy?) are never
  # checked. A contributor could create/update/destroy posts.

  test "contributor cannot create posts" do
    contributor = create_contributor_for(@gl)
    sign_in_as contributor
    switch_to_newsroom(@gl)

    post admin_posts_path, params: {
      post: { title: "Unauthorized Post", status: "draft" }
    }, as: :json

    assert_response :redirect
    follow_redirect!
    # Should be redirected to root (access denied)
  end

  test "contributor cannot update posts" do
    contributor = create_contributor_for(@gl)
    sign_in_as contributor
    switch_to_newsroom(@gl)

    patch admin_post_path(@gl_post), params: {
      post: { title: "Unauthorized Edit" }
    }

    assert_response :redirect

    @gl_post.reload
    assert_equal "GL Security Test Post", @gl_post.title
  end

  test "contributor cannot destroy posts" do
    contributor = create_contributor_for(@gl)
    sign_in_as contributor
    switch_to_newsroom(@gl)

    assert_no_difference "Post.count" do
      delete admin_post_path(@gl_post)
    end
    assert_response :redirect
  end

  test "author can create but not update posts" do
    author = create_member_for(@gl, role: :author)
    sign_in_as author
    switch_to_newsroom(@gl)

    # Can create
    post admin_posts_path, params: {
      post: { title: "Author Post", status: "draft" }
    }, as: :json
    assert_response :success

    # Cannot update
    patch admin_post_path(@gl_post), params: {
      post: { title: "Author Edit" }
    }
    assert_response :redirect

    @gl_post.reload
    assert_equal "GL Security Test Post", @gl_post.title
  end

  test "editor can create and update but not destroy posts" do
    editor = create_member_for(@gl, role: :editor)
    sign_in_as editor
    switch_to_newsroom(@gl)

    # Can update
    patch admin_post_path(@gl_post), params: {
      post: { title: "Editor Edit" }
    }
    # Should succeed (200 or redirect to edit)
    assert_includes [200, 302], response.status

    @gl_post.reload
    assert_equal "Editor Edit", @gl_post.title

    # Cannot destroy
    assert_no_difference "Post.count" do
      delete admin_post_path(@gl_post)
    end
    assert_response :redirect
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def switch_to_newsroom(newsroom)
    post admin_set_newsroom_path, params: { newsroom_id: newsroom.id }
  end

  def create_contributor_for(newsroom)
    create_member_for(newsroom, role: :contributor)
  end

  def create_member_for(newsroom, role:)
    user = User.create!(
      email_address: "#{role}-#{SecureRandom.hex(4)}@example.com",
      password: "password",
      password_confirmation: "password",
      name: "Test #{role.to_s.capitalize}",
      admin: false,
      accepted_tos_at: Time.current
    )
    NewsroomMembership.create!(user: user, newsroom: newsroom, role: role)
    user
  end
end
