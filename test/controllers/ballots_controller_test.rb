require "test_helper"

class BallotsControllerTest < ActionDispatch::IntegrationTest
  test "index shows ballot measures" do
    get ballots_path
    assert_response :success
    assert_match "Ballot Measures", response.body
    assert_match "Prop A", response.body
  end

  test "index shows no_upcoming when no future elections" do
    Election.where("date >= ?", Date.current).update_all(date: 1.year.ago)
    get ballots_path
    assert_response :success
    assert_match "No Upcoming Elections", response.body
  end

  test "index is publicly accessible" do
    get ballots_path
    assert_response :success
  end
end
