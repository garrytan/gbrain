require "test_helper"

class Admin::RacesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
    @election = elections(:november_2024)
    @race = races(:sf_mayor_2024)
  end

  test "destroy via turbo_stream removes race and returns turbo_stream" do
    assert_difference "Race.count", -1 do
      delete admin_election_race_path(@election, @race),
        headers: { "Accept" => "text/vnd.turbo-stream.html" }
    end

    assert_response :success
    assert_match "turbo-stream", response.body
    assert_match "race_#{@race.id}", response.body
  end

  test "destroy via HTML removes race and redirects with flash" do
    assert_difference "Race.count", -1 do
      delete admin_election_race_path(@election, @race)
    end

    assert_redirected_to admin_election_path(@election)
    assert_match "Removed race", flash[:notice]
  end
end
