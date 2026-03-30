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
end
