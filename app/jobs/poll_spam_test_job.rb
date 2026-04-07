class PollSpamTestJob < ApplicationJob
  self.priority = Priority::Pipeline

  MAX_POLL_ATTEMPTS = 10
  POLL_INTERVAL = 60.seconds

  def perform(spam_test_id, attempt)
    spam_test = SpamTest.find(spam_test_id)
    return if spam_test.terminal?

    service = MailreachService.new
    result = service.get_spam_test(spam_test.mailreach_test_id)

    if result["completed"]
      update_with_results(spam_test, result)
    elsif attempt >= MAX_POLL_ATTEMPTS
      spam_test.mark_failed!("Results timed out after #{MAX_POLL_ATTEMPTS} polling attempts (~#{MAX_POLL_ATTEMPTS} minutes)")
    else
      PollSpamTestJob.set(wait: POLL_INTERVAL).perform_later(spam_test_id, attempt + 1)
    end
  rescue MailreachService::ApiError => e
    if attempt >= MAX_POLL_ATTEMPTS
      spam_test&.mark_failed!("MailReach API error after #{attempt} attempts: #{e.message}")
    else
      Rails.logger.warn("[PollSpamTestJob] Attempt #{attempt} failed for SpamTest ##{spam_test_id}: #{e.message}")
      PollSpamTestJob.set(wait: POLL_INTERVAL).perform_later(spam_test_id, attempt + 1)
    end
  end

  private

  def update_with_results(spam_test, result)
    rates = SpamTest.rates_from_results(result["results"])
    return spam_test.mark_failed!("No results returned") unless rates

    spam_test.mark_completed!(**rates, results_json: result)

    Rails.logger.info("[PollSpamTestJob] SpamTest ##{spam_test.id} completed: " \
      "inbox=#{rates[:inbox_rate]}%, spam=#{rates[:spam_rate]}%, missing=#{rates[:missing_rate]}%")
  end
end
