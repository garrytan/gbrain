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
  end
end
