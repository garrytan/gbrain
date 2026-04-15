require "test_helper"

class RaceBriefingServiceTest < ActiveSupport::TestCase
  setup do
    @election = Election.find_or_create_by!(date: Date.new(2026, 11, 3)) do |e|
      e.name = "November 3, 2026 Election"
    end

    @org = Organization.find_or_create_by!(slug: "testorg-briefing") do |o|
      o.name = "TestOrg"
      o.gl_affinity_score = 80
    end
    @org.update!(voter_guide_urls: ["https://testorg.org/voter-guide"])

    @race = Race.create!(
      name: "Mayor", election: @election, jurisdiction: "ca_sf", verified: true
    )

    @person_a = Person.create!(name: "Alice Adams", party: "Nonpartisan")
    @person_b = Person.create!(name: "Bob Baker", party: "Nonpartisan")

    @candidacy_a = Candidacy.create!(
      race: @race, person: @person_a,
      bio: "Alice is a housing advocate who served on the planning commission.",
      endorsements: [{ "org_name" => "TestOrg", "org_id" => @org.id, "position" => "endorsed" }]
    )
    @candidacy_b = Candidacy.create!(
      race: @race, person: @person_b,
      bio: "Bob is a former city attorney."
    )
  end

  test "generate! creates ai_briefing with summary and org_positions" do
    sonnet_response = {
      tool_use: [{
        input: {
          "summary" => "Competitive mayor's race. Alice Adams is the clear pro-housing candidate endorsed by TestOrg. Bob Baker has a legal background but limited policy positions.",
          "recommended_candidate" => "Alice Adams"
        }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    service = RaceBriefingService.new(race: @race)
    service.generate!

    @race.reload
    assert @race.ai_briefing.present?
    assert_equal "Competitive mayor's race. Alice Adams is the clear pro-housing candidate endorsed by TestOrg. Bob Baker has a legal background but limited policy positions.", @race.ai_briefing["summary"]
    assert @race.ai_briefing["generated_at"].present?

    # Check org_positions grid
    positions = @race.ai_briefing["org_positions"]
    assert_equal 1, positions.size

    testorg_pos = positions.find { |p| p["org_name"] == "TestOrg" }
    assert_equal "endorsed", testorg_pos["position"]
    assert_equal "Alice Adams", testorg_pos["candidate_name"]
  end

  test "generate! handles race with no endorsements" do
    @candidacy_a.update!(endorsements: [])

    sonnet_response = {
      tool_use: [{
        input: { "summary" => "Two candidates, no external endorsement data available.", "recommended_candidate" => nil }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    # Remove the org from tracking (NULL = not tracked)
    @org.update!(voter_guide_urls: nil)

    service = RaceBriefingService.new(race: @race)
    service.generate!

    @race.reload
    assert @race.ai_briefing.present?
    assert_equal [], @race.ai_briefing["org_positions"]
  end

  test "generate! builds correct org grid with no_position" do
    # candidacy_b has no endorsement from TestOrg
    sonnet_response = {
      tool_use: [{
        input: { "summary" => "Summary text.", "recommended_candidate" => "Alice Adams" }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    service = RaceBriefingService.new(race: @race)
    service.generate!

    @race.reload
    positions = @race.ai_briefing["org_positions"]
    testorg_pos = positions.find { |p| p["org_name"] == "TestOrg" }

    # TestOrg endorsed Alice, so position should be "endorsed" with her name
    assert_equal "endorsed", testorg_pos["position"]
    assert_equal "Alice Adams", testorg_pos["candidate_name"]
  end

  test "generate! handles Sonnet failure gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ tool_use: nil })

    service = RaceBriefingService.new(race: @race)
    service.generate!

    @race.reload
    assert_equal "Unable to generate summary.", @race.ai_briefing["summary"]
  end

  test "generate! handles uncontested race" do
    @candidacy_b.destroy!

    sonnet_response = {
      tool_use: [{
        input: { "summary" => "Uncontested.", "recommended_candidate" => nil }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    service = RaceBriefingService.new(race: @race)
    service.generate!

    @race.reload
    assert @race.ai_briefing.present?
  end

  # ── Endorsement reasoning (Commit 6 regression tests) ──

  test "generate! persists endorsement_reasoning in ai_briefing" do
    reasoning = "Alice Adams is the housing candidate who will actually ship more units. She voted yes on SB 423 and is backed by CA YIMBY with a 95 rating. Her opponent has no housing record. The choice is clear."
    sonnet_response = {
      tool_use: [{
        input: {
          "summary" => "Competitive race.",
          "recommended_candidate" => "Alice Adams",
          "endorsement_reasoning" => reasoning
        }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    RaceBriefingService.new(race: @race).generate!

    @race.reload
    assert_equal reasoning, @race.ai_briefing["endorsement_reasoning"]
  end

  test "generate! stores nil endorsement_reasoning when no recommendation" do
    sonnet_response = {
      tool_use: [{
        input: {
          "summary" => "Two unknowns, no clear pick.",
          "recommended_candidate" => nil,
          "endorsement_reasoning" => nil
        }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    RaceBriefingService.new(race: @race).generate!

    @race.reload
    assert_nil @race.ai_briefing["endorsement_reasoning"]
    assert_nil @race.ai_briefing["recommended_candidate"]
  end

  test "generate! handles missing endorsement_reasoning field gracefully" do
    # Older Sonnet responses might not include the new field at all
    sonnet_response = {
      tool_use: [{
        input: {
          "summary" => "Competitive race.",
          "recommended_candidate" => "Alice Adams"
          # endorsement_reasoning intentionally missing
        }
      }]
    }

    AnthropicAdapter.any_instance.stubs(:chat).returns(sonnet_response)

    RaceBriefingService.new(race: @race).generate!

    @race.reload
    assert_nil @race.ai_briefing["endorsement_reasoning"]
    # Core fields still work
    assert_equal "Alice Adams", @race.ai_briefing["recommended_candidate"]
  end

  test "generate! includes Vote Smart ratings in context" do
    @candidacy_a.update!(vote_smart_data: {
      "ratings" => [
        { "sig_name" => "CA YIMBY", "rating" => 95, "category" => "Housing" }
      ]
    })

    context_check = nil
    AnthropicAdapter.any_instance.stubs(:chat).with do |**kwargs|
      context_check = kwargs[:messages].first[:content]
      true
    end.returns({
      tool_use: [{ input: { "summary" => "Summary.", "recommended_candidate" => "Alice Adams" } }]
    })

    service = RaceBriefingService.new(race: @race)
    service.generate!

    assert_match(/CA YIMBY.*95/, context_check)
  end
end
