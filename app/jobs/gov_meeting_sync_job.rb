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

  # Find recent adjourned meetings and extract stories (transcript-first, minutes-fallback).
  def extract_stories(office)
    recent = office.meetings.where(status: "adjourned").where(starts_at: 30.days.ago..).limit(20)

    recent.each do |meeting|
      Rails.logger.info("[GovMeetingSyncJob] Story pipeline for #{meeting.title}")
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!
      meeting.reload
      MeetingStoryPipeline.new(meeting).run!

      # Re-run civic alerts with any new document context
      CivicAlertExtractionService.new(meeting).extract! if meeting.transcript_content_source.present?
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Story extraction failed for Meeting##{meeting.id}: #{e.message}")
    end
  end

  # Backfill: any meeting in last 30 days missing any document type.
  def backfill_missing_docs(office)
    recent = office.meetings.includes(:office).where(starts_at: 30.days.ago..).where(
      "agenda_url IS NULL OR minutes_url IS NULL OR transcript_url IS NULL"
    ).limit(20)

    recent.each do |meeting|
      MeetingDocumentDiscoveryService.new(meeting).discover!
      MeetingDocumentIngestionService.new(meeting).ingest!
    rescue => e
      Rails.logger.error("[GovMeetingSyncJob] Backfill failed for Meeting##{meeting.id}: #{e.message}")
    end
  end
end
