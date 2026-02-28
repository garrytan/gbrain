class AddIpTrackingToUsersAndSessions < ActiveRecord::Migration[8.1]
  def up
    # Users — IP tracking columns
    add_column :users, :registration_ip, :string
    add_column :users, :last_sign_in_ip, :string
    add_column :users, :sign_in_count, :integer, default: 0, null: false
    add_column :users, :last_sign_in_at, :datetime

    # Sessions — GeoIP-resolved location
    add_column :sessions, :login_latitude, :decimal, precision: 10, scale: 7
    add_column :sessions, :login_longitude, :decimal, precision: 10, scale: 7
    add_column :sessions, :login_city, :string
    add_column :sessions, :login_country, :string

    # Indices for forensic IP lookups
    add_index :users, :registration_ip
    add_index :users, :last_sign_in_ip
    add_index :sessions, :ip_address
    add_index :admin_audit_events, :ip_address

    # Backfill registration_ip from signup_metadata->>'ip_address'
    execute <<~SQL
      UPDATE users
      SET registration_ip = signup_metadata->>'ip_address'
      WHERE signup_metadata->>'ip_address' IS NOT NULL
        AND registration_ip IS NULL
    SQL

    # Backfill last_sign_in_ip, sign_in_count, last_sign_in_at from sessions
    execute <<~SQL
      UPDATE users
      SET last_sign_in_ip = session_stats.ip_address,
          sign_in_count = session_stats.session_count,
          last_sign_in_at = session_stats.last_login
      FROM (
        SELECT
          s.user_id,
          s.ip_address,
          counts.session_count,
          counts.last_login
        FROM sessions s
        INNER JOIN (
          SELECT user_id, COUNT(*) AS session_count, MAX(created_at) AS last_login
          FROM sessions
          GROUP BY user_id
        ) counts ON counts.user_id = s.user_id
        WHERE s.created_at = counts.last_login
      ) session_stats
      WHERE users.id = session_stats.user_id
    SQL
  end

  def down
    remove_index :admin_audit_events, :ip_address
    remove_index :sessions, :ip_address
    remove_index :users, :last_sign_in_ip
    remove_index :users, :registration_ip

    remove_column :sessions, :login_country
    remove_column :sessions, :login_city
    remove_column :sessions, :login_longitude
    remove_column :sessions, :login_latitude

    remove_column :users, :last_sign_in_at
    remove_column :users, :sign_in_count
    remove_column :users, :last_sign_in_ip
    remove_column :users, :registration_ip
  end
end
