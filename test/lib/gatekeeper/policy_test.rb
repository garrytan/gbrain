# frozen_string_literal: true

require "test_helper"

class Gatekeeper::PolicyTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @admin = users(:admin_user)
    @regular = users(:regular_user)
  end

  # ── default thresholds ───────────────────────────────

  test "system admin gets all permission levels" do
    policy = PostsPolicy.new(user: @admin, newsroom: @gl)

    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    assert policy.admin.authorized?
  end

  test "owner gets all permission levels" do
    user = users(:garry_tan)
    policy = PostsPolicy.new(user: user, newsroom: @gl)

    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    assert policy.admin.authorized?
  end

  test "editor gets read, write, manage but not admin" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)

    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    refute policy.admin.authorized?
  end

  test "author gets read, write but not manage or admin" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "author")
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)

    assert policy.read.authorized?
    assert policy.write.authorized?
    refute policy.manage.authorized?
    refute policy.admin.authorized?
  end

  test "contributor gets read only" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)

    assert policy.read.authorized?
    refute policy.write.authorized?
    refute policy.manage.authorized?
    refute policy.admin.authorized?
  end

  test "no membership means no access" do
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)

    refute policy.read.authorized?
    refute policy.write.authorized?
  end

  test "nil user means no access" do
    policy = PostsPolicy.new(user: nil, newsroom: @gl)

    refute policy.read.authorized?
    refute policy.write.authorized?
  end

  # ── scope ────────────────────────────────────────────

  test "authorized action returns live scope" do
    policy = PostsPolicy.new(user: @admin, newsroom: @gl)
    action = policy.read

    assert_equal Post.where(newsroom: @gl).to_sql, action.scope.to_sql
  end

  test "unauthorized action returns empty scope" do
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)
    action = policy.read

    assert_empty action.scope
  end

  test "scope for different newsrooms returns different results" do
    ra = newsrooms(:root_access)
    gl_policy = PostsPolicy.new(user: @admin, newsroom: @gl)
    ra_policy = PostsPolicy.new(user: @admin, newsroom: ra)

    refute_equal gl_policy.read.scope.to_sql, ra_policy.read.scope.to_sql
  end
end
