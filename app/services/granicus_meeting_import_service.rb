# Imports meetings from Granicus for a given office.
#
# Shared by GovMeetingSyncJob (daily cron) and gov:import rake tasks.
# Handles date parsing for multiple Granicus page formats and
# RecordNotUnique races from concurrent imports.
#
# Usage:
#   service = GranicusMeetingImportService.new(office)
#   meetings = service.import!(limit: 5)
#   # => [Meeting, Meeting, ...] (created or existing)
#
class GranicusMeetingImportService
  MAX_RETRY = 2

  attr_reader :office

  def initialize(office)
    @office = office
  end

  # Import recent meetings from Granicus. Returns array of Meeting records.
  # Each meeting is independently rescued — one failure doesn't block others.
  def import!(limit: 5)
    config = office.meeting_ingestion_sources.dig("transcript")
    return [] unless config&.dig("type") == "granicus"

    granicus = GranicusTranscriptService.new(office)
    recent = granicus.list_meetings(limit: limit)

    recent.filter_map do |meeting_data|
      find_or_create_meeting(meeting_data)
    rescue => e
      Rails.logger.error("[GranicusMeetingImport] Failed for clip_id=#{meeting_data[:clip_id]}: #{e.message}")
      nil
    end
  end

  # Find or create a single meeting from Granicus data.
  # Handles RecordNotUnique races with bounded retry.
  def find_or_create_meeting(meeting_data)
    clip_id = meeting_data[:clip_id].to_s
    raise ArgumentError, "missing clip_id" if clip_id.blank?

    retries = 0

    begin
      Meeting.find_or_create_by!(discovery_source: "granicus", external_id: clip_id) do |m|
        m.title = meeting_data[:title] || "#{office.title} — #{meeting_data[:date]}"
        m.body_name = office.title
        m.office = office
        starts_at = self.class.parse_date(meeting_data[:date])
        m.status = starts_at && starts_at > Time.current ? "scheduled" : "adjourned"
        m.starts_at = starts_at
        m.metadata = { granicus_clip_id: clip_id }
      end
    rescue ActiveRecord::RecordNotUnique
      retries += 1
      retry if retries <= MAX_RETRY
      raise
    end
  end

  # Parse date strings from various Granicus page formats.
  # Supports MM/DD/YY (SF) and "Month DD, YYYY" (Santa Monica).
  def self.parse_date(date_str)
    return nil if date_str.blank?

    # Try MM/DD/YY (SF Granicus format)
    Date.strptime(date_str, "%m/%d/%y").to_datetime
  rescue Date::Error
    begin
      # Try "Month DD, YYYY" (Santa Monica format)
      Date.parse(date_str).to_datetime
    rescue Date::Error
      nil
    end
  end
end
