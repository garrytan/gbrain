class Admin::RaceChangeAlertsController < Admin::BaseController
  before_action :set_election
  before_action :set_alert

  def approve
    if @alert.withdrawal? && @alert.candidacy
      @alert.candidacy.update!(withdrew: true, withdrew_date: Date.current)
    elsif @alert.new_entry?
      ElectionImportService.import_candidacy(
        election: @alert.election,
        race: @alert.race,
        name: @alert.person_name,
        data_sources: { "exa_news" => { "source_urls" => @alert.source_urls, "detected_at" => @alert.detected_at&.iso8601 } }
      )
    end

    @alert.update!(status: "approved", resolved_at: Time.current)

    redirect_back fallback_location: admin_election_path(@election),
                  notice: "Change applied: #{@alert.person_name} #{@alert.change_type.humanize.downcase}"
  end

  def dismiss
    @alert.update!(status: "dismissed", resolved_at: Time.current)

    redirect_back fallback_location: admin_election_path(@election),
                  notice: "Alert dismissed: #{@alert.person_name}"
  end

  private

  def set_election
    @election = Election.find(params[:election_id])
  end

  def set_alert
    @alert = @election.race_change_alerts.find(params[:id])
  end
end
