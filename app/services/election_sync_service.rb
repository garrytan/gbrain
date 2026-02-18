# Orchestrates syncing election data from external APIs.
# Parse-only services return hashes; this service feeds them to ElectionImportService.
#
# Usage:
#   ElectionSyncService.new.run                    # Auto-detect mode
#   ElectionSyncService.new(mode: :pre_election).run  # Force mode
#
#   ┌─────────────────────┐
#   │ Determine sync mode │
#   └────────┬────────────┘
#            │
#   ┌────────┴────────────┐
#   │ Vote Smart sync     │ (if mode allows)
#   │  • candidate bios   │
#   │  • interest ratings  │
#   └────────┬────────────┘
#            │
#   ┌────────┴────────────┐
#   │ CA SOS sync         │ (if mode allows)
#   │  • election status  │
#   │  • ballot measures  │
#   └────────┬────────────┘
#            │
#   ┌────────┴────────────┐
#   │ SF Elections sync   │ (if mode allows)
#   │  • SODA ballot props│
#   └─────────────────────┘
class ElectionSyncService
  include VerboseLogging

  attr_reader :mode, :election, :stats

  def initialize(mode: nil, election: nil, logger: nil)
    @election = election || Election.upcoming.first
    @mode = mode || SyncModeResolver.resolve(@election)
    @logger = logger
    @stats = { vote_smart: 0, ca_sos: 0, sf_elections: 0, errors: 0 }
  end

  def run
    log "[ElectionSyncService].run - mode=#{@mode}, election=#{@election&.name || 'none'}"

    if @mode == :idle
      log "[ElectionSyncService].run - idle mode, nothing to sync"
      return @stats
    end

    sync_vote_smart if should_sync?(:vote_smart)
    sync_ca_sos if should_sync?(:ca_sos)
    sync_sf_elections if should_sync?(:sf_elections)

    @election&.update!(last_synced_at: Time.current)

    log "[ElectionSyncService].run - complete: #{@stats.inspect}"
    @stats
  end

  private

  def sync_vote_smart
    service = VoteSmartService.new
    unless service.configured?
      log "[ElectionSyncService].sync_vote_smart - skipped (no API key)"
      return
    end

    log "[ElectionSyncService].sync_vote_smart - starting"

    # Find persons without vote_smart_id that need enrichment
    persons_to_enrich = Person.where(vote_smart_id: nil)
      .joins(candidacies: { race: :election })
      .where(elections: { id: @election.id })
      .distinct

    persons_to_enrich.find_each do |person|
      enrich_person(service, person)
    end

    # Refresh ratings for persons with vote_smart_id
    Person.where.not(vote_smart_id: nil)
      .joins(candidacies: { race: :election })
      .where(elections: { id: @election.id })
      .distinct.find_each do |person|
        refresh_ratings(service, person)
      end
  rescue => e
    log "[ElectionSyncService].sync_vote_smart - error: #{e.class}: #{e.message}"
    @stats[:errors] += 1
  end

  def sync_ca_sos
    service = CaSosService.new
    log "[ElectionSyncService].sync_ca_sos - starting"

    status = service.fetch_status
    unless status[:reporting_pct]&.positive?
      log "[ElectionSyncService].sync_ca_sos - no active election data, skipping"
      return
    end

    @election&.update!(reporting_pct: status[:reporting_pct])

    # Sync SF measures
    measures = service.fetch_sf_measures
    measures.each do |m|
      ElectionImportService.import_ballot_measure(
        election: @election,
        identifier: "Prop #{m[:number]}",
        title: m[:name],
        yes_votes: m[:yes_votes],
        no_votes: m[:no_votes],
        yes_pct: m[:yes_pct],
        no_pct: m[:no_pct]
      )
      @stats[:ca_sos] += 1
    end

    log "[ElectionSyncService].sync_ca_sos - synced #{measures.length} measures"
  rescue => e
    log "[ElectionSyncService].sync_ca_sos - error: #{e.class}: #{e.message}"
    @stats[:errors] += 1
  end

  def sync_sf_elections
    service = SfElectionsService.new
    year = @election&.date&.year || Date.current.year
    log "[ElectionSyncService].sync_sf_elections - starting (year=#{year})"

    props = service.fetch_ballot_props(year)
    props.each do |p|
      ElectionImportService.import_ballot_measure(
        election: @election,
        identifier: "Prop #{p[:letter]}",
        title: p[:title],
        gl_position: nil, # SODA doesn't have our positions
        result: p[:passed] ? "passed" : "failed",
        yes_votes: p[:yes_votes],
        no_votes: p[:no_votes],
        yes_pct: p[:yes_pct],
        no_pct: p[:no_pct],
        measure_type: p[:kind],
        placed_by: p[:placed_by]
      )
      @stats[:sf_elections] += 1
    end

    log "[ElectionSyncService].sync_sf_elections - synced #{props.length} props"
  rescue => e
    log "[ElectionSyncService].sync_sf_elections - error: #{e.class}: #{e.message}"
    @stats[:errors] += 1
  end

  def enrich_person(service, person)
    # TODO: Implement candidate ID lookup via search_candidates
    # For now, skip -- this requires Vote Smart office/state ID mapping
    log "[ElectionSyncService].enrich_person - #{person.name} (TODO: implement ID lookup)"
  end

  def refresh_ratings(service, person)
    ratings = service.fetch_candidate_ratings(person.vote_smart_id)
    return if ratings.empty?

    person.update!(interest_group_ratings: ratings.map { |r|
      { sig_name: r[:sig_name], rating: r[:rating], timespan: r[:timespan], category: r[:category] }
    })
    @stats[:vote_smart] += 1

    log "[ElectionSyncService].refresh_ratings - #{person.name}: #{ratings.length} ratings"
  rescue => e
    log "[ElectionSyncService].refresh_ratings - #{person.name} error: #{e.class}: #{e.message}"
    @stats[:errors] += 1
  end

  def should_sync?(source)
    SyncModeResolver.should_sync?(source, @mode)
  end

  def log(msg)
    if @logger
      @logger.call(msg)
    else
      Rails.logger.info(msg)
    end
  end
end
