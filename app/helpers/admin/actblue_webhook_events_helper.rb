module Admin::ActblueWebhookEventsHelper
  # Garry's List operates out of SF — admins read timestamps in Pacific.
  # App-wide config.time_zone is UTC, so convert locally in the view.
  def webhook_time_pt(time)
    return "—" if time.blank?
    time.in_time_zone("Pacific Time (US & Canada)").strftime("%Y-%m-%d %-l:%M %p %Z")
  end

  def status_badge_class(status)
    case status
    when "processed"            then "bg-green-100 text-green-800"
    when "skipped_non_approved" then "bg-fog-light text-muted"
    when "custom_amount", "multi_lineitem", "unmatched_non_member"
                                then "bg-yellow-100 text-yellow-900"
    when "unmatched_form", "unmatched_no_user", "unmatched_no_invitation"
                                then "bg-orange-100 text-orange-900"
    when "unauthorized", "failed", "invalid_payload"
                                then "bg-red-100 text-red-900"
    else                             "bg-fog-light text-muted"
    end
  end
end
