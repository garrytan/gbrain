require "test_helper"

class ElectionImportServiceTest < ActiveSupport::TestCase
  setup do
    @jurisdiction = jurisdictions(:san_francisco)
    @office = offices(:sf_board_of_supervisors)
    @election = Election.find_or_create_by!(date: Date.new(2026, 11, 3)) do |e|
      e.name = "November 3, 2026 Election"
    end
  end

  test "import_candidacy saves ballotpedia_url on person" do
    candidacy = ElectionImportService.import_candidacy(
      race: create_test_race,
      name: "Test Candidate",
      party: "Nonpartisan",
      ballotpedia_url: "https://ballotpedia.org/Test_Candidate"
    )

    assert_equal "https://ballotpedia.org/Test_Candidate", candidacy.person.ballotpedia_url
  end

  test "import_candidacy does not overwrite existing ballotpedia_url" do
    person = Person.create!(name: "Existing Person", party: "Democrat", ballotpedia_url: "https://ballotpedia.org/Original")

    candidacy = ElectionImportService.import_candidacy(
      race: create_test_race,
      name: "Existing Person",
      party: "Democrat",
      ballotpedia_url: "https://ballotpedia.org/New_URL"
    )

    assert_equal "https://ballotpedia.org/Original", candidacy.person.reload.ballotpedia_url
  end

  test "import_race saves ballotpedia_url on race" do
    race = ElectionImportService.import_race(
      election: @election,
      office_title: "Board of Supervisors",
      jurisdiction_code: "ca_sf",
      district_number: 2,
      status: "upcoming",
      ballotpedia_url: "https://ballotpedia.org/SF_D2_2026"
    )

    assert_equal "https://ballotpedia.org/SF_D2_2026", race.ballotpedia_url
  end

  private

  def create_test_race
    Race.find_or_create_by!(
      election: @election,
      office: @office,
      district_number: 99
    ) do |r|
      r.name = "Board of Supervisors District 99"
      r.jurisdiction = @jurisdiction.name
      r.district_type = "supervisor"
      r.status = "upcoming"
    end
  end
end
