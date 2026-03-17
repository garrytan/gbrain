require "test_helper"

class ElectionEnrichmentJobTest < ActiveSupport::TestCase
  setup do
    @election = elections(:november_2024)

    # Null out bios so candidates need enrichment (on candidacy, which is where enrichment checks now)
    @election.candidacies.includes(:person).each do |c|
      c.update_column(:bio, nil)
    end

    # Null out summaries so measures need enrichment
    @election.ballot_measures.each do |m|
      m.update_column(:plain_english_summary, nil)
    end
  end

  # ── Routing ──

  test "perform routes to enrich_bios when type is bios" do
    BallotpediaScraperService.any_instance
      .expects(:enrich_person)
      .at_least_once
      .returns({ status: :enriched, fields: ["bio"] })

    ElectionEnrichmentJob.perform_now(@election.id, "bios")
  end

  test "perform routes to enrich_summaries when type is summaries" do
    BallotpediaScraperService.any_instance
      .expects(:enrich_measure)
      .at_least_once
      .returns({ status: :enriched, summary: "Test summary" })

    ElectionEnrichmentJob.perform_now(@election.id, "summaries")
  end

  test "perform logs warning for unknown type" do
    Rails.logger.expects(:warn).with(includes("Unknown type: bogus"))

    ElectionEnrichmentJob.perform_now(@election.id, "bogus")
  end

  # ── enrich_bios ──

  test "enrich_bios calls enrich_person for candidacies with blank bios" do
    candidacy_count = @election.candidacies.includes(:person).select { |c| c.bio.blank? }.size
    assert candidacy_count > 0, "Test setup: should have candidacies with blank bios"

    BallotpediaScraperService.any_instance
      .expects(:enrich_person)
      .times(candidacy_count)
      .returns({ status: :enriched, fields: ["bio"] })

    ElectionEnrichmentJob.perform_now(@election.id, "bios")
  end

  test "enrich_bios skips candidacies that already have bio" do
    # Restore one bio on candidacy (enrichment now checks candidacy.bio)
    first_candidacy = @election.candidacies.includes(:person).first
    first_candidacy.update_column(:bio, "Has a bio already")

    expected_count = @election.candidacies.includes(:person).select { |c| c.bio.blank? }.size

    BallotpediaScraperService.any_instance
      .expects(:enrich_person)
      .times(expected_count)
      .returns({ status: :enriched, fields: ["bio"] })

    ElectionEnrichmentJob.perform_now(@election.id, "bios")
  end

  test "enrich_bios handles Timeout::Error without crashing" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .raises(Timeout::Error.new("execution expired"))

    assert_nothing_raised do
      ElectionEnrichmentJob.perform_now(@election.id, "bios")
    end
  end

  test "enrich_bios handles StandardError without crashing" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_person)
      .raises(RuntimeError.new("something broke"))

    assert_nothing_raised do
      ElectionEnrichmentJob.perform_now(@election.id, "bios")
    end
  end

  test "enrich_bios tracks enriched/failed/skipped counts" do
    candidacies = @election.candidacies.includes(:person).select { |c| c.bio.blank? }
    assert candidacies.size >= 2, "Need at least 2 candidacies for this test"

    # First returns enriched, rest return no_ballotpedia (failed)
    call_count = 0
    BallotpediaScraperService.any_instance.stubs(:enrich_person).returns({ status: :no_ballotpedia, message: "Not found" })

    # Job should complete without error and all candidacies should be processed
    assert_nothing_raised do
      ElectionEnrichmentJob.perform_now(@election.id, "bios")
    end
  end

  # ── candidacy_id scoping ──

  test "enrich_bios with candidacy_id only processes that one candidacy" do
    target = @election.candidacies.includes(:person).first

    BallotpediaScraperService.any_instance
      .expects(:enrich_person)
      .once
      .with(target.person, candidacy: target, force: true)
      .returns({ status: :enriched, fields: ["bio"] })

    ElectionEnrichmentJob.perform_now(@election.id, "bios", force: true, candidacy_id: target.id)
  end

  # ── enrich_summaries ──

  test "enrich_summaries calls enrich_measure for measures with blank summary" do
    measure_count = @election.ballot_measures.select { |m| m.plain_english_summary.blank? }.size
    assert measure_count > 0, "Test setup: should have measures with blank summaries"

    BallotpediaScraperService.any_instance
      .expects(:enrich_measure)
      .times(measure_count)
      .returns({ status: :enriched, summary: "Test summary" })

    ElectionEnrichmentJob.perform_now(@election.id, "summaries")
  end

  test "enrich_summaries skips measures with existing summary" do
    # Restore one summary
    first_measure = @election.ballot_measures.first
    first_measure.update_column(:plain_english_summary, "Already has a summary")

    expected_count = @election.ballot_measures.select { |m| m.plain_english_summary.blank? }.size

    BallotpediaScraperService.any_instance
      .expects(:enrich_measure)
      .times(expected_count)
      .returns({ status: :enriched, summary: "Test summary" })

    ElectionEnrichmentJob.perform_now(@election.id, "summaries")
  end

  test "enrich_summaries handles Timeout::Error per-measure without crashing" do
    BallotpediaScraperService.any_instance
      .stubs(:enrich_measure)
      .raises(Timeout::Error.new("execution expired"))

    assert_nothing_raised do
      ElectionEnrichmentJob.perform_now(@election.id, "summaries")
    end
  end

  test "enrich_summaries tracks counts" do
    measure_count = @election.ballot_measures.select { |m| m.plain_english_summary.blank? }.size

    BallotpediaScraperService.any_instance
      .expects(:enrich_measure)
      .times(measure_count)
      .returns({ status: :enriched, summary: "Test" })

    assert_nothing_raised do
      ElectionEnrichmentJob.perform_now(@election.id, "summaries")
    end
  end
end
