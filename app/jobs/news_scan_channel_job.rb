# Runs a single-channel news scan asynchronously.
# Triggered by admin "Scan Now" button on channel show page.
#
# Flow:
#   Admin clicks Scan Now → controller creates NewsScan (pending)
#   → queues this job → job runs pipeline → NewsScan status updates
#   → frontend polls scan_status endpoint → reloads page on complete
#
class NewsScanChannelJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(news_scan_id, channel_id)
    scan = NewsScan.find(news_scan_id)
    channel = Channel.find(channel_id)

    NewsScanService.new(verbose: true).run_for_channel!(channel, scan: scan)
  rescue => e
    scan = NewsScan.find_by(id: news_scan_id)
    scan&.failed!(e.message) unless scan&.status == "failed"
    raise
  end
end
