# frozen_string_literal: true

require "test_helper"

class Gatekeeper::ActionTest < ActiveSupport::TestCase
  test "authorized action" do
    scope = Post.where(newsroom: newsrooms(:garrys_list))
    action = Gatekeeper::Action.new(authorized: true, scope: scope)

    assert action.authorized?
    assert_equal scope.to_sql, action.scope.to_sql
  end

  test "unauthorized action" do
    action = Gatekeeper::Action.new(authorized: false, scope: Post.none)

    refute action.authorized?
    assert_equal Post.none.to_sql, action.scope.to_sql
  end

  test "authorize! returns self when authorized" do
    action = Gatekeeper::Action.new(authorized: true, scope: Post.all)
    assert_equal action, action.authorize!
  end

  test "authorize! raises NotAuthorizedError when unauthorized" do
    action = Gatekeeper::Action.new(authorized: false, scope: Post.none)
    assert_raises(Gatekeeper::NotAuthorizedError) { action.authorize! }
  end
end
