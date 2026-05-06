# frozen_string_literal: true

require "test_helper"

class Outlets::LegalTest < ActiveSupport::TestCase
  test "default construction = both pages local" do
    legal = Outlets::Legal.new

    assert_nil legal.terms_url
    assert_nil legal.privacy_url
    assert legal.terms_local?
    assert legal.privacy_local?
  end

  test "external URLs flip the local? flags off" do
    legal = Outlets::Legal.new(
      terms_url: "https://example.com/tou",
      privacy_url: "https://example.com/privacy"
    )

    assert_equal "https://example.com/tou",     legal.terms_url
    assert_equal "https://example.com/privacy", legal.privacy_url
    refute legal.terms_local?
    refute legal.privacy_local?
  end

  test "terms can be external while privacy stays local" do
    legal = Outlets::Legal.new(terms_url: "https://example.com/tou")

    refute legal.terms_local?
    assert legal.privacy_local?
  end
end
