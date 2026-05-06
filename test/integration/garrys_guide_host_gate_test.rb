require "test_helper"

# Verifies behavior of the garrysguide.org host gate added to ApplicationController.
# On the GG host:
#   * /                       → 301 to /elections
#   * voter-guide controllers → render normally
#   * everything else         → 301 to garryslist.org
class GarrysGuideHostGateTest < ActionDispatch::IntegrationTest
  # AppConstants.garrys_guide_host defaults to "garrysguide.lvh.me" in non-prod
  # envs, so we use that directly here — avoids ENV mutation in parallel CI
  # workers (which proved unreliable across forked processes).
  GG_HOST = AppConstants.garrys_guide_host

  test "voter-guide controller on GG host renders Garry's Guide layout" do
    host! GG_HOST
    get "/elections"
    assert_response :success
    # Outlet view path swaps in GG's navbar + layout; no GL chrome.
    # ERB escapes the apostrophe in "Garry's Guide" to "Garry&#39;s Guide" —
    # match on the (unambiguous, unescaped) tagline instead.
    assert_match "Your voter guide for the Bay Area and California", response.body
    assert_match "garrys_guide/images/logo", response.body
    assert_no_match "Top Stories", response.body
    assert_no_match "Submit Idea", response.body
  end

  test "ballots on GG host redirects to /elections/all (consolidated all-races-and-measures page)" do
    host! GG_HOST
    get "/ballots"
    assert_response :moved_permanently
    assert_redirected_to "http://#{GG_HOST}/elections/all"
  end

  test "offices on GG host renders normally" do
    host! GG_HOST
    get "/offices"
    assert_response :success
  end

  test "GG host root redirects to /elections" do
    host! GG_HOST
    get "/"
    assert_response :moved_permanently
    assert_redirected_to "/elections"
  end

  test "non-voter-guide path on GG host redirects to the canonical site" do
    host! GG_HOST
    get "/admin"
    assert_response :moved_permanently
    assert_equal "#{AppConstants.site_base_url}/admin", response.location
  end

  test "non-voter-guide path on GG host preserves query string" do
    host! GG_HOST
    get "/posts/anything?foo=bar"
    assert_response :moved_permanently
    assert_includes response.location, "?foo=bar"
    assert_includes response.location, AppConstants.site_base_url
  end

  test "off-host (default) does not redirect" do
    # Default test host is "www.example.com" — gate is a no-op
    get "/admin"
    # Could be auth redirect or 200; we only assert it's NOT our redirect target
    assert_not_includes response.location.to_s, "garryslist"
  end
end
