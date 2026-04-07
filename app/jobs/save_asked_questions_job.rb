class SaveAskedQuestionsJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(user_email_id)
    email = UserEmail.find_by(id: user_email_id)
    return unless email
    SaveAskedQuestionsService.new(email).extract!
  rescue => e
    Rails.logger.warn "[SaveAskedQuestionsJob] Failed for email ##{user_email_id}: #{e.message}"
  end
end
