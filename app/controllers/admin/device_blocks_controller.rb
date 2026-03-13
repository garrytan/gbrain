class Admin::DeviceBlocksController < Admin::BaseController
  def index
    scope = DeviceBlock.includes(:blocked_by).order(block_type: :asc, created_at: :desc)
    @pagy, @device_blocks = pagy(scope, limit: 50)

    # Batch affected users (single SQL query, not N+1)
    block_ids = @device_blocks.map(&:id)
    @affected_users = DeviceBlock.affected_users_by_block(block_ids) if block_ids.any?
    @affected_users ||= {}

    # Hit counts from Redis (24h)
    @hit_counts = DeviceBlock::HitCounter.counts_for(block_ids, hours: 24)
  end

  def create
    @device_block = DeviceBlock.new(device_block_params)
    @device_block.blocked_by = Current.session.user

    if @device_block.save
      AdminAuditEvent.log!(
        action: "device_#{@device_block.block_type}",
        metadata: { device_id: @device_block.device_id, reason: @device_block.reason }
      )
      bust_nav_cache
      redirect_back fallback_location: admin_device_blocks_path,
        notice: "#{@device_block.allow? ? 'Allowlist' : 'Block'} entry created for device #{@device_block.device_id.first(8)}..."
    else
      # Re-run index data for re-render
      scope = DeviceBlock.includes(:blocked_by).order(block_type: :asc, created_at: :desc)
      @pagy, @device_blocks = pagy(scope, limit: 50)
      @affected_users = {}
      @hit_counts = {}
      render :index, status: :unprocessable_entity
    end
  end

  def destroy
    block = DeviceBlock.find(params[:id])
    AdminAuditEvent.log!(
      action: "device_un#{block.block_type}",
      metadata: { device_id: block.device_id, reason: block.reason }
    )
    block.destroy!
    bust_nav_cache
    redirect_back fallback_location: admin_device_blocks_path,
      notice: "Removed #{block.block_type} entry for device #{block.device_id.first(8)}..."
  end

  private

  def device_block_params
    params.require(:device_block).permit(:device_id, :block_type, :reason, :expires_at)
  end
end
