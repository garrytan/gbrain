class GenerateMeasureSummaryJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(ballot_measure_id)
    ballot_measure = BallotMeasure.find(ballot_measure_id)

    summary_result = BallotpediaScraperService.new(verbose: false).enrich_measure(ballot_measure)
    ballot_measure.reload

    Turbo::StreamsChannel.broadcast_replace_to(
      "ballot_measure_#{ballot_measure.id}",
      target: "ballot_measure_#{ballot_measure.id}",
      partial: "admin/elections/ballot_measure_row",
      locals: { ballot_measure: ballot_measure, election: ballot_measure.election, summary_result: summary_result }
    )
  rescue => e
    Rails.logger.error("[GenerateMeasureSummaryJob] Failed for BallotMeasure##{ballot_measure_id}: #{e.message}")

    ballot_measure = BallotMeasure.find_by(id: ballot_measure_id)
    return unless ballot_measure

    Turbo::StreamsChannel.broadcast_replace_to(
      "ballot_measure_#{ballot_measure.id}",
      target: "ballot_measure_#{ballot_measure.id}",
      partial: "admin/elections/ballot_measure_row",
      locals: { ballot_measure: ballot_measure, election: ballot_measure.election, summary_result: { status: :error, message: "Failed: #{e.message}" } }
    )
  end
end
