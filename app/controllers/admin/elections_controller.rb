class Admin::ElectionsController < Admin::BaseController
  include GenerationStalenessDetector

  def index
    @elections = Election.order(date: :desc)
    @race_counts = Race.group(:election_id).count
    @measure_counts = BallotMeasure.group(:election_id).count
    @pending_race_counts = Race.pending_review.group(:election_id).count
    @pending_measure_counts = BallotMeasure.pending_review.group(:election_id).count

    @cron_runs = {
      discovery: CronLog.where(task_key: "election-discovery").order(started_at: :desc).first,
      change_monitor: CronLog.where(task_key: "race-change-monitor").order(started_at: :desc).first
    }
  end

  def show
    @election = Election.find(params[:id])
    # Default: only races with manually-injected data (summary or candidacies).
    # Pass ?show=all to render every verified race (slow on elections with
    # hundreds of legacy discovery rows — see DOM weight notes in race_card).
    base = @election.races.verified.includes(:office, candidacies: :person).order(:name)
    @show_all = params[:show] == "all"
    @races = if @show_all
      base
    else
      base.left_joins(:candidacies)
        .where("races.summary IS NOT NULL OR candidacies.id IS NOT NULL")
        .distinct
    end
    @hidden_races_count = @show_all ? 0 : (base.count - @races.count)
    @ballot_measures = @election.ballot_measures.verified.by_identifier
    @offices = Office.includes(:jurisdiction).order(:title)
    @jurisdiction_options = Office.where.not(ocd_id: nil).distinct.pluck(:ocd_id).filter_map { |id|
      name = OcdIdBuilder.jurisdiction_name_from_ocd_id(id)
      [name, id] if name
    }.sort_by(&:first)

    # Data for the "+ Add Race" form. Locations come from the authoritative OCD
    # divisions CSV (not the DB), so admins always see the full list of CA
    # counties and places they can scope a race to — even ones we've never had
    # a race for before.
    @add_race_counties = OcdIdBuilder::CA_COUNTIES.sort.map { |slug| [slug.tr("_", " ").titleize + " County", slug] }
    @add_race_places = (OcdIdBuilder::CA_PLACES + OcdIdBuilder::EXTRA_CA_PLACES).uniq.sort.map { |slug| [slug.tr("_", " ").titleize, slug] }
    # Office-title autocomplete suggestions, grouped by OCD base. Lets the
    # free-text office title input suggest existing titles without forcing them.
    @add_race_office_titles_by_base = Office.where.not(ocd_id: nil).pluck(:ocd_id, :title).group_by(&:first).transform_values { |rows| rows.map(&:last).uniq.sort }
    @pending_races = @election.races.pending_review.includes(candidacies: :person).order(:name)
    @pending_measures = @election.ballot_measures.pending_review.by_identifier
    @pending_change_alerts = @election.race_change_alerts.pending.includes(:race, :candidacy, :person)
  end

  def generate_all_bios
    @election = Election.find(params[:id])

    # Auto-fail stale runs stuck in generating for >2 hours (process kill / OOM)
    @election.enrichment_runs
      .where(status: %w[pending generating])
      .where("generation_started_at < ?", 2.hours.ago)
      .update_all(status: "failed")

    if @election.enrichment_runs.where(status: %w[pending generating]).exists? ||
       @election.enrichment_status == "generating"
      flash[:alert] = "An enrichment job is already in progress."
      redirect_to admin_election_path(@election) and return
    end

    missing_count = @election.candidacies.joins(:race).where(races: { verified: true })
      .includes(:person).select { |c| c.bio.blank? }.size

    if missing_count > 0
      @election.update_columns(
        enrichment_status: "generating",
        enrichment_started_at: Time.current,
        enrichment_progress: "Generating bios for #{missing_count} candidates...",
        candidates_enrichment_total: missing_count,
        candidates_enriched: 0
      )
      ElectionEnrichmentJob.perform_later(@election.id, "bios")
      flash[:notice] = "Bio generation started for #{missing_count} candidates."
    else
      flash[:notice] = "All candidates already have bios."
    end

    redirect_to admin_election_path(@election)
  end

  def generate_all_summaries
    @election = Election.find(params[:id])
    missing_count = @election.ballot_measures.count { |m| m.plain_english_summary.blank? }

    if missing_count > 0
      @election.update_columns(
        enrichment_status: "generating",
        enrichment_started_at: Time.current,
        enrichment_progress: "Generating summaries for #{missing_count} measures..."
      )
      ElectionEnrichmentJob.perform_later(@election.id, "summaries")
      flash[:notice] = "Summary generation started for #{missing_count} measures."
    else
      flash[:notice] = "All measures already have summaries."
    end

    redirect_to admin_election_path(@election)
  end

  def enrichment_status
    @election = Election.find(params[:id])

    # Read the current progress BEFORE the atomic update clears it,
    # so we can preserve the enrichment type in the timeout message.
    prior_progress = @election.enrichment_progress.to_s

    clear_stale_generation!(@election,
      status_field: :enrichment_status,
      active_values: %w[generating],
      timeout: 15.minutes,
      started_field: :enrichment_started_at,
      on_stale: ->(_record) {
        type_hint = prior_progress.match?(/summar/i) ? "Summary" : "Bio"
        @election.update_columns(enrichment_progress: "#{type_hint} generation timed out — please retry.")
      })

    @election.reload
    render json: {
      status: @election.enrichment_status,
      message: @election.enrichment_progress,
      total: @election.candidates_enrichment_total,
      completed: @election.candidates_enriched
    }
  end

  def approve_all_pending
    @election = Election.find(params[:id])
    race_count = @election.races.pending_review.update_all(verified: true)
    measure_count = @election.ballot_measures.pending_review.update_all(verified: true)

    # Auto-enrich all unenriched candidates across just-approved races
    # Skip if an enrichment run is already active for this election
    unless @election.enrichment_runs.where(status: %w[pending generating]).exists?
      unenriched = @election.candidacies.joins(:race)
        .where(races: { verified: true }, bio: nil)
        .where(bio_status: [nil, "failed"])
      if unenriched.any?
        run = @election.enrichment_runs.create!(status: "pending", total_count: unenriched.size)
        unenriched.update_all(enrichment_run_id: run.id, bio_status: "pending")
        EnrichmentRunJob.perform_later(run.id)
      end
    end

    # Auto-import voter guide endorsements
    VoterGuideImportJob.perform_later(@election.id)

    flash[:notice] = "Approved #{race_count} races and #{measure_count} measures. Enrichment and voter guide import started."
    redirect_to admin_election_path(@election)
  end

  def create
    @election = Election.new(election_params)
    if @election.save
      redirect_to admin_election_path(@election), notice: "Election created."
    else
      redirect_to admin_elections_path, alert: "Failed to create election: #{@election.errors.full_messages.join(', ')}"
    end
  end

  private

  def election_params
    params.require(:election).permit(:name, :date)
  end
end
