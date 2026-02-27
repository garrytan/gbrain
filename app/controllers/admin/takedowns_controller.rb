class Admin::TakedownsController < Admin::BaseController
  def index
    @pagy, @takedown_hashes = pagy(
      TakedownHash.includes(:content_media).order(created_at: :desc),
      limit: 50
    )
  end

  def destroy
    @takedown_hash = TakedownHash.find(params[:id])

    # Also undo the takedown on the linked media if it exists (use unscoped — media is taken down)
    if @takedown_hash.content_media_id
      media = ContentMedia.unscoped.find_by(id: @takedown_hash.content_media_id)
      media&.update!(taken_down_at: nil) if media&.taken_down?
    end

    @takedown_hash.destroy!
    redirect_back fallback_location: admin_takedowns_path, notice: "Hash ban removed."
  end
end
