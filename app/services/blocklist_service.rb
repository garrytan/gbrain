class BlocklistService
  include GracefulShutdown
  include VerboseLogging

  Result = Struct.new(:imported, :skipped, :hydrated, :not_found, :created, :updated, :errors, :total_fetched, keyword_init: true)

  def kill_file_name
    "blocklist"
  end

  # Import blocked accounts from a Twitter data export block.js file.
  # Returns a Result with :imported and :skipped counts.
  def import(file_path)
    raw = File.read(file_path)

    # Strip JS variable assignment: window.YTD.block.part0 = [...]
    json_str = raw.sub(/\Awindow\.YTD\.block\.part\d+\s*=\s*/, "")
    entries = JSON.parse(json_str)

    log "[BlocklistService].import - #{entries.length} entries found"

    imported = 0
    skipped = 0

    entries.each do |entry|
      blocking = entry["blocking"] || entry
      x_user_id = blocking["accountId"]
      next unless x_user_id.present?

      begin
        BlockedAccount.find_or_create_by!(x_user_id: x_user_id) do |ba|
          ba.blocked_by_garrytan = true
          ba.hydration_status = "pending"
        end
        imported += 1
      rescue ActiveRecord::RecordNotUnique
        skipped += 1
      end
    end

    Result.new(imported: imported, skipped: skipped)
  end

  # Hydrate pending blocked accounts with profile data from X API.
  # Returns a Result with :hydrated and :not_found counts.
  def hydrate(api: XApiService.new)
    pending = BlockedAccount.pending
    total = pending.count

    log "[BlocklistService].hydrate - #{total} accounts to hydrate"
    return Result.new(hydrated: 0, not_found: 0) if total == 0

    processed = 0
    hydrated = 0
    not_found_count = 0

    pending.in_batches(of: 100) do |batch|
      if should_stop?
        log "[BlocklistService].hydrate - shutdown requested"
        cleanup_kill_file
        break
      end

      ids = batch.pluck(:x_user_id)

      begin
        users = api.lookup_users_by_ids(ids)
        found_ids = users.map { |u| u["id"] }.to_set

        users.each do |user_data|
          account = BlockedAccount.find_by(x_user_id: user_data["id"])
          next unless account

          account.update!(
            username: user_data["username"],
            display_name: user_data["name"],
            bio: user_data["description"],
            profile_image_url: user_data["profile_image_url"],
            public_metrics: user_data["public_metrics"] || {},
            hydration_status: "hydrated",
            hydrated_at: Time.current
          )
          hydrated += 1
        end

        missing_ids = ids - found_ids.to_a
        if missing_ids.any?
          BlockedAccount.where(x_user_id: missing_ids).update_all(
            hydration_status: "not_found",
            hydrated_at: Time.current
          )
          not_found_count += missing_ids.length
        end
      rescue XApiService::RateLimitError => e
        sleep(e.retry_delay)
        retry
      rescue XApiService::ApiError => e
        log "[BlocklistService].hydrate - API error: #{e.message}, skipping batch"
      end

      processed += ids.length
      log "[BlocklistService].hydrate - [#{processed}/#{total}] hydrated: #{hydrated}, not_found: #{not_found_count}"

      sleep(0.5)
    end

    Result.new(hydrated: hydrated, not_found: not_found_count)
  end

  # Sync block list from X API using an admin's OAuth token.
  # Returns a Result with :created, :updated, :errors, :total_fetched counts.
  def sync(connection:, api: nil)
    token = connection.fresh_access_token!
    unless token
      raise "Could not get valid token. Reconnect X at /auth/x to get fresh OAuth tokens."
    end

    log "[BlocklistService].sync - using @#{connection.username} (uid: #{connection.uid})"

    api ||= XApiService.new(bearer_token: token)
    created = 0
    updated = 0
    errors = 0
    total_fetched = 0

    api.fetch_blocked_users(user_id: connection.uid) do |page_users|
      page_users.each do |user_data|
        begin
          ba = BlockedAccount.find_or_initialize_by(x_user_id: user_data["id"])
          was_new = ba.new_record?

          ba.username = user_data["username"]
          ba.display_name = user_data["name"]
          ba.bio = user_data["description"]
          ba.profile_image_url = user_data["profile_image_url"]
          ba.public_metrics = user_data["public_metrics"] || {}
          ba.blocked_by_garrytan = true
          ba.hydration_status = "hydrated"
          ba.hydrated_at = Time.current
          ba.save!

          was_new ? created += 1 : updated += 1
        rescue => e
          errors += 1
          log "[BlocklistService].sync - error saving #{user_data['username']}: #{e.class}: #{e.message}"
        end
      end
      total_fetched += page_users.length
      log "[BlocklistService].sync - upserted page (#{page_users.length} users) | created: #{created}, updated: #{updated}"
    end

    Result.new(created: created, updated: updated, errors: errors, total_fetched: total_fetched)
  end
end
