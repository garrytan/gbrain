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
    scope = Post.none
    action = Gatekeeper::Action.new(authorized: false, scope: scope)

    refute action.authorized?
    assert_equal Post.none.to_sql, action.scope.to_sql
  end
end
