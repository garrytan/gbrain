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
    Rails.logger.info("[GovMeetingSyncJob] Syncing #{office.slug}")

    # Import recent meetings from Granicus so we have records to process
    discover_new_meetings(office)

    # Check for agendas on upcoming meetings
    check_for_new_agendas(office)

    # Extract stories from adjourned meetings (transcript-first, minutes-fallback)
    extract_stories(office)

    # Backfill any recent meeting missing documents
    backfill_missing_docs(office)
  end

  def discover_new_meetings(office)
    meetings = GranicusMeetingImportService.new(office).import!(limit: 5)
    meetings.each do |m|
      Rails.logger.info("[GovMeetingSyncJob] Meeting: #{m.title} (clip_id: #{m.external_id})")
    end
  rescue => e
    Rails.logger.error("[GovMeetingSyncJob] Meeting discovery failed for #{office.slug}: #{e.message}")
  end

  # Find meetings without agendas. Discover + ingest + extract alerts.
  # Checks both scheduled (upcoming) and recently adjourned meetings so agendas
  # published after the meeting still get ingested.
  def check_for_new_agendas(office)
    candidates = office.meetings.where(starts_at: 30.days.ago..3.days.from_now).limit(20)

    candidates.each do |meeting|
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

  # Find recent adjourned meetings, discover + ingest all docs, extract stories and civic alerts.
  # Runs the full pipeline regardless of which content is available (transcript, minutes, or agenda).
  def extract_stories(office)
    recent = office.meetings.where(status: "adjourned").where(starts_at: 30.days.ago..).limit(20)

    recent.each do |meeting|
      Rails.logger.info("[GovMeetingSyncJob] Full pipeline for #{meeting.title}")
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!
      meeting.reload
      MeetingStoryPipeline.new(meeting).run!

      # Run civic alerts if any content exists (agenda items, minutes, or transcript)
      has_content = meeting.meeting_agenda_items.any? ||
                    meeting.minutes_content_source.present? ||
                    meeting.transcript_content_source.present?
      CivicAlertExtractionService.new(meeting).extract! if has_content
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Pipeline failed for Meeting##{meeting.id}: #{e.message}")
    end
  end

  # Backfill: any meeting in last 30 days missing documents OR missing story scans.
  # Runs the full pipeline so meetings that were missed on earlier runs get caught up.
  def backfill_missing_docs(office)
    recent = office.meetings.includes(:office).where(starts_at: 30.days.ago..).limit(20)

    recent.each do |meeting|
      # Skip meetings that already have a completed scan AND civic alerts
      next if meeting.news_scans.where(status: "complete").any? && meeting.civic_alerts.where(dismissed: false).any?

      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!
      meeting.reload

      # Run story extraction if no scan exists yet
      MeetingStoryPipeline.new(meeting).run! unless meeting.news_scans.where(status: "complete").any?

      # Run civic alerts if any content exists and no alerts yet
      has_content = meeting.meeting_agenda_items.any? ||
                    meeting.minutes_content_source.present? ||
                    meeting.transcript_content_source.present?
      CivicAlertExtractionService.new(meeting).extract! if has_content && meeting.civic_alerts.where(dismissed: false).empty?
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Backfill failed for Meeting##{meeting.id}: #{e.message}")
    end
  end
end
