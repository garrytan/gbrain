class Admin::BallotMeasuresController < Admin::BaseController
  def update
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])

    if @ballot_measure.update(ballot_measure_params)
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.replace("ballot_measure_#{@ballot_measure.id}", partial: "admin/elections/ballot_measure_row", locals: { ballot_measure: @ballot_measure, election: @election }) }
        format.html { redirect_to admin_election_path(@election), notice: "Position updated." }
      end
    else
      redirect_to admin_election_path(@election), alert: "Failed to update position."
    end
  end

  private

  def ballot_measure_params
    params.require(:ballot_measure).permit(:gl_position, :gl_reasoning)
  end
end
