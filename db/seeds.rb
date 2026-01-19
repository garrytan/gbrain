# Create admin user
admin = User.find_or_create_by!(email_address: "admin@garryslist.org") do |user|
  user.name = "Admin"
  user.password = "password123"
  user.admin = true
  user.verification_status = "verified"
end
puts "Admin user created: admin@garryslist.org / password123"

# Create a sample blog post
if Post.count == 0
  post = Post.create!(
    title: "Welcome to Garry's List",
    slug: "welcome-to-garryslist",
    author: admin,
    visibility: "public",
    status: "published",
    published_at: Time.current
  )
  post.content = "<p>Welcome to Garry's List, a 501(c)(4) civic engagement organization dedicated to building a more informed and active citizenry.</p><p>We believe in the power of community engagement and informed participation in our democracy. Through our platform, verified members can access exclusive content, participate in discussions, and stay informed about issues that matter.</p><h2>Getting Started</h2><p>To become a verified member, you'll need to demonstrate $1,000 or more in donations to 501(c)(4) organizations. This ensures our community is made up of people who are actively invested in civic causes.</p>"
  post.save!
  puts "Sample post created"
end

# Create a sample team member
if TeamMember.count == 0
  TeamMember.create!(
    name: "Garry Tan",
    title: "Founder",
    bio: "Civic engagement advocate and community builder.",
    display_order: 1
  )
  puts "Sample team member created"
end
