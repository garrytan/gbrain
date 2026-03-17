class Admin::RaceChangeAlertsController < Admin::BaseController
  before_action :set_election
  before_action :set_alert

  def approve
    @alert.apply!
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
