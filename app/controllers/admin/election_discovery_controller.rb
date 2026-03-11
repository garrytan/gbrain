class Admin::ElectionDiscoveryController < Admin::BaseController
  def show
    @recent_runs = CronLog.where(task_key: "election-discovery").order(started_at: :desc).limit(20)
    @pending_counts = {
      races: Race.pending_review.count,
      measures: BallotMeasure.pending_review.count,
      offices_needing_classification: Office.where(needs_classification: true).count
    }
    @discovery_sources = DiscoverySource.order(last_checked_at: :desc).limit(50)
    @elections_with_pending = Election.joins(:races).merge(Race.pending_review).distinct.order(date: :desc)
    @offices_needing_classification = Office.where(needs_classification: true).includes(:jurisdiction)
  end
end
