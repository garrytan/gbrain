class Admin::ElectionsController < Admin::BaseController
  include GenerationStalenessDetector

  def index
    @elections = Election.order(date: :desc)
    @race_counts = Race.group(:election_id).count
    @measure_counts = BallotMeasure.group(:election_id).count
    @endorsement_counts = Candidacy.where(gl_endorsement: :endorsed).joins(:race).group("races.election_id").count
    @pending_race_counts = Race.pending_review.group(:election_id).count
    @pending_measure_counts = BallotMeasure.pending_review.group(:election_id).count
  end

  def show
    @election = Election.find(params[:id])
    @races = @election.races.verified.includes(candidacies: :person).order(:name)
    @ballot_measures = @election.ballot_measures.verified.by_identifier
    @offices = Office.includes(:jurisdiction).order("jurisdictions.name, offices.title")
    @jurisdictions = Jurisdiction.order(:name)
    @pending_races = @election.races.pending_review.includes(candidacies: :person).order(:name)
    @pending_measures = @election.ballot_measures.pending_review.by_identifier
  end

  def generate_all_bios
    @election = Election.find(params[:id])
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

    if race_count > 0
      candidate_count = @election.candidacies.joins(:race).where(races: { verified: true })
        .where("candidacies.bio IS NULL OR candidacies.bio = ''").count
      @election.update_columns(
        enrichment_status: "generating",
        enrichment_started_at: Time.current,
        enrichment_progress: "Generating content for #{race_count} approved races...",
        candidates_enrichment_total: candidate_count,
        candidates_enriched: 0
      )
      ElectionEnrichmentJob.perform_later(@election.id, "all")
    end

    flash[:notice] = "Approved #{race_count} races and #{measure_count} measures."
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
