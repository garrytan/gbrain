class UserAuditedDeletion
  class Error < StandardError; end
  class RateLimitError < Error; end

  COUNTABLE_ASSOCIATIONS = %i[
    sessions comments posts chat_conversations memories
    user_emails stripe_payments action_group_memberships
  ].freeze

  RATE_LIMIT_PERIOD = 1.hour

  def initialize(user, deleted_by:, reason:)
    @user = user
    @deleted_by = deleted_by
    @reason = reason
  end

  def preview
    COUNTABLE_ASSOCIATIONS.each_with_object({}) do |assoc, counts|
      counts[assoc] = @user.public_send(assoc).count if @user.respond_to?(assoc)
    end
  end

  def destroy
    user_email = @user.email_address
    user_name = @user.display_name

    ActiveRecord::Base.transaction do
      check_rate_limit!

      XAccount.where(writer_id: @user.id).update_all(writer_id: nil)
      UserEmail.where(in_response_to_reply_id: @user.user_reply_ids).update_all(in_response_to_reply_id: nil)

      UserDeletion.create!(
        email_hash: UserDeletion.hash_email(user_email),
        reason: @reason,
        deleted_by: @deleted_by
      )

      @user.destroy!
    end

    notify_admins(user_email, user_name)
  end

  private

  def check_rate_limit!
    recent = UserDeletion.where("created_at > ?", RATE_LIMIT_PERIOD.ago).exists?
    raise RateLimitError, "Rate limit: only one account deletion allowed per hour" if recent
  end

  def notify_admins(user_email, user_name)
    AdminMailer.account_deleted(
      deleted_email: user_email,
      deleted_name: user_name,
      deleted_by: @deleted_by,
      reason: @reason
    ).deliver_later
  end
end
