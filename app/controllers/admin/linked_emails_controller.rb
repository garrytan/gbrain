class Admin::LinkedEmailsController < Admin::BaseController
  before_action :set_user

  # POST /admin/users/:user_id/linked_emails — admin adds a linked email (auto-verified)
  def create
    email = params[:email].to_s.strip.downcase

    # If email belongs to another active user, redirect to merge instead of showing error.
    # Merge direction: conflict user = source (absorbed), current user = target (survives).
    conflict_user = User.find_by_any_email(email)
    conflict_user = nil if conflict_user.nil? || conflict_user.id == @user.id || conflict_user.merged?

    if conflict_user
      redirect_to merge_admin_user_path(conflict_user, target_id: @user.id),
                  notice: "#{email} already belongs to #{conflict_user.display_name} — merge into #{@user.display_name}?"
      return
    end

    linked_email = @user.linked_emails.build(
      email: params[:email],
      source: "admin_merge",
      verified_at: Time.current
    )

    if linked_email.save
      Rails.logger.info("[LinkedEmail] Admin created ##{linked_email.id} for user ##{@user.id} (email: #{linked_email.email})")
      redirect_to admin_user_path(@user), notice: "Linked email #{linked_email.email} added."
    else
      redirect_to admin_user_path(@user), alert: linked_email.errors.full_messages.join(", ")
    end
  end

  # DELETE /admin/users/:user_id/linked_emails/:id — admin removes a linked email
  def destroy
    linked_email = @user.linked_emails.find(params[:id])
    email = linked_email.email
    linked_email.destroy!
    Rails.logger.info("[LinkedEmail] Admin removed ##{linked_email.id} from user ##{@user.id} (email: #{email})")
    redirect_to admin_user_path(@user), notice: "Linked email #{email} removed."
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_user_path(@user), alert: "Linked email not found."
  end

  private

  def set_user
    @user = User.find(params[:user_id])
  end
end
