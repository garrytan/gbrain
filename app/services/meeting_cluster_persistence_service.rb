# Persists story extraction clusters from a meeting as NewsScan + NewsScanCluster records.
#
# Extracted from gov_meetings.rake to provide tested, reusable persistence logic.
#
# Usage:
#   clusters = MeetingStoryExtractionService.new(text: summary, meeting_title: title).extract!
#   MeetingClusterPersistenceService.new(meeting).persist!(clusters)
#
class MeetingClusterPersistenceService
  def initialize(meeting)
    @meeting = meeting
  end

  # Persists clusters and returns the created NewsScan, or nil if clusters are empty.
  def persist!(clusters)
    return nil if clusters.empty?

    ActiveRecord::Base.transaction do
      scan = NewsScan.create!(status: "pending", meeting: @meeting)

      clusters.each do |c|
        c = c.with_indifferent_access
        score = c[:worthiness_score].to_i.clamp(0, 100)

        # Strip LLM-hallucinated URLs from evidence
        clean_evidence = Array(c[:evidence_preview]).map do |ev|
          ev.with_indifferent_access.except(:url, "url").to_h
        end

        scan.news_scan_clusters.create!(
          headline: c[:headline].to_s.strip.presence || "Untitled",
          angle: c[:angle].to_s.strip.presence,
          why_interesting: c[:why_interesting].to_s.strip.presence,
          worthiness_score: score,
          article_ids: [],
          evidence_preview: clean_evidence,
          editorial_brief: c[:editorial_brief].to_s.strip.presence,
          dismissed: score < 40
        )
      end

      scan.complete!
      scan
    end
  end
end
