class Admin::BlocksController < Admin::BaseController
  def index
    @pagy_ip, @ip_blocks = pagy(IpBlock.admin_list, limit: 50, page_param: :ip_page)
    @geoip = @ip_blocks.each_with_object({}) { |block, h| h[block.id] = GeoipService.lookup(block.ip_cidr.to_s) }
    ip_ids = @ip_blocks.map(&:id)
    @ip_affected_users = ip_ids.any? ? IpBlock.affected_users_by_block(ip_ids) : {}
    @ip_hit_counts = IpBlock::HitCounter.counts_for(ip_ids, hours: 24)

    @pagy_device, @device_blocks = pagy(DeviceBlock.admin_list, limit: 50, page_param: :device_page)
    device_ids = @device_blocks.map(&:id)
    @device_affected_users = device_ids.any? ? DeviceBlock.affected_users_by_block(device_ids) : {}
    @device_hit_counts = DeviceBlock::HitCounter.counts_for(device_ids, hours: 24)

    @pagy_identity, @identity_blocks = pagy(IdentityBlock.admin_list, limit: 50, page_param: :identity_page)

    @pagy_takedown, @takedown_hashes = pagy(
      TakedownHash.order(created_at: :desc),
      limit: 50,
      page_param: :takedown_page
    )
    hashes = @takedown_hashes.map(&:content_hash)
    @takedown_media_by_hash = ContentMedia.unscoped
      .where(content_hash: hashes)
      .includes(:content_source)
      .group_by(&:content_hash)

    source_ids = @takedown_media_by_hash.values.flatten.map(&:content_source_id).compact.uniq
    bundle_ids = ContentBundleItem.where(content_source_id: source_ids).pluck(:content_bundle_id).uniq
    @takedown_posts_by_hash = {}
    if bundle_ids.any?
      posts = Post.where(content_bundle_id: bundle_ids).includes(:content_bundle)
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
            (@takedown_posts_by_hash[h] ||= []) << post
          end
        end
      end
      @takedown_posts_by_hash.each_value(&:uniq!)
    end
  end
end
