require "test_helper"

class ElectionBioVisibilityTest < ActionDispatch::IntegrationTest
  setup do
    @election = elections(:november_2026)
    @race = races(:sf_mayor_2026)
  end

  test "candidacy bio is shown in ballot view" do
    candidacy = @race.candidacies.first
    candidacy.update_columns(bio: "This bio should be visible to voters.", bio_status: "approved")

    get elections_path

    assert_response :success
    assert_match "This bio should be visible to voters.", response.body
  end

  test "person.bio fallback when candidacy bio is blank" do
    candidacy = @race.candidacies.first
    candidacy.update_columns(bio: nil, bio_status: nil)
    candidacy.person.update_columns(bio: "Fallback person bio should appear.")

    get elections_path

    assert_response :success
    assert_match "Fallback person bio should appear.", response.body
  end

  test "no bio at all renders cleanly with candidate name" do
    candidacy = @race.candidacies.first
    person_name = candidacy.person.name
    candidacy.update_columns(bio: nil, bio_status: nil)
    candidacy.person.update_columns(bio: nil)

    get elections_path

    assert_response :success
    assert_match person_name, response.body
  end
end
