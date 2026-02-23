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
