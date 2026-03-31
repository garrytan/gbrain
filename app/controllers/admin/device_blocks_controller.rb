class Admin::DeviceBlocksController < Admin::BaseController
  def create
    @device_block = DeviceBlock.new(device_block_params)
    @device_block.blocked_by = Current.session.user

    if @device_block.save
      AdminAuditEvent.log!(
        action: "device_#{@device_block.block_type}",
        metadata: { device_id: @device_block.device_id, reason: @device_block.reason }
      )
      bust_nav_cache
      redirect_back fallback_location: admin_blocks_path,
        notice: "#{@device_block.allow? ? 'Allowlist' : 'Block'} entry created for device #{@device_block.device_id.first(8)}..."
    else
      redirect_back fallback_location: admin_blocks_path, alert: @device_block.errors.full_messages.join(", ")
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
    redirect_back fallback_location: admin_blocks_path,
      notice: "Removed #{block.block_type} entry for device #{block.device_id.first(8)}..."
  end

  private

  def device_block_params
    params.require(:device_block).permit(:device_id, :block_type, :reason, :expires_at)
  end
end
