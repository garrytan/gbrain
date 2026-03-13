require "test_helper"

class RaceChangeMonitorServiceTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2026)
    @race = races(:sf_mayor_2026)
    @service = RaceChangeMonitorService.new(verbose: false)
  end

  test "monitor! returns results hash with expected keys" do
    WebSearchService.stubs(:available?).returns(false)

    result = @service.monitor!(election: @election)
    assert_kind_of Hash, result
    assert result.key?(:races_checked)
    assert result.key?(:alerts_created)
    assert result.key?(:errors)
  end

  test "monitor! checks verified upcoming races only" do
    WebSearchService.stubs(:available?).returns(false)

    result = @service.monitor!(election: @election)
    # sf_mayor_2026 has status: filing_open and verified: true
    assert result[:races_checked] >= 1
  end

  test "monitor! skips when Exa is unavailable" do
    WebSearchService.stubs(:available?).returns(false)

    result = @service.monitor!(election: @election)
    assert_equal 0, result[:alerts_created]
  end

  test "creates withdrawal alert when Exa returns relevant news" do
    exa_results = {
      results: [
        { title: "Mayor drops out", url: "https://news.example.com/dropout", content: "Daniel Lurie has dropped out of the 2026 mayoral race.", score: 0.9 }
      ],
      query: "test",
      total: 1
    }

    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns(exa_results)

    haiku_response = {
      tool_use: [{
        input: {
          "changes" => [{
            "change_type" => "withdrawal",
            "person_name" => "Daniel Lurie",
            "evidence_summary" => "Daniel Lurie announced withdrawal from the mayoral race.",
            "confidence" => "high"
          }]
        }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    result = @service.monitor!(election: @election)
    assert result[:alerts_created] >= 1

    alert = RaceChangeAlert.pending.find_by(person_name: "Daniel Lurie", race: @race)
    assert_not_nil alert, "Expected withdrawal alert for Daniel Lurie in mayor race"
    assert_equal "withdrawal", alert.change_type
    assert_equal "high", alert.confidence
    # Should have matched the existing candidacy
    assert_equal candidacies(:lurie_mayor_2026), alert.candidacy
  end

  test "creates new_entry alert" do
    exa_results = {
      results: [
        { title: "New candidate enters race", url: "https://news.example.com/new", content: "Jane Smith has entered the San Francisco mayoral race.", score: 0.8 }
      ],
      query: "test",
      total: 1
    }

    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns(exa_results)

    haiku_response = {
      tool_use: [{
        input: {
          "changes" => [{
            "change_type" => "new_entry",
            "person_name" => "Jane Smith",
            "evidence_summary" => "Jane Smith announced candidacy for SF mayor.",
            "confidence" => "high"
          }]
        }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    result = @service.monitor!(election: @election)
    assert result[:alerts_created] >= 1

    alert = RaceChangeAlert.pending.find_by(person_name: "Jane Smith")
    assert_not_nil alert
    assert_equal "new_entry", alert.change_type
  end

  test "deduplicates alerts — does not create same pending alert twice" do
    RaceChangeAlert.create!(
      election: @election, race: @race,
      change_type: "withdrawal", person_name: "Daniel Lurie",
      status: "pending", detected_at: Time.current
    )

    exa_results = {
      results: [
        { title: "Lurie drops out", url: "https://news.example.com/dropout", content: "Lurie withdrew.", score: 0.9 }
      ],
      query: "test",
      total: 1
    }

    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns(exa_results)

    haiku_response = {
      tool_use: [{
        input: {
          "changes" => [{
            "change_type" => "withdrawal",
            "person_name" => "Daniel Lurie",
            "evidence_summary" => "Lurie withdrew.",
            "confidence" => "high"
          }]
        }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    before_count = RaceChangeAlert.where(race: @race, person_name: "Daniel Lurie").count
    @service.monitor!(election: @election)
    after_count = RaceChangeAlert.where(race: @race, person_name: "Daniel Lurie").count
    assert_equal before_count, after_count, "Should not create duplicate pending alert for same race+person"
  end

  test "handles Exa errors gracefully" do
    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).raises(WebSearchService::ServerError.new("timeout"))

    result = @service.monitor!(election: @election)
    assert_equal 0, result[:alerts_created]
    # Should not raise — errors are captured
  end

  test "handles Haiku returning no changes" do
    exa_results = {
      results: [
        { title: "Election update", url: "https://news.example.com/update", content: "No withdrawals or new candidates.", score: 0.5 }
      ],
      query: "test",
      total: 1
    }

    WebSearchService.stubs(:available?).returns(true)
    WebSearchService.stubs(:search).returns(exa_results)

    haiku_response = {
      tool_use: [{
        input: { "changes" => [] }
      }]
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(haiku_response)

    result = @service.monitor!(election: @election)
    assert_equal 0, result[:alerts_created]
  end
end
