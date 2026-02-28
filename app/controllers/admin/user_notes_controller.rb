class Admin::UserNotesController < Admin::BaseController
  before_action :set_user

  def index
    notes = @user.user_notes.newest_first.includes(:author)
    render json: notes.map { |note| serialize(note) }
  end

  def create
    rating = params[:rating].present? ? params[:rating].to_i : nil
    note = @user.user_notes.build(body: params[:body], rating: rating, author: current_user)

    if note.save
      render json: serialize(note), status: :created
    else
      render json: { errors: note.errors.full_messages }, status: :unprocessable_entity
    end
  end

  def destroy
    note = @user.user_notes.find(params[:id])

    if note.author_id == current_user.id
      note.destroy!
      render json: { status: "deleted" }
    else
      render json: { error: "You can only delete your own notes" }, status: :forbidden
    end
  end

  private

  def set_user
    @user = User.find(params[:user_id])
  end

  def serialize(note)
    {
      id: note.id,
      body: note.body,
      rating: note.rating,
      author_name: note.author&.display_name || "Deleted user",
      author_id: note.author_id,
      created_at: note.created_at.iso8601,
      can_delete: note.author_id == current_user.id
    }
  end
end
