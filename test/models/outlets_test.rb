# frozen_string_literal: true

require "test_helper"

# Every outlet must satisfy this interface.
# Subclass with `self.outlet = Outlets::Whatever` to run against a specific outlet.
class Outlets::InterfaceTest < Outlets::TestCase
  test "responds to all required methods" do
    %i[host site_name tagline twitter_handle og_image logo logo_dark favicon stylesheet theme_color features base_url view_path accent_color sidebar_bg content_bg card_bg border_color text_primary].each do |method|
      assert_respond_to outlet, method
    end
  end

  test "host is a non-empty string" do
    assert_kind_of String, outlet.host
    refute_empty outlet.host
  end

  test "site_name is a non-empty string" do
    assert_kind_of String, outlet.site_name
    refute_empty outlet.site_name
  end

  test "features is an array of strings" do
    assert_kind_of Array, outlet.features
    outlet.features.each { |f| assert_kind_of String, f }
  end

  test "base_url is a valid URL containing the host" do
    uri = URI.parse(outlet.base_url)
    assert_includes %w[http https], uri.scheme
    assert_equal outlet.host, uri.host
  end

  test "feature? works with symbols and strings" do
    if outlet.features.any?
      feature = outlet.features.first
      assert outlet.feature?(feature)
      assert outlet.feature?(feature.to_sym)
    end
    refute outlet.feature?(:__nonexistent__)
  end

  test "registered in Hosted.all" do
    assert_includes Outlets::Hosted.all, outlet
  end

  test "findable by host" do
    assert_equal outlet, Outlets::Hosted.for_host(outlet.host)
  end
end

# Run interface tests against each outlet
class GarrysListInterfaceTest < Outlets::InterfaceTest
  self.outlet = Outlets::GarrysList
end

class RootAccessInterfaceTest < Outlets::InterfaceTest
  self.outlet = Outlets::RootAccess
end

# Hosted registry tests (not outlet-specific)
class OutletsHostedRegistryTest < ActiveSupport::TestCase
  test "for_host falls back to GarrysList for unknown host" do
    assert_equal Outlets::GarrysList, Outlets::Hosted.for_host("unknown.example.com")
  end

  test "for_host falls back to GarrysList for nil" do
    assert_equal Outlets::GarrysList, Outlets::Hosted.for_host(nil)
  end
end

# OutletTestHelper behavior
class OutletTestHelperTest < ActiveSupport::TestCase
  test "default outlet is GarrysList" do
    assert_equal Outlets::GarrysList, Current.outlet
  end

  test "with_outlet swaps and restores" do
    assert_equal Outlets::GarrysList, Current.outlet
    with_outlet(Outlets::RootAccess) do
      assert_equal Outlets::RootAccess, Current.outlet
    end
    assert_equal Outlets::GarrysList, Current.outlet
  end
end
