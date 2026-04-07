# Daily cron job that checks for new meeting documents across all tracked offices.
#
# For each Office with meeting_ingestion_sources configured:
#   - PRE-MEETING: checks for new agendas → civic alerts
#   - POST-MEETING: checks for new transcripts → story extraction
#   - BACKFILL: any recent meeting missing docs gets discovery + ingestion
#
# Per-office schedule config (in meeting_ingestion_sources JSONB):
#   { "schedule": { "meeting_day": "thursday", "agenda_lead_days": 2, "transcript_lag_days": 1 } }
#
# If no schedule is configured, checks daily for all document types.
#
# Pipeline:
#   GovMeetingSyncJob (daily 7am PT)
#     ├─ For each office:
#     │   ├─ Agenda day? → discover agenda → ingest → parse → civic alerts
#     │   ├─ Transcript day? → discover transcript → ingest → summarize → stories
#     │   └─ Backfill: any recent meeting missing docs
#     └─ Per-office errors rescued (one failure doesn't block others)
#
class GovMeetingSyncJob < ApplicationJob
  include CronRunnable

  CRON_KEY = "gov-meeting-sync"
  CRON_MONITOR_INTERVAL = 1440 # daily

  self.priority = Priority::Admin::Scheduled

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    offices = Office.where.not(meeting_ingestion_sources: {}).includes(:jurisdiction)
    Rails.logger.info("[GovMeetingSyncJob] #{offices.count} offices with meeting sources")

    offices.find_each do |office|
      sync_office(office)
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] #{office.slug}: #{e.class} - #{e.message}")
    end
  end

  private

  def sync_office(office)
    schedule = office.meeting_ingestion_sources.dig("schedule")
    today = Date.current

    Rails.logger.info("[GovMeetingSyncJob] Syncing #{office.slug} (schedule: #{schedule&.to_json || 'none'})")

    # Import recent meetings from Granicus so we have records to process
    discover_new_meetings(office)

    if should_check_agenda?(schedule, today)
      check_for_new_agendas(office)
    end

    if should_check_transcript?(schedule, today)
      check_for_new_transcripts(office)
    end

    backfill_missing_docs(office)
  end

  # Check if we should look for agendas today.
  # Returns true if a meeting is coming up within agenda_lead_days.
  def should_check_agenda?(schedule, today)
    return true unless schedule # no schedule = check daily
    return true unless schedule["meeting_day"]

    meeting_wday = Date::DAYNAMES.index(schedule["meeting_day"].capitalize)
    return true unless meeting_wday

    lead_days = (schedule["agenda_lead_days"] || 2).to_i
    days_until = (meeting_wday - today.wday) % 7
    return false if days_until == 0 # meeting is today — agenda should already be in

    days_until <= lead_days
  end

  # Check if we should look for transcripts today.
  # Returns true if a meeting happened within transcript_lag_days.
  def should_check_transcript?(schedule, today)
    return true unless schedule
    return true unless schedule["meeting_day"]

    meeting_wday = Date::DAYNAMES.index(schedule["meeting_day"].capitalize)
    return true unless meeting_wday

    lag_days = (schedule["transcript_lag_days"] || 1).to_i
    days_since = (today.wday - meeting_wday) % 7
    days_since = 7 if days_since == 0 # same day = meeting is today, transcript not ready yet

    days_since <= lag_days
  end

  def discover_new_meetings(office)
    meetings = GranicusMeetingImportService.new(office).import!(limit: 5)
    meetings.each do |m|
      Rails.logger.info("[GovMeetingSyncJob] Meeting: #{m.title} (clip_id: #{m.external_id})")
    end
  rescue => e
    Rails.logger.error("[GovMeetingSyncJob] Meeting discovery failed for #{office.slug}: #{e.message}")
  end

  # Find upcoming meetings without agendas. Discover + ingest + extract alerts.
  def check_for_new_agendas(office)
    upcoming = office.meetings.where(status: "scheduled").where(starts_at: 7.days.ago..3.days.from_now).limit(10)

    upcoming.each do |meeting|
      next if meeting.meeting_agenda_items.any? # already ingested

      Rails.logger.info("[GovMeetingSyncJob] Checking agenda for #{meeting.title}")
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!

      if meeting.meeting_agenda_items.reload.any?
        CivicAlertExtractionService.new(meeting).extract!
      end
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Agenda check failed for Meeting##{meeting.id}: #{e.message}")
    end
  end

  # Find recent past meetings without transcripts. Discover + ingest + summarize + extract.
  def check_for_new_transcripts(office)
    recent = office.meetings.where(status: "adjourned").where(starts_at: 5.days.ago..).limit(10)

    recent.each do |meeting|
      next if meeting.transcript_content_source.present? # already have transcript

      Rails.logger.info("[GovMeetingSyncJob] Checking transcript for #{meeting.title}")
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!

      if meeting.reload.transcript_content_source.present?
        transcript = meeting.transcript_content_source.raw_content
        next if transcript.blank?

        summary = TranscriptSummarizer.new(transcript, meeting_title: meeting.title).summarize!
        clusters = MeetingStoryExtractionService.new(text: summary, meeting_title: meeting.title).extract!
        MeetingClusterPersistenceService.new(meeting).persist!(clusters)

        # Re-run civic alerts with transcript context (updates existing alerts)
        CivicAlertExtractionService.new(meeting).extract!
      end
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Transcript check failed for Meeting##{meeting.id}: #{e.message}")
    end
  end

  # Backfill: any meeting in last 7 days missing any document type.
  def backfill_missing_docs(office)
    recent = office.meetings.includes(:office).where(starts_at: 7.days.ago..).where(
      "agenda_url IS NULL OR minutes_url IS NULL OR transcript_url IS NULL"
    ).limit(10)

    recent.each do |meeting|
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Backfill failed for Meeting##{meeting.id}: #{e.message}")
    end
  end
end
