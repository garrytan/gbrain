class ValidateNameJob < ApplicationJob
  self.priority = Priority::User::Waiting

  def perform(user_id, expected_name)
    user = User.find_by(id: user_id)
    return unless user&.name.present?

    # Stale check: name changed since enqueue — skip to prevent out-of-order flagging
    return if user.name != expected_name

    # Skip if fast-path already flagged (non_latin, single_name) — those are definitive
    return if user.name_flagged? && user.name_flag_reason.in?(%w[non_latin_name single_name])

    result = NameValidationService.validate(user.name)

    if !result[:valid]
      user.update!(name_flagged: true, name_flag_reason: result[:reason], name_flagged_at: Time.current)
      Rails.logger.info("[ValidateNameJob] Flagged user #{user_id} name='#{user.name}' reason=#{result[:reason]}")
    elsif user.name_flagged? && user.name_flag_reason.in?(%w[suspicious_name famous_name])
      # Clear previous LLM flag if name now passes
      user.update!(name_flagged: false, name_flag_reason: nil, name_flagged_at: nil)
      Rails.logger.info("[ValidateNameJob] Cleared flag for user #{user_id} name='#{user.name}'")
    end
  rescue => e
    Rails.logger.error("[ValidateNameJob] Failed for user #{user_id}: #{e.class}: #{e.message}")
    Rails.error.report(e, context: { user_id: user_id, name: expected_name }, handled: true)
    # Fail-open: don't flag, don't raise
  end
end
