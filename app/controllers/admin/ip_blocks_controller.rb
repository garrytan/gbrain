class Admin::IpBlocksController < Admin::BaseController
  def index
    scope = IpBlock.includes(:blocked_by).order(block_type: :asc, created_at: :desc)
    @pagy, @ip_blocks = pagy(scope, limit: 50)

    # Batch GeoIP lookups
    @geoip = @ip_blocks.each_with_object({}) do |block, h|
      h[block.id] = GeoipService.lookup(block.ip_cidr.to_s)
    end

    # Batch affected users (single SQL query, not N+1)
    block_ids = @ip_blocks.map(&:id)
    @affected_users = IpBlock.affected_users_by_block(block_ids) if block_ids.any?
    @affected_users ||= {}

    # Hit counts from Redis (24h)
    @hit_counts = IpBlock::HitCounter.counts_for(block_ids, hours: 24)
  end

  def create
    @ip_block = IpBlock.new(ip_block_params)
    @ip_block.blocked_by = Current.session.user

    if @ip_block.save
      AdminAuditEvent.log!(
        action: "ip_#{@ip_block.block_type}",
        metadata: { ip_cidr: @ip_block.ip_cidr.to_s, reason: @ip_block.reason }
      )
      bust_nav_cache
      redirect_to admin_ip_blocks_path, notice: "#{@ip_block.allow? ? 'Allowlist' : 'Block'} entry created for #{@ip_block.ip_cidr}"
    else
      # Re-run index data for re-render
      scope = IpBlock.includes(:blocked_by).order(block_type: :asc, created_at: :desc)
      @pagy, @ip_blocks = pagy(scope, limit: 50)
      @geoip = {}
      @affected_users = {}
      @hit_counts = {}
      render :index, status: :unprocessable_entity
    end
  end

  def destroy
    block = IpBlock.find(params[:id])
    AdminAuditEvent.log!(
      action: "ip_un#{block.block_type}",
      metadata: { ip_cidr: block.ip_cidr.to_s, reason: block.reason }
    )
    block.destroy!
    bust_nav_cache
    redirect_back fallback_location: admin_ip_blocks_path, notice: "Removed #{block.block_type} entry for #{block.ip_cidr}"
  end

  private

  def ip_block_params
    params.require(:ip_block).permit(:ip_cidr, :block_type, :reason, :expires_at)
  end
end
