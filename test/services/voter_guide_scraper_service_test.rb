require "test_helper"

class VoterGuideScraperServiceTest < ActiveSupport::TestCase
  setup do
    @election = Election.find_or_create_by!(date: Date.new(2026, 11, 3)) do |e|
      e.name = "November 3, 2026 Election"
    end

    @org = Organization.find_or_create_by!(slug: "growsf-test-vg") do |o|
      o.name = "GrowSF Test"
      o.gl_affinity_score = 90
      o.region = "sf"
    end
    @org.update!(voter_guide_urls: ["https://growsf.org/voter-guide/november-2026-election/"])

    # Create races + candidacies
    @mayor_race = Race.create!(
      name: "Mayor", election: @election, jurisdiction: "ca_sf", verified: true
    )
    @person_jane = Person.create!(name: "Jane Doe", party: "Nonpartisan")
    @person_john = Person.create!(name: "John Smith", party: "Nonpartisan")

    @candidacy_jane = Candidacy.create!(race: @mayor_race, person: @person_jane)
    @candidacy_john = Candidacy.create!(race: @mayor_race, person: @person_john)

    @supervisor_race = Race.create!(
      name: "Board of Supervisors", election: @election, jurisdiction: "ca_sf",
      district_number: 4, verified: true
    )
    @person_bob = Person.create!(name: "Bob Jones", party: "Democrat")
    @candidacy_bob = Candidacy.create!(race: @supervisor_race, person: @person_bob)
  end

  test "scrape_and_store! extracts and matches endorsements" do
    markdown = <<~MD
      # GrowSF Voter Guide November 2026

      ## Mayor
      We endorse **Jane Doe** for Mayor.

      ## Supervisor District 4
      We endorse **Bob Jones** for District 4 Supervisor.
    MD

    haiku_response = {
      tool_use: [{
        input: {
          "candidate_endorsements" => [
            { "candidate_name" => "Jane Doe", "race_description" => "Mayor", "position" => "endorsed" },
            { "candidate_name" => "Bob Jones", "race_description" => "Supervisor District 4", "position" => "endorsed" }
          ],
          "measure_positions" => []
        }
      }]
    }

    FirecrawlService.stubs(:scrape).returns({ content: markdown })
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 2, result[:imported]
    assert_equal 0, result[:unmatched]

    # Verify endorsements stored on candidacies
    @candidacy_jane.reload
    assert_equal 1, @candidacy_jane.endorsements.size
    endorsement = @candidacy_jane.endorsements.first
    assert_equal "GrowSF Test", endorsement["org_name"]
    assert_equal @org.id, endorsement["org_id"]
    assert_equal "endorsed", endorsement["position"]
    assert endorsement["scraped_at"].present?

    @candidacy_bob.reload
    assert_equal 1, @candidacy_bob.endorsements.size
  end

  test "scrape_and_store! reports unmatched candidates" do
    haiku_response = {
      tool_use: [{
        input: {
          "candidate_endorsements" => [
            { "candidate_name" => "Unknown Candidate", "race_description" => "Mayor", "position" => "endorsed" }
          ],
          "measure_positions" => []
        }
      }]
    }

    FirecrawlService.stubs(:scrape).returns({ content: "some markdown" })
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 0, result[:imported]
    assert_equal 1, result[:unmatched]
    assert_includes result[:unmatched_names], "Unknown Candidate"
  end

  test "scrape_and_store! handles firecrawl failure gracefully" do
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::ServerError.new("503 Service Unavailable"))

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 0, result[:imported]
    assert result[:errors].any?
  end

  test "scrape_and_store! is idempotent on re-run" do
    haiku_response = {
      tool_use: [{
        input: {
          "candidate_endorsements" => [
            { "candidate_name" => "Jane Doe", "race_description" => "Mayor", "position" => "endorsed" }
          ],
          "measure_positions" => []
        }
      }]
    }

    FirecrawlService.stubs(:scrape).returns({ content: "markdown" })
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    service = VoterGuideScraperService.new(organization: @org, election: @election)

    # Run twice
    service.scrape_and_store!
    service.scrape_and_store!

    @candidacy_jane.reload
    assert_equal 1, @candidacy_jane.endorsements.size, "Should not duplicate endorsements on re-run"
  end

  test "scrape_and_store! returns early when org has no URLs" do
    @org.update!(voter_guide_urls: [])

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 0, result[:imported]
    assert_includes result[:errors].first, "No voter guide URLs"
  end

  test "matches candidate by last name + race context when exact match fails" do
    haiku_response = {
      tool_use: [{
        input: {
          "candidate_endorsements" => [
            { "candidate_name" => "Bob A. Jones", "race_description" => "Supervisor District 4", "position" => "endorsed" }
          ],
          "measure_positions" => []
        }
      }]
    }

    FirecrawlService.stubs(:scrape).returns({ content: "markdown" })
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 1, result[:imported]
    @candidacy_bob.reload
    assert_equal 1, @candidacy_bob.endorsements.size
  end

  test "does not match unverified races" do
    @mayor_race.update!(verified: false)

    haiku_response = {
      tool_use: [{
        input: {
          "candidate_endorsements" => [
            { "candidate_name" => "Jane Doe", "race_description" => "Mayor", "position" => "endorsed" }
          ],
          "measure_positions" => []
        }
      }]
    }

    FirecrawlService.stubs(:scrape).returns({ content: "markdown" })
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    service = VoterGuideScraperService.new(organization: @org, election: @election)
    result = service.scrape_and_store!

    assert_equal 0, result[:imported]
    assert_equal 1, result[:unmatched]
  end
end
