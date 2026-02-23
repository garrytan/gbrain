class Admin::RacesController < Admin::BaseController
  def destroy
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    name = @race.to_s

    respond_to do |format|
      format.turbo_stream do
        @race.destroy!
        render turbo_stream: turbo_stream.remove("race_#{@race.id}")
      end
      format.html do
        @race.destroy!
        redirect_to admin_election_path(@election), notice: "Removed race: #{name}."
      end
    end
  end
end
