class AdminMailerPreview < ActionMailer::Preview
  def new_applicant_screened
    user = User.joins(:applicant_screening).where(applicant_screenings: { screening_status: "completed" }).first
    user ||= build_preview_user

    AdminMailer.new_applicant_screened(user)
  end

  private

  def build_preview_user
    user = User.new(
      name: "Jane Doe",
      email_address: "jane@example.com"
    )

    # Build associated objects for preview
    user.build_membership(status: "applied")
    user.build_applicant_screening(
      screening_status: "completed",
      affinity_score: 72,
      affinity_reasoning: "Strong pro-housing signal. Active civic participant with history of attending city council meetings and advocating for zoning reform.",
      flags: [
        { "category" => "pro_housing", "severity" => "positive", "detail" => "Multiple tweets advocating for zoning reform" },
        { "category" => "founder_builder", "severity" => "positive", "detail" => "Started two tech companies" },
        { "category" => "union_ties", "severity" => "low", "detail" => "Mentioned supporting teacher unions" }
      ],
      screened_at: Time.current
    )

    user
  end
end
