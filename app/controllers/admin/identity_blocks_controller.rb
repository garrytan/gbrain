class Admin::IdentityBlocksController < Admin::BaseController
  def create
    @identity_block = IdentityBlock.new(identity_block_params)
    @identity_block.blocked_by = Current.session.user

    if @identity_block.save
      AdminAuditEvent.log!(
        action: "identity_block_created",
        metadata: { value: @identity_block.value, block_type: @identity_block.block_type, reason: @identity_block.reason }
      )
      bust_nav_cache
      redirect_to admin_blocks_path, notice: "#{@identity_block.block_type.titleize} created for \"#{@identity_block.value}\""
    else
      redirect_to admin_blocks_path, alert: @identity_block.errors.full_messages.join(", ")
    end
  end

  def destroy
    block = IdentityBlock.find(params[:id])
    AdminAuditEvent.log!(
      action: "identity_block_removed",
      metadata: { value: block.value, block_type: block.block_type, reason: block.reason }
    )
    block.destroy!
    bust_nav_cache
    redirect_back fallback_location: admin_blocks_path, notice: "Removed #{block.block_type.titleize} for \"#{block.value}\""
  end

  private

  def identity_block_params
    params.require(:identity_block).permit(:value, :block_type, :reason)
  end
end
