require "test_helper"

# Eval for ElectionDeduplicationService LLM classification.
# Validates that Haiku correctly identifies duplicate election records
# from real API calls against fixture data with known duplicate variants.
#
# Run: EVAL_VERBOSE=1 bin/test-lane --eval test/evals/election_dedup_eval_test.rb
class ElectionDedupEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: 1, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  # Fixture groups: pairs/triples of records that ARE duplicates
  DUPLICATE_RACE_FIXTURES = [
    {
      name: "office_name_variant",
      records: [
        { name: "State Assembly District 19", office: "State Assembly", district: 19, verified: true },
        { name: "California State Assembly, District 19", office: "California State Assembly", district: 19, verified: false }
      ]
    },
    {
      name: "abbreviation_variant",
      records: [
        { name: "U.S. House of Representatives CA-12", office: "U.S. House of Representatives", district: 12, verified: false },
        { name: "US House CA-12", office: "US House", district: 12, verified: false }
      ]
    },
    {
      name: "city_prefix_variant",
      records: [
        { name: "Board of Supervisors District 2", office: "Board of Supervisors", district: 2, verified: true },
        { name: "San Francisco Board of Supervisors District 2", office: "San Francisco Board of Supervisors", district: 2, verified: false }
      ]
    }
  ].freeze

  DUPLICATE_PERSON_FIXTURES = [
    {
      name: "middle_initial",
      records: [
        { name: "John A. Smith", party: "Democrat" },
        { name: "John Smith", party: "Democrat" }
      ]
    },
    {
      name: "suffix_variant",
      records: [
        { name: "Robert Johnson Jr.", party: "Republican" },
        { name: "Robert Johnson", party: "Republican" }
      ]
    }
  ].freeze

  DUPLICATE_MEASURE_FIXTURES = [
    {
      name: "proposition_abbrev",
      records: [
        { identifier: "Proposition A", title: "Housing Bond" },
        { identifier: "Prop A", title: "Housing Bond Act" }
      ]
    }
  ].freeze

  # Non-duplicates that look similar
  NOT_DUPLICATE_FIXTURES = [
    {
      name: "different_districts",
      type: :race,
      records: [
        { name: "State Assembly District 19", office: "State Assembly", district: 19 },
        { name: "State Assembly District 20", office: "State Assembly", district: 20 }
      ]
    },
    {
      name: "different_people_same_surname",
      type: :person,
      records: [
        { name: "John Smith", party: "Democrat" },
        { name: "Jane Smith", party: "Democrat" }
      ]
    }
  ].freeze

  unless ENV["PROMPT_EVAL"] == "1"
    test "election dedup eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run election dedup evaluation tests (costs money - real Haiku calls)"
    end
  else
    setup do
      AnthropicAdapter.any_instance.unstub(:chat)
      @election = Election.create!(name: "Eval Test Election", date: Date.new(2099, 6, 3))
      @jurisdiction = Jurisdiction.find_or_create_by!(code: "ca_sf", name: "San Francisco", jurisdiction_type: "municipal")
    end

    test "correctly identifies duplicate races via LLM" do
      total_groups = DUPLICATE_RACE_FIXTURES.size
      correct = 0

      DUPLICATE_RACE_FIXTURES.each do |fixture|
        # Create fixture records
        races = fixture[:records].map do |r|
          office = Office.find_or_create_by!(title: r[:office], jurisdiction: @jurisdiction) do |o|
            o.level = "state"
            o.district_type = "assembly"
          end
          Race.create!(
            election: @election, name: r[:name], office: office,
            jurisdiction: "San Francisco", district_number: r[:district],
            verified: r[:verified] || false, data_sources: {}
          )
        end

        service = ElectionDeduplicationService.new(verbose: ENV["EVAL_VERBOSE"] == "1")
        # Force LLM path
        service.define_singleton_method(:deterministic_match?) { |_group, _type| false }
        result = service.deduplicate!(election: @election)

        merged = result[:stats][:races_merged]
        if merged > 0
          correct += 1
          puts "[PASS] Race duplicate: #{fixture[:name]} (merged #{merged})" if ENV["EVAL_VERBOSE"] == "1"
        else
          puts "[FAIL] Race duplicate: #{fixture[:name]} (not merged)" if ENV["EVAL_VERBOSE"] == "1"
        end

        # Clean up for next fixture
        @election.races.destroy_all
      end

      rate = correct.to_f / total_groups
      puts "\n[ELECTION DEDUP EVAL] Race duplicates: #{correct}/#{total_groups} (#{(rate * 100).round(1)}%)" if ENV["EVAL_VERBOSE"] == "1"
      assert rate >= 0.8, "Expected >= 80% race duplicate detection, got #{(rate * 100).round(1)}%"
    end

    test "correctly identifies duplicate people via LLM" do
      total_groups = DUPLICATE_PERSON_FIXTURES.size
      correct = 0

      DUPLICATE_PERSON_FIXTURES.each do |fixture|
        office = Office.find_or_create_by!(title: "Mayor", jurisdiction: @jurisdiction) do |o|
          o.level = "municipal"
          o.district_type = "citywide"
        end
        race = Race.create!(election: @election, name: "Mayor", office: office,
                            jurisdiction: "San Francisco", verified: true, data_sources: {})

        people = fixture[:records].map do |r|
          person = Person.create!(name: r[:name], party: r[:party])
          Candidacy.create!(race: race, person: person)
          person
        end

        service = ElectionDeduplicationService.new(verbose: ENV["EVAL_VERBOSE"] == "1")
        service.define_singleton_method(:deterministic_match?) { |_group, _type| false }
        result = service.deduplicate!(election: @election)

        merged = result[:stats][:people_merged]
        if merged > 0
          correct += 1
          puts "[PASS] Person duplicate: #{fixture[:name]} (merged #{merged})" if ENV["EVAL_VERBOSE"] == "1"
        else
          puts "[FAIL] Person duplicate: #{fixture[:name]} (not merged)" if ENV["EVAL_VERBOSE"] == "1"
        end

        @election.races.destroy_all
        Person.where(id: people.map(&:id)).destroy_all
      end

      rate = correct.to_f / total_groups
      puts "\n[ELECTION DEDUP EVAL] Person duplicates: #{correct}/#{total_groups} (#{(rate * 100).round(1)}%)" if ENV["EVAL_VERBOSE"] == "1"
      assert rate >= 0.8, "Expected >= 80% person duplicate detection, got #{(rate * 100).round(1)}%"
    end

    test "correctly identifies duplicate measures via LLM" do
      total_groups = DUPLICATE_MEASURE_FIXTURES.size
      correct = 0

      DUPLICATE_MEASURE_FIXTURES.each do |fixture|
        measures = fixture[:records].map do |r|
          BallotMeasure.create!(election: @election, identifier: r[:identifier],
                                title: r[:title], verified: false, data_sources: {})
        end

        service = ElectionDeduplicationService.new(verbose: ENV["EVAL_VERBOSE"] == "1")
        service.define_singleton_method(:deterministic_match?) { |_group, _type| false }
        result = service.deduplicate!(election: @election)

        merged = result[:stats][:measures_merged]
        if merged > 0
          correct += 1
          puts "[PASS] Measure duplicate: #{fixture[:name]} (merged #{merged})" if ENV["EVAL_VERBOSE"] == "1"
        else
          puts "[FAIL] Measure duplicate: #{fixture[:name]} (not merged)" if ENV["EVAL_VERBOSE"] == "1"
        end

        @election.ballot_measures.destroy_all
      end

      rate = correct.to_f / total_groups
      puts "\n[ELECTION DEDUP EVAL] Measure duplicates: #{correct}/#{total_groups} (#{(rate * 100).round(1)}%)" if ENV["EVAL_VERBOSE"] == "1"
      assert rate >= 0.8, "Expected >= 80% measure duplicate detection, got #{(rate * 100).round(1)}%"
    end

    test "does not merge non-duplicates" do
      NOT_DUPLICATE_FIXTURES.each do |fixture|
        case fixture[:type]
        when :race
          fixture[:records].each do |r|
            office = Office.find_or_create_by!(title: r[:office], jurisdiction: @jurisdiction) do |o|
              o.level = "state"
              o.district_type = "assembly"
            end
            Race.create!(election: @election, name: r[:name], office: office,
                         jurisdiction: "San Francisco", district_number: r[:district],
                         verified: false, data_sources: {})
          end
        when :person
          office = Office.find_or_create_by!(title: "City Attorney", jurisdiction: @jurisdiction) do |o|
            o.level = "municipal"
            o.district_type = "citywide"
          end
          race = Race.create!(election: @election, name: "City Attorney", office: office,
                              jurisdiction: "San Francisco", verified: true, data_sources: {})
          fixture[:records].each do |r|
            person = Person.create!(name: r[:name], party: r[:party])
            Candidacy.create!(race: race, person: person)
          end
        end
      end

      service = ElectionDeduplicationService.new(verbose: ENV["EVAL_VERBOSE"] == "1")
      service.define_singleton_method(:deterministic_match?) { |_group, _type| false }
      result = service.deduplicate!(election: @election)

      # Different districts should NOT be merged
      assert_equal 0, result[:stats][:races_merged], "Different districts should not be merged"
      # Different first names should NOT be merged
      assert_equal 0, result[:stats][:people_merged], "Different people should not be merged"

      puts "[PASS] Non-duplicates correctly preserved" if ENV["EVAL_VERBOSE"] == "1"
    ensure
      @election.races.destroy_all
      @election.ballot_measures.destroy_all
    end
  end
end
