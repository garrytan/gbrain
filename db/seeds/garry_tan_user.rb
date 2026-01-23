# Create or update Garry Tan user
# Run with: rails runner db/seeds/garry_tan_user.rb

puts "Creating/updating Garry Tan user..."

user = User.find_or_initialize_by(email_address: User::GARRY_TAN_EMAIL)
user.assign_attributes(
  name: "Garry Tan",
  admin: true,
  verification_status: "verified",
  password: user.new_record? ? SecureRandom.hex(32) : user.password_digest
)

if user.save
  puts "  ✓ Garry Tan user created/updated: #{user.email_address}"
else
  puts "  ✗ Failed to create Garry Tan user: #{user.errors.full_messages.join(', ')}"
end
