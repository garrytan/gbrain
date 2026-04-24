# frozen_string_literal: true

require "test_helper"

# Security tests for newsroom isolation in admin controllers.
#
# These tests verify that:
# 1. Records are scoped to the current newsroom (cross-newsroom access denied)
# 2. Newsroom reassignment via params is blocked
# 3. Action-level authorization gates are enforced via permit declarations
#
# Pattern: each new controller conversion should add a section here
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

  # ── Bug 3: Action-level authorization gates ─────────────────────────
  #
  # Permit declarations enforce role-based access.
  # Authors can read/create but not update/destroy. Editors can do all
  # except destroy. Only admins (and super admins) can destroy.

  test "author cannot update posts" do
    author = create_member_for(@gl, role: :author)
    sign_in_as author
    switch_to_newsroom(@gl)

    # Author can create
    post admin_posts_path, params: {
      post: { title: "Author Post", status: "draft" }
    }, as: :json
    assert_response :success

    # Author cannot update (editor+ action)
    patch admin_post_path(@gl_post), params: {
      post: { title: "Author Edit" }
    }
    assert_response :redirect

    @gl_post.reload
    assert_equal "GL Security Test Post", @gl_post.title
  end

  test "author cannot destroy posts" do
    author = create_member_for(@gl, role: :author)
    sign_in_as author
    switch_to_newsroom(@gl)

    assert_no_difference "Post.count" do
      delete admin_post_path(@gl_post)
    end
    assert_response :redirect
  end

  test "editor can update but not destroy posts" do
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

    # Cannot destroy (admin-only)
    assert_no_difference "Post.count" do
      delete admin_post_path(@gl_post)
    end
    assert_response :redirect
  end

  test "admin can create, update, and destroy posts" do
    admin = create_member_for(@gl, role: :admin)
    sign_in_as admin
    switch_to_newsroom(@gl)

    # Can update
    patch admin_post_path(@gl_post), params: {
      post: { title: "Admin Edit" }
    }
    assert_includes [200, 302], response.status

    @gl_post.reload
    assert_equal "Admin Edit", @gl_post.title

    # Can destroy
    assert_difference "Post.count", -1 do
      delete admin_post_path(@gl_post)
    end
  end

  # ── Bug 4: StoriesController cross-newsroom post attachment ──────────
  #
  # add_post, remove_post, set_representative use Post.find(params[:post_id])
  # without newsroom scope. An admin in GL can attach/remove an RA post.

  test "cannot add a post from another newsroom to a story" do
    story = Story.create!(title: "GL Story", status: "draft")
    switch_to_newsroom(@gl)

    post add_post_admin_story_path(story), params: { post_id: @ra_post.id }
    assert_response :not_found

    assert_not story.posts.exists?(id: @ra_post.id)
  end

  test "cannot remove a post from another newsroom from a story" do
    story = Story.create!(title: "GL Story", status: "draft")
    story.add_post!(@ra_post) # Directly add for test setup
    switch_to_newsroom(@gl)

    delete remove_post_admin_story_path(story), params: { post_id: @ra_post.id }
    assert_response :not_found

    assert story.posts.exists?(id: @ra_post.id), "RA post should still be in story"
  end

  test "cannot set representative post from another newsroom" do
    story = Story.create!(title: "GL Story", status: "draft")
    story.add_post!(@gl_post)
    switch_to_newsroom(@gl)

    patch set_representative_admin_story_path(story), params: { post_id: @ra_post.id }
    assert_response :not_found

    story.reload
    assert_not_equal @ra_post, story.representative_post
  end

  # ── Bug 5: PostVersionsController cross-newsroom access ────────────
  #
  # set_post loads by slug/id without newsroom scope check.

  test "cannot view post versions from another newsroom" do
    switch_to_newsroom(@gl)

    get admin_post_post_versions_path(@ra_post)
    assert_response :not_found
  end

  # ── Symmetric isolation: Current.newsroom resolves from hostname ──
  #
  # The reverse direction of Bug 1: with the request host set to the
  # RA hostname, ApplicationController#set_current_outlet sets
  # Current.newsroom = RA, so /admin/posts/<gl_post_id> must 404.
  # Without this test, we only prove GL → RA denial; the inverse path
  # is uncovered.

  test "from RA hostname, cannot view a GL post via /admin" do
    host! Outlets::RootAccess.host
    sign_in_as @admin
    get edit_admin_post_path(@gl_post)
    assert_response :not_found
  end

  test "from RA hostname, cannot update a GL post via /admin" do
    host! Outlets::RootAccess.host
    sign_in_as @admin
    patch admin_post_path(@gl_post), params: { post: { title: "Hacked" } }
    assert_response :not_found
    assert_equal "GL Security Test Post", @gl_post.reload.title
  end

  # ── /newsrooms/:slug isolation ────────────────────────────────────
  #
  # Newsrooms::BaseController#set_newsroom_from_slug overrides
  # Current.newsroom from params[:newsroom_slug]. posts_scope must
  # then deny cross-newsroom access regardless of which hostname the
  # request came in on.

  test "/newsrooms/garrys-list cannot reach an RA post by id" do
    get newsrooms_post_path("garrys-list", @ra_post)
    assert_response :not_found
  end

  test "/newsrooms/root-access cannot reach a GL post by id" do
    get newsrooms_post_path("root-access", @gl_post)
    assert_response :not_found
  end

  test "/newsrooms/<unknown-slug> 404s" do
    get newsrooms_root_path("does-not-exist")
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  # No-op: Current.newsroom is derived from hostname. Tests default to
  # garryslist.org which already resolves to GL. Kept as a shim.
  def switch_to_newsroom(newsroom)
    # intentionally empty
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
