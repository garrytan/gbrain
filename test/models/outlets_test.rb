# frozen_string_literal: true

require "test_helper"

# Every outlet must satisfy this interface.
# Subclass with `self.outlet = Outlets::Whatever` to run against a specific outlet.
class Outlets::InterfaceTest < Outlets::TestCase
  test "responds to all required methods" do
    %i[host site_name tagline twitter_handle og_image logo logo_dark favicon stylesheet theme_color features base_url view_path accent_color sidebar_bg content_bg card_bg border_color text_primary gate comments mailing_list_cta site_root_path pages_path site].each do |method|
      assert_respond_to outlet, method
    end
  end

  test "comments is nil or an Outlets::Comments" do
    return if outlet.comments.nil?
    assert_kind_of Outlets::Comments, outlet.comments
  end

  test "mailing_list_cta is nil or an Outlets::MailingListCta" do
    return if outlet.mailing_list_cta.nil?
    assert_kind_of Outlets::MailingListCta, outlet.mailing_list_cta
  end

  test "site_root_path is a Pathname at the outlet directory" do
    assert_kind_of Pathname, outlet.site_root_path
    assert_equal Rails.root.join("app/outlets/#{outlet.outlet_key.underscore}"), outlet.site_root_path
  end

  test "pages_path is site_root_path/pages (Sitepress convention)" do
    assert_kind_of Pathname, outlet.pages_path
    assert_equal outlet.site_root_path.join("pages"), outlet.pages_path
  end

  test "site is nil or a Sitepress::Site rooted at site_root_path" do
    return if outlet.site.nil?
    assert_kind_of Sitepress::Site, outlet.site
    assert_equal outlet.site_root_path, outlet.site.root_path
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

# Per-outlet feature config: GL ships comments + popup on with its
# Sitepress site populated; RA ships them off with an empty pages tree.
class GarrysListFeatureConfigTest < ActiveSupport::TestCase
  test "comments are enabled" do
    assert_kind_of Outlets::Comments, Outlets::GarrysList.comments
  end

  test "mailing-list popup is configured with GL copy" do
    cta = Outlets::GarrysList.mailing_list_cta
    assert_kind_of Outlets::MailingListCta, cta
    assert_equal "Welcome to Garry's List.", cta.greeting
    assert_equal "Join Garry's List",        cta.cta_label
    assert_equal "/article-join",            cta.endpoint_path
  end

  test "Sitepress site is registered and rooted at GL outlet directory" do
    site = Outlets::GarrysList.site
    assert_kind_of Sitepress::Site, site
    assert_equal Outlets::GarrysList.site_root_path, site.root_path
  end

  test "GL pages tree includes terms, privacy, accessibility, about-us, privacy/state, join" do
    paths = Outlets::GarrysList.site.resources.map(&:request_path)
    %w[/terms /privacy /accessibility /about-us /privacy/state /join].each do |path|
      assert_includes paths, path, "missing GL page: #{path}"
    end
  end
end

class RootAccessFeatureConfigTest < ActiveSupport::TestCase
  test "comments are disabled" do
    assert_nil Outlets::RootAccess.comments
  end

  test "mailing-list popup is disabled" do
    assert_nil Outlets::RootAccess.mailing_list_cta
  end

  test "Sitepress site is registered and rooted at RA outlet directory" do
    site = Outlets::RootAccess.site
    assert_kind_of Sitepress::Site, site
    assert_equal Outlets::RootAccess.site_root_path, site.root_path
  end

  test "RA pages tree does NOT include terms or privacy (footer links to YC instead)" do
    paths = Outlets::RootAccess.site.resources.map(&:request_path)
    refute_includes paths, "/terms",   "RA must not host its own terms page"
    refute_includes paths, "/privacy", "RA must not host its own privacy page"
  end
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
