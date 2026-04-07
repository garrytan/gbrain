class CreateSpamTestJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform(spam_test_id)
    spam_test = SpamTest.find(spam_test_id)
    return if spam_test.terminal?

    service = MailreachService.new
    result = service.create_spam_test

    # Re-check after API call — user may have cancelled while we waited
    return if spam_test.reload.terminal?

    spam_test.update!(
      mailreach_test_id: result["public_id"],
      status: "processing"
    )

    seed_emails = result["results"].map { |r| r["email"] }
    mailreach_code = result["public_full_id"]

    SendSeedEmailsJob.perform_later(spam_test.id, seed_emails, mailreach_code, spam_test.email_type)
  rescue MailreachService::ApiError => e
    spam_test&.mark_failed!("MailReach API error: #{e.message}")
    Rails.logger.error("[CreateSpamTestJob] Failed for SpamTest ##{spam_test_id}: #{e.message}")
  end
end
