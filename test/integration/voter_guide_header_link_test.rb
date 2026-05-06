require "test_helper"

# Verifies the GL "Voter Guide" header link:
#   * gated by :election_data feature flag (visible on / off)
#   * href is absolute, pointing at garrysguide.org
#   * href has ?u=<token> when the user is logged in with an address
#   * href has no ?u when anonymous or address-less
class VoterGuideHeaderLinkTest < ActionDispatch::IntegrationTest
  setup do
    @flag = FeatureFlag.find_or_create_by!(key: "election_data")
    @flag.update!(enabled: true)
    ENV["GARRYS_GUIDE_HOST"] = "garrysguide.test"
    ENV["GARRYS_GUIDE_BASE_URL"] = "http://garrysguide.test"
  end

  teardown do
    ENV.delete("GARRYS_GUIDE_HOST")
    ENV.delete("GARRYS_GUIDE_BASE_URL")
  end

  test "header shows Voter Guide link when election_data flag is on" do
    @flag.update!(enabled: true)
    get root_path
    assert_response :success
    assert_match "Voter Guide", response.body
    assert_match "http://garrysguide.test/elections", response.body
  end

  test "header omits Voter Guide link when election_data flag is off" do
    @flag.update!(enabled: false)
    get root_path
    assert_response :success
    assert_no_match "Voter Guide", response.body
  end

  test "logged-in user with address gets ?u= handoff token in link" do
    user = users(:regular_user)
    user.update!(address_1: "1 Market St", city: "San Francisco", state: "California")
    sign_in_as(user)

    get root_path
    assert_response :success
    assert_match %r{http://garrysguide\.test/elections\?u=[A-Za-z0-9%_\-\.\+=]+}, response.body
  end

  test "logged-in user without address gets bare link" do
    user = users(:regular_user)
    user.update!(address_1: nil, city: nil, state: nil)
    sign_in_as(user)

    get root_path
    assert_response :success
    assert_match "http://garrysguide.test/elections", response.body
    assert_no_match "?u=", response.body[response.body.index("garrysguide.test/elections")..(response.body.index("garrysguide.test/elections") + 60)]
  end
end
