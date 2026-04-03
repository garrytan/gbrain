class AdminMailer < ApplicationMailer
  def new_applicant_screened(user)
    @user = user
    @membership = user.membership
    @screening = user.applicant_screening
    @x_connection = user.social_connections.active.x.first
    @linkedin_connection = user.social_connections.active.linkedin.first
    @review_url = admin_membership_url(@membership)

    admins = User.where(admin: true).where.not(email_address: "admin@garryslist.org")
    mail(
      to: admins.pluck(:email_address),
      subject: "New applicant: #{@user.name} (score: #{@screening&.affinity_score})"
    )
  end

  def post_draft_ready(post)
    # Skip notification for external content where Garry is just the fallback author.
    # byline_override is set when the root X account has no linked writer User.
    return if post.byline_override.present? && post.author&.garry_tan?
    return unless post.author&.email_address

    @post = post
    @author = post.author
    @review_url = edit_admin_post_url(post)
    @fact_check = post.structured_content&.dig("fact_check")
    @word_count = post.structured_content&.dig("body")&.split&.size
    @read_time = post.structured_content&.dig("read_time_minutes")
    @cost = post.cached_cost_cents
    @generation_tier = post.generation_tier
    @channels = post.structured_content&.dig("channels")

    subject = if @fact_check.present?
      red_count = @fact_check.dig("summary", "actionable") || @fact_check.dig("summary", "red") || 0
      if red_count > 0
        "Draft ready (#{red_count} #{"issue".pluralize(red_count)}): #{post.title.truncate(50)}"
      else
        "Draft ready (clean): #{post.title.truncate(50)}"
      end
    else
      "Draft ready: #{post.title.truncate(60)}"
    end

    mail(to: @author.email_address, subject: subject)
  end

  def ip_block_report(report)
    @report = report
    false_positive_count = report[:blocked_summary].count { |b| b[:false_positive] }

    admins = User.where(admin: true).where.not(email_address: "admin@garryslist.org")
    mail(
      to: admins.pluck(:email_address),
      subject: "IP Block Report — #{report[:date]} — #{report[:total_hits]} hits, #{false_positive_count} potential false positives"
    )
  end

  def story_finder_digest(scan)
    @scan = scan
    @total_count = scan.news_scan_clusters.visible.count
    @clusters = scan.news_scan_clusters.visible.by_score.includes(:channel).limit(10)
    @finder_url = admin_story_finder_url(scan_id: scan.id)

    recipients = User.where(admin: true).where.not(email_address: "admin@garryslist.org").pluck(:email_address)
    return if recipients.empty?

    mail(
      to: recipients,
      subject: "Story Finder: #{@total_count} stories found (#{scan.created_at.strftime('%b %d')})"
    )
  end

  def meta_data_deletion_request(user_id:, confirmation_code:)
    @user_id = user_id
    @confirmation_code = confirmation_code
    mail(
      to: ["garry@garryslist.org", "hello@garryslist.org"],
      subject: "Meta Data Deletion Request — user #{user_id} (code: #{confirmation_code})"
    )
  end

  def cron_health_report(report)
    @report = report

    admins = User.where(admin: true).where.not(email_address: "admin@garryslist.org")
    return if admins.none?

    subject = if report[:failures_count] > 0
      "Cron Health: #{report[:failures_count]} failures"
    else
      "Cron Health: All Green"
    end

    mail(to: admins.pluck(:email_address), subject: subject)
  end

  def bookmark_folder_assigned(post_note, recipient)
    @post = post_note.post
    @folder = post_note.bookmark_folder
    @bookmarker = post_note.author
    @review_url = edit_admin_post_url(@post)

    mail(
      to: recipient.email_address,
      subject: "#{@folder.name}: #{@post.title.truncate(60)}"
    )
  end

  def weekly_knowledge_gaps(gaps, period_start:, period_end:)
    @gaps = gaps
    @period_start = period_start
    @period_end = period_end

    admins = User.where(admin: true).where.not(email_address: "admin@garryslist.org")
    mail(
      to: admins.pluck(:email_address),
      subject: "Knowledge gaps: #{gaps.size} entities users discuss that we don't track (#{period_start.strftime('%b %d')} - #{period_end.strftime('%b %d')})"
    )
  end

  def election_discovery_summary(result)
    @result = result
    @diff = result[:diff] || {}
    @errors = result[:errors] || []
    @stages = result[:stages] || {}

    new_count = (@diff[:new_races]&.size || 0) + (@diff[:new_measures]&.size || 0)
    error_count = @errors.size

    subject = "Election Discovery: #{new_count} new items found"
    subject += " (#{error_count} errors)" if error_count > 0

    mail(to: "jamison@garryslist.org", subject: subject)
  end

  def action_group_join_notification(membership)
    @membership = membership
    @user = membership.user
    @group = membership.action_group

    mail(
      to: "jamison@garryslist.org",
      subject: "Action Group Join: #{@user.name} joined #{@group.name}"
    )
  end

  def action_group_suggestion_notification(suggestion)
    @suggestion = suggestion
    @user = suggestion.user

    mail(
      to: "jamison@garryslist.org",
      subject: "New Group Suggestion: #{@suggestion.name}"
    )
  end

  def account_deleted(deleted_email:, deleted_name:, deleted_by:, reason:)
    @deleted_email = deleted_email
    @deleted_name = deleted_name
    @deleted_by = deleted_by
    @reason = reason

    admins = User.where(admin: true).where.not(email_address: "admin@garryslist.org")
    mail(
      to: admins.pluck(:email_address),
      subject: "Account Deleted: #{deleted_name} (#{reason.humanize})"
    )
  end
end
