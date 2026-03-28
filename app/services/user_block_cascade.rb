# Cascade device + IP blocks when an admin blocks/unblocks a user.
#
# ═══ Block flow ═══
#
#   UserBlockCascade.new(user, blocked_by: admin).block
#       │
#       ├── 1. user.block!(by:) — CRITICAL, always runs
#       │
#       ├── 2. DeviceBlock.create per device (best-effort, per-step rescue)
#       │
#       ├── 3. IpBlock.create per IP (best-effort, per-step rescue)
#       │
#       ├── 4. AdminAuditEvent.log! — NOT rescued (audit failure = action failure)
#       │
#       └── return { device_count:, ip_count: }
#
# ═══ Unblock flow ═══
#
#   UserBlockCascade.new(user, blocked_by: admin).unblock
#       │
#       ├── 1. user.unblock!
#       │
#       ├── 2. Re-attribute or destroy cascade DeviceBlocks
#       │      (only those with blocked_user_id == user.id)
#       │
#       ├── 3. Re-attribute or destroy cascade IpBlocks
#       │
#       └── 4. AdminAuditEvent.log!
#
class UserBlockCascade
  def initialize(user, blocked_by:)
    @user = user
    @blocked_by = blocked_by
  end

  # Blocks the user and cascades device + IP blocks.
  # Returns { device_count: Integer, ip_count: Integer }.
  def block
    @user.block!(by: @blocked_by)

    device_count = block_devices
    ip_count = block_ips

    AdminAuditEvent.log!(action: "block_user", target: @user)

    { device_count: device_count, ip_count: ip_count }
  end

  # Unblocks the user and cleans up cascade blocks.
  # Cascade blocks (blocked_user_id == user.id) are re-attributed to another
  # blocked user sharing the same device/IP, or destroyed if no one else needs them.
  # Manual blocks (blocked_user_id nil) are never touched.
  def unblock
    @user.unblock!

    cleanup_device_blocks
    cleanup_ip_blocks

    AdminAuditEvent.log!(action: "unblock_user", target: @user)
  end

  private

  def block_devices
    count = 0
    @user.device_fingerprints.distinct.pluck(:device_id).each do |device_id|
      DeviceBlock.create!(
        device_id: device_id,
        block_type: :block,
        reason: "User #{@user.email_address} blocked by admin",
        blocked_by: @blocked_by,
        blocked_user_id: @user.id
      )
      count += 1
    rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
      # Device already blocked — no-op
    rescue => e
      Rails.logger.error("[UserBlockCascade] Device block failed: #{e.class}: #{e.message}")
    end
    count
  end

  def block_ips
    count = 0
    [@user.registration_ip, @user.last_sign_in_ip].compact.uniq.each do |ip|
      IpBlock.create!(
        ip_cidr: ip,
        block_type: :block,
        reason: "User #{@user.email_address} blocked by admin",
        blocked_by: @blocked_by,
        blocked_user_id: @user.id
      )
      count += 1
    rescue ActiveRecord::RecordNotUnique, ActiveRecord::RecordInvalid
      # IP already blocked — no-op
    rescue => e
      Rails.logger.error("[UserBlockCascade] IP block failed: #{e.class}: #{e.message}")
    end
    count
  end

  def cleanup_device_blocks
    DeviceBlock.where(blocked_user_id: @user.id).find_each do |db|
      other_blocked = DeviceSighting.joins(:device_fingerprint, :user)
        .where(device_fingerprints: { device_id: db.device_id })
        .where.not(user_id: @user.id)
        .merge(User.blocked)
        .select(:user_id).first

      if other_blocked
        db.update!(blocked_user_id: other_blocked.user_id)
      else
        db.destroy!
      end
    end
  end

  def cleanup_ip_blocks
    IpBlock.where(blocked_user_id: @user.id).find_each do |ib|
      other_blocked = User.blocked
        .where.not(id: @user.id)
        .where("registration_ip = :ip OR last_sign_in_ip = :ip", ip: ib.ip_cidr.to_s)
        .select(:id).first

      if other_blocked
        ib.update!(blocked_user_id: other_blocked.id)
      else
        ib.destroy!
      end
    end
  end
end
