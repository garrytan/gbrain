# Orchestrates election auto-discovery from 4 sources.
# Finds NEW races, candidates, and measures — flags them for admin review (verified: false).
#
# Each stage is a composable class in DiscoveryStages:: that can be tested in isolation.
#
# Usage:
#   ElectionDiscoveryService.new(verbose: true).discover!
#   ElectionDiscoveryService.new.discover!(year: 2026, states: ["CA"])
class ElectionDiscoveryService
  include VerboseLogging

  STAGES = [
    DiscoveryStages::VoteSmartStage,
    DiscoveryStages::BallotpediaStage,
    DiscoveryStages::SfElectionsStage,
    DiscoveryStages::CaSosStage
  ].freeze

  STAGE_KEYS = %i[vote_smart ballotpedia sf_elections ca_sos].freeze

  def initialize(verbose: false)
    self.verbose_logging = verbose
  end

  def discover!(year: Date.current.year, states: ["CA"])
    @results = {
      stages: {},
      totals: { races: 0, candidates: 0, measures: 0 },
      errors: []
    }
    @change_log = []
    previous_snapshot = build_snapshot

    log "[ElectionDiscoveryService] Discovering elections for #{year}"

    STAGES.zip(STAGE_KEYS).each do |stage_class, stage_key|
      stage = stage_class.new(year: year, states: states, verbose: verbose_logging)
      stage_result = stage.discover!
      merge_stage_result!(stage_key, stage_result)
    end

    @results[:diff] = compute_diff(previous_snapshot)
    @results[:change_log] = @change_log

    log "[ElectionDiscoveryService] Discovery complete: #{@results[:totals].inspect}"
    @results
  end

  private

  def merge_stage_result!(stage_key, stage_result)
    stats = stage_result[:stats]
    @results[:stages][stage_key] = stats
    @results[:errors].concat(stage_result[:errors])
    @change_log.concat(stage_result[:change_log])

    # Accumulate totals
    @results[:totals][:races] += (stats[:races] || 0)
    @results[:totals][:candidates] += (stats[:candidates] || 0)
    @results[:totals][:measures] += (stats[:measures] || 0)
  end

  def build_snapshot
    {
      races: Race.pending_review.pluck(:id),
      measures: BallotMeasure.pending_review.pluck(:id)
    }
  end

  def compute_diff(previous)
    current_race_ids = Race.pending_review.pluck(:id)
    current_measure_ids = BallotMeasure.pending_review.pluck(:id)

    new_race_ids = current_race_ids - previous[:races]
    new_measure_ids = current_measure_ids - previous[:measures]

    {
      new_races: Race.where(id: new_race_ids).map { |r| { id: r.id, name: r.name } },
      new_measures: BallotMeasure.where(id: new_measure_ids).map { |m| { id: m.id, identifier: m.identifier, title: m.title } },
      updated_records: @change_log
    }
  end
end
