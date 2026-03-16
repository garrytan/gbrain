class Admin::BookmarkFoldersController < Admin::BaseController
  def create
    folder = BookmarkFolder.new(name: params[:name], created_by: current_user)
    folder.save!

    if params[:notifier_ids].present?
      admin_ids = User.admins.where(id: Array(params[:notifier_ids])).pluck(:id)
      admin_ids.each do |user_id|
        folder.bookmark_folder_notifiers.create!(user_id: user_id)
      end
    end

    render json: { id: folder.id, name: folder.name, notifier_ids: folder.notifier_ids }
  rescue ActiveRecord::RecordInvalid => e
    render json: { errors: e.record.errors.full_messages }, status: :unprocessable_entity
  rescue ActiveRecord::InvalidForeignKey
    render json: { errors: ["Invalid notifier user ID"] }, status: :unprocessable_entity
  end

  def destroy
    folder = BookmarkFolder.find(params[:id])
    folder.destroy!
    render json: { success: true }
  rescue ActiveRecord::RecordNotFound
    render json: { error: "Folder not found" }, status: :not_found
  end
end
