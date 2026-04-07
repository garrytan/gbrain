class AvatarScrapeJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(user_id)
    user = User.find_by(id: user_id)
    return unless user

    AvatarScraperService.scrape_for_user(user)
  end
end
