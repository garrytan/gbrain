class ExtractAdminEditMemoriesJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(user_email_id)
    email = UserEmail.find_by(id: user_email_id)
    return unless email
    AdminEditMemoryExtractor.new(email).extract!
  rescue => e
    Rails.logger.warn "[ExtractAdminEditMemoriesJob] Failed for email ##{user_email_id}: #{e.message}"
  end
end
