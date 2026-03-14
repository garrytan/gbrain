require "test_helper"

class ElectionBioVisibilityTest < ActionDispatch::IntegrationTest
  setup do
    @election = elections(:november_2026)
    @race = races(:sf_mayor_2026)
  end

  test "approved bio is shown in ballot view" do
    candidacy = @race.candidacies.first
    candidacy.update_columns(bio: "This approved bio should be visible to voters.", bio_status: "approved")

    get elections_path

    assert_response :success
    assert_match "This approved bio should be visible to voters.", response.body
  end

  test "generated bio is NOT shown in ballot view" do
    candidacy = @race.candidacies.first
    candidacy.person.update_columns(bio: nil)
    candidacy.update_columns(bio: "SECRET_GENERATED_BIO_NOT_FOR_VOTERS", bio_status: "generated")

    get elections_path

    assert_response :success
    refute_match(/SECRET_GENERATED_BIO_NOT_FOR_VOTERS/, response.body)
  end

  test "failed bio is NOT shown in ballot view" do
    candidacy = @race.candidacies.first
    candidacy.person.update_columns(bio: nil)
    candidacy.update_columns(bio: "SECRET_FAILED_BIO", bio_status: "failed")

    get elections_path

    assert_response :success
    refute_match(/SECRET_FAILED_BIO/, response.body)
  end

  test "nil bio_status legacy bio is shown" do
    candidacy = @race.candidacies.first
    candidacy.update_columns(bio: "Legacy bio with nil status visible.", bio_status: nil)

    get elections_path

    assert_response :success
    assert_match "Legacy bio with nil status visible.", response.body
  end

  test "person.bio fallback when candidacy bio is hidden" do
    candidacy = @race.candidacies.first
    candidacy.update_columns(bio: "Hidden candidacy bio", bio_status: "generated")
    candidacy.person.update_columns(bio: "Fallback person bio should appear.")

    get elections_path

    assert_response :success
    refute_match(/Hidden candidacy bio/, response.body)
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
