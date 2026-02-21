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
  end
end
