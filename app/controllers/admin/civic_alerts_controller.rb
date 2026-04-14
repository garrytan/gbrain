module Admin
  class CivicAlertsController < Admin::BaseController
    def index
      scope = CivicAlert.visible.by_deadline
        .joins(:meeting).where(meetings: { starts_at: 60.days.ago.. })
        .includes(meeting: :office, meeting_agenda_item: :channel, channel: [])

      # Hide expired alerts by default
      unless params[:show_expired]
        scope = scope.where("civic_alerts.action_deadline > ? OR civic_alerts.action_deadline IS NULL", Time.current)
      end

      if params[:ocd_id].present?
        office_ids = Office.where(ocd_id: params[:ocd_id]).pluck(:id)
        scope = scope.where(meetings: { office_id: office_ids })
      end

      @alerts_by_meeting = scope.group_by(&:meeting)
        .sort_by { |meeting, _| meeting.starts_at || Time.at(0) }
        .reverse

      @jurisdiction_options = Office.where.not(meeting_ingestion_sources: {})
        .where.not(ocd_id: nil)
        .distinct.pluck(:ocd_id).filter_map { |id|
          name = OcdIdBuilder.jurisdiction_name_from_ocd_id(id)
          [name, id] if name
        }.sort_by(&:first)
    end
  end
end
