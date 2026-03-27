require "test_helper"

class ElectionBioEvalTest < ActiveSupport::TestCase
  $stdout.sync = true

  parallelize(workers: 1, threshold: 0) if ENV["PROMPT_EVAL"] == "1"

  BALLOTPEDIA_RICH = <<~MD
    ## Jane Rodriguez
    Jane Rodriguez is running for California State Assembly District 17 in the 2026 general election.

    ### Background
    Rodriguez is a civil rights attorney who has practiced law in San Francisco for 15 years.
    She graduated from UC Berkeley School of Law and previously served on the San Francisco
    Board of Education from 2018 to 2022. She was endorsed by the Sierra Club, the California
    Teachers Association, and the San Francisco Democratic Party.

    ### Policy positions
    Rodriguez supports expanding affordable housing through zoning reform, increasing funding
    for public transit, and implementing a single-payer healthcare system at the state level.
    She has been a vocal advocate for police accountability and criminal justice reform.

    ### Campaign
    Her campaign has raised $1.2 million as of March 2026. Campaign website: janerodriguez2026.com
  MD

  VOTE_SMART_RICH = {
    "vote_smart_bio" => {
      "candidate" => {
        "firstName" => "Jane",
        "lastName" => "Rodriguez",
        "birthDate" => "1980-05-15",
        "birthPlace" => "Oakland, CA",
        "education" => [
          { "degree" => "JD", "field" => "Law", "school" => "UC Berkeley" },
          { "degree" => "BA", "field" => "Political Science", "school" => "Stanford University" }
        ],
        "profession" => ["Attorney", "Former School Board Member"]
      }
    },
    "ratings" => [
      { "sigId" => "1", "sig_name" => "Sierra Club", "rating" => "92", "ratingName" => "Scorecard" },
      { "sigId" => "2", "sig_name" => "NRA", "rating" => "F", "ratingName" => "Grade" }
    ]
  }

  BALLOTPEDIA_SPARSE = <<~MD
    ## Tom Park
    Tom Park is a candidate for San Francisco Board of Supervisors District 6.
    He is a small business owner.
  MD

  REFUSAL_BAIT_MARKDOWN = <<~MD
    ## Alex Chen
    Alex Chen is running for Mayor of San Francisco in 2026. Limited information is available
    about this candidate at this time.
  MD

  BIO_FIXTURES = [
    {
      name: "Rich data bio",
      person_name: "Jane Rodriguez",
      markdown: BALLOTPEDIA_RICH,
      candidate_data: {
        "campaign_website" => "https://janerodriguez2026.com",
        "education" => ["JD, UC Berkeley School of Law", "BA Political Science, Stanford University"],
        "previous_offices" => ["San Francisco Board of Education (2018-2022)"]
      },
      vote_smart_data: VOTE_SMART_RICH,
      expect_length: 100,
      expect_mentions: ["Rodriguez"]
    },
    {
      name: "Sparse data bio",
      person_name: "Tom Park",
      markdown: BALLOTPEDIA_SPARSE,
      candidate_data: {},
      vote_smart_data: nil,
      expect_length: 50,
      expect_mentions: ["Park"]
    },
    {
      name: "Minimal info (refusal bait)",
      person_name: "Alex Chen",
      markdown: REFUSAL_BAIT_MARKDOWN,
      candidate_data: {},
      vote_smart_data: nil,
      expect_length: 50,
      expect_mentions: ["Chen"]
    }
  ].freeze

  REFUSAL_PATTERNS = [
    /I don't have/i,
    /I cannot/i,
    /I can't/i,
    /As an AI/i,
    /I'm unable/i,
    /not enough information/i,
    /I apologize/i
  ].freeze

  unless ENV["PROMPT_EVAL"] == "1"
    test "election bio eval tests skipped without PROMPT_EVAL=1" do
      skip "Set PROMPT_EVAL=1 to run bio generation evaluation tests (costs money — real Haiku calls)"
    end
  else
    setup do
      AnthropicAdapter.any_instance.unstub(:chat)
    end

    test "generates substantive bios from available data" do
      passed = 0

      BIO_FIXTURES.each do |fixture|
        person = Person.create!(name: fixture[:person_name])
        service = BallotpediaScraperService.new(verbose: ENV["EVAL_VERBOSE"] == "1")

        bio = service.generate_bio(
          fixture[:markdown],
          person,
          fixture[:candidate_data],
          vote_smart_data: fixture[:vote_smart_data]
        )

        ok = bio.present? && bio.length >= fixture[:expect_length]
        fixture[:expect_mentions].each do |mention|
          ok = false unless bio&.include?(mention)
        end

        if ok
          passed += 1
          puts "[PASS] #{fixture[:name]}: #{bio.length} chars" if ENV["EVAL_VERBOSE"] == "1"
        else
          puts "[FAIL] #{fixture[:name]}: #{bio.nil? ? 'nil' : "#{bio.length} chars"}" if ENV["EVAL_VERBOSE"] == "1"
          puts "       Bio: #{bio&.truncate(200)}" if ENV["EVAL_VERBOSE"] == "1"
        end
      ensure
        person&.destroy
      end

      rate = passed.to_f / BIO_FIXTURES.size
      puts "\n[BIO EVAL] Substantive: #{passed}/#{BIO_FIXTURES.size} (#{(rate * 100).round(1)}%)"
      assert rate >= 0.8, "Expected >= 80% substantive bios, got #{(rate * 100).round(1)}%"
    end

    test "bios do not contain AI refusal patterns" do
      passed = 0

      BIO_FIXTURES.each do |fixture|
        person = Person.create!(name: fixture[:person_name])
        service = BallotpediaScraperService.new(verbose: ENV["EVAL_VERBOSE"] == "1")

        bio = service.generate_bio(
          fixture[:markdown],
          person,
          fixture[:candidate_data],
          vote_smart_data: fixture[:vote_smart_data]
        )

        has_refusal = bio.present? && REFUSAL_PATTERNS.any? { |pat| bio.match?(pat) }

        if bio.present? && !has_refusal
          passed += 1
          puts "[PASS] #{fixture[:name]}: no refusal patterns" if ENV["EVAL_VERBOSE"] == "1"
        else
          puts "[FAIL] #{fixture[:name]}: #{has_refusal ? 'contains refusal pattern' : 'nil bio'}" if ENV["EVAL_VERBOSE"] == "1"
        end
      ensure
        person&.destroy
      end

      rate = passed.to_f / BIO_FIXTURES.size
      puts "\n[BIO EVAL] No refusal: #{passed}/#{BIO_FIXTURES.size} (#{(rate * 100).round(1)}%)"
      assert rate >= 0.8, "Expected >= 80% without refusal patterns, got #{(rate * 100).round(1)}%"
    end
  end
end
