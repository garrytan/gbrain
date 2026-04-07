class BlockListScanJob < ApplicationJob
  self.priority = Priority::Pipeline

  def perform
    scan_start = Time.current
    scan_total = User.count
    scanned = 0
    created = 0
    updated = 0
    errors = 0
    errored_user_ids = []

    BlocklistSyncJob.update_pipeline_stage("scanning", scan_total: scan_total)

    User.find_each do |user|
      begin
        matches = BlockListMatcher.check_user(user)
        next if matches.empty?

        matches.each do |match|
          record = BlockListMatch.find_or_initialize_by(
            user_id: user.id,
            blocked_account_id: match.blocked_account.id
          )
          record.assign_attributes(
            confidence: match.confidence,
            match_type: match.match_type,
            scanned_at: scan_start
          )

          if record.new_record?
            record.save!
            created += 1
          else
            record.save!
            updated += 1
          end
        end
      rescue => e
        errors += 1
        errored_user_ids << user.id
        Rails.logger.error "[BlockListScanJob] Error scanning user #{user.id}: #{e.message}"
        Sentry.capture_exception(e, extra: { user_id: user.id })
      ensure
        scanned += 1
        if scanned % 50 == 0
          BlocklistSyncJob.update_pipeline_stage("scanning", scanned: scanned, scan_total: scan_total)
        end
      end
    end

    # Clean up stale matches, but preserve matches for errored users (transient failures)
    stale_scope = BlockListMatch.where("scanned_at < ?", scan_start)
    stale_scope = stale_scope.where.not(user_id: errored_user_ids) if errored_user_ids.any?
    stale = stale_scope.delete_all

    Rails.logger.info "[BlockListScanJob] Done: created=#{created} updated=#{updated} stale_removed=#{stale} errors=#{errors}"

    BlocklistSyncJob.update_pipeline_stage("complete", scanned: scanned, completed_at: Time.current)
  rescue => e
    BlocklistSyncJob.update_pipeline_stage("failed", error: e.message)
    raise
  end
end
