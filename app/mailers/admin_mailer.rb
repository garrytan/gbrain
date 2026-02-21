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
end
