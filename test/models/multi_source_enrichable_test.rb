require "test_helper"

class MultiSourceEnrichableTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2026)
    @jurisdiction = Jurisdiction.find_or_create_by!(code: "ca_sf", name: "San Francisco", jurisdiction_type: "municipal")
    @office = Office.find_or_create_by!(title: "Mayor MSE Test", jurisdiction: @jurisdiction) do |o|
      o.level = "municipal"
      o.district_type = "citywide"
    end
  end

  test "enrich_from backfills blank fields without overwriting existing" do
    race = Race.create!(
      election: @election, name: "Mayor MSE", office: @office,
      jurisdiction: "San Francisco", verified: false,
      ballotpedia_url: "https://existing.com",
      data_sources: { "vote_smart" => { "id" => 1 } }
    )

    race.enrich_from("ballotpedia",
      ballotpedia_url: "https://new.com",  # should NOT overwrite
      ocd_id: "ocd-division/country:us/state:ca/place:san_francisco",  # should fill
      source_meta: { "scraped_at" => "2026-03-15" }
    )

    race.reload
    assert_equal "https://existing.com", race.ballotpedia_url, "Should not overwrite existing"
    assert_equal "ocd-division/country:us/state:ca/place:san_francisco", race.ocd_id, "Should fill blank"
    assert race.data_sources.key?("vote_smart"), "Should preserve existing sources"
    assert race.data_sources.key?("ballotpedia"), "Should add new source"
    assert_equal "2026-03-15", race.data_sources["ballotpedia"]["scraped_at"]
  end

  test "enrich_from skips unknown attributes" do
    person = Person.find_or_create_by!(name: "MSE Test Person")
    person.update!(data_sources: {})

    # nonexistent_field should be silently ignored
    person.enrich_from("vote_smart", nonexistent_field: "value", vote_smart_id: 999)

    person.reload
    assert_equal 999, person.vote_smart_id
    assert person.data_sources.key?("vote_smart")
  end

  test "enrich_from does not save when nothing changed" do
    person = Person.find_or_create_by!(name: "MSE No Change Person")
    person.update!(vote_smart_id: 123, data_sources: { "vote_smart" => { "enriched_at" => "2026-01-01" } })

    # All fields already filled — only data_sources merge should happen
    person.enrich_from("vote_smart", vote_smart_id: 456)

    person.reload
    assert_equal 123, person.vote_smart_id, "Should not overwrite existing vote_smart_id"
  end

  test "enrich_from works on BallotMeasure" do
    measure = BallotMeasure.create!(
      election: @election, identifier: "Prop MSE", title: "Test Measure",
      verified: false, data_sources: {}
    )

    measure.enrich_from("sf_elections",
      official_summary: "A test summary",
      ballotpedia_url: "https://ballotpedia.org/test"
    )

    measure.reload
    assert_equal "A test summary", measure.official_summary
    assert_equal "https://ballotpedia.org/test", measure.ballotpedia_url
    assert measure.data_sources.key?("sf_elections")
  end
end
