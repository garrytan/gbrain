require "csv"

class ActblueCsvImportService
  # Backup reconciliation path for when webhooks are missing or out of sync —
  # an admin exports a CSV from ActBlue and feeds it through the same
  # ActbluePaymentProcessor the live webhook uses. Every row goes through the
  # full member-first matching rules; rows that don't result in a clean
  # "processed" status are reported as errors for admin review.
  #
  # Column names are matched case-insensitively against a few common ActBlue
  # export headers. If the headers change, add them to the COLUMNS constant.

  ImportResult = Data.define(:processed, :matched, :skipped, :errors)

  COLUMNS = {
    receipt_id:  ["Receipt ID", "Order Number", "receiptId"],
    amount:      ["Amount", "Contribution Amount", "amount"],
    donor_email: ["Donor Email", "Email", "email"],
    donor_name:  ["Donor Name", "Name", "donorName"]
  }.freeze

  def initialize(event:, logger: Rails.logger)
    @event = event
    @logger = logger
    @processor = ActbluePaymentProcessor.new(event: event, logger: logger)
  end

  def import(csv_content)
    processed = 0
    matched = 0
    skipped = 0
    errors = []

    CSV.parse(csv_content, headers: true) do |row|
      processed += 1

      receipt_id   = fetch(row, :receipt_id)
      amount_str   = fetch(row, :amount)
      donor_email  = fetch(row, :donor_email)
      donor_name   = fetch(row, :donor_name)

      if receipt_id.blank?
        skipped += 1
        next
      end

      amount_cents = amount_str.present? ? (amount_str.to_s.gsub(/[$,]/, "").to_f * 100).round : 0

      payment = ActbluePaymentProcessor::ParsedPayment.new(
        receipt_id:   receipt_id,
        amount_cents: amount_cents,
        donor_email:  donor_email,
        donor_name:   donor_name
      )

      result = @processor.process(payment)

      if result.status == "processed"
        matched += 1
      else
        errors << "Row #{processed}: #{result.status}#{" — #{result.error}" if result.error} (email=#{donor_email}, receipt=#{receipt_id})"
      end
    end

    @logger.info "[ActblueCsvImport] event=#{@event.id}: processed=#{processed}, matched=#{matched}, skipped=#{skipped}, errors=#{errors.size}"
    ImportResult.new(processed: processed, matched: matched, skipped: skipped, errors: errors)
  rescue CSV::MalformedCSVError => e
    @logger.error "[ActblueCsvImport] Malformed CSV: #{e.message}"
    ImportResult.new(processed: processed, matched: matched, skipped: skipped, errors: errors + ["Malformed CSV: #{e.message}"])
  end

  private

  def fetch(row, key)
    COLUMNS[key].each do |header|
      value = row[header]
      return value if value.present?
    end
    nil
  end
end
