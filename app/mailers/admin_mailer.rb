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
end
