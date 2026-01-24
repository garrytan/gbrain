class RefreshDefaultFeedJob < ApplicationJob
  queue_as :default

  def perform
    DefaultFeedService.refresh!
    Rails.logger.info "[Feed] Default feed refreshed at #{Time.current}"
  end
end
