# frozen_string_literal: true

require "test_helper"

class User::AbilityTest < ActiveSupport::TestCase
  setup do
    @gl = newsrooms(:garrys_list)
    @admin = users(:admin_user)
    @regular = users(:regular_user)
  end

  test "read? checks read permission via registry" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.read?(post)
  end

  test "read merges scoped relation" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    scope = ability.read(Post.all)
    # read merges the policy scope — result includes newsroom constraint
    assert_includes scope.to_sql, "newsroom_id"
  end

  test "write? checks write permission" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "author")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.write?(post)
  end

  test "contributor cannot write" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    refute ability.write?(post)
  end

  test "edit? checks manage permission" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.edit?(post)
  end

  test "manage? checks manage permission" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.manage?(post)
  end

  test "admin? checks admin permission" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "owner")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.admin?(post)
  end

  test "admin! raises when not authorized" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "editor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert_raises(Gatekeeper::NotAuthorizedError) do
      ability.admin!(post)
    end
  end

  test "admin! returns action when authorized" do
    ability = User::Ability.new(user: @admin, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    action = ability.admin!(post)
    assert action.authorized?
  end

  test "system admin has full access" do
    ability = User::Ability.new(user: @admin, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert ability.read?(post)
    assert ability.write?(post)
    assert ability.edit?(post)
    assert ability.manage?(post)
    assert ability.admin?(post)
  end

  test "read! raises when not authorized" do
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert_raises(Gatekeeper::NotAuthorizedError) do
      ability.read!(post)
    end
  end

  test "write! raises when not authorized" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "contributor")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert_raises(Gatekeeper::NotAuthorizedError) do
      ability.write!(post)
    end
  end

  test "manage! raises when not authorized" do
    NewsroomMembership.create!(user: @regular, newsroom: @gl, role: "author")
    ability = User::Ability.new(user: @regular, newsroom: @gl)
    post = Post.new(newsroom: @gl)
    assert_raises(Gatekeeper::NotAuthorizedError) do
      ability.manage!(post)
    end
  end
end
