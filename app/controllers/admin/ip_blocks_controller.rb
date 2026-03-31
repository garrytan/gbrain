class Admin::IpBlocksController < Admin::BaseController
  def create
    @ip_block = IpBlock.new(ip_block_params)
    @ip_block.blocked_by = Current.session.user

    if @ip_block.save
      AdminAuditEvent.log!(
        action: "ip_#{@ip_block.block_type}",
        metadata: { ip_cidr: @ip_block.ip_cidr.to_s, reason: @ip_block.reason }
      )
      bust_nav_cache
      redirect_back fallback_location: admin_blocks_path, notice: "#{@ip_block.allow? ? 'Allowlist' : 'Block'} entry created for #{@ip_block.ip_cidr}"
    else
      redirect_back fallback_location: admin_blocks_path, alert: @ip_block.errors.full_messages.join(", ")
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
    redirect_back fallback_location: admin_blocks_path, notice: "Removed #{block.block_type} entry for #{block.ip_cidr}"
  end

  private

  def ip_block_params
    params.require(:ip_block).permit(:ip_cidr, :block_type, :reason, :expires_at)
  end
end
