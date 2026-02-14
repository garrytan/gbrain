class SubscriberMigrationService
  include VerboseLogging

  Result = Struct.new(:migrated, :skipped_existing, :skipped_invalid, :errors, keyword_init: true)

  def migrate_all
    migrated = 0
    skipped_existing = 0
    skipped_invalid = 0
    errors = []

    EmailSubscriber.find_each do |subscriber|
      result = migrate_one(subscriber)
      case result
      when :migrated then migrated += 1
      when :skipped_existing then skipped_existing += 1
      when :skipped_invalid then skipped_invalid += 1
      else errors << result
      end
    end

    Result.new(migrated: migrated, skipped_existing: skipped_existing, skipped_invalid: skipped_invalid, errors: errors)
  end

  def migrate_one(subscriber)
    email = subscriber.email&.strip&.downcase
    return :skipped_invalid if email.blank? || !email.match?(URI::MailTo::EMAIL_REGEXP)

    if User.exists?(email_address: email)
      log "[SubscriberMigrationService].migrate_one - skipping #{email}, user already exists"
      return :skipped_existing
    end

    user = User.new(
      email_address: email,
      email_frequency: "weekly",
      signup_metadata: {
        "signup_source" => "legacy_subscriber",
        "original_subscriber_id" => subscriber.id,
        "original_source_url" => subscriber.source_url,
        "original_utm_params" => subscriber.utm_params,
        "migrated_at" => Time.current.iso8601
      }
    )

    if user.save
      log "[SubscriberMigrationService].migrate_one - migrated #{email} → User ##{user.id}"
      :migrated
    else
      log "[SubscriberMigrationService].migrate_one - failed #{email}: #{user.errors.full_messages.join(', ')}"
      "#{email}: #{user.errors.full_messages.join(', ')}"
    end
  end
end
