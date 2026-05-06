# frozen_string_literal: true

require "test_helper"

class Outlets::MailingListCtaTest < ActiveSupport::TestCase
  test "exposes copy + endpoint as readers" do
    cta = Outlets::MailingListCta.new(
      greeting: "Welcome to Foo.",
      pitch: "We do things.",
      subtitle: "Want in?",
      cta_label: "Join Foo",
      endpoint_path: "/foo-join"
    )

    assert_equal "Welcome to Foo.", cta.greeting
    assert_equal "We do things.",   cta.pitch
    assert_equal "Want in?",        cta.subtitle
    assert_equal "Join Foo",        cta.cta_label
    assert_equal "/foo-join",       cta.endpoint_path
  end

  test "all five fields are required" do
    %i[greeting pitch subtitle cta_label endpoint_path].each do |field|
      args = {
        greeting: "g", pitch: "p", subtitle: "s", cta_label: "c", endpoint_path: "/e"
      }.except(field)

      assert_raises(ArgumentError, "missing #{field} should raise") do
        Outlets::MailingListCta.new(**args)
      end
    end
  end
end
