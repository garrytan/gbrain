# frozen_string_literal: true

require "test_helper"

class PostsPolicyTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    @admin = users(:admin_user)
    @regular = users(:regular_user)
  end

  # ── scope ──────────────────────────────────────────────

  test "scope returns posts for the newsroom" do
    policy = policy_as(@admin, Post, newsroom: @gl)
    assert_equal Post.where(newsroom: @gl).to_sql, policy.scope.to_sql
  end

  test "scope for different newsrooms returns different results" do
    gl_scope = policy_as(@admin, Post, newsroom: @gl).scope
    ra_scope = policy_as(@admin, Post, newsroom: @ra).scope
    refute_equal gl_scope.to_sql, ra_scope.to_sql
  end

  # ── role hierarchy ─────────────────────────────────────

  test "system admin has full access" do
    assert_authorized @admin, Post, :read, newsroom: @gl
    assert_authorized @admin, Post, :write, newsroom: @gl
    assert_authorized @admin, Post, :manage, newsroom: @gl
    assert_authorized @admin, Post, :admin, newsroom: @gl
  end

  test "owner has full access" do
    user = users(:garry_tan)
    assert_authorized user, Post, :read, newsroom: @gl
    assert_authorized user, Post, :write, newsroom: @gl
    assert_authorized user, Post, :manage, newsroom: @gl
    assert_authorized user, Post, :admin, newsroom: @gl
  end

  test "editor can manage but not admin" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    assert_authorized @regular, Post, :read, newsroom: @gl
    assert_authorized @regular, Post, :write, newsroom: @gl
    assert_authorized @regular, Post, :manage, newsroom: @gl
    refute_authorized @regular, Post, :admin, newsroom: @gl
  end

  test "author can write but not manage" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "author")
    assert_authorized @regular, Post, :read, newsroom: @gl
    assert_authorized @regular, Post, :write, newsroom: @gl
    refute_authorized @regular, Post, :manage, newsroom: @gl
    refute_authorized @regular, Post, :admin, newsroom: @gl
  end

  test "contributor can only read" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    assert_authorized @regular, Post, :read, newsroom: @gl
    refute_authorized @regular, Post, :write, newsroom: @gl
    refute_authorized @regular, Post, :manage, newsroom: @gl
    refute_authorized @regular, Post, :admin, newsroom: @gl
  end

  test "no membership means no access" do
    refute_authorized @regular, Post, :read, newsroom: @gl
    refute_authorized @regular, Post, :write, newsroom: @gl
  end

  test "nil user means no access" do
    refute_authorized nil, Post, :read, newsroom: @gl
    refute_authorized nil, Post, :write, newsroom: @gl
  end

  # ── scope gating ───────────────────────────────────────

  test "authorized action returns live scope" do
    action = policy_as(@admin, Post, newsroom: @gl).read
    assert_equal Post.where(newsroom: @gl).to_sql, action.scope.to_sql
  end

  test "unauthorized action returns empty scope" do
    action = policy_as(@regular, Post, newsroom: @gl).read
    assert_empty action.scope
  end
end
