class LinkClickBackfillService
  def self.run(dry_run: true, force: false)
    new(dry_run: dry_run, force: force).run
  end

  def initialize(dry_run:, force:)
    @dry_run = dry_run
    @force = force
    @created = 0
    @skipped = 0
    @errors = 0
  end

  def run
    existing = EmailEvent.where("payload->>'source' = 'gli_st_backfill'").count
    if existing > 0
      if !@force
        puts "[Backfill] #{existing} backfill records already exist. Use force: true to re-run."
        return { created: 0, skipped: 0, errors: 0, aborted: true }
      else
        puts "[Backfill] Deleting #{existing} existing backfill records before re-run..."
        EmailEvent.where("payload->>'source' = 'gli_st_backfill'").delete_all unless @dry_run
      end
    end

    clicks = LinkClick.where.not(user_email_id: nil).includes(:short_link, user_email: :user)
    total = clicks.count
    puts "[Backfill] Processing #{total} LinkClicks with user_email_id (dry_run: #{@dry_run})..."

    clicks.find_each(batch_size: 500).with_index do |click, i|
      process_click(click)
      puts "[Backfill] Progress: #{i + 1}/#{total} (#{@created} created, #{@skipped} skipped)" if (i + 1) % 500 == 0
    end

    puts "[Backfill] Done: #{@created} created, #{@skipped} skipped, #{@errors} errors"
    { created: @created, skipped: @skipped, errors: @errors }
  end

  private

  def process_click(click)
    user_email = click.user_email
    return skip! unless user_email
    return skip! unless user_email.sent_message_id
    email_address = user_email.user&.email_address
    return skip! unless email_address

    # Skip if a bridge or existing record already covers this click
    already_exists = EmailEvent.exists?(
      resend_email_id: user_email.sent_message_id,
      user_id: click.user_id,
      event_type: "clicked"
    )
    return skip! if already_exists

    if @dry_run
      @created += 1
      return
    end

    EmailEvent.create!(
      email_address: email_address,
      event_type: "clicked",
      resend_email_id: user_email.sent_message_id,
      mailer_class: user_email.derived_mailer_class,
      clicked_url: click.short_link&.original_url,
      user_id: click.user_id,
      created_at: click.created_at,
      payload: { source: "gli_st_backfill", link_click_id: click.id, short_link_id: click.short_link_id }
    )
    @created += 1
  rescue => e
    @errors += 1
    puts "[Backfill] Error on LinkClick ##{click.id}: #{e.class} #{e.message}"
  end

  def skip!
    @skipped += 1
  end
end
