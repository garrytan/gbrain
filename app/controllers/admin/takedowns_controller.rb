class Admin::TakedownsController < Admin::BaseController
  def destroy
    @takedown_hash = TakedownHash.find(params[:id])

    # Undo takedown on ALL media with this hash
    ContentMedia.unscoped
      .where(content_hash: @takedown_hash.content_hash)
      .where.not(taken_down_at: nil)
      .update_all(taken_down_at: nil)

    @takedown_hash.destroy!
    redirect_back fallback_location: admin_blocks_path, notice: "Takedown removed for all media with this hash."
  end
end
