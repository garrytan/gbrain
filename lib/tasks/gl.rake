namespace :gl do
  desc "Generate a random API key for bin/gl --prod-api authentication"
  task generate_api_key: :environment do
    require "securerandom"
    key = "gl_#{SecureRandom.hex(24)}"
    puts "Generated API key: #{key}"
    puts ""
    puts "Add to Rails credentials:"
    puts "  bin/rails credentials:edit"
    puts "  api:"
    puts "    tools_key: #{key}"
    puts ""
    puts "Then authenticate your CLI:"
    puts "  bin/gl login #{key}"
  end

  desc "Mint a scoped per-user ApiKey. Usage: rake 'gl:mint_api_key[email,name,scopes]'"
  task :mint_api_key, %i[email name scopes] => :environment do |_t, args|
    user = User.find_by(email_address: args[:email].to_s.strip) or
      abort "No user with email #{args[:email].inspect}"

    scopes = (args[:scopes].presence || "read write").split
    unknown = scopes - ApiKey::VALID_SCOPES
    unless unknown.empty?
      abort "Unknown scope(s): #{unknown.join(', ')}. " \
            "Valid scopes: #{ApiKey::VALID_SCOPES.join(', ')}"
    end

    key = ApiKey.create_for_user!(user, name: args[:name].presence || "minted",
                                  scopes: scopes.join(" "))
    puts "ApiKey ##{key.id} for #{user.email_address} (scopes: #{key.scopes})"
    puts "RAW TOKEN (shown once): #{key.raw_token}"
  end
end
