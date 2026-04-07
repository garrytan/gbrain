class ImportSpamTestsJob < ApplicationJob
  self.priority = Priority::Pipeline

  MAX_PAGES = 100
  MAX_TESTS = 200 # Cap per sync import to avoid request timeout
  CACHE_KEY = "mailreach_import_result"

  def perform
    service = MailreachService.new
    imported = 0
    skipped = 0
    errors = 0
    error_messages = []
    page = 0

    loop do
      tests = service.list_spam_tests(page: page)
      break if Array(tests).empty?

      Array(tests).each do |test_data|
        break if imported + skipped + errors >= MAX_TESTS

        if SpamTest.exists?(mailreach_test_id: test_data["public_id"])
          skipped += 1
          next
        end
        unless test_data["completed"]
          skipped += 1
          next
        end

        # List endpoint doesn't include per-seed results — fetch full details
        full_test = service.get_spam_test(test_data["public_id"])
        rates = SpamTest.rates_from_results(full_test["results"])

        # Fall back to summary counts if individual results aren't available
        rates ||= SpamTest.rates_from_summary(test_data["summary"])
        unless rates
          skipped += 1
          next
        end

        SpamTest.create!(
          mailreach_test_id: test_data["public_id"],
          status: "completed",
          **rates,
          results_json: full_test || test_data,
          tested_at: test_data["created_at"] || Time.current
        )
        imported += 1
      rescue MailreachService::ApiError, ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique => e
        errors += 1
        error_messages << "#{test_data["public_id"]}: #{e.message}" if error_messages.size < 5
        Rails.logger.error("[ImportSpamTestsJob] Error importing #{test_data["public_id"]}: #{e.message}")
      end

      write_result(status: "running", imported: imported, skipped: skipped, errors: errors, error_messages: error_messages)

      break if imported + skipped + errors >= MAX_TESTS

      page += 1
      break if page >= MAX_PAGES
    end

    write_result(status: "completed", imported: imported, skipped: skipped, errors: errors, error_messages: error_messages)
    Rails.logger.info("[ImportSpamTestsJob] Imported #{imported}, skipped #{skipped}, errors #{errors}")
  rescue MailreachService::ApiError => e
    write_result(status: "failed", imported: 0, skipped: 0, errors: 1, error_messages: [e.message])
    Rails.logger.error("[ImportSpamTestsJob] Failed: #{e.message}")
  end

  private

  def write_result(status: "completed", imported:, skipped:, errors:, error_messages:)
    Rails.cache.write(CACHE_KEY, {
      status: status, imported: imported, skipped: skipped, errors: errors,
      error_messages: error_messages, completed_at: Time.current
    }, expires_in: 1.hour)
  end
end
