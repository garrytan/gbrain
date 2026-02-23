class Admin::ElectionsController < Admin::BaseController
  def index
    @elections = Election.order(date: :desc)
    @race_counts = Race.group(:election_id).count
    @measure_counts = BallotMeasure.group(:election_id).count
    @endorsement_counts = Candidacy.where(gl_endorsement: :endorsed).joins(:race).group("races.election_id").count
  end

  def show
    @election = Election.find(params[:id])
    @races = @election.races.includes(candidacies: :person).order(:name)
    @ballot_measures = @election.ballot_measures.by_identifier
    @offices = Office.includes(:jurisdiction).order("jurisdictions.name, offices.title")
    @jurisdictions = Jurisdiction.order(:name)
  end

  def generate_all_bios
    @election = Election.find(params[:id])
    candidacies = @election.candidacies.includes(:person).select { |c| c.person.bio.blank? }

    service = BallotpediaScraperService.new(verbose: false)
    results = { enriched: 0, failed: 0, skipped: 0 }

    candidacies.each do |candidacy|
      begin
        result = Timeout.timeout(30) do
          service.enrich_person(candidacy.person, candidacy: candidacy)
        end
        case result[:status]
        when :enriched then results[:enriched] += 1
        when :no_ballotpedia, :error then results[:failed] += 1
        else results[:skipped] += 1
        end
      rescue Timeout::Error
        results[:failed] += 1
      end
    end

    flash[:notice] = "Bio generation complete: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped"
    redirect_to admin_election_path(@election)
  end

  def generate_all_summaries
    @election = Election.find(params[:id])
    measures = @election.ballot_measures.select { |m| m.plain_english_summary.blank? }

    service = BallotpediaScraperService.new(verbose: false)
    results = { enriched: 0, failed: 0, skipped: 0 }

    measures.each do |measure|
      begin
        result = Timeout.timeout(30) do
          service.enrich_measure(measure)
        end
        case result[:status]
        when :enriched then results[:enriched] += 1
        when :no_ballotpedia, :error then results[:failed] += 1
        else results[:skipped] += 1
        end
      rescue Timeout::Error
        results[:failed] += 1
      end
    end

    flash[:notice] = "Summary generation complete: #{results[:enriched]} enriched, #{results[:failed]} failed, #{results[:skipped]} skipped"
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
