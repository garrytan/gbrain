namespace :identity_blocks do
  desc "Scan active users against identity blocks (informational only, no auto-block)"
  task scan: :environment do
    IdentityBlock.scan_users
  end
end
