class Admin::EnrichmentRunsController < Admin::BaseController
  before_action :set_election
  before_action :set_run, only: [:show, :generation_status, :approve_all]

  def index
    @runs = @election.enrichment_runs.order(created_at: :desc)
  end

  def create
    if @election.enrichment_runs.where(status: %w[pending generating]).exists?
      flash[:alert] = "An enrichment run is already in progress."
      redirect_to admin_election_path(@election) and return
    end

    candidacies = @election.candidacies.joins(:race)
      .where(races: { verified: true })
      .includes(:person)
      .where("candidacies.bio IS NULL OR candidacies.bio = ''")
      .where(candidacies: { bio_status: [nil, "failed"] })

    if candidacies.empty?
      flash[:notice] = "All candidates already have bios."
      redirect_to admin_election_path(@election)
      return
    end

    run = @election.enrichment_runs.create!(
      status: "pending",
      total_count: candidacies.size
    )

    candidacies.update_all(enrichment_run_id: run.id, bio_status: "pending")
    EnrichmentRunJob.perform_later(run.id)

    redirect_to admin_election_enrichment_run_path(@election, run)
  end

  def show
  end

  def generation_status
    @run.reload
    render json: {
      status: @run.status,
      total_count: @run.total_count,
      generated_count: @run.generated_count,
      skipped_count: @run.skipped_count,
      approved_count: @run.approved_count,
      progress: @run.generation_progress,
      complete: @run.generation_complete?
    }
  end

  def approve_all
    approved = @run.candidacies.where(bio_status: "generated").update_all(bio_status: "approved")
    EnrichmentRun.update_counters(@run.id, approved_count: approved)

    render json: { approved: approved, total_approved: @run.reload.approved_count }
  end

  private

  def set_election
    @election = Election.find(params[:election_id])
  end

  def set_run
    @run = @election.enrichment_runs.find(params[:id])
  end
end
