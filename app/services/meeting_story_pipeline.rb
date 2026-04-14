# Orchestrates story extraction for a single meeting.
#
# Decides which document source to use (transcript-first, minutes-fallback),
# runs summarization + extraction, and persists clusters.
#
# Pipeline:
#   transcript exists? → summarize → extract stories → persist clusters
#   minutes only?      → extract stories (skip summarization) → persist clusters
#   neither?           → no-op
#
# Idempotent: skips meetings that already have story extraction scans.
#
# Used by:
#   - GovMeetingSyncJob (daily cron)
#   - rake gov:backfill_all (bulk initial catchup)
#
# Usage:
#   MeetingStoryPipeline.new(meeting, verbose: true).run!
#
class MeetingStoryPipeline
  include VerboseLogging

  def initialize(meeting, verbose: false)
    @meeting = meeting
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Returns true if stories were extracted, false otherwise.
  def run!
    if already_processed?
      log "[StoryPipeline] #{@meeting.title}: already processed — skipping"
      return false
    end

    if transcript_available?
      log "[StoryPipeline] #{@meeting.title}: extracting from transcript"
      extract_from_transcript!
      true
    elsif minutes_available?
      log "[StoryPipeline] #{@meeting.title}: extracting from minutes (no transcript)"
      extract_from_minutes!
      true
    elsif agenda_items_available?
      log "[StoryPipeline] #{@meeting.title}: extracting from agenda items (no transcript or minutes)"
      extract_from_agenda_items!
      true
    else
      log "[StoryPipeline] #{@meeting.title}: no transcript, minutes, or agenda items — skipping"
      false
    end
  end

  private

  def already_processed?
    @meeting.news_scans.where.not(meeting_id: nil).where(status: "complete").any?
  end

  def transcript_available?
    @meeting.transcript_content_source&.raw_content.present?
  end

  def minutes_available?
    @meeting.minutes_content_source&.raw_content.present?
  end

  def agenda_items_available?
    @meeting.meeting_agenda_items.any?
  end

  def extract_from_transcript!
    transcript = @meeting.transcript_content_source.raw_content
    summary = TranscriptSummarizer.new(transcript, meeting_title: @meeting.title, verbose: @verbose).summarize!
    clusters = MeetingStoryExtractionService.new(
      text: summary, meeting_title: @meeting.title, source_type: :transcript, verbose: @verbose
    ).extract!
    MeetingClusterPersistenceService.new(@meeting).persist!(clusters)
  end

  def extract_from_minutes!
    text = @meeting.minutes_content_source.raw_content
    clusters = MeetingStoryExtractionService.new(
      text: text, meeting_title: @meeting.title, source_type: :minutes, verbose: @verbose
    ).extract!
    MeetingClusterPersistenceService.new(@meeting).persist!(clusters)
  end

  def extract_from_agenda_items!
    text = @meeting.meeting_agenda_items.map do |item|
      lines = ["## Item #{item.number}: #{item.title}"]
      lines << item.description if item.description.present?
      lines << "Summary: #{item.summary}" if item.summary.present?
      lines << "Channel: #{item.channel&.display_name}" if item.channel
      lines.join("\n")
    end.join("\n\n")

    clusters = MeetingStoryExtractionService.new(
      text: text, meeting_title: @meeting.title, source_type: :agenda, verbose: @verbose
    ).extract!
    MeetingClusterPersistenceService.new(@meeting).persist!(clusters)
  end

  # Backfill all configured offices: discover docs + ingest + extract stories.
  # Returns { meetings: N, stories: N }
  def self.backfill_all(verbose: false)
    offices = Office.where.not(meeting_ingestion_sources: {}).includes(:jurisdiction)
    total_meetings = 0
    total_stories = 0

    offices.find_each do |office|
      meetings = office.meetings.where(status: "adjourned").order(starts_at: :desc)

      meetings.each do |meeting|
        MeetingDocumentDiscoveryService.new(meeting, verbose: verbose).discover!
        MeetingDocumentIngestionService.new(meeting, verbose: verbose).ingest!

        meeting.reload
        extracted = new(meeting, verbose: verbose).run!
        total_stories += meeting.news_scans.last&.cluster_count.to_i if extracted
        total_meetings += 1

        yield(office, meeting, extracted) if block_given?
      rescue => e
        Rails.logger.error("[MeetingStoryPipeline] Backfill failed for Meeting##{meeting.id}: #{e.message}")
        yield(office, meeting, nil, e) if block_given?
      end
    end

    { meetings: total_meetings, stories: total_stories }
  end
end
