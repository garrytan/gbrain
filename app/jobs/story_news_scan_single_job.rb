# Runs a single story-targeted news scan asynchronously.
# Triggered by admin "Scan Story" button on story show page.
#
# Flow:
#   Admin clicks Scan Story → controller creates NewsScan(story:) (pending)
#   → queues this job → job runs pipeline → NewsScan status updates
#   → frontend polls scan_status endpoint → reloads page on complete
#
class StoryNewsScanSingleJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(news_scan_id, story_id)
    scan = NewsScan.find(news_scan_id)
    story = Story.find(story_id)

    NewsScanService.new(verbose: true).run_for_story!(story, scan: scan)
  rescue => e
    scan = NewsScan.find_by(id: news_scan_id)
    scan&.failed!(e.message) unless scan&.status == "failed"
    raise
  end
end
