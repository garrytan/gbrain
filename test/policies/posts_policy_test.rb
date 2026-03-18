# frozen_string_literal: true

require "test_helper"

class PostsPolicyTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @ra = newsrooms(:root_access)
    @admin = users(:admin_user)
    @regular = users(:regular_user)
  end

  test "scope returns posts for the newsroom" do
    policy = PostsPolicy.new(user: @admin, newsroom: @gl)
    assert_equal Post.where(newsroom: @gl).to_sql, policy.scope.to_sql
  end

  test "scope for different newsrooms returns different results" do
    gl_policy = PostsPolicy.new(user: @admin, newsroom: @gl)
    ra_policy = PostsPolicy.new(user: @admin, newsroom: @ra)
    refute_equal gl_policy.scope.to_sql, ra_policy.scope.to_sql
  end

  test "owner has full access" do
    user = users(:garry_tan)
    policy = PostsPolicy.new(user: user, newsroom: @gl)
    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    assert policy.admin.authorized?
  end

  test "editor can manage but not admin" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)
    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    refute policy.admin.authorized?
  end

  test "author can write but not manage" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "author")
    policy = PostsPolicy.new(user: @regular, newsroom: @gl)
    assert policy.read.authorized?
    assert policy.write.authorized?
    refute policy.manage.authorized?
    refute policy.admin.authorized?
  end

  test "contributor can only read" do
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

  test "system admin bypasses role checks" do
    policy = PostsPolicy.new(user: @admin, newsroom: @gl)
    assert policy.read.authorized?
    assert policy.write.authorized?
    assert policy.manage.authorized?
    assert policy.admin.authorized?
  end
end
