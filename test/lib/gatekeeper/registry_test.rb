# frozen_string_literal: true

require "test_helper"

class Gatekeeper::RegistryTest < ActiveSupport::TestCase
  setup do
    @registry = Gatekeeper::Registry.new
    @p1 = Gatekeeper::Permission.new(
      roles: [:editor, :admin], source: "PostsCtrl", source_type: :controller,
      actions: nil, file: "posts.rb", line: 1
    )
    @p2 = Gatekeeper::Permission.new(
      roles: [:author], source: "PostsCtrl", source_type: :controller,
      actions: [:index, :show], file: "posts.rb", line: 2
    )
    @p3 = Gatekeeper::Permission.new(
      roles: [:admin], source: "MembersCtrl", source_type: :controller,
      actions: nil, file: "members.rb", line: 1
    )
    @registry.register(@p1)
    @registry.register(@p2)
    @registry.register(@p3)
  end

  test "is enumerable" do
    assert_equal 3, @registry.count
  end

  test "for filters by role" do
    editor_perms = @registry.for(:editor)
    assert_equal 1, editor_perms.count
    assert_includes editor_perms.to_a, @p1

    admin_perms = @registry.for(:admin)
    assert_equal 2, admin_perms.count
    assert_includes admin_perms.to_a, @p1
    assert_includes admin_perms.to_a, @p3
  end

  test "for with multiple roles" do
    perms = @registry.for(:author, :admin)
    assert_equal 3, perms.count
  end

  test "controllers filters by source_type" do
    assert_equal 3, @registry.controllers.count
  end

  test "for_source filters by source" do
    posts = @registry.for_source("PostsCtrl")
    assert_equal 2, posts.count

    members = @registry.for_source("MembersCtrl")
    assert_equal 1, members.count
  end

  test "chaining works" do
    result = @registry.for(:admin).for_source("MembersCtrl")
    assert_equal 1, result.count
    assert_includes result.to_a, @p3
  end
end
