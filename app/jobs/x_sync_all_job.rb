class XSyncAllJob < ApplicationJob
  queue_as :default

  def perform
    Rails.logger.info "[XSyncAllJob] Starting sync for all active X accounts..."

    active_accounts = XAccount.active

    if active_accounts.empty?
      Rails.logger.info "[XSyncAllJob] No active X accounts to sync"
      return
    end

    Rails.logger.info "[XSyncAllJob] Found #{active_accounts.count} active X accounts"

    active_accounts.find_each do |account|
      XIngestionJob.perform_later(account.id)
    end

    Rails.logger.info "[XSyncAllJob] Queued sync jobs for all active accounts"
  end
end
