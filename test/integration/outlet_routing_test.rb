# frozen_string_literal: true

require "test_helper"

# Every outlet must render its branding correctly when accessed by hostname.
# Subclass with `self.outlet = Outlets::Whatever` to run against a specific outlet.
class Outlets::RoutingTest < Outlets::IntegrationTestCase
  test "hostname sets Current.outlet" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_equal outlet, Current.outlet
  end

  test "homepage title contains site_name" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select "title", /#{Regexp.escape(outlet.site_name)}/
  end

  test "homepage og:site_name is correct" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select 'meta[property="og:site_name"]' do |el|
      assert_equal outlet.site_name, el.first["content"]
    end
  end

  test "homepage twitter:domain is correct" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select 'meta[property="twitter:domain"]' do |el|
      assert_equal outlet.host, el.first["content"]
    end
  end

  test "homepage twitter:site is correct" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select 'meta[name="twitter:site"]' do |el|
      assert_equal outlet.twitter_handle, el.first["content"]
    end
  end
end

# Run routing tests against each outlet
class GarrysListRoutingTest < Outlets::RoutingTest
  self.outlet = Outlets::GarrysList

  test "homepage renders GL layout (not RA)" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select "body.ra", count: 0
  end
end

class RootAccessRoutingTest < Outlets::RoutingTest
  self.outlet = Outlets::RootAccess

  test "homepage renders RA layout" do
    get root_path, headers: { "HOST" => outlet.host }
    assert_select "body.ra"
  end
end

# Non-outlet-specific routing
class OutletFallbackRoutingTest < ActionDispatch::IntegrationTest
  test "unknown hostname falls back to GarrysList" do
    get root_path, headers: { "HOST" => "unknown.example.com" }
    assert_equal Outlets::GarrysList, Current.outlet
  end
end

# Dev toolbar outlet switching
class DevOutletSwitchingTest < ActionDispatch::IntegrationTest
  test "dev outlet switch sets session and redirects" do
    skip "Dev toolbar not enabled" unless DevToolbarHelper.enabled?

    get root_path
    post dev_set_outlet_path, params: { outlet: Outlets::RootAccess.host }
    assert_response :redirect

    follow_redirect!
    assert_select "title", /#{Regexp.escape(Outlets::RootAccess.site_name)}/
  end

  test "dev outlet persists across requests" do
    skip "Dev toolbar not enabled" unless DevToolbarHelper.enabled?

    get root_path
    post dev_set_outlet_path, params: { outlet: Outlets::RootAccess.host }
    get root_path
    assert_select "title", /#{Regexp.escape(Outlets::RootAccess.site_name)}/
  end

  test "switching back works" do
    skip "Dev toolbar not enabled" unless DevToolbarHelper.enabled?

    get root_path
    post dev_set_outlet_path, params: { outlet: Outlets::RootAccess.host }
    get root_path
    assert_select "title", /#{Regexp.escape(Outlets::RootAccess.site_name)}/

    post dev_set_outlet_path, params: { outlet: Outlets::GarrysList.host }
    get root_path
    assert_select "title", /#{Regexp.escape(Outlets::GarrysList.site_name)}/
  end
end
