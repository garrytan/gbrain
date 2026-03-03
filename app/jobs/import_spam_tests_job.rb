class ImportSpamTestsJob < ApplicationJob
  queue_as :low

  MAX_PAGES = 100

  def perform
    service = MailreachService.new
    imported = 0
    page = 0

    loop do
      tests = service.list_spam_tests(page: page)
      break if Array(tests).empty?

      Array(tests).each do |test_data|
        next if SpamTest.exists?(mailreach_test_id: test_data["public_id"])
        next unless test_data["completed"]

        rates = SpamTest.rates_from_results(test_data["results"])
        next unless rates

        SpamTest.create!(
          mailreach_test_id: test_data["public_id"],
          status: "completed",
          **rates,
          results_json: test_data,
          tested_at: test_data["created_at"] || Time.current
        )
        imported += 1
      end

      page += 1
      break if page >= MAX_PAGES
    end

    Rails.logger.info("[ImportSpamTestsJob] Imported #{imported} test(s) from MailReach")
  rescue MailreachService::ApiError => e
    Rails.logger.error("[ImportSpamTestsJob] Failed: #{e.message}")
  end
end
