# frozen_string_literal: true

require "test_helper"

class PostsAuthorizationTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    @admin = users(:admin_user)
  end

  # ── enabled? ───────────────────────────────────────────

  test "enabled for newsroom whose outlet includes posts" do
    auth = PostsAuthorization.new(user: @admin, newsroom: @gl)
    assert auth.enabled?
  end

  test "enabled for root access (also has posts)" do
    auth = PostsAuthorization.new(user: @admin, newsroom: @ra)
    assert auth.enabled?
  end

  # ── system admin bypasses role checks ──────────────────

  test "system admin can do everything" do
    auth = PostsAuthorization.new(user: @admin, newsroom: @gl)
    assert auth.index?
    assert auth.show?
    assert auth.create?
    assert auth.update?
    assert auth.destroy?
  end

  # ── role hierarchy ─────────────────────────────────────

  test "owner can do everything" do
    user = users(:garry_tan)
    auth = PostsAuthorization.new(user: user, newsroom: @gl)
    assert auth.index?
    assert auth.create?
    assert auth.update?
    assert auth.destroy?
  end

  test "editor can update but not destroy" do
    user = users(:regular_user)
    NewsroomMembership.create!(user: user, newsroom: @gl, role: "editor")
    auth = PostsAuthorization.new(user: user, newsroom: @gl)
    assert auth.index?
    assert auth.create?
    assert auth.update?
    refute auth.destroy?
  end

  test "author can create but not update" do
    user = users(:regular_user)
    NewsroomMembership.create!(user: user, newsroom: @gl, role: "author")
    auth = PostsAuthorization.new(user: user, newsroom: @gl)
    assert auth.index?
    assert auth.create?
    refute auth.update?
    refute auth.destroy?
  end

  test "contributor can only view" do
    user = users(:regular_user)
    NewsroomMembership.create!(user: user, newsroom: @gl, role: "contributor")
    auth = PostsAuthorization.new(user: user, newsroom: @gl)
    assert auth.index?
    assert auth.show?
    refute auth.create?
    refute auth.update?
    refute auth.destroy?
  end

  test "no membership means no access" do
    user = users(:regular_user)
    auth = PostsAuthorization.new(user: user, newsroom: @gl)
    refute auth.index?
    refute auth.create?
  end

  test "nil user means no access" do
    auth = PostsAuthorization.new(user: nil, newsroom: @gl)
    refute auth.index?
    refute auth.create?
  end

  # ── scope ──────────────────────────────────────────────

  test "scope returns posts for the newsroom" do
    auth = PostsAuthorization.new(user: @admin, newsroom: @gl)
    assert_equal Post.where(newsroom: @gl).count, auth.scope.count
  end

  test "scope for different newsrooms returns different posts" do
    gl_auth = PostsAuthorization.new(user: @admin, newsroom: @gl)
    ra_auth = PostsAuthorization.new(user: @admin, newsroom: @ra)
    refute_equal gl_auth.scope.to_sql, ra_auth.scope.to_sql
  end
end
