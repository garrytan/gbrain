require "test_helper"

class ActionGroupSuggestionTest < ActiveSupport::TestCase
  test "valid with name and user" do
    suggestion = ActionGroupSuggestion.new(name: "New Group", user: users(:verified_user))
    assert suggestion.valid?
  end

  test "invalid without name" do
    suggestion = ActionGroupSuggestion.new(user: users(:verified_user))
    assert_not suggestion.valid?
    assert_includes suggestion.errors[:name], "can't be blank"
  end

  test "defaults to pending status" do
    suggestion = ActionGroupSuggestion.create!(name: "Test", user: users(:verified_user))
    assert_equal "pending", suggestion.status
  end

  test "pending scope returns only pending" do
    assert ActionGroupSuggestion.pending.all? { |s| s.status == "pending" }
  end
end
