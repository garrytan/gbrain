module Admin
  class CivicAlertsController < Admin::BaseController
    def index
      scope = CivicAlert.visible.by_score
        .joins(:meeting).where(meetings: { starts_at: 60.days.ago.. })
        .includes(meeting: :office, meeting_agenda_item: :channel, channel: [])

      if params[:jurisdiction_id].present?
        office_ids = Office.where(jurisdiction_id: params[:jurisdiction_id]).pluck(:id)
        scope = scope.where(meetings: { office_id: office_ids })
      end

      @alerts_by_meeting = scope.group_by(&:meeting)
        .sort_by { |meeting, _| meeting.starts_at || Time.at(0) }
        .reverse

      @jurisdictions = Jurisdiction.joins(:offices)
        .where.not(offices: { meeting_ingestion_sources: {} })
        .distinct
        .order(:name)
    end
  end
end
