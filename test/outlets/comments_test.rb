# frozen_string_literal: true

require "test_helper"

class Outlets::CommentsTest < ActiveSupport::TestCase
  test "constructs with no arguments — presence is the contract" do
    assert_kind_of Outlets::Comments, Outlets::Comments.new
  end
end
