class Admin::TakedownsController < Admin::BaseController
  def index
    @pagy, @takedown_hashes = pagy(
      TakedownHash.order(created_at: :desc),
      limit: 50
    )

    # Pre-load all affected media per hash (unscoped to include taken-down records)
    hashes = @takedown_hashes.map(&:content_hash)
    @media_by_hash = ContentMedia.unscoped
      .where(content_hash: hashes)
      .includes(:content_source)
      .group_by(&:content_hash)

    # Pre-load posts linked to affected content sources
    # ContentMedia -> ContentSource -> ContentBundleItems -> ContentBundle -> Post
    source_ids = @media_by_hash.values.flatten.map(&:content_source_id).compact.uniq
    bundle_ids = ContentBundleItem.where(content_source_id: source_ids).pluck(:content_bundle_id).uniq
    @posts_by_hash = {}
    if bundle_ids.any?
      posts = Post.where(content_bundle_id: bundle_ids).includes(:content_bundle)
      # Map each post back to its content_hash(es) via bundle -> bundle_items -> source -> media
      bundle_to_source = ContentBundleItem.where(content_bundle_id: bundle_ids)
        .pluck(:content_bundle_id, :content_source_id)
        .group_by(&:first)
        .transform_values { |pairs| pairs.map(&:last) }
      source_to_hash = ContentMedia.unscoped
        .where(content_hash: hashes, content_source_id: source_ids)
        .pluck(:content_source_id, :content_hash)
        .group_by(&:first)
        .transform_values { |pairs| pairs.map(&:last).uniq }

      posts.each do |post|
        src_ids = bundle_to_source[post.content_bundle_id] || []
        src_ids.each do |sid|
          (source_to_hash[sid] || []).each do |h|
            (@posts_by_hash[h] ||= []) << post
          end
        end
      end
      @posts_by_hash.each_value(&:uniq!)
    end
  end

  def destroy
    @takedown_hash = TakedownHash.find(params[:id])

    # Undo takedown on ALL media with this hash
    ContentMedia.unscoped
      .where(content_hash: @takedown_hash.content_hash)
      .where.not(taken_down_at: nil)
      .update_all(taken_down_at: nil)

    @takedown_hash.destroy!
    redirect_back fallback_location: admin_takedowns_path, notice: "Takedown removed for all media with this hash."
  end
end
